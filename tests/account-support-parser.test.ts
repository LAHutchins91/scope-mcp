import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, type ScopeDeps } from "../src/app.js";

const servers: Server[] = [];
const unexpectedByFixture: string[][] = [];
let nextClient = 0;
const ownerId = "fixture-account-owner";
const ownerEmail = "owner@example.invalid";
const validSupport = { email: "reply@example.invalid", message: "0123456789" };
const saved = { id: "fixture-support-ticket", accepted: true };
const validationError = { error: "Enter a valid reply email and a message of 10\u20134000 characters." };
const rateError = { error: "Too many requests. Please try again in an hour." };
const parseError = { error: "Invalid or oversized request." };
const byteLimit = 128 * 1024;

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => error ? reject(error) : resolve());
  })));
  for (const unexpected of unexpectedByFixture.splice(0)) expect(unexpected).toEqual([]);
});

async function fixture(options: {
  status?: string;
  missingEmail?: boolean;
  authFailure?: boolean;
  profileFailure?: boolean;
  saveFailure?: boolean;
} = {}) {
  const unexpected: string[] = [];
  unexpectedByFixture.push(unexpected);
  function forbidden(operation: string): never {
    unexpected.push(operation);
    throw new Error(`Unexpected fixture operation: ${operation}`);
  }
  const authenticate = vi.fn(async () => {
    if (options.authFailure) throw new Error("private-auth-sentinel");
    return { user: { id: ownerId, email: options.missingEmail ? undefined : ownerEmail }, token: "synthetic-account-token" };
  });
  const getProfile = vi.fn(async (id: string) => {
    if (id !== ownerId) forbidden("wrong profile owner");
    if (options.profileFailure) throw new Error("private-profile-sentinel");
    return { subscriptionStatus: options.status ?? "active", private: "must-not-return" };
  });
  const addSupportRequest = vi.fn(async (_input: { email: string; message: string }) => {
    if (options.saveFailure) throw new Error("private-support-sentinel");
    return saved;
  });
  const validateClaims = vi.fn(() => forbidden("claims validation"));
  const fetchImpl = vi.fn<typeof fetch>(async () => forbidden("external provider fetch"));
  const store = new Proxy({ getProfile, addSupportRequest }, {
    get(target, property) {
      if (property === "getProfile") return target.getProfile;
      if (property === "addSupportRequest") return target.addSupportRequest;
      return forbidden(`store access ${String(property)}`);
    }
  });
  const deps: ScopeDeps = {
    appBaseUrl: "https://account-fixture.invalid", supabaseUrl: "", supabaseAnonKey: "",
    stripeSecretKey: "", stripeWebhookSecret: "", stripePriceMonthly: "", stripePriceYearly: "",
    store: store as unknown as ScopeDeps["store"], authenticate, validateClaims, fetchImpl
  };
  const server = createServer(createApp(deps));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // Unique synthetic IPs isolate the module-global limiter. X-Forwarded-For only
  // selects a fixture key here; these tests do not prove production proxy trust.
  const clientIp = `198.18.20.${++nextClient}`;
  function account() {
    return fetch(`${base}/api/account?userId=attacker&email=attacker@example.invalid`);
  }
  function rawSupport(body: string) {
    return fetch(`${base}/api/support`, {
      method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": clientIp }, body
    });
  }
  function support(body: unknown = validSupport) { return rawSupport(JSON.stringify(body)); }
  function expectNoAccountWork() {
    expect(authenticate).not.toHaveBeenCalled();
    expect(getProfile).not.toHaveBeenCalled();
    expect(validateClaims).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  }
  return { account, support, rawSupport, authenticate, getProfile, addSupportRequest, validateClaims, fetchImpl, expectNoAccountWork };
}

async function expectResponse(response: Response, status: number, body: unknown) {
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual(body);
}

function longEmail(length: 254 | 255) {
  const email = `${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(length === 254 ? 57 : 58)}.com`;
  expect(email.length).toBe(length);
  return email;
}

function jsonAtBytes(bytes: number) {
  const empty = JSON.stringify({ ...validSupport, padding: "" });
  const body = JSON.stringify({ ...validSupport, padding: "x".repeat(bytes - Buffer.byteLength(empty, "utf8")) });
  expect(Buffer.byteLength(body, "utf8")).toBe(bytes);
  expect(JSON.parse(body).message).toBe(validSupport.message);
  return body;
}

