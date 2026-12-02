import { createContext, runInContext } from "node:vm";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { landingPage } from "../src/public-pages.js";

const appBase = "https://return-app-fixture.invalid";
const authBase = "https://return-auth-fixture.invalid";
const publicKey = "synthetic-public-key-not-a-credential";
const storageKey = "scopePluginReturn";
const now = 1_800_000_000_000;
const firstToken = "synthetic-session-first";
const secondToken = "synthetic-session-second";
let html = "";
let script = "";
const fixtureChecks: Array<() => void> = [];

beforeAll(() => {
  html = landingPage({ appBaseUrl: appBase, supabaseUrl: authBase, supabaseAnonKey: publicKey });
  const inline = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter((match) => !/\bsrc\s*=/.test(match[1]));
  expect(inline).toHaveLength(1);
  script = inline[0][2];
  expect(script).toContain("function resumePlugin()");
});

afterEach(() => {
  for (const check of fixtureChecks.splice(0)) check();
});

function deferred<T>() {
  let done!: (value: T) => void;
  let fail!: (error: Error) => void;
  let settled = false;
  const promise = new Promise<T>((resolve, reject) => { done = resolve; fail = reject; });
  return { promise, get settled() { return settled; }, resolve(value: T) {
    if (settled) throw new Error("Fixture promise resolved twice");
    settled = true;
    done(value);
  }, reject(error: Error) {
    if (settled) throw new Error("Fixture promise settled twice");
    settled = true;
    fail(error);
  } };
}

class ElementFixture {
  textContent = "";
  type = "";
  onclick?: () => unknown;
  children: ElementFixture[] = [];
  constructor(public hidden: boolean, public disabled: boolean, private attributes: string) {}
  set innerHTML(_value: string) { throw new Error("The return fixture forbids HTML insertion"); }
  appendChild(child: ElementFixture) { this.children.push(child); return child; }
  getAttribute(name: string) {
    if (name !== "data-plan") throw new Error(`Unexpected fixture attribute ${name}`);
    return /\bdata-plan="([^"]+)"/.exec(this.attributes)?.[1] ?? null;
  }
}

type Session = { access_token: string } | null;
type AccountBody = { email: string; subscriptionStatus: string; access: boolean };
type AccountResponse = { ok: boolean; json: () => Promise<AccountBody> };

