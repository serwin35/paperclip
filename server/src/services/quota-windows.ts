import type { ProviderQuotaResult } from "@paperclipai/shared";
import { redactDiagnosticText } from "@paperclipai/adapter-utils";
import { listServerAdapters } from "../adapters/registry.js";
import type { ServerAdapterModule } from "../adapters/types.js";
import { logger } from "../middleware/logger.js";
import { createHash } from "node:crypto";
import { eq, inArray, and } from "drizzle-orm";
import { companySecrets, companySecretVersions, userSecretDefinitions, type Db } from "@paperclipai/db";
import { fetchCodexQuota } from "@paperclipai/adapter-codex-local/server";
import { fetchClaudeQuota } from "@paperclipai/adapter-claude-local/server";
import { aiConnectionService } from "./ai-connections.js";
import { trackIdleWork } from "./task-admission.js";

const QUOTA_SUCCESS_FRESH_TTL_MS = 180_000;
const QUOTA_SUCCESS_STALE_TTL_MS = 300_000;
const QUOTA_ERROR_TTL_MS = 30_000;
const MAX_ACCOUNT_CACHE_ENTRIES = 500;
const MAX_CONCURRENT_QUOTA_PROBES = 4;

type BackgroundRefreshHandle = {
  promise: Promise<ProviderQuotaResult>;
  cancelIfQueued: () => boolean;
  hasStarted: () => boolean;
};

type AccountQuotaCacheEntry = {
  result: Promise<ProviderQuotaResult>;
  settled: ProviderQuotaResult | null;
  freshUntil: number;
  staleUntil: number;
  nextRevalidateAfter: number;
  revalidating: BackgroundRefreshHandle | null;
};

const CREDENTIAL_REJECTED_ERROR_FAMILIES = new Set([
  "authentication_required",
  "credentials_unavailable",
  "permission_denied",
]);

const accountRequests = new Map<string, AccountQuotaCacheEntry>();
const publicError = "Subscription quota is currently unavailable. Check usage with your provider.";

type QueuedQuotaProbe = {
  priority: "foreground" | "background";
  started: boolean;
  cancelled: boolean;
  run: () => void;
};

let activeQuotaProbes = 0;
const quotaProbeQueue: QueuedQuotaProbe[] = [];

function drainQuotaProbeQueue() {
  while (activeQuotaProbes < MAX_CONCURRENT_QUOTA_PROBES && quotaProbeQueue.length > 0) {
    const next = quotaProbeQueue.shift()!;
    if (next.cancelled) continue;
    next.started = true;
    next.run();
  }
}

function enqueueQuotaProbe(
  run: () => Promise<ProviderQuotaResult>,
  priority: "foreground" | "background",
  onQueueTimeout?: () => ProviderQuotaResult,
): BackgroundRefreshHandle {
  let resolvePromise!: (value: ProviderQuotaResult) => void;
  let rejectPromise!: (reason: unknown) => void;
  const promise = new Promise<ProviderQuotaResult>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  let queueTimeoutId: NodeJS.Timeout | null = null;
  const clearQueueTimer = () => {
    if (queueTimeoutId) {
      clearTimeout(queueTimeoutId);
      queueTimeoutId = null;
    }
  };
  const item: QueuedQuotaProbe = {
    priority,
    started: false,
    cancelled: false,
    run: () => {
      clearQueueTimer();
      activeQuotaProbes += 1;
      void run().then(resolvePromise, rejectPromise).finally(() => {
        activeQuotaProbes -= 1;
        drainQuotaProbeQueue();
      });
    },
  };
  if (activeQuotaProbes < MAX_CONCURRENT_QUOTA_PROBES) {
    item.started = true;
    item.run();
  } else if (priority === "foreground") {
    const firstBgIndex = quotaProbeQueue.findIndex((queued) => queued.priority === "background" && !queued.cancelled);
    quotaProbeQueue.splice(firstBgIndex === -1 ? quotaProbeQueue.length : firstBgIndex, 0, item);
    if (onQueueTimeout) {
      queueTimeoutId = setTimeout(() => {
        queueTimeoutId = null;
        if (item.started || item.cancelled) return;
        item.cancelled = true;
        resolvePromise(onQueueTimeout());
      }, QUOTA_PROVIDER_TIMEOUT_MS);
    }
  } else {
    quotaProbeQueue.push(item);
  }
  return {
    promise,
    cancelIfQueued: () => {
      if (item.started || item.cancelled) return false;
      clearQueueTimer();
      item.cancelled = true;
      return true;
    },
    hasStarted: () => item.started,
  };
}

