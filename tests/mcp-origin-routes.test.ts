import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, type ScopeDeps } from "../src/app.js";
import { MCP_BROWSER_ORIGINS } from "../src/mcp-clients.js";

const servers: Server[] = [];
const appOrigin = "https://scope-origin-fixture.invalid";
const challenge = `Bearer resource_metadata="${appOrigin}/.well-known/oauth-protected-resource/mcp"`;
const methods = ["OPTIONS", "GET", "POST"] as const;
type Method = typeof methods[number];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => error ? reject(error) : resolve());
  })));
  vi.restoreAllMocks();
});

async function fixture(baseUrl = appOrigin) {
  const authenticate = vi.fn(async () => { throw new Error("Synthetic sign-in refusal"); });
  const validateClaims = vi.fn(() => { throw new Error("Unexpected claims validation"); });
  const getProfile = vi.fn(async () => { throw new Error("Unexpected profile lookup"); });
  const fetchImpl = vi.fn<typeof fetch>(async () => { throw new Error("External provider access is forbidden in this fixture"); });
  const deps: ScopeDeps = {
    appBaseUrl: baseUrl, supabaseUrl: "", supabaseAnonKey: "",
    stripeSecretKey: "", stripeWebhookSecret: "", stripePriceMonthly: "", stripePriceYearly: "",
    store: { getProfile } as unknown as ScopeDeps["store"],
    authenticate, validateClaims, fetchImpl
  };
  const server = createServer(createApp(deps));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  async function request(method: Method, origin?: string, privateCall = false) {
    return fetch(url, {
      method,
      headers: {
        accept: "application/json, text/event-stream",
        ...(origin === undefined ? {} : { origin }),
        ...(method === "POST" ? { "content-type": "application/json" } : {}),
        ...(method === "OPTIONS" ? { "access-control-request-method": "POST", "access-control-request-headers": "Authorization, Content-Type" } : {})
      },
      ...(method === "POST" ? { body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: privateCall ? "tools/call" : "tools/list",
        ...(privateCall ? { params: { name: "list_engagements", arguments: {} } } : {})
      }) } : {})
    });
  }
  function expectNoProtectedCalls() {
    expect(authenticate).not.toHaveBeenCalled();
    expect(validateClaims).not.toHaveBeenCalled();
    expect(getProfile).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  }
  return { request, authenticate, validateClaims, getProfile, fetchImpl, expectNoProtectedCalls };
}

function expectCors(response: Response, origin?: string) {
  expect(response.headers.get("access-control-allow-origin")).toBe(origin ?? null);
  const vary = (response.headers.get("vary") ?? "").toLowerCase().split(/,\s*/);
  if (origin === undefined) {
    expect(vary).not.toContain("origin");
    expect(response.headers.get("access-control-max-age")).toBeNull();
    return;
  }
  expect(vary).toContain("origin");
  expect(response.headers.get("access-control-allow-headers")).toBe("Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID");
  expect(response.headers.get("access-control-allow-methods")).toBe("POST, GET, DELETE, OPTIONS");
  expect(response.headers.get("access-control-expose-headers")).toBe("WWW-Authenticate, Mcp-Session-Id");
  expect(response.headers.get("access-control-max-age")).toBe("600");
}

async function publicControl(test: Awaited<ReturnType<typeof fixture>>, method: Method, origin?: string, checkResponseDetails = true) {
  const response = await test.request(method, origin);
  expectCors(response, origin);
  if (!checkResponseDetails) {
    // The injected slash fixture covers acceptance, not challenge canonicalization.
    expect(response.status, method).toBe(method === "OPTIONS" ? 204 : method === "GET" ? 401 : 200);
    await response.arrayBuffer();
    test.expectNoProtectedCalls();
    return;
  }
  if (method === "OPTIONS") {
    expect(response.status, method).toBe(204);
    expect(await response.text()).toBe("");
    expect(response.headers.get("www-authenticate")).toBeNull();
  } else if (method === "GET") {
    expect(response.status, method).toBe(401);
    expect(await response.json()).toEqual({ error: "Use Streamable HTTP POST with your Scope connection." });
    expect(response.headers.get("www-authenticate")).toBe(challenge);
  } else {
    expect(response.status, method).toBe(200);
    const body = await response.json() as { result: { tools: unknown[] } };
    expect(Array.isArray(body.result.tools)).toBe(true);
    expect(body.result.tools.length).toBeGreaterThan(0);
    expect(response.headers.get("www-authenticate")).toBeNull();
  }
  test.expectNoProtectedCalls();
}