function fixture(options: { saved?: string; storageFailure?: "get" | "remove"; signOut?: "deferred" | "throw" } = {}) {
  const unexpected: string[] = [];
  function forbidden(name: string): never { unexpected.push(name); throw new Error(`Unexpected fixture operation: ${name}`); }
  const elements = new Map<string, ElementFixture>();
  const checkout: ElementFixture[] = [];
  for (const match of html.slice(0, html.indexOf("<script")).matchAll(/<[a-z][\w-]*\b([^>]*)>/gi)) {
    const attributes = match[1];
    const element = new ElementFixture(/\bhidden(?:\s|=|$)/.test(attributes), /\bdisabled(?:\s|=|$)/.test(attributes), attributes);
    const id = /\bid="([^"]+)"/.exec(attributes)?.[1];
    if (id) elements.set(id, element);
    if (/\bclass="[^"]*\bcheckout\b/.test(attributes)) checkout.push(element);
  }
  expect(checkout.map((element) => element.getAttribute("data-plan"))).toEqual(["monthly", "annual"]);
  function element(id: string) {
    const value = elements.get(id);
    if (!value) return forbidden(`DOM id ${id}`);
    return value;
  }
  const storage = new Map<string, string>();
  if (options.saved !== undefined) storage.set(storageKey, options.saved);
  const getItem = vi.fn((key: string) => {
    if (key !== storageKey) return forbidden(`storage get ${key}`);
    if (options.storageFailure === "get") throw new Error("Synthetic storage read refusal");
    return storage.get(key) ?? null;
  });
  const removeItem = vi.fn((key: string) => {
    if (key !== storageKey) return forbidden(`storage remove ${key}`);
    if (options.storageFailure === "remove") throw new Error("Synthetic storage removal refusal");
    storage.delete(key);
  });
  const initial = deferred<{ data: { session: Session } }>();
  const getSession = vi.fn(() => initial.promise);
  let authCallback: ((event: string, session: Session) => void) | undefined;
  const onAuthStateChange = vi.fn((callback: (event: string, session: Session) => void) => {
    if (authCallback) forbidden("second auth callback registration");
    authCallback = callback;
  });
  const signOutError = new Error("Synthetic private sign-out detail");
  const signOutResults: Array<ReturnType<typeof deferred<{ error?: Error }>>> = [];
  const signOut = vi.fn((..._args: unknown[]) => {
    if (!options.signOut) return forbidden("sign-out");
    if (options.signOut === "throw") throw signOutError;
    const result = deferred<{ error?: Error }>();
    signOutResults.push(result);
    return result.promise;
  });
  const client = { auth: {
    getSession, onAuthStateChange,
    signInWithOAuth: () => forbidden("provider sign-in"),
    signOut,
    oauth: new Proxy({}, { get: (_target, key) => forbidden(`OAuth ${String(key)}`) })
  } };
  const createClient = vi.fn(() => client);
  const accounts: Array<ReturnType<typeof deferred<AccountResponse>>> = [];
  const bodies: Array<ReturnType<typeof deferred<AccountBody>>> = [];
  const fetchAccount = vi.fn((url: string, init: { headers: { Authorization: string }; method?: string }) => {
    if (url !== "/api/account" || init.method) return forbidden(`network ${url}`);
    const result = deferred<AccountResponse>();
    accounts.push(result);
    return result.promise;
  });
  const assign = vi.fn((_url: string) => {});
  const location = { search: "", assign, reload: () => forbidden("reload") };
  const setHref = vi.fn((value: string) => {
    if (!options.signOut || value !== "/") return forbidden(`location.href ${value}`);
  });
  Object.defineProperty(location, "href", { set: setHref });
  const context = createContext({
    URLSearchParams, Date: { now: () => now },
    document: {
      getElementById: element,
      querySelectorAll: (selector: string) => selector === ".checkout" ? checkout : forbidden(`selector ${selector}`),
      createElement: (tag: string) => tag === "button" ? new ElementFixture(false, false, "") : forbidden(`create ${tag}`)
    },
    window: { supabase: { createClient } },
    sessionStorage: { getItem, removeItem, setItem: () => forbidden("storage write") },
    location, fetch: fetchAccount
  });
  // The actual home IIFE is synchronous; callback completion is observed separately.
  runInContext(script, context, { timeout: 1_000 });
  expect(createClient).toHaveBeenCalledExactlyOnceWith(authBase, publicKey, {
    auth: { flowType: "implicit", persistSession: true, detectSessionInUrl: true, autoRefreshToken: true }
  });
  expect(getSession).toHaveBeenCalledTimes(1);
  expect(onAuthStateChange).toHaveBeenCalledTimes(1);
  expect(element("signedOut").children).toHaveLength(1);
  expect(element("signedOut").children[0].textContent).toBe("Continue with Google");
  expect(assign).not.toHaveBeenCalled();
  expect(fetchAccount).not.toHaveBeenCalled();
  expect(getItem).not.toHaveBeenCalled();
  function emit(token: string | null) {
    if (!authCallback) throw new Error("Missing actual auth callback");
    authCallback(token ? "SIGNED_IN" : "SIGNED_OUT", token ? { access_token: token } : null);
  }
  function resolveInitial(token: string | null) { initial.resolve({ data: { session: token ? { access_token: token } : null } }); }
  async function beginAccount(index: number, token: string) {
    expect(fetchAccount.mock.calls[index]).toEqual(["/api/account", { headers: { Authorization: `Bearer ${token}` } }]);
    const body = deferred<AccountBody>();
    bodies.push(body);
    const json = vi.fn(() => body.promise);
    accounts[index].resolve({ ok: true, json });
    await settleUntil(() => json.mock.calls.length === 1);
    return body;
  }
  async function finishAccountBody(body: ReturnType<typeof deferred<AccountBody>>, email = "synthetic@example.invalid") {
    body.resolve({ email, subscriptionStatus: "active", access: true });
    // The script already awaits this specific body promise; its continuation runs first.
    await body.promise;
    await Promise.resolve();
    expect(element("email").textContent).toBe(email);
    expect(element("status").textContent).toBe("Scope Pro · Active");
    expect(element("account").hidden).toBe(false);
    expect(element("signedOut").hidden).toBe(true);
    expect(element("plans").hidden).toBe(true);
    expect(element("message").textContent).toBe("");
  }
  async function completeAccount(index: number, token: string, email = "synthetic@example.invalid") {
    await finishAccountBody(await beginAccount(index, token), email);
  }
  fixtureChecks.push(() => {
    expect(unexpected).toEqual([]);
    expect(initial.settled).toBe(true);
    for (const pending of [...accounts, ...bodies, ...signOutResults]) expect(pending.settled).toBe(true);
  });
  return { element, storage, getItem, removeItem, initial, resolveInitial, emit, assign, fetchAccount, accounts, completeAccount,
    signOut, signOutError, signOutResults, setHref, beginAccount, finishAccountBody };
}