function setAccountCacheEntry(cacheKey: string, entry: AccountQuotaCacheEntry) {
  if (!accountRequests.has(cacheKey) && accountRequests.size >= MAX_ACCOUNT_CACHE_ENTRIES) {
    const oldestKey = accountRequests.keys().next().value!;
    const oldest = accountRequests.get(oldestKey);
    oldest?.revalidating?.cancelIfQueued();
    accountRequests.delete(oldestKey);
  }
  accountRequests.set(cacheKey, entry);
}

/** Managed connections use their own credentials regardless of where agents run.
 * Never silently substitute the control-plane host's login for a remote account. */
export async function fetchCompanyQuotaWindows(db: Db, companyId: string, userId: string): Promise<ProviderQuotaResult[]> {
  const service = aiConnectionService(db);
  const accounts = await service.quotaAccounts(companyId, userId);
  if (!accounts.length) {
    return ["anthropic", "openai"].map(provider => ({ provider, ok: false,
      accountKey: `unconnected:${companyId}:${provider}`, source: "managed-connection",
      errorFamily: "credentials_unavailable", error: "Connect a subscription account in AI connections to view its quota.", windows: [] }));
  }
  // Resolve revision metadata before consulting the cache, so rotation and
  // revocation cannot serve windows associated with an old credential.
  const secretIds = accounts.flatMap(row => row.grant.credentialSecretRefs.map(ref => ref.secretId));
  const readRevisions = async (ids: string[]) => ids.length ? await db.select({ id: companySecrets.id, latestVersion: companySecrets.latestVersion, status: companySecrets.status, versionStatus: companySecretVersions.status, revokedAt: companySecretVersions.revokedAt, definitionId: companySecrets.userSecretDefinitionId, definitionStatus: userSecretDefinitions.status, definitionDeletedAt: userSecretDefinitions.deletedAt })
    .from(companySecrets).leftJoin(companySecretVersions, and(eq(companySecretVersions.secretId, companySecrets.id), eq(companySecretVersions.version, companySecrets.latestVersion))).leftJoin(userSecretDefinitions, and(eq(userSecretDefinitions.id, companySecrets.userSecretDefinitionId), eq(userSecretDefinitions.companyId, companyId))).where(and(eq(companySecrets.companyId, companyId), inArray(companySecrets.id, ids))) : [];
  const revisions = await readRevisions(secretIds);
  const identity = (row: (typeof accounts)[number], metadata: typeof revisions) => ({
    provider: row.summary.provider,
    accountKey: createHash("sha256").update(JSON.stringify([companyId, row.connection.id, row.grant.id,
      row.connection.updatedAt, row.grant.updatedAt,
      row.grant.credentialSecretRefs.map(ref => [ref.secretId, metadata.find(r => r.id === ref.secretId)]),
    ])).digest("hex"),
    accountLabel: row.summary.name, source: "managed-connection",
  });
  async function readAccount(row: (typeof accounts)[number]): Promise<ProviderQuotaResult> {
    let base = identity(row, revisions);
    const { accountKey } = base;
    const definitionUnavailable = row.grant.credentialSecretRefs.some(ref => {
      const revision = revisions.find(value => value.id === ref.secretId);
      return revision && (revision.status !== "active" || revision.versionStatus === "disabled" || revision.revokedAt != null
        || (revision.definitionId && (revision.definitionStatus !== "active" || revision.definitionDeletedAt !== null)));
    });
    if (row.summary.status !== "connected" || definitionUnavailable) {
      return { ...base, ok: false, errorFamily: "credentials_unavailable", error: publicError, windows: [] };
    }
    const key = `${userId}:${accountKey}`;
    const startAccountProbe = (
      targetEntry: AccountQuotaCacheEntry,
      isBackgroundRefresh = false,
    ): Promise<ProviderQuotaResult> => {
      let probeBase = base;
      const controller = new AbortController();
      // The HTTP deadline can expire while an OAuth exchange still needs to
      // save its consumed token. Track the actual work, not its timeout wrapper.
      const result = trackIdleWork((async (): Promise<ProviderQuotaResult> => {
        let credentialResolved = false;
        try {
          const value = await service.credential(row);
          controller.signal.throwIfAborted();
          credentialResolved = true;
          let windows;
          if (probeBase.provider === "openai") {
            let auth;
            try { auth = JSON.parse(value); } catch { throw new Error("credentials_unavailable"); }
            const token = auth.tokens?.access_token ?? auth.accessToken;
            if (typeof token !== "string" || !token) {
              return { ...probeBase, ok: false, errorFamily: "credentials_unavailable", error: publicError, windows: [] };
            }
            const read = (auth: { tokens?: { access_token?: string; account_id?: string | null }; accessToken?: string; accountId?: string | null }) =>
              fetchCodexQuota(auth.tokens?.access_token ?? auth.accessToken!, auth.tokens?.account_id ?? auth.accountId ?? null, controller.signal);
            try { windows = await read(auth); }
            catch (error) {
              if (!(error instanceof Error) || !/\b401\b/.test(error.message)) throw error;
              auth = JSON.parse(await service.refreshQuotaCredential(row, value, controller.signal));
              // Rotation changes both the grant and secret revision. Return and
              // cache the observation under the identity the next poll will see.
              const refreshed = (await service.quotaAccounts(companyId, userId)).find(candidate =>
                candidate.connection.id === row.connection.id && candidate.grant.id === row.grant.id);
              if (!refreshed || refreshed.summary.status !== "connected") throw new Error("credentials_unavailable");
              probeBase = identity(refreshed, await readRevisions(refreshed.grant.credentialSecretRefs.map(ref => ref.secretId)));
              // A reconnect can race the completed refresh. Bind the value and
              // cache identity to one revision, rather than label old quota with
              // a newer account's key. A concurrent change defers this poll.
              const refreshedValue = await service.credential(refreshed);
              const verified = (await service.quotaAccounts(companyId, userId)).find(candidate =>
                candidate.connection.id === row.connection.id && candidate.grant.id === row.grant.id);
              if (!verified || verified.summary.status !== "connected") throw new Error("credentials_unavailable");
              const verifiedIdentity = identity(verified, await readRevisions(verified.grant.credentialSecretRefs.map(ref => ref.secretId)));
              if (verifiedIdentity.accountKey !== probeBase.accountKey) throw new Error("provider_unavailable");
              auth = JSON.parse(refreshedValue);
              controller.signal.throwIfAborted();
              windows = await read(auth);
            }
          } else {
            windows = await fetchClaudeQuota(value, controller.signal);
          }
          return { ...probeBase, ok: true, windows, capturedAt: new Date().toISOString() };
        } catch (error) {
          const message = error instanceof Error ? error.message : "Quota unavailable";
          const missing = message === "credentials_unavailable";
          const invalid = message === "authentication_required" || (credentialResolved && /\b401\b|refresh_token_(?:reused|expired|invalidated)/i.test(message));
          const errorFamily = missing ? "credentials_unavailable" : invalid ? "authentication_required"
            : credentialResolved && /\b403\b/.test(message) ? "permission_denied" : "provider_unavailable";
          logger.warn({ companyId, accountKey, provider: probeBase.provider, authenticationFailed: invalid }, "Connected account quota unavailable");
          return { ...probeBase, ok: false, windows: [], error: publicError,
            errorFamily };
        }
      })());
      return withQuotaTimeout(probeBase.provider, result, () => controller.abort()).then(quota => {
        const observation = { ...probeBase, ...quota, ...(quota.ok ? {} : { error: publicError }) };
        const completedAt = Date.now();
        if (observation.ok && observation.accountKey !== accountKey) {
          if (accountRequests.get(key) === targetEntry) accountRequests.delete(key);
          setAccountCacheEntry(`${userId}:${observation.accountKey}`, {
            result: Promise.resolve(observation),
            settled: observation,
            freshUntil: completedAt + QUOTA_SUCCESS_FRESH_TTL_MS,
            staleUntil: completedAt + QUOTA_SUCCESS_STALE_TTL_MS,
            nextRevalidateAfter: 0,
            revalidating: null,
          });
        } else if (accountRequests.get(key) === targetEntry) {
          const credentialRejected =
            !observation.ok &&
            typeof observation.errorFamily === "string" &&
            CREDENTIAL_REJECTED_ERROR_FAMILIES.has(observation.errorFamily);
          if (isBackgroundRefresh && !observation.ok && !credentialRejected && targetEntry.settled?.ok) {
            // Preserve the last good snapshot and its remaining stale window on
            // a transient background SWR failure, while backing off retries by
            // the 30s error TTL. Credential rejections overwrite the cache below
            // so the client clears stale windows immediately.
            targetEntry.revalidating = null;
            targetEntry.nextRevalidateAfter = completedAt + QUOTA_ERROR_TTL_MS;
          } else {
            targetEntry.settled = observation;
            targetEntry.result = Promise.resolve(observation);
            targetEntry.revalidating = null;
            targetEntry.nextRevalidateAfter = 0;
            targetEntry.freshUntil = completedAt + (observation.ok ? QUOTA_SUCCESS_FRESH_TTL_MS : QUOTA_ERROR_TTL_MS);
            targetEntry.staleUntil = completedAt + (observation.ok ? QUOTA_SUCCESS_STALE_TTL_MS : QUOTA_ERROR_TTL_MS);
          }
        }
        return observation;
      });
    };

    const now = Date.now();
    const existing = accountRequests.get(key);
    if (existing && now < existing.freshUntil) {
      return existing.result;
    }
    if (existing && existing.settled?.ok && now < existing.staleUntil) {
      if (!existing.revalidating && now >= existing.nextRevalidateAfter) {
        const handle = enqueueQuotaProbe(() => startAccountProbe(existing, true), "background");
        existing.revalidating = handle;
        void handle.promise.catch(() => {});
      }
      return existing.result;
    }
    if (existing?.revalidating) {
      if (existing.revalidating.hasStarted()) {
        return existing.revalidating.promise;
      }
      // If the background refresh is still queued when staleUntil expires,
      // cancel it so this foreground caller starts immediately with its own
      // bounded timeout instead of waiting behind queued background work.
      existing.revalidating.cancelIfQueued();
      existing.revalidating = null;
    }

    // Keep in-flight foreground probes coalesced until they settle (the 30s/180s/300s
    // cache TTL starts when the probe completes, not while waiting in the queue).
    const entry: AccountQuotaCacheEntry = {
      result: null!,
      settled: null,
      freshUntil: Number.POSITIVE_INFINITY,
      staleUntil: Number.POSITIVE_INFINITY,
      nextRevalidateAfter: 0,
      revalidating: null,
    };
    entry.result = enqueueQuotaProbe(
      () => startAccountProbe(entry, false),
      "foreground",
      () => {
        const timeoutObservation: ProviderQuotaResult = {
          ...base,
          ok: false,
          windows: [],
          error: publicError,
          errorFamily: "provider_unavailable",
        };
        const completedAt = Date.now();
        if (accountRequests.get(key) === entry) {
          entry.settled = timeoutObservation;
          entry.result = Promise.resolve(timeoutObservation);
          entry.revalidating = null;
          entry.nextRevalidateAfter = 0;
          entry.freshUntil = completedAt + QUOTA_ERROR_TTL_MS;
          entry.staleUntil = completedAt + QUOTA_ERROR_TTL_MS;
        }
        return timeoutObservation;
      },
    ).promise;
    setAccountCacheEntry(key, entry);
    return entry.result;
  }
  const results: ProviderQuotaResult[] = new Array(accounts.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_QUOTA_PROBES, accounts.length) }, async () => {
    while (next < accounts.length) {
      const index = next++;
      results[index] = await readAccount(accounts[index]);
    }
  }));
  return results;
}

