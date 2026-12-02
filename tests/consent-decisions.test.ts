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
type GrantFixture = { client: { id: string; name?: string } };

class ElementFixture {
  textContent = "";
  onclick?: () => unknown;
  onsubmit?: unknown;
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
  signedIn?: boolean;
  sessionError?: Error;
  missingId?: boolean;
  detailsError?: Error;
  detailsRedirect?: boolean;
  connections?: boolean;
  grants?: GrantFixture[];
  wrappedGrants?: boolean;
  listError?: Error;
} = {}) {
  const unexpected: string[] = [];
  unexpectedByFixture.push(unexpected);
  function rejectUnexpected(name: string): never {
    unexpected.push(name);
    throw new Error(`Unexpected fixture operation: ${name}`);
  }
  function forbidden(name: string) { return vi.fn(() => rejectUnexpected(name)); }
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
  const approved = deferred<DecisionResult>();
  const denied = deferred<DecisionResult>();
  const approveAuthorization = vi.fn((_id: string, _options: { skipBrowserRedirect: boolean }) => approved.promise);
  const denyAuthorization = vi.fn((_id: string, _options: { skipBrowserRedirect: boolean }) => denied.promise);
  const revocations: Array<ReturnType<typeof deferred<{ error?: Error }>>> = [];
  const listGrants = vi.fn(async () => {
    if (!options.connections) rejectUnexpected("list grants in consent");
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
  const getAuthorizationDetails = vi.fn(async (_id: string) => options.detailsError
    ? { error: options.detailsError }
    : { data: details });
  const getSession = vi.fn(async () => ({ error: options.sessionError, data: { session: options.signedIn === false
    ? null : { user: { email: "owner@example.invalid" } } } }));
  const client = { auth: {
    getSession,
    signInWithPassword: forbidden("password sign-in"),
    signInWithOAuth: forbidden("provider sign-in"),
    signOut: forbidden("sign-out"),
    oauth: {
      getAuthorizationDetails, approveAuthorization, denyAuthorization,
      listGrants, revokeGrant
    }
  } };
  const createClient = vi.fn(() => client);
  const assign = vi.fn((_url: string) => {});
  const context = createContext({
    URLSearchParams,
    document: { getElementById: element, createElement: (tag: string) => {
      if (!options.connections || !["div", "p", "button"].includes(tag)) rejectUnexpected(`create DOM element ${tag}`);
      return new ElementFixture(false, false, tag);
    } },
    window: { supabase: { createClient } },
    location: {
      origin: appBase, pathname: options.connections ? "/connections" : "/oauth/consent",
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
  function clickElement(target: ElementFixture) {
    if (target.hidden || target.disabled) return false;
    if (!target.onclick) throw new Error("No click handler on fixture element");
    target.onclick();
    return true;
  }
  function click(id: string) { return clickElement(element(id)); }
  return { element, click, clickElement, assign, getAuthorizationDetails, approveAuthorization, denyAuthorization,
    approved, denied, clientName, expectNoDecision, listGrants, revokeGrant, revocations };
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
  it("stops after a session failure without revealing controls or invoking downstream Auth", async () => {
    const test = await fixture({ sessionError: new Error("Synthetic session refusal") });
    expect(test.element("error").textContent).toBe("Synthetic session refusal");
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
    expect(test.element("error").textContent).toBe("Synthetic details refusal");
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
    expect(test.element("error").textContent).toBe("Synthetic decision refusal");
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
    expect(test.element("error").textContent).toBe("Synthetic list refusal");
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
    expectConnectionsOnly(test);
  });

  it("removes the failed connection and clears its own error after a successful retry", async () => {
    const test = await fixture({ connections: true, grants: grants() });
    const { container, first, second, firstButton, secondButton } = expectTwoGrantRows(test);
    expect(test.clickElement(secondButton)).toBe(true);
    test.revocations[0].resolve({ error: new Error("Synthetic revoke refusal") });
    await settleUntil(() => !secondButton.disabled);
    expect(test.element("error").textContent).toBe("Synthetic revoke refusal");
    expect(container.children).toEqual([first, second]);
    expect(firstButton.disabled).toBe(false);
    expect(test.revokeGrant).toHaveBeenCalledExactlyOnceWith({ clientId: "client-bravo" });
    expect(test.clickElement(secondButton)).toBe(true);
    expect(secondButton.disabled).toBe(true);
    expect(test.clickElement(secondButton)).toBe(false);
    expect(test.revocations).toHaveLength(2);
    expect(test.revocations[1]).not.toBe(test.revocations[0]);
    expect(container.children).toEqual([first, second]);
    expect(test.element("error").textContent).toBe("Synthetic revoke refusal");
    test.revocations[1].resolve({});
    await settleUntil(() => container.children.length === 1);
    expect(container.children).toEqual([first]);
    expect(second.parent).toBeUndefined();
    expect(firstButton.disabled).toBe(false);
    expect(test.element("error").textContent).toBe("");
    expect(test.revokeGrant.mock.calls).toEqual([[{ clientId: "client-bravo" }], [{ clientId: "client-bravo" }]]);
    expectConnectionsOnly(test);
  });

  it("keeps a newer row failure when an earlier failed row's pending retry succeeds", async () => {
    const test = await fixture({ connections: true, grants: grants() });
    const { container, first, second, firstButton, secondButton } = expectTwoGrantRows(test);
    expect(test.clickElement(firstButton)).toBe(true);
    test.revocations[0].resolve({ error: new Error("Synthetic alpha refusal") });
    await settleUntil(() => !firstButton.disabled);
    expect(test.element("error").textContent).toBe("Synthetic alpha refusal");
    expect(test.clickElement(firstButton)).toBe(true);
    expect(test.clickElement(secondButton)).toBe(true);
    expect(test.revocations).toHaveLength(3);
    test.revocations[2].resolve({ error: new Error("Synthetic newer bravo refusal") });
    await settleUntil(() => !secondButton.disabled);
    expect(firstButton.disabled).toBe(true);
    expect(container.children).toEqual([first, second]);
    expect(test.element("error").textContent).toBe("Synthetic newer bravo refusal");
    test.revocations[1].resolve({});
    await settleUntil(() => container.children.length === 1);
    expect(container.children).toEqual([second]);
    expect(first.parent).toBeUndefined();
    expect(secondButton.disabled).toBe(false);
    expect(test.element("error").textContent).toBe("Synthetic newer bravo refusal");
    expect(test.revokeGrant.mock.calls).toEqual([
      [{ clientId: "client-alpha" }], [{ clientId: "client-alpha" }], [{ clientId: "client-bravo" }]
    ]);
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
    expect(test.element("error").textContent).toBe("Synthetic alpha refusal");
    test.revocations[1].resolve({});
    await settleUntil(() => container.children.length === 1);
    expect(container.children).toEqual([first]);
    expect(second.parent).toBeUndefined();
    expect(firstButton.disabled).toBe(false);
    expect(test.element("error").textContent).toBe("Synthetic alpha refusal");
    expect(test.revokeGrant.mock.calls).toEqual([[{ clientId: "client-alpha" }], [{ clientId: "client-bravo" }]]);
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
      expect(test.element("error").textContent).toBe(message);
    }
    expect(test.clickElement(secondButton)).toBe(true);
    expect(test.revocations).toHaveLength(3);
    expect(test.element("error").textContent).toBe("Synthetic second refusal");
    test.revocations[2].resolve({});
    await settleUntil(() => container.children.length === 1);
    expect(container.children).toEqual([first]);
    expect(second.parent).toBeUndefined();
    expect(firstButton.disabled).toBe(false);
    expect(test.element("error").textContent).toBe("");
    expect(test.revokeGrant.mock.calls).toEqual(Array.from({ length: 3 }, () => [{ clientId: "client-bravo" }]));
    expectConnectionsOnly(test);
  });
});