async function settleUntil(observed: () => boolean) {
  for (let turn = 0; turn < 12; turn += 1) {
    if (observed()) return;
    await Promise.resolve();
  }
  throw new Error("The declared return-fixture operation did not settle");
}

const pending = (id: unknown = "fixture request", createdAt = now) => JSON.stringify({ id, createdAt });
const destination = (id: string) => `/oauth/consent?authorization_id=${encodeURIComponent(id)}`;

async function expectResume(saved: string, target: string) {
  const test = fixture({ saved });
  test.resolveInitial(firstToken);
  await settleUntil(() => test.assign.mock.calls.length === 1);
  expect(test.assign).toHaveBeenCalledExactlyOnceWith(target);
  expect(test.getItem).toHaveBeenCalledExactlyOnceWith(storageKey);
  expect(test.removeItem).toHaveBeenCalledExactlyOnceWith(storageKey);
  expect(test.getItem.mock.invocationCallOrder[0]).toBeLessThan(test.removeItem.mock.invocationCallOrder[0]);
  expect(test.removeItem.mock.invocationCallOrder[0]).toBeLessThan(test.assign.mock.invocationCallOrder[0]);
  expect(test.storage.has(storageKey)).toBe(false);
  expect(test.fetchAccount).not.toHaveBeenCalled();
  return test;
}

async function expectFallback(saved?: string, storageFailure?: "get" | "remove") {
  const test = fixture({ saved, storageFailure });
  test.resolveInitial(firstToken);
  await settleUntil(() => test.accounts.length === 1);
  await test.completeAccount(0, firstToken);
  expect(test.assign).not.toHaveBeenCalled();
  expect(test.getItem).toHaveBeenCalledExactlyOnceWith(storageKey);
  expect(test.fetchAccount).toHaveBeenCalledTimes(1);
  if (saved === undefined || storageFailure === "get") expect(test.removeItem).not.toHaveBeenCalled();
  else expect(test.removeItem).toHaveBeenCalledExactlyOnceWith(storageKey);
  expect(test.storage.has(storageKey)).toBe(saved !== undefined && storageFailure !== undefined);
  return test;
}