const QUOTA_PROVIDER_TIMEOUT_MS = 20_000;

/**
 * How long a successful quota result is reused. The Costs page route and the
 * pacing controller both read quota through fetchAllQuotaWindows(), so each
 * provider gets about one request per minute at most, however many callers
 * there are. Provider usage endpoints rate limit fast polling
 * (https://github.com/paperclipai/paperclip/issues/14096).
 */
export const QUOTA_WINDOWS_CACHE_TTL_MS = 60_000;

/**
 * How long a failed quota result is reused. A failure is often transient (a
 * timeout or a 429), so it is kept only long enough to absorb a burst of
 * callers. A full TTL would pin the failure and keep fresh data from pacing
 * for a minute after the provider recovers.
 */
export const QUOTA_WINDOWS_ERROR_CACHE_TTL_MS = 10_000;

interface CachedQuotaResult {
  result: ProviderQuotaResult;
  fetchedAtMs: number;
}

// Keyed by adapter type. Module scope, so every route and the pacing
// controller in this process share one cache and one in-flight request.
const cachedResults = new Map<string, CachedQuotaResult>();
const inFlightFetches = new Map<string, Promise<CachedQuotaResult>>();

/** Provider slug that quota results use for an adapter type. */
export function providerSlugForAdapterType(type: string): string {
  switch (type) {
    case "claude_local":
      return "anthropic";
    case "codex_local":
      return "openai";
    default:
      return type;
  }
}