describe("isolated account responses", () => {
  it.each([
    { status: "active", access: true },
    { status: "trialing", access: true },
    { status: "past_due", access: false },
    { status: "none", access: false },
    { status: "canceled", access: false }
  ])("returns verified ownership and $status access without extra fields", async ({ status, access }) => {
    const test = await fixture({ status });
    await expectResponse(await test.account(), 200, { email: ownerEmail, subscriptionStatus: status, access });
    expect(test.authenticate).toHaveBeenCalledTimes(1);
    expect(test.getProfile).toHaveBeenCalledExactlyOnceWith(ownerId);
    expect(test.addSupportRequest).not.toHaveBeenCalled();
    expect(test.validateClaims).not.toHaveBeenCalled();
    expect(test.fetchImpl).not.toHaveBeenCalled();
  });

  it("serializes an absent verified email as null", async () => {
    const test = await fixture({ missingEmail: true });
    await expectResponse(await test.account(), 200, { email: null, subscriptionStatus: "active", access: true });
    expect(test.authenticate).toHaveBeenCalledTimes(1);
    expect(test.getProfile).toHaveBeenCalledExactlyOnceWith(ownerId);
    expect(test.addSupportRequest).not.toHaveBeenCalled();
  });

  it("refuses authentication failure before profile work and hides its details", async () => {
    const test = await fixture({ authFailure: true });
    await expectResponse(await test.account(), 401, { error: "Sign in to Scope." });
    expect(test.authenticate).toHaveBeenCalledTimes(1);
    expect(test.getProfile).not.toHaveBeenCalled();
    expect(test.addSupportRequest).not.toHaveBeenCalled();
  });

  it("reports authenticated profile failure as an owned account outage", async () => {
    const test = await fixture({ profileFailure: true });
    // P09 intentionally replaces the prior conflated 401 sign-in characterization.
    await expectResponse(await test.account(), 503, { error: "Could not load your account. Please try again." });
    expect(test.authenticate).toHaveBeenCalledTimes(1);
    expect(test.getProfile).toHaveBeenCalledExactlyOnceWith(ownerId);
    expect(test.addSupportRequest).not.toHaveBeenCalled();
  });
});

describe("isolated support validation and quota", () => {
  it("trims to ten characters and strips unknown fields before saving", async () => {
    const test = await fixture();
    await expectResponse(await test.support({ ...validSupport, message: `  ${validSupport.message}  `, userId: "attacker", padding: "ignored" }), 200, saved);
    expect(test.addSupportRequest).toHaveBeenCalledExactlyOnceWith(validSupport);
    test.expectNoAccountWork();
  });

  it.each([
    { label: "invalid email", body: { ...validSupport, email: "invalid" } },
    { label: "nine characters after trimming", body: { ...validSupport, message: " 123456789 " } },
    { label: "4001 characters", body: { ...validSupport, message: "m".repeat(4001) } }
  ])("rejects $label without saving", async ({ body }) => {
    const test = await fixture();
    await expectResponse(await test.support(body), 400, validationError);
    expect(test.addSupportRequest).not.toHaveBeenCalled();
    test.expectNoAccountWork();
  });

  it("accepts exactly 4000 message characters", async () => {
    const test = await fixture();
    const input = { ...validSupport, message: "m".repeat(4000) };
    await expectResponse(await test.support(input), 200, saved);
    expect(test.addSupportRequest).toHaveBeenCalledExactlyOnceWith(input);
    test.expectNoAccountWork();
  });

  it("accepts a valid-shape 254-character email", async () => {
    const test = await fixture();
    const input = { ...validSupport, email: longEmail(254) };
    await expectResponse(await test.support(input), 200, saved);
    expect(test.addSupportRequest).toHaveBeenCalledExactlyOnceWith(input);
    test.expectNoAccountWork();
  });

  it("rejects the 255-character email boundary with a 254-character control", async () => {
    const test = await fixture();
    const control = { ...validSupport, email: longEmail(254) };
    await expectResponse(await test.support(control), 200, saved);
    await expectResponse(await test.support({ ...validSupport, email: longEmail(255) }), 400, validationError);
    expect(test.addSupportRequest).toHaveBeenCalledExactlyOnceWith(control);
    test.expectNoAccountWork();
  });

  it("sanitizes a support save failure as 503", async () => {
    const test = await fixture({ saveFailure: true });
    await expectResponse(await test.support(), 503, { error: "Support could not receive your request. Please retry later." });
    expect(test.addSupportRequest).toHaveBeenCalledExactlyOnceWith(validSupport);
    test.expectNoAccountWork();
  });

  it("allows five requests and resets at the exact hour boundary", async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    // Only Date.now is stubbed: HTTP I/O and timers continue to run normally.
    const test = await fixture();
    for (let i = 0; i < 5; i += 1) await expectResponse(await test.support(), 200, saved);
    await expectResponse(await test.support(), 429, rateError);
    expect(test.addSupportRequest).toHaveBeenCalledTimes(5);
    clock.mockReturnValue(start + 3_600_000 - 1);
    await expectResponse(await test.support(), 429, rateError);
    expect(test.addSupportRequest).toHaveBeenCalledTimes(5);
    clock.mockReturnValue(start + 3_600_000);
    await expectResponse(await test.support(), 200, saved);
    expect(test.addSupportRequest).toHaveBeenCalledTimes(6);
    expect(test.addSupportRequest.mock.calls.every(([body]) => JSON.stringify(body) === JSON.stringify(validSupport))).toBe(true);
    test.expectNoAccountWork();
  });

  it("characterizes invalid parsed submissions consuming the same five-request quota", async () => {
    const test = await fixture();
    // Current behavior: rate limiting precedes validation; invalid inputs are not free.
    for (let i = 0; i < 5; i += 1) await expectResponse(await test.support({}), 400, validationError);
    await expectResponse(await test.support(), 429, rateError);
    expect(test.addSupportRequest).not.toHaveBeenCalled();
    test.expectNoAccountWork();
  });
});