describe("isolated emitted saved sign-in return", () => {
  it("R01 ignores a stored return through both signed-out triggers", async () => {
    const saved = pending();
    const test = fixture({ saved });
    test.emit(null);
    test.resolveInitial(null);
    await test.initial.promise;
    await Promise.resolve();
    expect(test.element("account").hidden).toBe(true);
    expect(test.element("signedOut").hidden).toBe(false);
    expect(test.element("plans").hidden).toBe(false);
    expect(test.getItem).not.toHaveBeenCalled();
    expect(test.removeItem).not.toHaveBeenCalled();
    expect(test.assign).not.toHaveBeenCalled();
    expect(test.fetchAccount).not.toHaveBeenCalled();
    expect(test.storage.get(storageKey)).toBe(saved);
  });

  it("R02 loads the account normally when the return key is absent", async () => { await expectFallback(); });
  it.each(["{not valid json", "null"])("R03 consumes an invalid parsed return: %s", async (saved) => { await expectFallback(saved); });
  it.each([JSON.stringify({ id: "fixture" }), JSON.stringify({ id: "fixture", createdAt: String(now) })])(
    "R04 consumes a return with invalid timestamp metadata: %s", async (saved) => { await expectFallback(saved); }
  );
  it("R05 refuses a return older than 600000 milliseconds", async () => { await expectFallback(pending("fixture", now - 600001)); });
  it.each([600000, 599999])("R06 accepts the current age boundary at %i milliseconds", async (age) => {
    await expectResume(pending("fixture", now - age), destination("fixture"));
  });
  it("R07 encodes special characters into the fixed relative consent destination", async () => {
    const id = "fixture space &?/雪";
    await expectResume(pending(id), destination(id));
  });
  it.each([JSON.stringify({ createdAt: now }), pending("")])("R08 resumes connection management for an absent or empty id: %s", async (saved) => {
    await expectResume(saved, "/connections");
  });
  it.each(["callback-first", "session-first"] as const)("R09 consumes once with %s ordering", async (order) => {
    const test = fixture({ saved: pending("fixture") });
    if (order === "callback-first") test.emit(firstToken);
    else test.resolveInitial(firstToken);
    await settleUntil(() => test.assign.mock.calls.length === 1);
    expect(test.fetchAccount).not.toHaveBeenCalled();
    if (order === "callback-first") test.resolveInitial(secondToken);
    else test.emit(secondToken);
    await settleUntil(() => test.accounts.length === 1);
    await test.completeAccount(0, secondToken);
    expect(test.assign).toHaveBeenCalledExactlyOnceWith(destination("fixture"));
    expect(test.getItem.mock.calls).toEqual([[storageKey], [storageKey]]);
    expect(test.removeItem).toHaveBeenCalledExactlyOnceWith(storageKey);
    expect(test.storage.has(storageKey)).toBe(false);
    expect(test.fetchAccount).toHaveBeenCalledTimes(1);
  });
  it.each(["get", "remove"] as const)("R10 falls back safely when storage %s throws", async (failure) => {
    const saved = pending();
    const test = await expectFallback(saved, failure);
    expect(test.storage.get(storageKey)).toBe(saved);
  });
  it("R11 does not resume again after two later authenticated callbacks", async () => {
    const test = await expectResume(pending("fixture"), destination("fixture"));
    test.emit(firstToken);
    test.emit(secondToken);
    await settleUntil(() => test.accounts.length === 2);
    await test.completeAccount(0, firstToken);
    await test.completeAccount(1, secondToken);
    expect(test.assign).toHaveBeenCalledExactlyOnceWith(destination("fixture"));
    expect(test.getItem.mock.calls).toEqual([[storageKey], [storageKey], [storageKey]]);
    expect(test.removeItem).toHaveBeenCalledExactlyOnceWith(storageKey);
    expect(test.fetchAccount).toHaveBeenCalledTimes(2);
    expect(test.storage.has(storageKey)).toBe(false);
  });
});

