import { createContext, runInContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { landingPage } from "../src/public-pages.js";

const appBase = "https://error-app-fixture.invalid";
const authBase = "https://error-auth-fixture.invalid";
const key = "synthetic-public-key-not-a-credential";
const token = "synthetic-error-session";
const checks: Array<() => void> = [];
const privateError = () => Object.assign(new Error("PRIVATE_PROVIDER_MESSAGE"), { status: 599, code: "PRIVATE_PROVIDER_CODE" });
afterEach(() => { for (const check of checks.splice(0)) check(); });

function deferred<T>() {
  let done!: (value: T) => void;
  let fail!: (reason: Error) => void;
  let settled = false;
  const promise = new Promise<T>((resolve, reject) => { done = resolve; fail = reject; });
  return { promise, get settled() { return settled; }, resolve(value: T) {
    if (settled) throw new Error("Fixture already settled");
    settled = true; done(value);
  }, reject(reason: Error) {
    if (settled) throw new Error("Fixture already settled");
    settled = true; fail(reason);
  } };
}

class ElementFixture {
  textContent = "";
  type = "";
  onclick?: () => unknown;
  children: ElementFixture[] = [];
  constructor(public hidden: boolean, public disabled: boolean, private attrs = "") {}
  appendChild(child: ElementFixture) { this.children.push(child); return child; }
  set innerHTML(_value: string) { throw new Error("HTML insertion forbidden"); }
  getAttribute(name: string) {
    if (name !== "data-plan") throw new Error(`Unexpected attribute ${name}`);
    return /\bdata-plan="([^"]+)"/.exec(this.attrs)?.[1] ?? null;
  }
}
type Session = { access_token: string } | null;
type ResponseFixture = { ok: boolean; status?: number; json: () => Promise<unknown> };

