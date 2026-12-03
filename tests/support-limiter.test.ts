import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, type ScopeDeps } from "../src/app.js";

// Local characterization only. Synthetic X-Forwarded-For selects a fixture key;
// it does not verify production proxy trust. The source has a module-local Map
// and a 10,000-key cap (source-derived, not exercised here). Production process
// topology, restart persistence, distributed enforcement and proxy trust remain
// UNKNOWN/unverified. Two apps below share one imported module, not two workers.
const servers: Server[] = [];
const releases: Array<() => void> = [];
const unexpected: string[] = [];
let nextKey = 0;
const input = { email: "support@example.invalid", message: "A valid support message." };
const saved = { id: "local-ticket", accepted: true };
const validation = { error: "Enter a valid reply email and a message of 10\u20134000 characters." };
const quota = { error: "Too many requests. Please try again in an hour." };
const parser = { error: "Invalid or oversized request." };
const unavailable = { error: "Support could not receive your request. Please retry later." };

afterEach(async () => {
  for (const release of releases.splice(0)) release();
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => error ? reject(error) : resolve());
  })));
  expect(unexpected.splice(0)).toEqual([]);
});

async function fixture(save: (value: typeof input) => Promise<typeof saved> = async () => saved) {
  function forbidden(operation: string): never {
    unexpected.push(operation);
    throw new Error(`Forbidden fixture operation: ${operation}`);
  }
  const addSupportRequest = vi.fn(save);
  const authenticate = vi.fn(async () => forbidden("authentication"));
  const validateClaims = vi.fn(() => forbidden("claims"));
  const fetchImpl = vi.fn<typeof fetch>(async () => forbidden("provider fetch"));
  const store = new Proxy({ addSupportRequest }, {
    get(target, property) {
      if (property === "addSupportRequest") return target.addSupportRequest;
      return forbidden(`store ${String(property)}`);
    }
  });
  const deps: ScopeDeps = {
    appBaseUrl: "https://limiter-fixture.invalid", supabaseUrl: "", supabaseAnonKey: "",
    stripeSecretKey: "", stripeWebhookSecret: "", stripePriceMonthly: "", stripePriceYearly: "",
    store: store as unknown as ScopeDeps["store"], authenticate, validateClaims, fetchImpl
  };
  const server = createServer(createApp(deps));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const key = `198.19.30.${++nextKey}`;
  function raw(body: string, client = key) {
    return fetch(`${base}/api/support`, {
      method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": client }, body
    });
  }
  function request(body: unknown = input, client = key) { return raw(JSON.stringify(body), client); }
  function noOtherWork() {
    expect(authenticate).not.toHaveBeenCalled();
    expect(validateClaims).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  }
  return { key, raw, request, addSupportRequest, noOtherWork };
}

async function response(value: Response, status: number, body: unknown) {
  expect(value.status).toBe(status);
  expect(await value.json()).toEqual(body);
}

describe("support attempt quota preservation", () => {
  it("counts mixed valid and invalid parsed attempts together", async () => {
    const test = await fixture();
    for (const valid of [true, false, true, false, true]) {
      await response(await test.request(valid ? input : {}), valid ? 200 : 400, valid ? saved : validation);
    }
    await response(await test.request(), 429, quota);
    expect(test.addSupportRequest.mock.calls).toEqual([[input], [input], [input]]);
    test.noOtherWork();
  });

  it("counts failed saves and refuses the sixth attempt before another save", async () => {
    const test = await fixture(async () => { throw new Error("PRIVATE_SAVE_FAILURE"); });
    for (let i = 0; i < 5; i += 1) await response(await test.request(), 503, unavailable);
    await response(await test.request(), 429, quota);
    expect(test.addSupportRequest.mock.calls).toEqual(Array.from({ length: 5 }, () => [input]));
    test.noOtherWork();
  });

  it("keeps two client keys independent within one app", async () => {
    const test = await fixture();
    const other = `198.19.30.${++nextKey}`;
    for (const key of [test.key, other]) {
      for (let i = 0; i < 5; i += 1) await response(await test.request(input, key), 200, saved);
      await response(await test.request(input, key), 429, quota);
    }
    expect(test.addSupportRequest.mock.calls).toEqual(Array.from({ length: 10 }, () => [input]));
    test.noOtherWork();
  });

  it("shares one key across two app instances in the same imported module", async () => {
    const first = await fixture();
    const second = await fixture();
    for (let i = 0; i < 3; i += 1) await response(await first.request(), 200, saved);
    for (let i = 0; i < 2; i += 1) await response(await second.request(input, first.key), 200, saved);
    await response(await first.request(), 429, quota);
    await response(await second.request(input, first.key), 429, quota);
    expect(first.addSupportRequest.mock.calls).toEqual(Array.from({ length: 3 }, () => [input]));
    expect(second.addSupportRequest.mock.calls).toEqual(Array.from({ length: 2 }, () => [input]));
    first.noOtherWork();
    second.noOtherWork();
  });

  it("admits only five concurrent saves before any pending save resolves", async () => {
    const pending: Array<() => void> = [];
    const release = () => { for (const done of pending.splice(0)) done(); };
    releases.push(release);
    const test = await fixture(async () => new Promise<typeof saved>((resolve) => pending.push(() => resolve(saved))));
    const seen: Response[] = [];
    const requests = Array.from({ length: 6 }, () => test.request().then((value) => { seen.push(value); return value; }));
    try {
      await vi.waitFor(() => {
        expect(test.addSupportRequest).toHaveBeenCalledTimes(5);
        expect(seen).toHaveLength(1);
      });
      expect(seen[0].status).toBe(429);
      expect(pending).toHaveLength(5);
    } finally {
      release();
      await Promise.all(requests);
    }
    const results = await Promise.all(requests);
    expect(results.map((value) => value.status).sort()).toEqual([200, 200, 200, 200, 200, 429]);
    for (const value of results) await response(value, value.status, value.status === 429 ? quota : saved);
    expect(test.addSupportRequest.mock.calls).toEqual(Array.from({ length: 5 }, () => [input]));
    test.noOtherWork();
  });

  it("does not extend the original expiry when blocked requests arrive", async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const test = await fixture();
    for (let i = 0; i < 5; i += 1) await response(await test.request(), 200, saved);
    for (const offset of [1_000, 3_500_000, 3_599_999]) {
      clock.mockReturnValue(start + offset);
      await response(await test.request(), 429, quota);
      expect(test.addSupportRequest).toHaveBeenCalledTimes(5);
    }
    clock.mockReturnValue(start + 3_600_000);
    await response(await test.request(), 200, saved);
    expect(test.addSupportRequest.mock.calls).toEqual(Array.from({ length: 6 }, () => [input]));
    test.noOtherWork();
  });

  it("keeps malformed and oversized parser rejections outside quota before and after exhaustion", async () => {
    const test = await fixture();
    const oversized = JSON.stringify({ ...input, padding: "x".repeat(128 * 1024) });
    const rejectBoth = async () => {
      await response(await test.raw('{"PRIVATE_PARSER_SENTINEL":'), 400, parser);
      await response(await test.raw(oversized), 413, parser);
    };
    for (let i = 0; i < 3; i += 1) await rejectBoth();
    expect(test.addSupportRequest).not.toHaveBeenCalled();
    for (let i = 0; i < 5; i += 1) await response(await test.request(), 200, saved);
    await response(await test.request(), 429, quota);
    await rejectBoth();
    await response(await test.request(), 429, quota);
    expect(test.addSupportRequest.mock.calls).toEqual(Array.from({ length: 5 }, () => [input]));
    test.noOtherWork();
  });
});