describe("isolated emitted landing sign-out characterization", () => {
  it.each(["success", "returned", "rejected", "thrown"] as const)("characterizes a %s landing sign-out result", async (outcome) => {
    const test = fixture({ signOut: outcome === "thrown" ? "throw" : "deferred" });
    test.resolveInitial(firstToken);
    await settleUntil(() => test.accounts.length === 1);
    await test.completeAccount(0, firstToken);
    expect(test.element("account").hidden).toBe(false);
    expect(test.element("signOut").disabled).toBe(false);
    const handler = test.element("signOut").onclick;
    if (!handler) throw new Error("Missing actual landing sign-out handler");
    // Attach both outcomes immediately: the current async DOM handler does not catch rejection.
    const completion = (handler.call(test.element("signOut")) as Promise<void>).then(
      () => ({ error: undefined }),
      (error: unknown) => ({ error })
    );
    expect(test.signOut.mock.calls).toEqual([[]]);
    expect(test.element("signOut").disabled).toBe(false);
    expect(test.setHref).not.toHaveBeenCalled();
    expect(test.element("account").hidden).toBe(false);
    expect(test.element("signedOut").hidden).toBe(true);
    expect(test.element("plans").hidden).toBe(true);
    expect(test.element("message").textContent).toBe("");
    expect(test.signOutResults).toHaveLength(outcome === "thrown" ? 0 : 1);
    if (outcome === "rejected") test.signOutResults[0].reject(test.signOutError);
    else if (outcome !== "thrown") test.signOutResults[0].resolve(outcome === "returned" ? { error: test.signOutError } : {});
    const observed = await completion;
    const rejected = outcome === "rejected" || outcome === "thrown";
    expect(observed.error).toBe(rejected ? test.signOutError : undefined);
    expect(test.signOut.mock.calls).toEqual([[]]);
    expect(test.element("signOut").disabled).toBe(false);
    expect(test.element("message").textContent).toBe("");
    if (rejected) {
      // Current behavior: no local sign-out/navigation or visible failure handling.
      expect(test.setHref).not.toHaveBeenCalled();
      expect(test.element("account").hidden).toBe(false);
      expect(test.element("signedOut").hidden).toBe(true);
      expect(test.element("plans").hidden).toBe(true);
    } else {
      // Current behavior also takes this path for a resolved result carrying an error.
      expect(test.setHref).toHaveBeenCalledExactlyOnceWith("/");
      expect(test.element("account").hidden).toBe(true);
      expect(test.element("signedOut").hidden).toBe(false);
      expect(test.element("plans").hidden).toBe(false);
    }
    expect(test.fetchAccount).toHaveBeenCalledTimes(1);
    const refresh = test.element("refresh").onclick;
    if (!refresh) throw new Error("Missing actual refresh handler");
    refresh.call(test.element("refresh"));
    // Probe the current local token through the real refresh handler, not fixture state.
    if (rejected) {
      expect(test.fetchAccount).toHaveBeenCalledTimes(2);
      await test.completeAccount(1, firstToken);
    } else {
      expect(test.fetchAccount).toHaveBeenCalledTimes(1);
    }
    expect(test.assign).not.toHaveBeenCalled();
    expect(test.getItem).toHaveBeenCalledExactlyOnceWith(storageKey);
    expect(test.removeItem).not.toHaveBeenCalled();
    expect(test.storage.size).toBe(0);
  });
});