function fixture(options: { missingConfig?: boolean; search?: string; action?: "google" | "checkout"; allowAccount?: boolean } = {}) {
  const unexpected: string[] = [];
  function forbidden(operation: string): never { unexpected.push(operation); throw new Error(`Unexpected ${operation}`); }
  const html = landingPage({ appBaseUrl: appBase, supabaseUrl: options.missingConfig ? "" : authBase, supabaseAnonKey: key });
  const inline = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter((match) => !/\bsrc\s*=/.test(match[1]));
  expect(inline).toHaveLength(1);
  const elements = new Map<string, ElementFixture>();
  const checkout: ElementFixture[] = [];
  for (const match of html.slice(0, html.indexOf("<script")).matchAll(/<[a-z][\w-]*\b([^>]*)>/gi)) {
    const attrs = match[1];
    const node = new ElementFixture(/\bhidden(?:\s|=|$)/.test(attrs), /\bdisabled(?:\s|=|$)/.test(attrs), attrs);
    const id = /\bid="([^"]+)"/.exec(attrs)?.[1];
    if (id) elements.set(id, node);
    if (/\bclass="[^"]*\bcheckout\b/.test(attrs)) checkout.push(node);
  }
  expect(checkout.map((node) => node.getAttribute("data-plan"))).toEqual(["monthly", "annual"]);
  function element(id: string) { return elements.get(id) ?? forbidden(`DOM ${id}`); }
  const initial = deferred<{ data?: { session: Session }; error?: Error }>();
  const getSession = vi.fn(() => initial.promise);
  let callback: ((event: string, session: Session) => void) | undefined;
  const onAuthStateChange = vi.fn((next: typeof callback) => { if (callback) forbidden("second callback"); callback = next; });
  const googleResults: Array<ReturnType<typeof deferred<{ error?: Error }>>> = [];
  const signInWithOAuth = vi.fn((_input: unknown) => {
    if (options.action !== "google") return forbidden("provider sign-in");
    const result = deferred<{ error?: Error }>(); googleResults.push(result); return result.promise;
  });
  const createClient = vi.fn(() => ({ auth: { getSession, onAuthStateChange, signInWithOAuth,
    signOut: () => forbidden("sign-out"), oauth: new Proxy({}, { get: (_target, property) => forbidden(`OAuth ${String(property)}`) }) } }));
  const requests: Array<ReturnType<typeof deferred<ResponseFixture>>> = [];
  const fetchMock = vi.fn((url: string, init: { method?: string; headers: Record<string, string>; body?: string }) => {
    if (url === "/api/account") {
      if (!options.allowAccount) return forbidden("account request");
      expect(init).toEqual({ headers: { Authorization: `Bearer ${token}` } });
    } else if (url === "/billing/checkout") {
      if (options.action !== "checkout") return forbidden("checkout request");
      expect(init).toEqual({ method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ plan: "monthly" }) });
    } else return forbidden(`network ${url}`);
    const result = deferred<ResponseFixture>(); requests.push(result); return result.promise;
  });
  const assign = vi.fn((_url: string) => forbidden("assign"));
  const location = { search: options.search ?? "", assign, reload: () => forbidden("reload") };
  Object.defineProperty(location, "href", { set: () => forbidden("href") });
  const getItem = vi.fn((storageKey: string) => { expect(storageKey).toBe("scopePluginReturn"); return null; });
  runInContext(inline[0][2], createContext({ URLSearchParams,
    document: { getElementById: element,
      querySelectorAll: (selector: string) => selector === ".checkout" ? checkout : forbidden(`selector ${selector}`),
      createElement: (tag: string) => tag === "button" ? new ElementFixture(false, false) : forbidden(`create ${tag}`) },
    window: { supabase: { createClient } }, location, fetch: fetchMock,
    sessionStorage: { getItem, removeItem: () => forbidden("storage remove"), setItem: () => forbidden("storage write") }
  }), { timeout: 1_000 });
  expect(createClient).toHaveBeenCalledTimes(options.missingConfig ? 0 : 1);
  expect(getSession).toHaveBeenCalledTimes(options.missingConfig ? 0 : 1);
  expect(onAuthStateChange).toHaveBeenCalledTimes(options.missingConfig ? 0 : 1);
  if (!options.missingConfig) expect(createClient).toHaveBeenCalledExactlyOnceWith(authBase, key, {
    auth: { flowType: "implicit", persistSession: true, detectSessionInUrl: true, autoRefreshToken: true }
  });
  function emit(session: Session) { if (!callback) throw new Error("No captured callback"); callback(session ? "SIGNED_IN" : "SIGNED_OUT", session); }
  function click(node: ElementFixture) {
    if (node.hidden || node.disabled) return false;
    if (checkout.includes(node) && element("plans").hidden) return false;
    if (node === element("refresh") && element("account").hidden) return false;
    if (element("signedOut").children.includes(node) && element("signedOut").hidden) return false;
    if (!node.onclick) throw new Error("Missing actual handler");
    node.onclick.call(node); return true;
  }
  async function resolveInitial(session: Session) { initial.resolve({ data: { session } }); await initial.promise; await Promise.resolve(); }
  async function completeAccount(index: number, access = true) {
    requests[index].resolve({ ok: true, json: async () => ({ email: "synthetic@example.invalid", subscriptionStatus: access ? "active" : "none", access }) });
    await until(() => !element("account").hidden);
    expect(element("email").textContent).toBe("synthetic@example.invalid");
  }
  checks.push(() => {
    expect(unexpected).toEqual([]);
    if (!options.missingConfig) expect(initial.settled).toBe(true);
    for (const pending of [...requests, ...googleResults]) expect(pending.settled).toBe(true);
  });
  return { element, checkout, initial, resolveInitial, emit, click, requests, fetchMock, completeAccount,
    googleResults, signInWithOAuth, getItem, assign };
}

async function until(observed: () => boolean) {
  for (let i = 0; i < 16; i += 1) { if (observed()) return; await Promise.resolve(); }
  throw new Error("Declared fixture operation did not finish");
}
function failResponse(pending: ReturnType<typeof deferred<ResponseFixture>>, outcome: "returned" | "rejected") {
  if (outcome === "rejected") pending.reject(privateError());
  else pending.resolve({ ok: false, status: 599, json: async () => ({ error: "PRIVATE_BODY_MESSAGE", status: 599, code: "PRIVATE_BODY_CODE" }) });
}