/**
 * Returns the quota windows of each registered adapter that implements
 * getQuotaWindows(); other adapters are skipped. This is the only path to
 * live provider quota data. Concurrent callers share one in-flight request
 * per adapter, and a result fetched less than QUOTA_WINDOWS_CACHE_TTL_MS ago
 * (QUOTA_WINDOWS_ERROR_CACHE_TTL_MS for a failure) is served from the cache.
 * Each result carries `fetchedAt`, the time its provider answered.
 * A failing or slow adapter yields an error result rather than blocking the
 * other providers.
 */
export async function fetchAllQuotaWindows(): Promise<ProviderQuotaResult[]> {
  const adapters = listServerAdapters().filter((adapter) => adapter.getQuotaWindows != null);
  const entries = await Promise.all(adapters.map((adapter) => sharedAdapterQuota(adapter)));
  return entries.map((entry) => entry.result);
}

/** Clears the shared quota cache. Tests only. */
export function resetQuotaWindowsCacheForTests(): void {
  cachedResults.clear();
  inFlightFetches.clear();
}

function isFresh(entry: CachedQuotaResult, nowMs: number): boolean {
  const ttlMs = entry.result.ok ? QUOTA_WINDOWS_CACHE_TTL_MS : QUOTA_WINDOWS_ERROR_CACHE_TTL_MS;
  return nowMs - entry.fetchedAtMs < ttlMs;
}