describe("isolated emitted stale account response characterization", () => {
  function expectSignedOut(test: ReturnType<typeof fixture>) {
    expect(test.element("account").hidden).toBe(true);
    expect(test.element("signedOut").hidden).toBe(false);
    expect(test.element("plans").hidden).toBe(false);
  }
  function refresh(test: ReturnType<typeof fixture>) {
    const handler = test.element("refresh").onclick;
    if (!handler) throw new Error("Missing actual refresh handler");
    handler.call(test.element("refresh"));
  }
  function expectNoNavigation(test: ReturnType<typeof fixture>) {
    expect(test.assign).not.toHaveBeenCalled();
    expect(test.setHref).not.toHaveBeenCalled();
    expect(test.signOut).not.toHaveBeenCalled();
    expect(test.removeItem).not.toHaveBeenCalled();
    expect(test.storage.size).toBe(0);
  }

  it.each(["response", "body"] as const)("characterizes a late account %s reviving the display after sign-out", async (phase) => {
    const test = fixture();
    test.resolveInitial(firstToken);
    await settleUntil(() => test.accounts.length === 1);
    const pendingBody = phase === "body" ? await test.beginAccount(0, firstToken) : undefined;
    test.emit(null);
    expectSignedOut(test);
    expect(test.fetchAccount).toHaveBeenCalledTimes(1);
    expect(test.element("message").textContent).toBe("");
    if (pendingBody) await test.finishAccountBody(pendingBody, "earlier-session@example.invalid");
    else await test.completeAccount(0, firstToken, "earlier-session@example.invalid");
    // Current behavior: obsolete data restores signed-in visibility without restoring the token.
    expect(test.element("email").textContent).toBe("earlier-session@example.invalid");
    expect(test.element("account").hidden).toBe(false);
    expect(test.element("signedOut").hidden).toBe(true);
    expect(test.element("plans").hidden).toBe(true);
    refresh(test);
    expect(test.fetchAccount).toHaveBeenCalledTimes(1);
    expect(test.getItem).toHaveBeenCalledExactlyOnceWith(storageKey);
    expectNoNavigation(test);
  });

  it("characterizes an older account response overwriting a newer session display", async () => {
    const test = fixture();
    test.resolveInitial(firstToken);
    await settleUntil(() => test.accounts.length === 1);
    test.emit(secondToken);
    expect(test.accounts).toHaveLength(2);
    await test.completeAccount(1, secondToken, "newer-session@example.invalid");
    expect(test.element("email").textContent).toBe("newer-session@example.invalid");
    await test.completeAccount(0, firstToken, "earlier-session@example.invalid");
    expect(test.element("email").textContent).toBe("earlier-session@example.invalid");
    expect(test.element("account").hidden).toBe(false);
    expect(test.element("signedOut").hidden).toBe(true);
    expect(test.element("plans").hidden).toBe(true);
    refresh(test);
    expect(test.fetchAccount).toHaveBeenCalledTimes(3);
    // Despite the stale display, the actual refresh still uses the newer session token.
    await test.completeAccount(2, secondToken, "newer-session@example.invalid");
    expect(test.element("email").textContent).toBe("newer-session@example.invalid");
    expect(test.getItem.mock.calls).toEqual([[storageKey], [storageKey]]);
    expectNoNavigation(test);
  });
});

describe("isolated saved-return validation policy", () => {
  it("accepts exactly 60000 milliseconds of future clock skew", async () => {
    await expectResume(pending("future-boundary", now + 60000), destination("future-boundary"));
  });
  it("refuses a timestamp 60001 milliseconds in the future", async () => {
    await expectFallback(pending("future-refused", now + 60001));
  });
  it.each([true, null])("refuses a non-number or null timestamp: %j", async (createdAt) => {
    await expectFallback(JSON.stringify({ id: "timestamp-refused", createdAt }));
  });
  it.each(["1e400", "-1e400"])("refuses a JSON number that parses as non-finite: %s", async (numberLiteral) => {
    // Unlike JSON.stringify(NaN/Infinity), literal out-of-range JSON numbers parse to infinities.
    const saved = `{"id":"non-finite","createdAt":${numberLiteral}}`;
    expect(Number.isFinite(JSON.parse(saved).createdAt)).toBe(false);
    await expectFallback(saved);
  });
  it.each([42, { synthetic: "object-id" }, true])("uses the connections fallback for a non-string id: %j", async (id) => {
    await expectResume(pending(id), "/connections");
  });
});