describe("MCP browser origin and method boundary", () => {
  it("keeps the configured browser origins to the reviewed exact list", () => {
    expect(MCP_BROWSER_ORIGINS).toEqual([
      "https://chatgpt.com", "https://chat.openai.com", "https://claude.ai",
      "https://gemini.google.com", "https://grok.com", "https://cursor.com", "https://www.cursor.com"
    ]);
  });

  it.each([
    { label: "ChatGPT", origin: "https://chatgpt.com" },
    { label: "legacy ChatGPT", origin: "https://chat.openai.com" },
    { label: "Claude", origin: "https://claude.ai" },
    { label: "Gemini", origin: "https://gemini.google.com" },
    { label: "Grok", origin: "https://grok.com" },
    { label: "Cursor", origin: "https://cursor.com" },
    { label: "www Cursor", origin: "https://www.cursor.com" },
    { label: "self with plain configured base", origin: appOrigin },
    { label: "self with configured trailing slash", origin: appOrigin, baseUrl: `${appOrigin}/`, checkResponseDetails: false },
    { label: "absent Origin", origin: undefined }
  ])("handles OPTIONS/GET/public POST for $label", async ({ origin, baseUrl = appOrigin, checkResponseDetails = true }) => {
    const test = await fixture(baseUrl);
    for (const method of methods) await publicControl(test, method, origin, checkResponseDetails);
  });

  it.each([
    "https://chatgpt.com.attacker.invalid", "https://attacker-chatgpt.com",
    "http://chatgpt.com", "https://chatgpt.com:8443",
    "https://scope-origin-fixture.invalid.attacker.invalid", "null", "https://example.invalid"
  ])("refuses %s before protected calls for every method", async (origin) => {
    const test = await fixture();
    for (const method of methods) {
      await publicControl(test, method, "https://chatgpt.com");
      const denied = await test.request(method, origin);
      expect(denied.status, method).toBe(403);
      expect(await denied.json()).toEqual({ error: "Origin is not allowed." });
      expect(denied.headers.get("access-control-allow-origin")).toBeNull();
      expect(denied.headers.get("access-control-max-age")).toBeNull();
      expect(denied.headers.get("www-authenticate")).toBeNull();
      test.expectNoProtectedCalls();
    }
    const privateDenied = await test.request("POST", origin, true);
    expect(privateDenied.status).toBe(403);
    expect(await privateDenied.json()).toEqual({ error: "Origin is not allowed." });
    expect(privateDenied.headers.get("access-control-allow-origin")).toBeNull();
    expect(privateDenied.headers.get("access-control-max-age")).toBeNull();
    test.expectNoProtectedCalls();
  });

  it.each(["https://chatgpt.com", undefined])("still authenticates private POST for origin %s", async (origin) => {
    const test = await fixture();
    await publicControl(test, "POST", origin);
    const response = await test.request("POST", origin, true);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Sign in to Scope to use scope tools." });
    expect(response.headers.get("www-authenticate")).toBe(challenge);
    expectCors(response, origin);
    expect(test.authenticate).toHaveBeenCalledTimes(1);
    expect(test.validateClaims).not.toHaveBeenCalled();
    expect(test.getProfile).not.toHaveBeenCalled();
    expect(test.fetchImpl).not.toHaveBeenCalled();
  });
});
