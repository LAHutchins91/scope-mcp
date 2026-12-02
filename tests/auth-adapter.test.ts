import type { Request } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { authenticateWithSupabase } from "../src/app.js";

const authBase = "https://auth-adapter-fixture.invalid";
const anonKey = "synthetic-public-key-not-a-credential";
const token = "synthetic-access-token-not-a-credential";
const user = { id: "fixture-user", email: "owner@example.invalid", private: "must-not-return" };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function request(authorization?: string) {
  const header = vi.fn((name: string) => name === "authorization" ? authorization : undefined);
  return { req: { header } as unknown as Request, header };
}

function fixture() {
  const signal = new AbortController().signal;
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(signal);
  // All fetches terminate in this fake; no defaultDeps, environment or network fallback.
  const fetchStub = vi.fn<typeof fetch>(async () => Response.json(user));
  vi.stubGlobal("fetch", fetchStub);
  function expectOneRequest() {
    expect(fetchStub).toHaveBeenCalledExactlyOnceWith(`${authBase}/auth/v1/user`, {
      method: "GET", headers: { apikey: anonKey, Authorization: `Bearer ${token}` }, signal
    });
    expect(timeout).toHaveBeenCalledExactlyOnceWith(20_000);
  }
  async function validControl() {
    const { req, header } = request(`Bearer ${token}`);
    expect(await authenticateWithSupabase(req, authBase, anonKey)).toEqual({
      user: { id: user.id, email: user.email }, token
    });
    expect(header).toHaveBeenCalledExactlyOnceWith("authorization");
    expectOneRequest();
    fetchStub.mockClear();
    timeout.mockClear();
  }
  return { fetchStub, timeout, expectOneRequest, validControl };
}

describe("real authentication adapter with isolated Auth responses", () => {
  it("trims the bearer token and returns only the verified id and email", async () => {
    const test = fixture();
    const { req, header } = request(`Bearer   ${token}  `);
    expect(await authenticateWithSupabase(req, authBase, anonKey)).toEqual({
      user: { id: user.id, email: user.email }, token
    });
    expect(header).toHaveBeenCalledExactlyOnceWith("authorization");
    test.expectOneRequest();
  });

  it("preserves a verified user without an email", async () => {
    const test = fixture();
    test.fetchStub.mockResolvedValueOnce(Response.json({ id: user.id, private: "must-not-return" }));
    expect(await authenticateWithSupabase(request(`Bearer ${token}`).req, authBase, anonKey)).toEqual({
      user: { id: user.id, email: undefined }, token
    });
    test.expectOneRequest();
  });

  it.each([
    { label: "absent authorization", authorization: undefined },
    { label: "Basic scheme", authorization: "Basic synthetic" },
    { label: "missing bearer space", authorization: "Bearer" },
    { label: "empty bearer", authorization: "Bearer " },
    { label: "whitespace-only bearer", authorization: "Bearer   " },
    { label: "missing Auth URL", authorization: `Bearer ${token}`, url: "" },
    { label: "missing anon key", authorization: `Bearer ${token}`, key: "" }
  ])("rejects $label before outbound work", async ({ authorization, url = authBase, key = anonKey }) => {
    const test = fixture();
    await test.validControl();
    await expect(authenticateWithSupabase(request(authorization).req, url, key)).rejects.toThrow("Authentication required");
    expect(test.fetchStub).not.toHaveBeenCalled();
    expect(test.timeout).not.toHaveBeenCalled();
  });

  it.each([401, 500])("rejects fake Auth HTTP %s even with valid-looking user JSON", async (status) => {
    const test = fixture();
    await test.validControl();
    test.fetchStub.mockResolvedValueOnce(Response.json(user, { status }));
    await expect(authenticateWithSupabase(request(`Bearer ${token}`).req, authBase, anonKey)).rejects.toThrow("Invalid authentication token");
    test.expectOneRequest();
  });

  it.each([
    { label: "fetch rejection", error: new Error("synthetic transport failure") },
    { label: "abort", error: new DOMException("synthetic abort", "AbortError") },
    { label: "timeout", error: new DOMException("synthetic timeout", "TimeoutError") }
  ])("does not authenticate after a fake $label", async ({ error }) => {
    const test = fixture();
    await test.validControl();
    test.fetchStub.mockRejectedValueOnce(error);
    await expect(authenticateWithSupabase(request(`Bearer ${token}`).req, authBase, anonKey)).rejects.toBe(error);
    test.expectOneRequest();
  });

  it("rejects malformed Auth JSON", async () => {
    const test = fixture();
    await test.validControl();
    test.fetchStub.mockResolvedValueOnce(new Response("not-json", { status: 200 }));
    await expect(authenticateWithSupabase(request(`Bearer ${token}`).req, authBase, anonKey)).rejects.toBeInstanceOf(SyntaxError);
    test.expectOneRequest();
  });

  it.each([
    { label: "null user", body: null },
    { label: "missing user id", body: { email: user.email } },
    { label: "empty user id", body: { id: "", email: user.email } }
  ])("rejects $label", async ({ body }) => {
    const test = fixture();
    await test.validControl();
    test.fetchStub.mockResolvedValueOnce(Response.json(body));
    await expect(authenticateWithSupabase(request(`Bearer ${token}`).req, authBase, anonKey)).rejects.toThrow("Invalid authentication token");
    test.expectOneRequest();
  });
});