describe("owned landing error messages", () => {
  it.each(["returned", "rejected"] as const)("hides a %s Google failure and restores deliberate retry", async (outcome) => {
    const test = fixture({ action: "google" });
    await test.resolveInitial(null);
    const button = test.element("signedOut").children[0];
    expect(button.textContent).toBe("Continue with Google");
    expect(test.click(button)).toBe(true);
    expect(button.disabled).toBe(true);
    expect(test.click(button)).toBe(false);
    expect(test.signInWithOAuth).toHaveBeenCalledExactlyOnceWith({ provider: "google", options: { redirectTo: `${appBase}/` } });
    if (outcome === "returned") test.googleResults[0].resolve({ error: privateError() });
    else test.googleResults[0].reject(privateError());
    await until(() => !button.disabled);
    expect(test.element("message").textContent).toBe("Google sign-in failed. Please try again.");
    expect(test.fetchMock).not.toHaveBeenCalled();
    expect(test.assign).not.toHaveBeenCalled();
  });
  it.each(["returned", "rejected"] as const)("hides a %s initial-session failure without account work or navigation", async (outcome) => {
    const test = fixture();
    // Returned error intentionally accompanies a plausible session to pin the new refusal branch.
    if (outcome === "returned") test.initial.resolve({ error: privateError(), data: { session: { access_token: token } } });
    else test.initial.reject(privateError());
    await until(() => test.element("message").textContent !== "");
    expect(test.element("message").textContent).toBe("Could not restore sign-in. Please try again.");
    expect(test.element("account").hidden).toBe(true);
    expect(test.fetchMock).not.toHaveBeenCalled();
    expect(test.getItem).not.toHaveBeenCalled();
    expect(test.assign).not.toHaveBeenCalled();
  });
  for (const site of ["initial", "callback", "refresh"] as const) {
    it.each(["returned", "rejected"] as const)(`hides a %s account failure from ${site}`, async (outcome) => {
      const test = fixture({ allowAccount: true });
      await test.resolveInitial(site === "callback" ? null : { access_token: token });
      if (site === "callback") test.emit({ access_token: token });
      await until(() => test.requests.length === 1);
      if (site === "refresh") {
        await test.completeAccount(0);
        expect(test.click(test.element("refresh"))).toBe(true);
        expect(test.requests).toHaveLength(2);
      }
      const index = site === "refresh" ? 1 : 0;
      failResponse(test.requests[index], outcome);
      await until(() => test.element("message").textContent !== "");
      expect(test.element("message").textContent).toBe("Could not load your account. Please try again.");
      expect(test.element("account").hidden).toBe(site !== "refresh");
      expect(test.fetchMock).toHaveBeenCalledTimes(index + 1);
      expect(test.assign).not.toHaveBeenCalled();
    });
  }
  it.each(["returned", "rejected"] as const)("hides a %s checkout failure and restores its button", async (outcome) => {
    const test = fixture({ allowAccount: true, action: "checkout" });
    await test.resolveInitial({ access_token: token });
    await until(() => test.requests.length === 1);
    await test.completeAccount(0, false);
    expect(test.element("plans").hidden).toBe(false);
    const button = test.checkout[0];
    expect(test.click(button)).toBe(true);
    expect(button.disabled).toBe(true);
    expect(test.click(button)).toBe(false);
    expect(test.requests).toHaveLength(2);
    failResponse(test.requests[1], outcome);
    await until(() => !button.disabled);
    expect(test.element("message").textContent).toBe("Unable to start checkout");
    expect(test.fetchMock).toHaveBeenCalledTimes(2);
    expect(test.assign).not.toHaveBeenCalled();
  });
  it.each([true, false])("retains owned checkout prerequisite copy with missing config=%s", async (missingConfig) => {
    const test = fixture({ missingConfig });
    if (!missingConfig) await test.resolveInitial(null);
    expect(test.click(test.checkout[0])).toBe(true);
    expect(test.element("message").textContent).toBe(missingConfig
      ? "Sign-in is not configured on this server yet." : "Sign in first, then start a trial.");
    expect(test.checkout[0].disabled).toBe(false);
    expect(test.fetchMock).not.toHaveBeenCalled();
  });
  it.each(["success", "cancelled"] as const)("retains owned %s checkout-return copy", async (result) => {
    const test = fixture({ search: `?checkout=${result}` });
    await test.resolveInitial(null);
    expect(test.element("message").textContent).toBe(result === "success"
      ? "Checkout completed. Your subscription is being confirmed." : "Checkout was cancelled. No changes were made.");
    expect(test.fetchMock).not.toHaveBeenCalled();
  });
});