function sharedAdapterQuota(adapter: ServerAdapterModule): Promise<CachedQuotaResult> {
  const cached = cachedResults.get(adapter.type);
  if (cached && isFresh(cached, Date.now())) return Promise.resolve(cached);
  const pending = inFlightFetches.get(adapter.type);
  if (pending) return pending;

  const request = fetchAdapterQuota(adapter)
    .then((result): CachedQuotaResult => {
      const fetchedAtMs = Date.now();
      const entry = { result: { ...result, fetchedAt: new Date(fetchedAtMs).toISOString() }, fetchedAtMs };
      cachedResults.set(adapter.type, entry);
      return entry;
    })
    .finally(() => {
      inFlightFetches.delete(adapter.type);
    });
  inFlightFetches.set(adapter.type, request);
  return request;
}

/**
 * One adapter's quota result. Never rejects: a failure becomes an error result
 * with a public message; the redacted provider diagnostic goes only to the log.
 */
async function fetchAdapterQuota(adapter: ServerAdapterModule): Promise<ProviderQuotaResult> {
  let quota: ProviderQuotaResult;
  try {
    quota = await withQuotaTimeout(adapter.type, Promise.resolve().then(() => adapter.getQuotaWindows!()));
  } catch (err) {
    quota = {
      provider: providerSlugForAdapterType(adapter.type),
      ok: false,
      error: String(err),
      windows: [],
    };
  }
  if (quota.ok) return { ...quota, error: undefined };
  logger.warn({
    adapterType: adapter.type,
    errorFamily: quota.errorFamily,
    diagnostic: redactDiagnosticText(quota.error ?? "Quota probe failed").slice(0, 2_000),
  }, "Provider subscription quota unavailable");
  return { ...quota, error: publicError };
}

async function withQuotaTimeout(
  adapterType: string,
  task: Promise<ProviderQuotaResult>,
  onTimeout?: () => void,
): Promise<ProviderQuotaResult> {
  let timeoutId: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      task,
      new Promise<ProviderQuotaResult>((resolve) => {
        timeoutId = setTimeout(() => {
          onTimeout?.();
          resolve({
            provider: providerSlugForAdapterType(adapterType),
            ok: false,
            error: `quota polling timed out after ${Math.round(QUOTA_PROVIDER_TIMEOUT_MS / 1000)}s`,
            windows: [],
          });
        }, QUOTA_PROVIDER_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}
