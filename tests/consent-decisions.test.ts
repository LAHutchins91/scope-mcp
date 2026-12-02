import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createContext, runInContext } from "node:vm";
import express from "express";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { installPluginAuth } from "../src/plugin-auth.js";

const appBase = "https://consent-app-fixture.invalid";
const authBase = "https://consent-auth-fixture.invalid";
const publicKey = "synthetic-public-key-not-a-credential";
const authorizationId = "fixture request & /?";
const redirectUrl = "https://assistant-fixture.invalid/return";
let html = "";
let script = "";
const unexpectedByFixture: string[][] = [];

beforeAll(async () => {
  const app = express();
  installPluginAuth(app, appBase, authBase, publicKey);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/oauth/consent`);
    expect(response.status).toBe(200);
    html = await response.text();
    const inline = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
      .filter((match) => !/\bsrc\s*=/.test(match[1]));
    expect(inline).toHaveLength(1);
    script = inline[0][2];
    expect(script).toContain("getAuthorizationDetails");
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
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

type DecisionResult = { data?: { redirect_url: string }; error?: Error };

class ElementFixture {
  textContent = "";
  onclick?: () => unknown;
  onsubmit?: unknown;
  constructor(public hidden: boolean, public disabled: boolean) {}
  set innerHTML(_value: string) { throw new Error("The consent fixture forbids HTML insertion"); }
}

async function fixture(options: {
  signedIn?: boolean;
  missingId?: boolean;
  detailsError?: Error;
  detailsRedirect?: boolean;
} = {}) {
  const unexpected: string[] = [];
  unexpectedByFixture.push(unexpected);
  function forbidden(name: string) {
    return vi.fn(() => { unexpected.push(name); throw new Error(`Unexpected fixture operation: ${name}`); });
  }
  // Only properties used by these nine scenarios are modeled. Initial attributes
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
  const approved = deferred<DecisionResult>();
  const denied = deferred<DecisionResult>();
  const approveAuthorization = vi.fn((_id: string, _options: { skipBrowserRedirect: boolean }) => approved.promise);
  const denyAuthorization = vi.fn((_id: string, _options: { skipBrowserRedirect: boolean }) => denied.promise);
  const clientName = "<img src=x onerror=unexpected()>";
  const details = {
    client: { name: clientName }, redirect_uri: redirectUrl, scope: "email offline_access",
    ...(options.detailsRedirect ? { redirect_url: redirectUrl } : {})
  };
  const getAuthorizationDetails = vi.fn(async (_id: string) => options.detailsError
    ? { error: options.detailsError }
    : { data: details });
  const getSession = vi.fn(async () => ({ data: { session: options.signedIn === false
    ? null : { user: { email: "owner@example.invalid" } } } }));
  const client = { auth: {
    getSession,
    signInWithPassword: forbidden("password sign-in"),
    signInWithOAuth: forbidden("provider sign-in"),
    signOut: forbidden("sign-out"),
    oauth: {
      getAuthorizationDetails, approveAuthorization, denyAuthorization,
      listGrants: forbidden("list grants"), revokeGrant: forbidden("revoke grant")
    }
  } };
  const createClient = vi.fn(() => client);
  const assign = vi.fn((_url: string) => {});
  const context = createContext({
    URLSearchParams,
    document: { getElementById: element, createElement: forbidden("create DOM element") },
    window: { supabase: { createClient } },
    location: {
      origin: appBase, pathname: "/oauth/consent",
      search: options.missingId ? "" : `?${new URLSearchParams({ authorization_id: authorizationId })}`,
      assign, reload: forbidden("reload")
    },
    sessionStorage: { getItem: forbidden("storage read"), setItem: forbidden("storage write"), removeItem: forbidden("storage remove") },
    fetch: forbidden("network fetch")
  });
  // Runs the actual emitted async IIFE; the external CDN script is never loaded.
  await runInContext(script, context, { timeout: 1_000 });
  expect(createClient).toHaveBeenCalledExactlyOnceWith(authBase, publicKey);
  expect(getSession).toHaveBeenCalledTimes(1);
  function expectNoDecision() {
    expect(approveAuthorization).not.toHaveBeenCalled();
    expect(denyAuthorization).not.toHaveBeenCalled();
  }
  function click(id: string) {
    const target = element(id);
    if (target.hidden || target.disabled) return false;
    if (!target.onclick) throw new Error(`No click handler: ${id}`);
    target.onclick();
    return true;
  }
  return { element, click, assign, getAuthorizationDetails, approveAuthorization, denyAuthorization,
    approved, denied, clientName, expectNoDecision };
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

describe("isolated emitted consent decisions", () => {
  it("shows sign-in while signed out without fetching details or making a decision", async () => {
    const test = await fixture({ signedIn: false });
    expect(test.element("signin").hidden).toBe(false);
    expect(test.element("passwordLogin").hidden).toBe(false);
    expect(test.element("consent").hidden).toBe(true);
    expect(test.getAuthorizationDetails).not.toHaveBeenCalled();
    test.expectNoDecision();
    expect(test.assign).not.toHaveBeenCalled();
  });

  it("requires an authorization id before details or decisions", async () => {
    const test = await fixture({ missingId: true });
    expect(test.element("error").textContent).toBe("Open Scope from your assistant to start a new authorization request.");
    expect(test.element("signout").hidden).toBe(false);
    expect(test.element("consent").hidden).toBe(true);
    expect(test.getAuthorizationDetails).not.toHaveBeenCalled();
    test.expectNoDecision();
    expect(test.assign).not.toHaveBeenCalled();
  });

  it("renders current details as text without an implicit approval or denial", async () => {
    const test = await fixture();
    expect(test.getAuthorizationDetails).toHaveBeenCalledExactlyOnceWith(authorizationId);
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
    expect(test.assign).toHaveBeenCalledExactlyOnceWith(redirectUrl);
    expect(test.element("consent").hidden).toBe(true);
    test.expectNoDecision();
  });

  it("shows a details failure without deciding or navigating", async () => {
    const test = await fixture({ detailsError: new Error("Synthetic details refusal") });
    expect(test.getAuthorizationDetails).toHaveBeenCalledExactlyOnceWith(authorizationId);
    expect(test.element("error").textContent).toBe("Synthetic details refusal");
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
    expect(test.element("error").textContent).toBe("Synthetic decision refusal");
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