describe("account HTTP 503 consumers", () => {
  it.each(["initial", "callback", "refresh"] as const)("shows the owned account message for %s without sign-in error or redirect", async (site) => {
    const test = fixture({ allowAccount: true });
    await test.resolveInitial(site === "callback" ? null : { access_token: token });
    if (site === "callback") test.emit({ access_token: token });
    await until(() => test.requests.length === 1);
    if (site === "refresh") {
      await test.completeAccount(0);
      expect(test.click(test.element("refresh"))).toBe(true);
      expect(test.requests).toHaveLength(2);
    }
    const index = site === "refresh" ? 1 : 0;
    test.requests[index].resolve({ ok: false, status: 503, json: async () => ({ error: "PRIVATE_503_BODY", code: "PRIVATE_CODE" }) });
    await until(() => test.element("message").textContent !== "");
    expect(test.element("message").textContent).toBe("Could not load your account. Please try again.");
    expect(test.element("account").hidden).toBe(site !== "refresh");
    expect(test.fetchMock).toHaveBeenCalledTimes(index + 1);
    expect(test.assign).not.toHaveBeenCalled();
    expect(test.signInWithOAuth).not.toHaveBeenCalled();
  });
});

describe("account JSON decode failures", () => {
  for (const site of ["initial", "callback", "refresh"] as const) {
    it.each([true, false])(`keeps an owned account error after ${site} JSON rejection with HTTP ok=%s`, async (ok) => {
      const test = fixture({ allowAccount: true });
      await test.resolveInitial(site === "callback" ? null : { access_token: token });
      if (site === "callback") test.emit({ access_token: token });
      await until(() => test.requests.length === 1);
      if (site === "refresh") {
        await test.completeAccount(0);
        expect(test.click(test.element("refresh"))).toBe(true);
        expect(test.requests).toHaveLength(2);
      }
      const index = site === "refresh" ? 1 : 0;
      const snapshot = () => ({
        accountHidden: test.element("account").hidden,
        signedOutHidden: test.element("signedOut").hidden,
        plansHidden: test.element("plans").hidden,
        email: test.element("email").textContent,
        status: test.element("status").textContent
      });
      const unchanged = snapshot();
      expect(unchanged.accountHidden).toBe(site !== "refresh");
      const storageReads = test.getItem.mock.calls.length;
      const body = deferred<unknown>();
      const json = vi.fn(() => body.promise);
      test.requests[index].resolve({ ok, status: ok ? 200 : 503, json });
      await until(() => json.mock.calls.length === 1);
      expect(json).toHaveBeenCalledExactlyOnceWith();
      expect(body.settled).toBe(false);
      expect(test.element("message").textContent).toBe("");
      expect(snapshot()).toEqual(unchanged);
      expect(test.fetchMock).toHaveBeenCalledTimes(index + 1);
      expect(test.assign).not.toHaveBeenCalled();
      expect(test.signInWithOAuth).not.toHaveBeenCalled();

      body.reject(privateError());
      await until(() => test.element("message").textContent !== "");
      expect(body.settled).toBe(true);
      expect(json).toHaveBeenCalledExactlyOnceWith();
      expect(test.element("message").textContent).toBe("Could not load your account. Please try again.");
      expect(snapshot()).toEqual(unchanged);
      expect(test.fetchMock).toHaveBeenCalledTimes(index + 1);
      expect(test.requests).toHaveLength(index + 1);
      expect(test.requests.every((request) => request.settled)).toBe(true);
      expect(test.getItem).toHaveBeenCalledTimes(storageReads);
      expect(test.assign).not.toHaveBeenCalled();
      expect(test.signInWithOAuth).not.toHaveBeenCalled();
      // Existing fixture teardown rejects any sign-out, reload, href, storage
      // write/removal, unlisted request, HTML insertion or unsettled request.
    });
  }
});
