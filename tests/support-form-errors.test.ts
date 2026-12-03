import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createContext, runInContext } from "node:vm";
import express from "express";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { installPublicPages } from "../src/public-pages.js";

let html = "";
let script = "";
const checks: Array<() => void> = [];
const email = "support-fixture@example.invalid";
const message = "Synthetic support request with no private account data.";
const ownedFailure = "Could not send your request. Please try again.";
const privateError = () => Object.assign(new Error("PRIVATE_TRANSPORT_MESSAGE"), { code: "PRIVATE_CODE", status: 599 });

beforeAll(async () => {
  const app = express();
  installPublicPages(app, "https://support-fixture.invalid", "", "");
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/support`);
    expect(response.status).toBe(200);
    html = await response.text();
    const inline = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(inline).toHaveLength(1);
    expect(inline[0][1]).not.toMatch(/\bsrc\s*=/);
    script = inline[0][2];
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
afterEach(() => { for (const check of checks.splice(0)) check(); });

function deferred<T>() {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (error: Error) => void;
  let settled = false;
  const promise = new Promise<T>((resolve, reject) => { resolvePromise = resolve; rejectPromise = reject; });
  return { promise, get settled() { return settled; }, resolve(value: T) {
    if (settled) throw new Error("Fixture already settled");
    settled = true; resolvePromise(value);
  }, reject(error: Error) {
    if (settled) throw new Error("Fixture already settled");
    settled = true; rejectPromise(error);
  } };
}
type ResponseFixture = { ok: boolean; status: number; json: () => Promise<unknown> };

function fixture() {
  const unexpected: string[] = [];
  function forbidden(operation: string): never { unexpected.push(operation); throw new Error(`Unexpected ${operation}`); }
  const formMarkup = /<form\b[^>]*id="support"[^>]*>([\s\S]*?)<\/form>/.exec(html)?.[1];
  expect(formMarkup).toBeDefined();
  expect(formMarkup).toMatch(/<input\b[^>]*name="email"[^>]*type="email"[^>]*required/);
  expect(formMarkup).toMatch(/<textarea\b[^>]*name="message"[^>]*required/);
  const buttonAttrs = /<button\b([^>]*)>/.exec(formMarkup!)?.[1];
  expect(buttonAttrs).toBeDefined();
  const button = { disabled: /\bdisabled(?:\s|=|$)/.test(buttonAttrs!) };
  const status = { textContent: "", set innerHTML(_value: string) { forbidden("HTML insertion"); } };
  expect(html).toContain('<p id="message" role="status"></p>');
  const form = {
    email: { value: email }, message: { value: message },
    onsubmit: undefined as undefined | ((this: unknown, event: { preventDefault: () => void }) => Promise<void>),
    querySelector: (selector: string) => selector === "button" ? button : forbidden(`selector ${selector}`),
    reset: vi.fn(() => { form.email.value = ""; form.message.value = ""; })
  };
  const requests: Array<ReturnType<typeof deferred<ResponseFixture>>> = [];
  const bodies: Array<ReturnType<typeof deferred<unknown>>> = [];
  const fetchMock = vi.fn((url: string, init: unknown) => {
    expect(url).toBe("/api/support");
    expect(init).toEqual({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, message }) });
    if (url !== "/api/support") return forbidden(`network ${url}`);
    const pending = deferred<ResponseFixture>(); requests.push(pending); return pending.promise;
  });
  const navigation = new Proxy({}, { get: (_target, property) => forbidden(`navigation ${String(property)}`), set: () => forbidden("navigation assignment") });
  runInContext(script, createContext({ document: { getElementById: (id: string) => id === "support" ? form : id === "message" ? status : forbidden(`DOM ${id}`) }, fetch: fetchMock, location: navigation }), { timeout: 1_000 });
  expect(form.onsubmit).toBeTypeOf("function");
  expect(fetchMock).not.toHaveBeenCalled();
  const preventDefault = vi.fn();
  function click() {
    if (button.disabled) return false;
    return form.onsubmit!.call(form, { preventDefault });
  }
  function begin() {
    const before = requests.length;
    const completion = click();
    if (completion === false) throw new Error("Submission button unexpectedly disabled");
    expect(button.disabled).toBe(true);
    expect(requests).toHaveLength(before + 1);
    expect(preventDefault).toHaveBeenCalledTimes(before + 1);
    expect(click()).toBe(false); // A second button click is unavailable while pending.
    expect(requests).toHaveLength(before + 1);
    return completion;
  }
  async function respond(index: number, ok: boolean) {
    const body = deferred<unknown>(); bodies.push(body);
    const json = vi.fn(() => body.promise);
    requests[index].resolve({ ok, status: ok ? 200 : 599, json });
    await requests[index].promise;
    await vi.waitFor(() => expect(json).toHaveBeenCalledTimes(1));
    expect(json).toHaveBeenCalledExactlyOnceWith();
    expect(button.disabled).toBe(true);
    return body;
  }
  function expectFailure() {
    expect(status.textContent).toBe(ownedFailure);
    expect(button.disabled).toBe(false);
    expect(form.email.value).toBe(email);
    expect(form.message.value).toBe(message);
    expect(form.reset).not.toHaveBeenCalled();
  }
  checks.push(() => {
    expect(unexpected).toEqual([]);
    for (const pending of [...requests, ...bodies]) expect(pending.settled).toBe(true);
  });
  return { form, button, status, begin, respond, requests, fetchMock, expectFailure };
}

describe("owned support-form error display", () => {
  it("hides returned server error details and preserves the entered request", async () => {
    const test = fixture(); const completion = test.begin();
    const body = await test.respond(0, false);
    body.resolve({ error: "PRIVATE_SERVER_MESSAGE", code: "PRIVATE_CODE", status: 599, id: "must-not-display" });
    await completion; test.expectFailure();
    expect(test.fetchMock).toHaveBeenCalledTimes(1);
  });
  it("hides a rejected fetch and restores the submission button", async () => {
    const test = fixture(); const completion = test.begin();
    test.requests[0].reject(privateError());
    await completion; test.expectFailure();
    expect(test.fetchMock).toHaveBeenCalledTimes(1);
  });
  it.each([true, false])("hides a rejected JSON body with HTTP success=%s", async (ok) => {
    const test = fixture(); const completion = test.begin();
    const body = await test.respond(0, ok); body.reject(privateError());
    await completion; test.expectFailure();
    expect(test.fetchMock).toHaveBeenCalledTimes(1);
  });
  it("preserves successful reference copy, resets the fields and re-enables submission", async () => {
    const test = fixture(); const completion = test.begin();
    const body = await test.respond(0, true); body.resolve({ id: "synthetic-ticket" });
    await completion;
    expect(test.status.textContent).toBe("Request received. Reference: synthetic-ticket");
    expect(test.form.reset).toHaveBeenCalledTimes(1);
    expect(test.form.email.value).toBe(""); expect(test.form.message.value).toBe("");
    expect(test.button.disabled).toBe(false);
    expect(test.fetchMock).toHaveBeenCalledTimes(1);
  });
  it("keeps the request after failure and sends it only on a deliberate successful retry", async () => {
    const test = fixture(); const first = test.begin();
    test.requests[0].reject(privateError()); await first; test.expectFailure();
    expect(test.fetchMock).toHaveBeenCalledTimes(1);
    const second = test.begin();
    expect(test.status.textContent).toBe(ownedFailure);
    const body = await test.respond(1, true); body.resolve({ id: "retry-ticket" }); await second;
    expect(test.status.textContent).toBe("Request received. Reference: retry-ticket");
    expect(test.form.reset).toHaveBeenCalledTimes(1);
    expect(test.form.email.value).toBe(""); expect(test.form.message.value).toBe("");
    expect(test.button.disabled).toBe(false);
    expect(test.fetchMock).toHaveBeenCalledTimes(2);
  });
});
