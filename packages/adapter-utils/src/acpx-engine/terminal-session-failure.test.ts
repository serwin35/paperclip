import { describe, expect, it } from "vitest";
import {
  classifyToolDefinitionFailure,
  declaredSecretEnvKeys,
  formatTerminalSessionFailure,
  sanitizeTerminalSessionFailure,
} from "./terminal-session-failure.js";

describe("terminal session failure diagnostics", () => {
  it.each([
    "API Error: 400 tools.17.custom.name: String should have at most 128 characters",
    "tools[0].input_schema: invalid schema",
    "Invalid schema for function 'read-file': unsupported type",
    "INVALID_ARGUMENT (code 400): GenerateContentRequest.tools[0].function_declarations[16].parameters.properties[blocks].items: missing field.",
    "GenerateContentRequest.tools[0].function_declarations[16].parameters.properties[ops].items: missing field.",
  ])("rejects unchanged tool definitions: %s", (details) => {
    const failure = { category: "service", details };
    expect(classifyToolDefinitionFailure(failure)).toEqual({
      errorCode: "provider_tool_definition_invalid", errorFamily: "configuration",
    });
    // Classification precedes arbitrary short-secret redaction.
    expect(sanitizeTerminalSessionFailure(failure, { SECRET: "128" }).details).not.toContain("128");
  });
  it.each([
    "HTTP 503 service unavailable",
    "tool call arguments are invalid: name must be a string",
    "prompt is too long",
    "tools.0.arguments.name: String should have at most 128 characters",
  ])("keeps unrelated errors on their existing recovery path: %s", (details) => {
    expect(classifyToolDefinitionFailure({ category: "service", details })).toBeNull();
  });
  it("keeps the provider category, message, request id and stack", () => {
    const failure = {
      category: "service",
      title: "HTTP 529: overloaded_error",
      details: 'request_id=req_diagnostic_123\n{"error":{"message":"Service unavailable"}}\n    at prompt (agent.js:42:7)',
    };
    const diagnostic = sanitizeTerminalSessionFailure(failure, {});
    expect(diagnostic).toEqual(failure);
    expect(formatTerminalSessionFailure("ACP turn failed.", diagnostic)).toBe(
      `ACP turn failed.\n${failure.title}\n${failure.details}`,
    );
  });

  it("redacts known credentials and common secret forms without dropping useful context", () => {
    const secret = 'opaque / credential "value"';
    const runKey = "run-credential-canary";
    const diagnostic = sanitizeTerminalSessionFailure({
      category: "access",
      title: `Request rejected: ${secret}`,
      details: [
        `request_id=req_123 ${runKey}`,
        JSON.stringify({ message: secret }),
        `https://example.test/?value=${encodeURIComponent(secret)}`,
        'Authorization: Bearer bearer-canary',
        '{"api_key":"json-canary"}',
        'sk-ant-example-provider-key-canary',
        'TOKEN=assignment-canary',
      ].join("\n"),
    }, { PROVIDER_SECRET: secret }, runKey);
    const serialized = JSON.stringify(diagnostic);
    for (const value of ["opaque", runKey, "bearer-canary", "json-canary", "sk-ant-example", "assignment-canary"]) {
      expect(serialized).not.toContain(value);
    }
    expect(diagnostic.details).toContain("request_id=req_123");
    expect(diagnostic.title).toBe("Request rejected: ***REDACTED***");
  });

  it("redacts before truncation and reports every omitted field", () => {
    const credential = "opaque-credential-crossing-the-limit";
    const diagnostic = sanitizeTerminalSessionFailure({
      category: "service",
      title: "t".repeat(5000),
      details: `${"d".repeat(24568)}${credential}${"x".repeat(1000)}`,
    }, { API_KEY: credential });
    expect(diagnostic.truncatedFields).toEqual(["title", "details"]);
    expect(diagnostic.title).toContain("[truncated: 904 characters omitted]");
    expect(diagnostic.details).not.toContain("opaque");
    expect(diagnostic.details).toContain("[truncated:");
    expect(diagnostic.details!.length).toBeLessThan(24700);
  });

  it("redacts configured values with arbitrary names and connection URL passwords", () => {
    const databaseUrl = "postgres://user:database%20canary@db.test/database";
    const opaque = "arbitrarily-named-secret";
    const diagnostic = sanitizeTerminalSessionFailure({
      category: "service",
      details: `request_id=req_123 ${databaseUrl}\npassword echoed: database canary\n${opaque}`,
    }, { DATABASE_URL: databaseUrl, PROVIDER_SETTING: opaque }, undefined, {
      DATABASE_URL: databaseUrl, PROVIDER_SETTING: opaque,
    });
    expect(diagnostic.details).toBe(
      "request_id=req_123 ***REDACTED***\npassword echoed: ***REDACTED***\n***REDACTED***",
    );
  });

  it("keeps opaque inherited values private while preserving public process settings", () => {
    const diagnostic = sanitizeTerminalSessionFailure({
      category: "service",
      details: "request_id=req_123 inherited-canary A /workspace",
    }, { UNEXPECTED_VARIABLE: "inherited-canary", ANOTHER_VARIABLE: "A", HOME: "/workspace" });
    expect(diagnostic.details).toBe("request_id=req_123 ***REDACTED*** ***REDACTED*** /workspace");
  });

  it("masks an inherited Bedrock token without a credential label", () => {
    const token = "opaque-bedrock-credential";
    const diagnostic = sanitizeTerminalSessionFailure({ category: "access", details: `upstream rejected ${token}` }, { AWS_BEARER_TOKEN_BEDROCK: token });
    expect(diagnostic.details).toBe("upstream rejected ***REDACTED***");
  });

  it("preserves ordinary key selectors and short launch flags", () => {
    const details = "column created_at does not exist; model gpt-6.1-sol; safely retry";
    expect(sanitizeTerminalSessionFailure({ category: "service", details }, {
      SORT_KEY: "created_at", FEATURE_FLAG: "1", WORKER_COUNT: "2", MODE: "safe",
    }).details).toBe(details);
  });

  it("preserves known boolean settings, HTTP codes and request IDs", () => {
    const details = "HTTP 401 request_id=req_123 req-1 /1/path retries=1";
    const diagnostic = sanitizeTerminalSessionFailure({ category: "access", details }, {
      OPENCODE_ALLOW_ALL_MODELS: "1",
    }, undefined, { OPENCODE_ALLOW_ALL_MODELS: "1" });
    expect(diagnostic.details).toBe(details);
  });

  it.each(["1", "true", "On"])("keeps the limit reset time readable with an undeclared flag set to %s", (flag) => {
    const details = "You've hit your 5-hour limit · resets 1pm (Europe/Warsaw); on 2026-12-11 retry yes";
    const env = { CLAUDE_CODE_SKIP_PLUGIN_MCP_SERVERS: flag };
    expect(sanitizeTerminalSessionFailure({ category: "limit", details }, env, undefined, env).details).toBe(details);
  });

  it("keeps declared secret_ref values private as substrings, flag values included", () => {
    const env = { CUSTOM_BINDING: "1", OTHER_BINDING: "abc", CLAUDE_CODE_SKIP_PLUGIN_MCP_SERVERS: "1" };
    const declared = ["CUSTOM_BINDING", "OTHER_BINDING"];
    const details = "resets 1pm; xabcx";
    expect(sanitizeTerminalSessionFailure({ category: "limit", details }, env, undefined, env, declared).details)
      .toBe("resets ***REDACTED***pm; x***REDACTED***x");
    // The configured-env path alone also honours the declaration.
    expect(sanitizeTerminalSessionFailure({ category: "limit", details }, {}, undefined, env, declared).details)
      .toBe("resets ***REDACTED***pm; x***REDACTED***x");
  });

  it.each([["GITHUB_TOKEN", "1"], ["PROVIDER_API_KEY", "1"], ["DB_PASSWORD", "true"], ["AWS_ACCESS_KEY_ID", "1"]])(
    "keeps a flag value under the credential name %s private without a declaration", (key, value) => {
      const env = { [key]: value };
      const details = `resets 1pm; value true`;
      const expected = details.replaceAll(value, "***REDACTED***");
      expect(sanitizeTerminalSessionFailure({ category: "limit", details }, env, undefined, env).details).toBe(expected);
      expect(sanitizeTerminalSessionFailure({ category: "limit", details }, {}, undefined, env).details).toBe(expected);
    },
  );

  it("keeps non-flag values under ordinary names private", () => {
    const env = { RETRIES: "3", CUSTOM_SETTING: "A" };
    expect(sanitizeTerminalSessionFailure({ category: "limit", details: "attempt 3 of A" }, env, undefined, env).details)
      .toBe("attempt ***REDACTED*** of ***REDACTED***");
  });

  it("reads declared env keys from the secret manifest", () => {
    expect(declaredSecretEnvKeys({ manifest: [
      { configPath: "env.API_TOKEN", envKey: "API_TOKEN" },
      { configPath: "headers.x", envKey: null },
      { envKey: "" }, "garbage", null, { envKey: 42 },
      { configPath: "env.CUSTOM_BINDING", envKey: "CUSTOM_BINDING" },
    ] })).toEqual(["API_TOKEN", "CUSTOM_BINDING"]);
    for (const malformed of [undefined, null, "x", {}, { manifest: "x" }]) {
      expect(declaredSecretEnvKeys(malformed)).toEqual([]);
    }
  });

  it("redacts short credentials even inside words, paths and punctuated strings", () => {
    const diagnostic = sanitizeTerminalSessionFailure({
      category: "access", details: "upstream abc-def /abc/path xabcx abc.value abc_other",
    }, { CUSTOM_SETTING: "abc" }, undefined, { CUSTOM_SETTING: "abc" });
    expect(diagnostic.details).not.toContain("abc");
    expect(diagnostic.details).toBe(
      "upstream ***REDACTED***-def /***REDACTED***/path x***REDACTED***x ***REDACTED***.value ***REDACTED***_other",
    );
  });

  it("fits the persisted transcript chunk limit even with escaped provider text", () => {
    const diagnostic = sanitizeTerminalSessionFailure({
      category: "service",
      title: '"'.repeat(5000),
      details: "\\".repeat(40000),
    }, {});
    const log = JSON.stringify({
      type: "acpx.error", summary: "failed", stopReason: "adapter_failed",
      message: formatTerminalSessionFailure("ACP agent reported a terminal service failure.", diagnostic),
    });
    expect(log.length).toBeLessThan(64 * 1024);
    expect(JSON.parse(log).message).toContain("[truncated:");
  });

  it("handles empty, malformed and control-character fields", () => {
    expect(sanitizeTerminalSessionFailure({
      category: "untrusted-category",
      title: " \n",
      details: 42 as unknown as string,
    }, {})).toEqual({ category: "unknown" });
    expect(sanitizeTerminalSessionFailure({
      category: "service",
      title: "\x1b[31mFailure\x1b[0m\0",
      details: "line 1\n\tline 2",
    }, {})).toEqual({ category: "service", title: "Failure", details: "line 1\n\tline 2" });
    expect(formatTerminalSessionFailure("original error", null)).toBe("original error");
  });

  it("keeps truncated Unicode valid for JSONB storage", () => {
    const diagnostic = sanitizeTerminalSessionFailure({
      category: "service",
      title: `${"x".repeat(4095)}🚨failure`,
      details: "malformed \ud800 detail",
    }, {});
    expect(diagnostic.title).not.toMatch(/[\ud800-\udfff]/u);
    expect(diagnostic.details).not.toMatch(/[\ud800-\udfff]/u);
    expect(diagnostic.truncatedFields).toEqual(["title"]);
  });
});