describe("isolated JSON parser boundaries", () => {
  it("rejects malformed JSON before support quota or downstream work", async () => {
    const test = await fixture();
    for (let i = 0; i < 6; i += 1) {
      await expectResponse(await test.rawSupport('{"private-parser-sentinel":'), 400, parseError);
      expect(test.addSupportRequest).not.toHaveBeenCalled();
      test.expectNoAccountWork();
    }
    await expectResponse(await test.support(), 200, saved);
    expect(test.addSupportRequest).toHaveBeenCalledExactlyOnceWith(validSupport);
    test.expectNoAccountWork();
  });

  it("accepts exactly 128 KiB of valid JSON and strips padding before save", async () => {
    const test = await fixture();
    await expectResponse(await test.rawSupport(jsonAtBytes(byteLimit)), 200, saved);
    expect(test.addSupportRequest).toHaveBeenCalledExactlyOnceWith(validSupport);
    test.expectNoAccountWork();
  });

  it("rejects valid JSON one byte above 128 KiB before downstream work", async () => {
    const test = await fixture();
    await expectResponse(await test.rawSupport(jsonAtBytes(byteLimit + 1)), 413, parseError);
    expect(test.addSupportRequest).not.toHaveBeenCalled();
    test.expectNoAccountWork();
  });

  it("measures the parser limit in UTF-8 bytes rather than JavaScript characters", async () => {
    const test = await fixture();
    const body = JSON.stringify({ ...validSupport, padding: "\u00e9".repeat(70_000) });
    expect(body.length).toBeLessThan(byteLimit);
    expect(Buffer.byteLength(body, "utf8")).toBeGreaterThan(byteLimit);
    expect(JSON.parse(body).message).toBe(validSupport.message);
    await expectResponse(await test.rawSupport(body), 413, parseError);
    expect(test.addSupportRequest).not.toHaveBeenCalled();
    test.expectNoAccountWork();
  });
});

describe("separate account authentication and store failures", () => {
  it("allows a later authenticated request to succeed after the store recovers", async () => {
    const test = await fixture();
    test.getProfile.mockRejectedValueOnce(new Error("private-store-failure"));
    await expectResponse(await test.account(), 503, { error: "Could not load your account. Please try again." });
    expect(test.authenticate).toHaveBeenCalledTimes(1);
    expect(test.getProfile).toHaveBeenCalledExactlyOnceWith(ownerId);
    await expectResponse(await test.account(), 200, { email: ownerEmail, subscriptionStatus: "active", access: true });
    expect(test.authenticate).toHaveBeenCalledTimes(2);
    expect(test.getProfile.mock.calls).toEqual([[ownerId], [ownerId]]);
    expect(test.addSupportRequest).not.toHaveBeenCalled();
    expect(test.validateClaims).not.toHaveBeenCalled();
    expect(test.fetchImpl).not.toHaveBeenCalled();
  });
  it("still refuses later authentication before any extra profile work", async () => {
    const test = await fixture();
    await expectResponse(await test.account(), 200, { email: ownerEmail, subscriptionStatus: "active", access: true });
    test.authenticate.mockRejectedValueOnce(new Error("private-auth-failure"));
    await expectResponse(await test.account(), 401, { error: "Sign in to Scope." });
    expect(test.authenticate).toHaveBeenCalledTimes(2);
    expect(test.getProfile).toHaveBeenCalledExactlyOnceWith(ownerId);
    expect(test.addSupportRequest).not.toHaveBeenCalled();
    expect(test.validateClaims).not.toHaveBeenCalled();
    expect(test.fetchImpl).not.toHaveBeenCalled();
  });
});
