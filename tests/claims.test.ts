import { describe, expect, it } from "vitest";
import { validateMcpClaims } from "../src/mcp-claims.js";

function token(payload: Record<string, unknown>): string {
  return `aaa.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.ccc`;
}

const issuer = "https://example.supabase.co/auth/v1";
const resource = "http://127.0.0.1:3000/mcp";
const now = 1_000;

// Synthetic payloads exercise claim binding only; signature verification happens upstream.
function validClaims(): Record<string, unknown> {
  return {
    sub: "user-1", iss: issuer, aud: resource, role: "authenticated", exp: 2_000,
    client_id: "client", session_id: "session", scope: "email offline_access"
  };
}

function validate(value: string) {
  return validateMcpClaims(value, "user-1", issuer, resource, now);
}

describe("MCP claims", () => {
  it("refuses decoded null claims with the existing controlled connection error", () => {
    const claims = validClaims();
    expect(validate(token(claims))).toEqual(claims);
    const nullPayload = `aaa.${Buffer.from("null").toString("base64url")}.ccc`;
    // P08 intentionally replaces the prior TypeError characterization.
    expect(() => validate(nullPayload)).toThrow("Invalid connection");
    expect(() => validate(nullPayload)).not.toThrow(TypeError);
  });

  it("accepts an authenticated token for this resource", () => {
    const claims = validClaims();
    expect(validate(token(claims))).toEqual(claims);
  });

  const refusals: Array<{ label: string; field: string; valid: unknown; invalid?: unknown; omit?: boolean }> = [
    { label: "another subject", field: "sub", valid: "user-1", invalid: "user-2" },
    { label: "another issuer", field: "iss", valid: issuer, invalid: "https://other.example/auth/v1" },
    { label: "another scalar audience", field: "aud", valid: resource, invalid: "https://other.example/mcp" },
    { label: "an audience array without this resource", field: "aud", valid: ["other", resource], invalid: ["other"] },
    { label: "a missing audience", field: "aud", valid: resource, omit: true },
    { label: "another role", field: "role", valid: "authenticated", invalid: "anon" },
    { label: "a missing expiry", field: "exp", valid: 2_000, omit: true },
    { label: "a string expiry", field: "exp", valid: 2_000, invalid: "2000" },
    { label: "an expired token", field: "exp", valid: now + 1, invalid: now - 1 },
    { label: "expiry exactly at the current time", field: "exp", valid: now + 1, invalid: now },
    { label: "a missing client ID", field: "client_id", valid: "client", omit: true },
    { label: "a nonstring client ID", field: "client_id", valid: "client", invalid: 42 },
    { label: "an empty client ID", field: "client_id", valid: "client", invalid: "" },
    { label: "a missing session ID", field: "session_id", valid: "session", omit: true },
    { label: "a nonstring session ID", field: "session_id", valid: "session", invalid: 42 },
    { label: "an empty session ID", field: "session_id", valid: "session", invalid: "" },
    { label: "a missing scope", field: "scope", valid: "email", omit: true },
    { label: "a nonstring scope", field: "scope", valid: "email", invalid: ["email"] },
    { label: "scope without email", field: "scope", valid: "email offline_access", invalid: "offline_access" },
    { label: "an email lookalike scope", field: "scope", valid: "email", invalid: "email_extra" }
  ];

  it.each(refusals)("rejects $label with a matching valid control", ({ field, valid, invalid, omit }) => {
    const control = { ...validClaims(), [field]: valid };
    expect(validate(token(control))).toEqual(control);
    const rejected = { ...control };
    if (omit) delete rejected[field];
    else rejected[field] = invalid;
    expect(() => validate(token(rejected))).toThrow("Reconnect Scope");
  });

  it.each([
    { label: "two segments", malformed: (valid: string) => valid.split(".").slice(0, 2).join(".") },
    { label: "four segments", malformed: (valid: string) => `${valid}.extra` },
    { label: "an empty payload", malformed: () => "aaa..ccc" },
    { label: "invalid payload JSON", malformed: () => `aaa.${Buffer.from("not-json").toString("base64url")}.ccc` }
  ])("rejects $label with a valid token control", ({ malformed }) => {
    const claims = validClaims();
    const valid = token(claims);
    expect(validate(valid)).toEqual(claims);
    expect(() => validate(malformed(valid))).toThrow("Invalid connection");
  });
});

describe("non-null decoded claims preserve their existing refusal", () => {
  it.each([
    { label: "empty object", payload: {} },
    { label: "false", payload: false },
    { label: "zero", payload: 0 },
    { label: "empty string", payload: "" },
    { label: "non-empty string", payload: "synthetic-claims" },
    { label: "empty array", payload: [] }
  ])("keeps the binding refusal for a $label payload", ({ payload }) => {
    const control = validClaims();
    expect(validate(token(control))).toEqual(control);
    const encoded = `aaa.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.ccc`;
    expect(() => validate(encoded)).toThrow("Reconnect Scope");
    expect(() => validate(encoded)).not.toThrow(TypeError);
  });
});
