import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createContext, runInContext } from "node:vm";
import express from "express";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { installPluginAuth } from "../src/plugin-auth.js";
import { landingPage } from "../src/public-pages.js";

const appBase = "https://consent-app-fixture.invalid";
const authBase = "https://consent-auth-fixture.invalid";
const publicKey = "synthetic-public-key-not-a-credential";
const authorizationId = "fixture request & /?";
const redirectUrl = "https://assistant-fixture.invalid/return";
const rendered = new Map<string, { html: string; script: string }>();
const fixtureNow = 1_800_000_000_000;
const unexpectedByFixture: string[][] = [];

beforeAll(async () => {
  const app = express();
  installPluginAuth(app, appBase, authBase, publicKey);
  for (const variant of ["missingUrl", "missingKey"]) {
    const child = express();
    installPluginAuth(child, appBase, variant === "missingUrl" ? "" : authBase, variant === "missingKey" ? "" : publicKey);
    app.use(`/${variant}`, child);
  }
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    for (const variant of ["configured", "missingUrl", "missingKey"]) {
      const prefix = variant === "configured" ? "" : `/${variant}`;
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${prefix}/oauth/consent`);
      expect(response.status).toBe(200);
      const html = await response.text();
      const inline = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
        .filter((match) => !/\bsrc\s*=/.test(match[1]));
      expect(inline).toHaveLength(1);
      const script = inline[0][2];
      expect(script).toContain("getAuthorizationDetails");
      rendered.set(variant, { html, script });
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

afterEach(() => {
  for (const calls of unexpectedByFixture.splice(0)) expect(calls).toEqual([]);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

type DecisionResult = { data?: { redirect_url: string }; error?: Error };
type GrantFixture = { client: { id: string; name?: string } };

class ElementFixture {
  textContent = "";
  value = "";
  onclick?: () => unknown;
  onsubmit?: (this: ElementFixture, event: { preventDefault: () => void }) => unknown;
  querySelector?: (selector: string) => ElementFixture;
  children: ElementFixture[] = [];
  parent?: ElementFixture;
  constructor(public hidden: boolean, public disabled: boolean, public tagName = "static") {}
  set innerHTML(_value: string) { throw new Error("The consent fixture forbids HTML insertion"); }
  appendChild(child: ElementFixture) {
    if (!["static", "div"].includes(this.tagName) || child.parent) throw new Error("Unsupported fixture append");
    this.children.push(child);
    child.parent = this;
    return child;
  }
  remove() {
    if (!this.parent) throw new Error("Cannot remove an unattached fixture element");
    const index = this.parent.children.indexOf(this);
    if (index < 0) throw new Error("Inconsistent fixture parent");
    this.parent.children.splice(index, 1);
    this.parent = undefined;
  }
}

async function fixture(options: {
  config?: "missingUrl" | "missingKey";
  missingClient?: boolean;
  action?: "oauth" | "password" | "signout";
  storageError?: boolean;
  sharedStorage?: Map<string, string>;
  requestId?: string;
  clock?: number;
  signedIn?: boolean;
  sessionError?: Error;
  sessionRejected?: Error;
  missingId?: boolean;
  detailsError?: Error;
  detailsRejected?: Error;
  detailsRedirect?: boolean;
  connections?: boolean;
  grants?: GrantFixture[];
  wrappedGrants?: boolean;
  listError?: Error;
  listRejected?: Error;
} = {}) {
  const unexpected: string[] = [];
  unexpectedByFixture.push(unexpected);
  function rejectUnexpected(name: string): never {
    unexpected.push(name);
    throw new Error(`Unexpected fixture operation: ${name}`);
  }
  function forbidden(name: string) { return vi.fn(() => rejectUnexpected(name)); }
  const page = rendered.get(options.config ?? "configured");
  if (!page) throw new Error("Missing real rendered configuration fixture");
  const { html, script } = page;
  // Only properties used by these scenarios are modeled. Initial attributes
  // come from the real emitted markup, not an assumed visible/hidden state.
  const elements = new Map<string, ElementFixture>();
  const markup = html.slice(0, html.indexOf("<script"));
  for (const match of markup.matchAll(/<[a-z][\w-]*\b([^>]*)>/gi)) {
    const id = /\bid="([^"]+)"/.exec(match[1])?.[1];
    if (id) elements.set(id, new ElementFixture(/\bhidden(?:\s|=|$)/.test(match[1]), /\bdisabled(?:\s|=|$)/.test(match[1])));
  }
  function element(id: string) {
    const found = elements.get(id);
    if (!found) throw new Error(`Unmodeled rendered element: ${id}`);
    return found;
  }
  const formMarkup = /<form\b[^>]*\bid="passwordForm"[^>]*>([\s\S]*?)<\/form>/.exec(markup)?.[1];
  if (!formMarkup) throw new Error("Missing rendered password form");
  const submitButtons = [...formMarkup.matchAll(/<button\b([^>]*)>/g)];
  if (submitButtons.length !== 1) throw new Error("Password fixture needs exactly one rendered submit button");
  const passwordButton = new ElementFixture(/\bhidden(?:\s|=|$)/.test(submitButtons[0][1]), /\bdisabled(?:\s|=|$)/.test(submitButtons[0][1]), "button");
  element("passwordForm").querySelector = (selector) => {
    if (options.action !== "password" || selector !== "button") rejectUnexpected(`password form selector ${selector}`);
    return passwordButton;
  };
  const actionResults: Array<ReturnType<typeof deferred<{ error?: Error }>>> = [];
  function pendingAction(action: "oauth" | "password" | "signout") {
    if (options.action !== action) rejectUnexpected(`${action} action`);
    const pending = deferred<{ error?: Error }>();
    actionResults.push(pending);
    return pending.promise;
  }
  const signInWithPassword = vi.fn((_input: { email: string; password: string }) => pendingAction("password"));
  const signInWithOAuth = vi.fn((_input: { provider: string; options: { redirectTo: string } }) => pendingAction("oauth"));
  const signOut = vi.fn((_input: { scope: string }) => pendingAction("signout"));
  const storage = options.sharedStorage ?? new Map<string, string>();
  const setItem = vi.fn((key: string, value: string) => {
    if (options.action !== "oauth") rejectUnexpected("storage write");
    if (options.storageError) throw new Error("Synthetic storage refusal");
    storage.set(key, value);
  });
  const approved = deferred<DecisionResult>();
  const denied = deferred<DecisionResult>();
  const approveAuthorization = vi.fn((_id: string, _options: { skipBrowserRedirect: boolean }) => approved.promise);
  const denyAuthorization = vi.fn((_id: string, _options: { skipBrowserRedirect: boolean }) => denied.promise);
  const revocations: Array<ReturnType<typeof deferred<{ error?: Error }>>> = [];
  const listGrants = vi.fn(async () => {
    if (!options.connections) rejectUnexpected("list grants in consent");
    if (options.listRejected) throw options.listRejected;
    if (options.listError) return { error: options.listError };
    const grants = options.grants ?? [];
    return { data: options.wrappedGrants ? { grants } : grants };
  });
  const revokeGrant = vi.fn((_input: { clientId: string }) => {
    if (!options.connections) rejectUnexpected("revoke grant in consent");
    const pending = deferred<{ error?: Error }>();
    revocations.push(pending);
    return pending.promise;
  });
  const clientName = "<img src=x onerror=unexpected()>";
  const details = {
    client: { name: clientName }, redirect_uri: redirectUrl, scope: "email offline_access",
    ...(options.detailsRedirect ? { redirect_url: `${redirectUrl}?provider=details` } : {})
  };
  const getAuthorizationDetails = vi.fn(async (_id: string) => {
    if (options.detailsRejected) throw options.detailsRejected;
    return options.detailsError ? { error: options.detailsError } : { data: details };
  });
  const getSession = vi.fn(async () => {
    if (options.sessionRejected) throw options.sessionRejected;
    return { error: options.sessionError, data: { session: options.signedIn === false
      ? null : { user: { email: "owner@example.invalid" } } } };
  });
  const client = { auth: {
    getSession,
    signInWithPassword, signInWithOAuth, signOut,
    oauth: {
      getAuthorizationDetails, approveAuthorization, denyAuthorization,
      listGrants, revokeGrant
    }
  } };
  const createClient = vi.fn(() => client);
  const assign = vi.fn((_url: string) => {});
  const reload = vi.fn(() => {
    if (options.action !== "password" && options.action !== "signout") rejectUnexpected("reload");
  });
  const context = createContext({
    URLSearchParams, Date: { now: () => options.clock ?? fixtureNow },
    document: { getElementById: element, createElement: (tag: string) => {
      if (!options.connections || !["div", "p", "button"].includes(tag)) rejectUnexpected(`create DOM element ${tag}`);
      return new ElementFixture(false, false, tag);
    } },
    window: options.missingClient ? {} : { supabase: { createClient } },
    location: {
      origin: appBase, pathname: options.connections ? "/connections" : "/oauth/consent",
      search: options.missingId ? "" : `?${new URLSearchParams({ authorization_id: options.requestId ?? authorizationId })}`,
      assign, reload
    },
    sessionStorage: { getItem: forbidden("storage read"), setItem, removeItem: forbidden("storage remove") },
    fetch: forbidden("network fetch")
  });
  // Runs the actual emitted async IIFE; the external CDN script is never loaded.
  await runInContext(script, context, { timeout: 1_000 });
  if (options.config || options.missingClient) {
    expect(createClient).not.toHaveBeenCalled();
    expect(getSession).not.toHaveBeenCalled();
  } else {
    expect(createClient).toHaveBeenCalledExactlyOnceWith(authBase, publicKey);
    expect(getSession).toHaveBeenCalledTimes(1);
  }
  function expectNoDecision() {
    expect(approveAuthorization).not.toHaveBeenCalled();
    expect(denyAuthorization).not.toHaveBeenCalled();
  }
  function clickElement(target: ElementFixture) {
    if (target.hidden || target.disabled) return false;
    if (!target.onclick) throw new Error("No click handler on fixture element");
    target.onclick();
    return true;
  }
  function click(id: string) { return clickElement(element(id)); }
  const preventDefault = vi.fn();
  function submitPassword() {
    if (passwordButton.disabled || element("passwordLogin").hidden) return false;
    const form = element("passwordForm");
    if (!form.onsubmit) throw new Error("No rendered form submit handler");
    form.onsubmit.call(form, { preventDefault });
    return true;
  }
  return { element, click, clickElement, assign, getAuthorizationDetails, approveAuthorization, denyAuthorization,
    approved, denied, clientName, expectNoDecision, listGrants, revokeGrant, revocations,
    createClient, getSession, signInWithPassword, signInWithOAuth, signOut, actionResults,
    storage, setItem, reload, passwordButton, preventDefault, submitPassword };
}

async function settleUntil(observed: () => boolean) {
  // The event handler starts an async decision without returning its promise.
  // Drain a bounded number of microtask turns after resolving the known fake;
  // there is no sleep, real provider or assertion about browser scheduling.
  for (let turn = 0; turn < 12; turn += 1) {
    if (observed()) return;
    await Promise.resolve();
  }
  throw new Error("The emitted script did not settle the declared fake operation");
}

describe("isolated emitted sign-in controls", () => {
  it.each(["missingUrl", "missingKey"] as const)("stops before Auth when configuration is %s", async (config) => {
    const test = await fixture({ config });
    expect(test.element("error").textContent).toBe("OAuth is not configured on this server.");
    expect(test.element("status").textContent).toBe("");
    for (const id of ["signin", "passwordLogin", "signout", "consent", "connections"]) expect(test.element(id).hidden, id).toBe(true);
    expectNoSignInEffects(test);
  });

  it("stops before Auth when the external client is absent", async () => {
    const test = await fixture({ missingClient: true });
    expect(test.element("error").textContent).toBe("Sign-in could not load. Refresh to try again.");
    expect(test.element("status").textContent).toBe("");
    for (const id of ["signin", "passwordLogin", "signout", "consent", "connections"]) expect(test.element(id).hidden, id).toBe(true);
    expectNoSignInEffects(test);
  });

  it.each([false, true])("stores the exact pending request before provider sign-in (missingId=%s)", async (missingId) => {
    const test = await fixture({ signedIn: false, action: "oauth", missingId });
    expect(test.click("signin")).toBe(true);
    expect(test.element("signin").disabled).toBe(true);
    expect(test.click("signin")).toBe(false);
    const saved = JSON.stringify({ id: missingId ? null : authorizationId, createdAt: fixtureNow });
    expect(test.setItem).toHaveBeenCalledExactlyOnceWith("scopePluginReturn", saved);
    expect(test.storage.get("scopePluginReturn")).toBe(saved);
    expect(test.signInWithOAuth).toHaveBeenCalledExactlyOnceWith({ provider: "google", options: { redirectTo: `${appBase}/` } });
    expect(test.setItem.mock.invocationCallOrder[0]).toBeLessThan(test.signInWithOAuth.mock.invocationCallOrder[0]);
    expect(test.actionResults).toHaveLength(1);
    test.actionResults[0].resolve({});
    // Success has no local navigation or post-await UI mutation to await.
    // Drain the known resolved promise, then verify it did not invent either.
    await test.actionResults[0].promise;
    await Promise.resolve();
    expect(test.element("signin").disabled).toBe(true);
    expect(test.element("error").textContent).toBe("");
    expect(test.assign).not.toHaveBeenCalled();
    expect(test.reload).not.toHaveBeenCalled();
    expect(test.signInWithPassword).not.toHaveBeenCalled();
    expect(test.signOut).not.toHaveBeenCalled();
    expectSignedOutNoDownstream(test);
  });

  it.each(["returned", "rejected", "storage"] as const)("restores provider sign-in after a %s failure without retrying", async (failure) => {
    const test = await fixture({ signedIn: false, action: "oauth", storageError: failure === "storage" });
    expect(test.click("signin")).toBe(true);
    if (failure !== "storage") {
      expect(test.element("signin").disabled).toBe(true);
      expect(test.click("signin")).toBe(false);
      if (failure === "returned") test.actionResults[0].resolve({ error: new Error("Synthetic provider refusal") });
      else test.actionResults[0].reject(new Error("Synthetic provider refusal"));
    }
    await settleUntil(() => !test.element("signin").disabled);
    expect(test.element("error").textContent).toBe("Google sign-in failed. Please try again.");
    expect(test.element("status").textContent).toBe("");
    const saved = JSON.stringify({ id: authorizationId, createdAt: fixtureNow });
    expect(test.setItem).toHaveBeenCalledExactlyOnceWith("scopePluginReturn", saved);
    if (failure === "storage") {
      expect(test.storage.size).toBe(0);
      expect(test.signInWithOAuth).not.toHaveBeenCalled();
      expect(test.actionResults).toEqual([]);
    } else {
      expect(test.storage.get("scopePluginReturn")).toBe(saved);
      expect(test.signInWithOAuth).toHaveBeenCalledExactlyOnceWith({ provider: "google", options: { redirectTo: `${appBase}/` } });
      expect(test.actionResults).toHaveLength(1);
    }
    expect(test.assign).not.toHaveBeenCalled();
    expect(test.reload).not.toHaveBeenCalled();
    expect(test.signInWithPassword).not.toHaveBeenCalled();
    expect(test.signOut).not.toHaveBeenCalled();
    expectSignedOutNoDownstream(test);
  });

  it.each(["success", "returned", "rejected"] as const)("clears a %s password attempt while preserving email and generic failure text", async (outcome) => {
    const test = await fixture({ signedIn: false, action: "password" });
    test.element("loginEmail").value = "synthetic@example.invalid";
    test.element("loginPassword").value = "synthetic-not-a-real-password";
    expect(test.submitPassword()).toBe(true);
    expect(test.preventDefault).toHaveBeenCalledTimes(1);
    expect(test.passwordButton.disabled).toBe(true);
    expect(test.submitPassword()).toBe(false);
    expect(test.signInWithPassword).toHaveBeenCalledExactlyOnceWith({ email: "synthetic@example.invalid", password: "synthetic-not-a-real-password" });
    expect(test.element("loginPassword").value).toBe("synthetic-not-a-real-password");
    expect(test.reload).not.toHaveBeenCalled();
    expect(test.actionResults).toHaveLength(1);
    if (outcome === "rejected") test.actionResults[0].reject(new Error("Synthetic password transport refusal"));
    else test.actionResults[0].resolve(outcome === "returned" ? { error: new Error("Synthetic provider detail") } : {});
    await settleUntil(() => outcome === "success" ? test.reload.mock.calls.length === 1 : !test.passwordButton.disabled);
    expect(test.element("loginPassword").value).toBe("");
    expect(test.element("loginEmail").value).toBe("synthetic@example.invalid");
    expect(test.element("error").textContent).toBe(outcome === "success" ? ""
      : "Email sign-in failed. Check the account and try again.");
    expect(test.reload).toHaveBeenCalledTimes(outcome === "success" ? 1 : 0);
    expect(test.passwordButton.disabled).toBe(outcome === "success");
    expect(test.signInWithPassword).toHaveBeenCalledTimes(1);
    expect(test.preventDefault).toHaveBeenCalledTimes(1);
    expect(test.setItem).not.toHaveBeenCalled();
    expect(test.signInWithOAuth).not.toHaveBeenCalled();
    expect(test.signOut).not.toHaveBeenCalled();
    expect(test.assign).not.toHaveBeenCalled();
    expectSignedOutNoDownstream(test);
  });

  it.each(["returned", "rejected"] as const)("allows one deliberate successful retry after a %s password failure", async (outcome) => {
    const test = await fixture({ signedIn: false, action: "password" });
    const email = "synthetic@example.invalid";
    const genericError = "Email sign-in failed. Check the account and try again.";
    test.element("loginEmail").value = email;
    test.element("loginPassword").value = "synthetic-first-password";
    expect(test.submitPassword()).toBe(true);
    expect(test.passwordButton.disabled).toBe(true);
    expect(test.submitPassword()).toBe(false);
    expect(test.signInWithPassword).toHaveBeenCalledExactlyOnceWith({ email, password: "synthetic-first-password" });
    expect(test.actionResults).toHaveLength(1);
    if (outcome === "rejected") test.actionResults[0].reject(new Error("Synthetic private provider detail"));
    else test.actionResults[0].resolve({ error: new Error("Synthetic private provider detail") });
    await settleUntil(() => !test.passwordButton.disabled);
    expect(test.element("loginPassword").value).toBe("");
    expect(test.element("loginEmail").value).toBe(email);
    expect(test.element("error").textContent).toBe(genericError);
    expect(test.reload).not.toHaveBeenCalled();
    expect(test.signInWithPassword).toHaveBeenCalledTimes(1);

    test.element("loginPassword").value = "synthetic-retry-password";
    expect(test.submitPassword()).toBe(true);
    expect(test.passwordButton.disabled).toBe(true);
    expect(test.submitPassword()).toBe(false);
    expect(test.signInWithPassword).toHaveBeenNthCalledWith(2, { email, password: "synthetic-retry-password" });
    expect(test.signInWithPassword).toHaveBeenCalledTimes(2);
    expect(test.actionResults).toHaveLength(2);
    expect(test.element("loginPassword").value).toBe("synthetic-retry-password");
    expect(test.element("loginEmail").value).toBe(email);
    expect(test.element("error").textContent).toBe(genericError);
    expect(test.reload).not.toHaveBeenCalled();
    test.actionResults[1].resolve({});
    await settleUntil(() => test.reload.mock.calls.length === 1);
    expect(test.element("loginPassword").value).toBe("");
    expect(test.element("loginEmail").value).toBe(email);
    expect(test.passwordButton.disabled).toBe(true);
    expect(test.element("error").textContent).toBe(genericError);
    expect(test.reload).toHaveBeenCalledTimes(1);
    expect(test.preventDefault).toHaveBeenCalledTimes(2);
    expect(test.signInWithPassword).toHaveBeenCalledTimes(2);
    expect(test.setItem).not.toHaveBeenCalled();
    expect(test.signInWithOAuth).not.toHaveBeenCalled();
    expect(test.signOut).not.toHaveBeenCalled();
    expect(test.assign).not.toHaveBeenCalled();
    expectSignedOutNoDownstream(test);
  });

  it.each(["success", "returned", "rejected"] as const)("handles a %s local sign-out on connections", async (outcome) => {
    const test = await fixture({ connections: true, grants: [], action: "signout" });
    expect(test.click("signout")).toBe(true);
    expect(test.element("signout").disabled).toBe(true);
    expect(test.click("signout")).toBe(false);
    expect(test.signOut).toHaveBeenCalledExactlyOnceWith({ scope: "local" });
    expect(test.actionResults).toHaveLength(1);
    expect(test.reload).not.toHaveBeenCalled();
    if (outcome === "rejected") test.actionResults[0].reject(new Error("Synthetic sign-out refusal"));
    else test.actionResults[0].resolve(outcome === "returned" ? { error: new Error("Synthetic sign-out refusal") } : {});
    await settleUntil(() => outcome === "success" ? test.reload.mock.calls.length === 1 : !test.element("signout").disabled);
    expect(test.element("error").textContent).toBe(outcome === "success" ? "" : "Sign-out failed. Please try again.");
    expect(test.element("signout").disabled).toBe(outcome === "success");
    expect(test.reload).toHaveBeenCalledTimes(outcome === "success" ? 1 : 0);
    expect(test.signOut).toHaveBeenCalledTimes(1);
    expect(test.revokeGrant).not.toHaveBeenCalled();
    expect(test.signInWithPassword).not.toHaveBeenCalled();
    expect(test.signInWithOAuth).not.toHaveBeenCalled();
    expect(test.setItem).not.toHaveBeenCalled();
    expectConnectionsOnly(test);
  });
});

function expectSignedOutNoDownstream(test: Awaited<ReturnType<typeof fixture>>) {
  expect(test.getAuthorizationDetails).not.toHaveBeenCalled();
  expect(test.listGrants).not.toHaveBeenCalled();
  expect(test.revokeGrant).not.toHaveBeenCalled();
  test.expectNoDecision();
}

function expectNoSignInEffects(test: Awaited<ReturnType<typeof fixture>>) {
  expect(test.createClient).not.toHaveBeenCalled();
  expect(test.getSession).not.toHaveBeenCalled();
  expect(test.signInWithOAuth).not.toHaveBeenCalled();
  expect(test.signInWithPassword).not.toHaveBeenCalled();
  expect(test.signOut).not.toHaveBeenCalled();
  expect(test.setItem).not.toHaveBeenCalled();
  expect(test.reload).not.toHaveBeenCalled();
  expect(test.assign).not.toHaveBeenCalled();
  expectSignedOutNoDownstream(test);
}

describe("isolated emitted consent decisions", () => {
  it("stops after a session failure without revealing controls or invoking downstream Auth", async () => {
    const test = await fixture({ sessionError: new Error("Synthetic session refusal") });
    expect(test.element("error").textContent).toBe("Could not load this page. Please try again.");
    expect(test.element("status").textContent).toBe("");
    for (const id of ["signin", "passwordLogin", "signout", "consent", "connections"]) {
      expect(test.element(id).hidden, id).toBe(true);
    }
    expect(test.element("signin").onclick).toBeUndefined();
    expect(test.element("signout").onclick).toBeUndefined();
    expect(test.element("passwordForm").onsubmit).toBeUndefined();
    expect(test.getAuthorizationDetails).not.toHaveBeenCalled();
    expect(test.listGrants).not.toHaveBeenCalled();
    expect(test.revokeGrant).not.toHaveBeenCalled();
    test.expectNoDecision();
    expect(test.assign).not.toHaveBeenCalled();
  });

  it("shows sign-in while signed out without fetching details or making a decision", async () => {
    const test = await fixture({ signedIn: false });
    expect(test.element("signin").hidden).toBe(false);
    expect(test.element("passwordLogin").hidden).toBe(false);
    expect(test.element("signout").hidden).toBe(true);
    expect(test.element("error").textContent).toBe("");
    expect(test.element("status").textContent).toBe("Sign in to choose which application can read your approved scope.");
    expect(test.element("consent").hidden).toBe(true);
    expect(test.getAuthorizationDetails).not.toHaveBeenCalled();
    test.expectNoDecision();
    expect(test.assign).not.toHaveBeenCalled();
  });

  it("requires an authorization id before details or decisions", async () => {
    const test = await fixture({ missingId: true });
    expect(test.element("error").textContent).toBe("Open Scope from your assistant to start a new authorization request.");
    expect(test.element("status").textContent).toBe("");
    expect(test.element("signout").hidden).toBe(false);
    expect(test.element("consent").hidden).toBe(true);
    expect(test.getAuthorizationDetails).not.toHaveBeenCalled();
    test.expectNoDecision();
    expect(test.assign).not.toHaveBeenCalled();
  });

  it("renders current details as text without an implicit approval or denial", async () => {
    const test = await fixture();
    expect(test.getAuthorizationDetails).toHaveBeenCalledExactlyOnceWith(authorizationId);
    expect(test.element("status").textContent).toBe("Signed in as owner@example.invalid");
    expect(test.element("consent").hidden).toBe(false);
    expect(test.element("client").textContent).toBe(`Connect ${test.clientName}?`);
    expect(test.element("destination").textContent).toBe(`Return address: ${redirectUrl}`);
    expect(test.element("scopes").textContent).toBe("Requested scopes: email offline_access");
    expect(test.element("error").textContent).toBe("");
    test.expectNoDecision();
    expect(test.assign).not.toHaveBeenCalled();
  });

  it("records a provider details redirect without displaying consent or deciding", async () => {
    const test = await fixture({ detailsRedirect: true });
    expect(test.getAuthorizationDetails).toHaveBeenCalledExactlyOnceWith(authorizationId);
    expect(test.assign).toHaveBeenCalledExactlyOnceWith(`${redirectUrl}?provider=details`);
    expect(test.assign).not.toHaveBeenCalledWith(redirectUrl);
    expect(test.element("consent").hidden).toBe(true);
    test.expectNoDecision();
  });

  it("shows a details failure without deciding or navigating", async () => {
    const test = await fixture({ detailsError: new Error("Synthetic details refusal") });
    expect(test.getAuthorizationDetails).toHaveBeenCalledExactlyOnceWith(authorizationId);
    expect(test.element("error").textContent).toBe("Could not load this page. Please try again.");
    expect(test.element("status").textContent).toBe("");
    expect(test.element("consent").hidden).toBe(true);
    test.expectNoDecision();
    expect(test.assign).not.toHaveBeenCalled();
  });

  it.each(["approve", "deny"] as const)("makes exactly one deliberate %s decision while pending", async (choice) => {
    const test = await fixture();
    test.expectNoDecision();
    const selected = choice === "approve" ? test.approveAuthorization : test.denyAuthorization;
    const other = choice === "approve" ? test.denyAuthorization : test.approveAuthorization;
    expect(test.click(choice)).toBe(true);
    expect(test.element("approve").disabled).toBe(true);
    expect(test.element("deny").disabled).toBe(true);
    expect(test.click("approve")).toBe(false);
    expect(test.click("deny")).toBe(false);
    expect(selected).toHaveBeenCalledExactlyOnceWith(authorizationId, { skipBrowserRedirect: true });
    expect(other).not.toHaveBeenCalled();
    expect(test.assign).not.toHaveBeenCalled();
    (choice === "approve" ? test.approved : test.denied).resolve({ data: { redirect_url: redirectUrl } });
    await settleUntil(() => test.assign.mock.calls.length > 0);
    expect(test.assign).toHaveBeenCalledExactlyOnceWith(redirectUrl);
    expect(selected).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
    expect(test.element("error").textContent).toBe("");
  });

  it.each(["approve", "deny"] as const)("restores controls after a %s failure and waits for a deliberate retry", async (choice) => {
    const test = await fixture();
    const selected = choice === "approve" ? test.approveAuthorization : test.denyAuthorization;
    const other = choice === "approve" ? test.denyAuthorization : test.approveAuthorization;
    test.expectNoDecision();
    expect(test.click(choice)).toBe(true);
    (choice === "approve" ? test.approved : test.denied).resolve({ error: new Error("Synthetic decision refusal") });
    await settleUntil(() => !test.element("approve").disabled && !test.element("deny").disabled);
    expect(test.element("error").textContent).toBe("Could not save your choice. Please try again.");
    expect(test.element("status").textContent).toBe("");
    expect(selected).toHaveBeenCalledExactlyOnceWith(authorizationId, { skipBrowserRedirect: true });
    expect(other).not.toHaveBeenCalled();
    expect(test.assign).not.toHaveBeenCalled();
    selected.mockResolvedValueOnce({ data: { redirect_url: redirectUrl } });
    expect(test.click(choice)).toBe(true);
    await settleUntil(() => test.assign.mock.calls.length > 0);
    expect(selected.mock.calls).toEqual([
      [authorizationId, { skipBrowserRedirect: true }], [authorizationId, { skipBrowserRedirect: true }]
    ]);
    expect(other).not.toHaveBeenCalled();
    expect(test.assign).toHaveBeenCalledExactlyOnceWith(redirectUrl);
  });
});

function grants(): GrantFixture[] {
  return [
    { client: { id: "client-alpha", name: "<img src=x onerror=unexpected()>" } },
    { client: { id: "client-bravo" } }
  ];
}

function expectConnectionsOnly(test: Awaited<ReturnType<typeof fixture>>) {
  expect(test.listGrants).toHaveBeenCalledExactlyOnceWith();
  expect(test.getAuthorizationDetails).not.toHaveBeenCalled();
  test.expectNoDecision();
  expect(test.assign).not.toHaveBeenCalled();
}

function expectTwoGrantRows(test: Awaited<ReturnType<typeof fixture>>) {
  const container = test.element("grants");
  expect(container.textContent).toBe("");
  expect(container.children).toHaveLength(2);
  const [first, second] = container.children;
  for (const row of [first, second]) {
    expect(row.tagName).toBe("div");
    expect(row.parent).toBe(container);
    expect(row.children.map((child) => child.tagName)).toEqual(["p", "button"]);
    expect(row.children[1].textContent).toBe("Disconnect");
    expect(row.children[1].disabled).toBe(false);
  }
  expect(first.children[0].textContent).toBe("<img src=x onerror=unexpected()>");
  expect(second.children[0].textContent).toBe("client-bravo");
  expect(test.element("error").textContent).toBe("");
  expect(test.revokeGrant).not.toHaveBeenCalled();
  return { container, first, second, firstButton: first.children[1], secondButton: second.children[1] };
}

describe("isolated emitted connections management", () => {
  it("uses the connections pathname even when an authorization id is present", async () => {
    const test = await fixture({ connections: true, grants: [grants()[0]] });
    expectConnectionsOnly(test);
    expect(test.element("heading").textContent).toBe("Connected applications");
    expect(test.element("connections").hidden).toBe(false);
    expect(test.element("consent").hidden).toBe(true);
    expect(test.element("grants").children).toHaveLength(1);
    expect(test.revokeGrant).not.toHaveBeenCalled();
  });

  it.each([false, true])("shows an empty grant list (wrapped=%s)", async (wrappedGrants) => {
    const test = await fixture({ connections: true, grants: [], wrappedGrants });
    expectConnectionsOnly(test);
    expect(test.element("grants").textContent).toBe("No applications are connected.");
    expect(test.element("grants").children).toEqual([]);
    expect(test.revokeGrant).not.toHaveBeenCalled();
    expect(test.element("error").textContent).toBe("");
  });

  it.each([false, true])("renders separate named and fallback grant identities as text (wrapped=%s)", async (wrappedGrants) => {
    const test = await fixture({ connections: true, grants: grants(), wrappedGrants });
    expectConnectionsOnly(test);
    expectTwoGrantRows(test);
  });

  it("shows list failure without fabricating an empty or connected state", async () => {
    const test = await fixture({ connections: true, listError: new Error("Synthetic list refusal") });
    expectConnectionsOnly(test);
    expect(test.element("error").textContent).toBe("Could not load this page. Please try again.");
    expect(test.element("grants").textContent).toBe("");
    expect(test.element("grants").children).toEqual([]);
    expect(test.revokeGrant).not.toHaveBeenCalled();
  });

  it("removes only the selected connection after its deferred revocation succeeds", async () => {
    const test = await fixture({ connections: true, grants: grants() });
    const { container, first, second, firstButton, secondButton } = expectTwoGrantRows(test);
    expect(test.clickElement(secondButton)).toBe(true);
    expect(secondButton.disabled).toBe(true);
    expect(firstButton.disabled).toBe(false);
    expect(test.clickElement(secondButton)).toBe(false);
    expect(test.revokeGrant).toHaveBeenCalledExactlyOnceWith({ clientId: "client-bravo" });
    expect(container.children).toEqual([first, second]);
    test.revocations[0].resolve({});
    await settleUntil(() => container.children.length === 1);
    expect(container.children).toEqual([first]);
    expect(first.parent).toBe(container);
    expect(firstButton.disabled).toBe(false);
    expect(second.parent).toBeUndefined();
    expect(test.revokeGrant).toHaveBeenCalledTimes(1);
    expect(test.element("error").textContent).toBe("");
    // P11: status belongs to this completed operation and its error revision.
    expect(test.element("status").textContent).toBe("Signed in as owner@example.invalid");
    expectConnectionsOnly(test);
  });

  it("removes the failed connection and clears its own error after a successful retry", async () => {
    const test = await fixture({ connections: true, grants: grants() });
    const { container, first, second, firstButton, secondButton } = expectTwoGrantRows(test);
    expect(test.clickElement(secondButton)).toBe(true);
    test.revocations[0].resolve({ error: new Error("Synthetic revoke refusal") });
    await settleUntil(() => !secondButton.disabled);
    expect(test.element("error").textContent).toBe("Could not disconnect this application. Please try again.");
    expect(container.children).toEqual([first, second]);
    expect(firstButton.disabled).toBe(false);
    expect(test.revokeGrant).toHaveBeenCalledExactlyOnceWith({ clientId: "client-bravo" });
    expect(test.clickElement(secondButton)).toBe(true);
    expect(secondButton.disabled).toBe(true);
    expect(test.clickElement(secondButton)).toBe(false);
    expect(test.revocations).toHaveLength(2);
    expect(test.revocations[1]).not.toBe(test.revocations[0]);
    expect(container.children).toEqual([first, second]);
    expect(test.element("error").textContent).toBe("Could not disconnect this application. Please try again.");
    test.revocations[1].resolve({});
    await settleUntil(() => container.children.length === 1);
    expect(container.children).toEqual([first]);
    expect(second.parent).toBeUndefined();
    expect(firstButton.disabled).toBe(false);
    expect(test.element("error").textContent).toBe("");
    expect(test.revokeGrant.mock.calls).toEqual([[{ clientId: "client-bravo" }], [{ clientId: "client-bravo" }]]);
    // P11: status belongs to this completed operation and its error revision.
    expect(test.element("status").textContent).toBe("Application disconnected.");
    expectConnectionsOnly(test);
  });

  it("keeps a newer row failure when an earlier failed row's pending retry succeeds", async () => {
    const test = await fixture({ connections: true, grants: grants() });
    const { container, first, second, firstButton, secondButton } = expectTwoGrantRows(test);
    expect(test.clickElement(firstButton)).toBe(true);
    test.revocations[0].resolve({ error: new Error("Synthetic alpha refusal") });
    await settleUntil(() => !firstButton.disabled);
    expect(test.element("error").textContent).toBe("Could not disconnect this application. Please try again.");
    expect(test.clickElement(firstButton)).toBe(true);
    expect(test.clickElement(secondButton)).toBe(true);
    expect(test.revocations).toHaveLength(3);
    test.revocations[2].resolve({ error: new Error("Synthetic newer bravo refusal") });
    await settleUntil(() => !secondButton.disabled);
    expect(firstButton.disabled).toBe(true);
    expect(container.children).toEqual([first, second]);
    expect(test.element("error").textContent).toBe("Could not disconnect this application. Please try again.");
    test.revocations[1].resolve({});
    await settleUntil(() => container.children.length === 1);
    expect(container.children).toEqual([second]);
    expect(first.parent).toBeUndefined();
    expect(secondButton.disabled).toBe(false);
    expect(test.element("error").textContent).toBe("Could not disconnect this application. Please try again.");
    expect(test.revokeGrant.mock.calls).toEqual([
      [{ clientId: "client-alpha" }], [{ clientId: "client-alpha" }], [{ clientId: "client-bravo" }]
    ]);
    // P11: status belongs to this completed operation and its error revision.
    expect(test.element("status").textContent).toBe("");
    expectConnectionsOnly(test);
  });

  it("keeps another row's error when a connection succeeds without having failed", async () => {
    const test = await fixture({ connections: true, grants: grants() });
    const { container, first, second, firstButton, secondButton } = expectTwoGrantRows(test);
    expect(test.clickElement(firstButton)).toBe(true);
    test.revocations[0].resolve({ error: new Error("Synthetic alpha refusal") });
    await settleUntil(() => !firstButton.disabled);
    expect(test.clickElement(secondButton)).toBe(true);
    expect(container.children).toEqual([first, second]);
    expect(test.element("error").textContent).toBe("Could not disconnect this application. Please try again.");
    test.revocations[1].resolve({});
    await settleUntil(() => container.children.length === 1);
    expect(container.children).toEqual([first]);
    expect(second.parent).toBeUndefined();
    expect(firstButton.disabled).toBe(false);
    expect(test.element("error").textContent).toBe("Could not disconnect this application. Please try again.");
    expect(test.revokeGrant.mock.calls).toEqual([[{ clientId: "client-alpha" }], [{ clientId: "client-bravo" }]]);
    // P11: status belongs to this completed operation and its error revision.
    expect(test.element("status").textContent).toBe("");
    expectConnectionsOnly(test);
  });

  it("clears the latest own error after two deliberate failed attempts and a successful retry", async () => {
    const test = await fixture({ connections: true, grants: grants() });
    const { container, first, second, firstButton, secondButton } = expectTwoGrantRows(test);
    for (const [index, message] of ["Synthetic first refusal", "Synthetic second refusal"].entries()) {
      expect(test.clickElement(secondButton)).toBe(true);
      expect(test.clickElement(secondButton)).toBe(false);
      test.revocations[index].resolve({ error: new Error(message) });
      await settleUntil(() => !secondButton.disabled);
      expect(container.children).toEqual([first, second]);
      expect(test.element("error").textContent).toBe("Could not disconnect this application. Please try again.");
    }
    expect(test.clickElement(secondButton)).toBe(true);
    expect(test.revocations).toHaveLength(3);
    expect(test.element("error").textContent).toBe("Could not disconnect this application. Please try again.");
    test.revocations[2].resolve({});
    await settleUntil(() => container.children.length === 1);
    expect(container.children).toEqual([first]);
    expect(second.parent).toBeUndefined();
    expect(firstButton.disabled).toBe(false);
    expect(test.element("error").textContent).toBe("");
    expect(test.revokeGrant.mock.calls).toEqual(Array.from({ length: 3 }, () => [{ clientId: "client-bravo" }]));
    // P11: status belongs to this completed operation and its error revision.
    expect(test.element("status").textContent).toBe("Application disconnected.");
    expectConnectionsOnly(test);
  });
});

async function consumeAfterLaterSignIn(storage: Map<string, string>, clock: number, id: string) {
  const unexpected: string[] = [];
  unexpectedByFixture.push(unexpected);
  function forbidden(operation: string): never {
    unexpected.push(operation);
    throw new Error(`Unexpected continuation operation: ${operation}`);
  }
  const html = landingPage({ appBaseUrl: appBase, supabaseUrl: authBase, supabaseAnonKey: publicKey });
  const inline = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter((match) => !/\bsrc\s*=/.test(match[1]));
  expect(inline).toHaveLength(1);
  const elements = new Map<string, ElementFixture>();
  const checkout: ElementFixture[] = [];
  for (const match of html.slice(0, html.indexOf("<script")).matchAll(/<[a-z][\w-]*\b([^>]*)>/gi)) {
    const attrs = match[1];
    const element = new ElementFixture(/\bhidden(?:\s|=|$)/.test(attrs), /\bdisabled(?:\s|=|$)/.test(attrs));
    const nodeId = /\bid="([^"]+)"/.exec(attrs)?.[1];
    if (nodeId) elements.set(nodeId, element);
    if (/\bclass="[^"]*\bcheckout\b/.test(attrs)) checkout.push(element);
  }
  expect(checkout).toHaveLength(2);
  function element(nodeId: string) { return elements.get(nodeId) ?? forbidden(`DOM ${nodeId}`); }
  type LaterSession = { access_token: string } | null;
  const initial = deferred<{ data: { session: LaterSession } }>();
  let callback: ((event: string, session: LaterSession) => void) | undefined;
  const getSession = vi.fn(() => initial.promise);
  const onAuthStateChange = vi.fn((next: typeof callback) => { if (callback) forbidden("second callback"); callback = next; });
  const createClient = vi.fn(() => ({ auth: {
    getSession, onAuthStateChange,
    signInWithOAuth: () => forbidden("provider sign-in"), signOut: () => forbidden("provider sign-out"),
    oauth: new Proxy({}, { get: (_target, key) => forbidden(`OAuth ${String(key)}`) })
  } }));
  const getItem = vi.fn((key: string) => { if (key !== "scopePluginReturn") forbidden(`storage get ${key}`); return storage.get(key) ?? null; });
  const removeItem = vi.fn((key: string) => { if (key !== "scopePluginReturn") forbidden(`storage remove ${key}`); storage.delete(key); });
  const assign = vi.fn((_url: string) => {});
  const location = { search: "", assign, reload: () => forbidden("reload") };
  Object.defineProperty(location, "href", { set: () => forbidden("href") });
  const context = createContext({ URLSearchParams, Date: { now: () => clock },
    document: { getElementById: element,
      querySelectorAll: (selector: string) => selector === ".checkout" ? checkout : forbidden(`selector ${selector}`),
      createElement: (tag: string) => tag === "button" ? new ElementFixture(false, false, "button") : forbidden(`create ${tag}`) },
    window: { supabase: { createClient } }, location,
    sessionStorage: { getItem, removeItem, setItem: () => forbidden("storage write") },
    fetch: () => forbidden("network fetch")
  });
  runInContext(inline[0][2], context, { timeout: 1_000 });
  initial.resolve({ data: { session: null } });
  await initial.promise;
  await Promise.resolve();
  expect(getSession).toHaveBeenCalledTimes(1);
  expect(onAuthStateChange).toHaveBeenCalledTimes(1);
  expect(createClient).toHaveBeenCalledExactlyOnceWith(authBase, publicKey, {
    auth: { flowType: "implicit", persistSession: true, detectSessionInUrl: true, autoRefreshToken: true }
  });
  expect(element("signedOut").hidden).toBe(false);
  expect(getItem).not.toHaveBeenCalled();
  expect(assign).not.toHaveBeenCalled();
  // Explicit later-authentication fixture input; no real provider success is claimed.
  function emitLater() { if (!callback) throw new Error("Missing actual landing callback"); callback("SIGNED_IN", { access_token: "synthetic-later-session" }); }
  emitLater();
  await settleUntil(() => assign.mock.calls.length === 1);
  expect(assign).toHaveBeenCalledExactlyOnceWith(`/oauth/consent?authorization_id=${encodeURIComponent(id)}`);
  expect(getItem).toHaveBeenCalledExactlyOnceWith("scopePluginReturn");
  expect(removeItem).toHaveBeenCalledExactlyOnceWith("scopePluginReturn");
  expect(getItem.mock.invocationCallOrder[0]).toBeLessThan(removeItem.mock.invocationCallOrder[0]);
  expect(removeItem.mock.invocationCallOrder[0]).toBeLessThan(assign.mock.invocationCallOrder[0]);
  expect(storage.has("scopePluginReturn")).toBe(false);
  expect(unexpected).toEqual([]);
}

describe("isolated failed provider continuation", () => {
  async function failProvider(test: Awaited<ReturnType<typeof fixture>>, outcome: "returned" | "rejected") {
    if (outcome === "returned") test.actionResults[0].resolve({ error: new Error("Synthetic provider refusal") });
    else test.actionResults[0].reject(new Error("Synthetic provider refusal"));
    await settleUntil(() => !test.element("signin").disabled);
    expect(test.element("error").textContent).toBe("Google sign-in failed. Please try again.");
    expect(test.signInWithOAuth).toHaveBeenCalledTimes(1);
    expect(test.assign).not.toHaveBeenCalled();
    expect(test.reload).not.toHaveBeenCalled();
    expectSignedOutNoDownstream(test);
  }
  it.each(["returned", "rejected"] as const)("consumes a %s failure's leftover after later authentication", async (outcome) => {
    const test = await fixture({ signedIn: false, action: "oauth" });
    expect(test.click("signin")).toBe(true);
    expect(test.click("signin")).toBe(false);
    expect(test.actionResults).toHaveLength(1);
    await failProvider(test, outcome);
    expect(test.storage.get("scopePluginReturn")).toBe(JSON.stringify({ id: authorizationId, createdAt: fixtureNow }));
    await consumeAfterLaterSignIn(test.storage, fixtureNow + 600000, authorizationId);
    expect(test.signInWithOAuth).toHaveBeenCalledTimes(1);
  });
  it.each(["returned", "rejected"] as const)("preserves a newer shared-storage intent when the older context reports a %s failure", async (outcome) => {
    // Two emitted-page contexts share a controlled facade; this is not two ordinary clicks in one page.
    const storage = new Map<string, string>();
    const older = await fixture({ signedIn: false, action: "oauth", sharedStorage: storage });
    expect(older.click("signin")).toBe(true);
    expect(older.click("signin")).toBe(false);
    const newerId = "newer request & /?";
    const newer = await fixture({ signedIn: false, action: "oauth", sharedStorage: storage, requestId: newerId, clock: fixtureNow + 5 });
    expect(newer.click("signin")).toBe(true);
    expect(newer.click("signin")).toBe(false);
    expect(older.actionResults).toHaveLength(1);
    expect(newer.actionResults).toHaveLength(1);
    const saved = JSON.stringify({ id: newerId, createdAt: fixtureNow + 5 });
    expect(storage.get("scopePluginReturn")).toBe(saved);
    newer.actionResults[0].resolve({});
    await newer.actionResults[0].promise;
    await Promise.resolve();
    await failProvider(older, outcome);
    expect(storage.get("scopePluginReturn")).toBe(saved);
    expect(newer.element("signin").disabled).toBe(true);
    expect(newer.element("error").textContent).toBe("");
    expect(newer.signInWithOAuth).toHaveBeenCalledExactlyOnceWith({ provider: "google", options: { redirectTo: `${appBase}/` } });
    expect(newer.assign).not.toHaveBeenCalled();
    expect(newer.reload).not.toHaveBeenCalled();
    expectSignedOutNoDownstream(newer);
    await consumeAfterLaterSignIn(storage, fixtureNow + 100, newerId);
  });
});

describe("owned consent error messages", () => {
  const privateError = () => Object.assign(new Error("PRIVATE_PROVIDER_MESSAGE"), { status: 599, code: "PRIVATE_PROVIDER_CODE" });
  it.each(["session", "details", "grants"] as const)("hides a rejected %s lookup without downstream success", async (site) => {
    const error = privateError();
    const test = await fixture(site === "session" ? { sessionRejected: error }
      : site === "details" ? { detailsRejected: error } : { connections: true, listRejected: error });
    expect(test.element("error").textContent).toBe("Could not load this page. Please try again.");
    expect(test.element("status").textContent).toBe("");
    expect(test.getSession).toHaveBeenCalledTimes(1);
    expect(test.getAuthorizationDetails).toHaveBeenCalledTimes(site === "details" ? 1 : 0);
    expect(test.listGrants).toHaveBeenCalledTimes(site === "grants" ? 1 : 0);
    expect(test.revokeGrant).not.toHaveBeenCalled();
    test.expectNoDecision();
    expect(test.assign).not.toHaveBeenCalled();
    expect(test.reload).not.toHaveBeenCalled();
    if (site === "session") {
      for (const id of ["signin", "passwordLogin", "signout", "consent", "connections"]) expect(test.element(id).hidden).toBe(true);
    } else if (site === "details") expect(test.element("consent").hidden).toBe(true);
    else expect(test.element("grants").children).toEqual([]);
  });
  it.each(["approve", "deny"] as const)("hides a rejected %s decision and restores both buttons", async (choice) => {
    const test = await fixture();
    expect(test.click(choice)).toBe(true);
    expect(test.element("approve").disabled).toBe(true);
    expect(test.element("deny").disabled).toBe(true);
    (choice === "approve" ? test.approved : test.denied).reject(privateError());
    await settleUntil(() => !test.element("approve").disabled && !test.element("deny").disabled);
    expect(test.element("error").textContent).toBe("Could not save your choice. Please try again.");
    const selected = choice === "approve" ? test.approveAuthorization : test.denyAuthorization;
    const other = choice === "approve" ? test.denyAuthorization : test.approveAuthorization;
    expect(selected).toHaveBeenCalledExactlyOnceWith(authorizationId, { skipBrowserRedirect: true });
    expect(other).not.toHaveBeenCalled();
    expect(test.assign).not.toHaveBeenCalled();
    expect(test.reload).not.toHaveBeenCalled();
  });
  it("hides a rejected disconnect while retaining rows and deliberate retry", async () => {
    const test = await fixture({ connections: true, grants: grants() });
    const { container, first, second, secondButton } = expectTwoGrantRows(test);
    expect(test.clickElement(secondButton)).toBe(true);
    expect(secondButton.disabled).toBe(true);
    expect(test.clickElement(secondButton)).toBe(false);
    test.revocations[0].reject(privateError());
    await settleUntil(() => !secondButton.disabled);
    expect(test.element("error").textContent).toBe("Could not disconnect this application. Please try again.");
    expect(container.children).toEqual([first, second]);
    expect(test.revokeGrant).toHaveBeenCalledExactlyOnceWith({ clientId: "client-bravo" });
    expect(test.assign).not.toHaveBeenCalled();
    expect(test.reload).not.toHaveBeenCalled();
    expectConnectionsOnly(test);
  });
});

describe("owned disconnect recovery status", () => {
  it("clears a recovered status when another pending row fails later", async () => {
    const test = await fixture({ connections: true, grants: grants() });
    const { container, first, second, firstButton, secondButton } = expectTwoGrantRows(test);
    expect(test.clickElement(firstButton)).toBe(true);
    test.revocations[0].resolve({ error: new Error("Synthetic initial refusal") });
    await settleUntil(() => !firstButton.disabled);
    expect(test.clickElement(firstButton)).toBe(true);
    expect(test.clickElement(secondButton)).toBe(true);
    expect(test.revocations).toHaveLength(3);
    test.revocations[1].resolve({});
    await settleUntil(() => container.children.length === 1);
    expect(container.children).toEqual([second]);
    expect(first.parent).toBeUndefined();
    expect(test.element("error").textContent).toBe("");
    expect(test.element("status").textContent).toBe("Application disconnected.");
    test.revocations[2].resolve({ error: new Error("Synthetic later refusal") });
    await settleUntil(() => !secondButton.disabled);
    expect(test.element("status").textContent).toBe("");
    expect(test.element("error").textContent).toBe("Could not disconnect this application. Please try again.");
    expect(container.children).toEqual([second]);
    expect(test.revokeGrant.mock.calls).toEqual([
      [{ clientId: "client-alpha" }], [{ clientId: "client-alpha" }], [{ clientId: "client-bravo" }]
    ]);
    expect(test.signOut).not.toHaveBeenCalled();
    expect(test.reload).not.toHaveBeenCalled();
    expectConnectionsOnly(test);
  });

  it("keeps a newer sign-out failure visible when an earlier row retry succeeds", async () => {
    const test = await fixture({ connections: true, grants: grants(), action: "signout" });
    const { container, first, second, firstButton } = expectTwoGrantRows(test);
    expect(test.clickElement(firstButton)).toBe(true);
    test.revocations[0].resolve({ error: new Error("Synthetic initial refusal") });
    await settleUntil(() => !firstButton.disabled);
    expect(test.clickElement(firstButton)).toBe(true);
    expect(test.click("signout")).toBe(true);
    expect(test.signOut).toHaveBeenCalledExactlyOnceWith({ scope: "local" });
    test.actionResults[0].resolve({ error: new Error("Synthetic sign-out refusal") });
    await settleUntil(() => !test.element("signout").disabled);
    test.revocations[1].resolve({});
    await settleUntil(() => container.children.length === 1);
    expect(container.children).toEqual([second]);
    expect(first.parent).toBeUndefined();
    expect(test.element("status").textContent).toBe("");
    expect(test.element("error").textContent).toBe("Sign-out failed. Please try again.");
    expect(test.revokeGrant.mock.calls).toEqual([[{ clientId: "client-alpha" }], [{ clientId: "client-alpha" }]]);
    expect(test.reload).not.toHaveBeenCalled();
    expect(test.signInWithPassword).not.toHaveBeenCalled();
    expect(test.signInWithOAuth).not.toHaveBeenCalled();
    expect(test.setItem).not.toHaveBeenCalled();
    expectConnectionsOnly(test);
  });
});
