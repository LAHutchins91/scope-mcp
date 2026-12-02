import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import crypto from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express, { type Express, type Request } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PRO_REQUIRED, SIGN_IN_REQUIRED } from "../src/access.js";
import scopeApp, { createApp, type ScopeDeps } from "../src/app.js";
import { protectedResourceMetadata } from "../src/plugin-auth.js";
import { createFileScopeStore, createSupabaseScopeStore, type Engagement, type Profile } from "../src/scope-store.js";
import { SCOPE_TOOL_NAMES } from "../src/scope-tools.js";

const servers: Server[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  })));
});

async function listen(app: Express): Promise<string> {
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

async function deps(status = "none"): Promise<ScopeDeps & { file: string }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "scope-"));
  const file = path.join(dir, "scope.json");
  const store = createFileScopeStore(file);
  await store.updateProfile("user-1", { subscriptionStatus: status });
  const appBaseUrl = "http://127.0.0.1:3000";
  return {
    file,
    appBaseUrl,
    supabaseUrl: "https://example.supabase.co",
    supabaseAnonKey: "public-anon",
    stripeSecretKey: "sk_test",
    stripeWebhookSecret: "whsec_test",
    stripePriceMonthly: "catalog_monthly",
    stripePriceYearly: "catalog_yearly",
    store,
    authenticate: async (req: Request) => {
      const header = req.header("authorization") ?? "";
      if (header !== "Bearer good-token") throw new Error("Authentication required");
      return { user: { id: "user-1", email: "freelancer@example.com" }, token: "good-token" };
    },
    validateClaims: (token: string) => {
      if (token !== "good-token") throw new Error("Reconnect Scope");
    }
  };
}

function mcpHeaders(origin?: string): Record<string, string> {
  return {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...(origin ? { origin } : {})
  };
}

function postMcp(url: string, accept: string | undefined, body: unknown): Promise<{ status: number; text: string; contentType: string | undefined }> {
  const payload = JSON.stringify(body);
  const target = new URL(url);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(payload))
  };
  if (accept !== undefined) headers.accept = accept;
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port,
      path: target.pathname,
      method: "POST",
      headers
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode ?? 0,
        text: Buffer.concat(chunks).toString("utf8"),
        contentType: typeof res.headers["content-type"] === "string" ? res.headers["content-type"] : undefined
      }));
    });
    req.on("error", reject);
    req.end(payload);
  });
}

describe("HTTP MCP", () => {
  it("default-exports the Express app so Vercel can serve tools/list", async () => {
    expect(typeof scopeApp).toBe("function");
    expect(typeof scopeApp.listen).toBe("function");
    const url = await listen(scopeApp);
    const response = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: mcpHeaders(),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    });
    expect(response.status).toBe(200);
    const body = await response.json() as { result: { tools: Array<{ name: string }> } };
    expect(body.result.tools.map((tool) => tool.name).sort()).toEqual([...SCOPE_TOOL_NAMES].sort());
  });

  it("returns Scope tools from tools/list without a credential", async () => {
    const options = await deps();
    const url = await listen(createApp(options));
    const response = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: mcpHeaders(),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
    });
    expect(response.status).toBe(200);
    const body = await response.json() as { result: { tools: Array<{ name: string }> } };
    expect(body.result.tools.map((tool) => tool.name).sort()).toEqual([...SCOPE_TOOL_NAMES].sort());
  });

  it("lists tools when Accept is missing or lists only one media type", async () => {
    const options = await deps();
    const url = await listen(createApp(options));
    const listBody = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    for (const accept of [undefined, "application/json", "*/*", "text/event-stream"]) {
      const response = await postMcp(`${url}/mcp`, accept, listBody);
      expect(response.status, accept ?? "(missing)").toBe(200);
      expect(response.contentType).toMatch(/application\/json/);
      const body = JSON.parse(response.text) as { result: { tools: Array<{ name: string }> } };
      expect(body.result.tools.map((tool) => tool.name).sort()).toEqual([...SCOPE_TOOL_NAMES].sort());
    }

    const dual = await postMcp(`${url}/mcp`, "application/json, text/event-stream", { ...listBody, id: 2 });
    expect(dual.status).toBe(200);
    const dualBody = JSON.parse(dual.text) as { result: { tools: Array<{ name: string }> } };
    expect(dualBody.result.tools.map((tool) => tool.name).sort()).toEqual([...SCOPE_TOOL_NAMES].sort());

    const anonymous = await postMcp(`${url}/mcp`, "application/json", {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "list_engagements", arguments: {} }
    });
    expect(anonymous.status).toBe(401);
    expect(JSON.parse(anonymous.text)).toEqual({ error: SIGN_IN_REQUIRED });
  });

  it("requires OAuth and an active trial before a tool call", async () => {
    const locked = await deps("none");
    const lockedUrl = await listen(createApp(locked));
    const anonymous = await fetch(`${lockedUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders(),
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_engagements", arguments: {} } })
    });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("www-authenticate")).toContain("/.well-known/oauth-protected-resource/mcp");
    await expect(anonymous.json()).resolves.toEqual({ error: SIGN_IN_REQUIRED });

    const forbidden = await fetch(`${lockedUrl}/mcp`, {
      method: "POST",
      headers: { ...mcpHeaders(), authorization: "Bearer good-token" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_engagements", arguments: {} } })
    });
    expect(forbidden.status).toBe(403);
    const forbiddenBody = await forbidden.json() as { error: string; access_information: string };
    expect(forbiddenBody.error).toBe(PRO_REQUIRED);
    expect(forbiddenBody.access_information).toBe("http://127.0.0.1:3000/access");

    const open = await deps("trialing");
    const openUrl = await listen(createApp(open));
    const allowed = await fetch(`${openUrl}/mcp`, {
      method: "POST",
      headers: { ...mcpHeaders("https://chatgpt.com"), authorization: "Bearer good-token" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "create_engagement", arguments: { clientName: "Ada", title: "Audit", currency: "GBP" } }
      })
    });
    expect(allowed.status).toBe(200);
    const allowedBody = await allowed.json() as { result: { content: Array<{ text: string }> } };
    expect(allowedBody.result.content[0]?.text).toContain("Audit");

    const evil = await fetch(`${openUrl}/mcp`, {
      method: "POST",
      headers: mcpHeaders("https://evil.example"),
      body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" })
    });
    expect(evil.status).toBe(403);
  });

  it("advertises OAuth metadata and applies a trial from the billing webhook", async () => {
    const options = await deps("none");
    const url = await listen(createApp(options));
    const metadata = await fetch(`${url}/.well-known/oauth-protected-resource/mcp`);
    expect(await metadata.json()).toEqual(protectedResourceMetadata(options.appBaseUrl, options.supabaseUrl));

    const payload = JSON.stringify({
      type: "customer.subscription.updated",
      data: {
        object: {
          id: "sub_1",
          customer: "cus_1",
          status: "trialing",
          cancel_at_period_end: false,
          items: { data: [{ price: { id: options.stripePriceMonthly } }] },
          metadata: { scope_user_id: "user-1" }
        }
      }
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = crypto.createHmac("sha256", options.stripeWebhookSecret).update(`${timestamp}.${payload}`).digest("hex");
    const webhook = await fetch(`${url}/billing/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": `t=${timestamp},v1=${signature}` },
      body: payload
    });
    expect(webhook.status).toBe(200);
    expect((await options.store.getProfile("user-1")).subscriptionStatus).toBe("trialing");

    // Every app on the shared Stripe account receives every event; other apps' events must not touch this profile.
    const signed = async (event: unknown) => {
      const body = JSON.stringify(event);
      const t = Math.floor(Date.now() / 1000);
      const sig = crypto.createHmac("sha256", options.stripeWebhookSecret).update(`${t}.${body}`).digest("hex");
      const response = await fetch(`${url}/billing/webhook`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": `t=${t},v1=${sig}` }, body });
      expect(response.status).toBe(200);
    };
    await signed({ type: "customer.subscription.deleted", data: { object: { id: "sub_other", customer: "cus_other", status: "canceled", items: { data: [{ price: { id: "price_other_app" } }] }, metadata: { scope_user_id: "user-1" } } } });
    await signed({ type: "customer.subscription.deleted", data: { object: { id: "sub_mix", customer: "cus_other", status: "canceled", items: { data: [{ price: options.stripePriceMonthly }, { price: "price_other_app" }] }, metadata: { scope_user_id: "user-1" } } } });
    await signed({ type: "checkout.session.completed", data: { object: { client_reference_id: "user-1", customer: "cus_other", subscription: "sub_other", success_url: "https://other-app.vercel.app/?checkout=success", metadata: { supabase_user_id: "user-1" } } } });
    const after = await options.store.getProfile("user-1");
    expect(after.subscriptionStatus).toBe("trialing");
    expect(after.stripeCustomerId).toBe("cus_1");
    expect(after.stripeSubscriptionId).toBe("sub_1");
    await signed({ type: "checkout.session.completed", data: { object: { client_reference_id: "user-1", customer: "cus_1", subscription: "sub_2", success_url: `${options.appBaseUrl}/?checkout=success`, metadata: { scope_user_id: "user-1" } } } });
    expect((await options.store.getProfile("user-1")).stripeSubscriptionId).toBe("sub_2");

    const health = await fetch(`${url}/health`);
    expect(await health.json()).toMatchObject({ ok: true, service: "scope", oauthConfigured: true, billingConfigured: true });
  });

  it.each([
    { type: "customer.subscription.updated", id: "evt_failure_fixture" },
    { type: "checkout.session.completed", id: "evt_failure_fixture" },
    { type: "customer.subscription.updated", id: "evt_a" },
    ...["checkout.session.completed", "customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted"]
      .map((type) => ({ type, id: `evt_${"x".repeat(128)}` }))
  ])("returns a safe retryable failure for $type (id=$id)", async ({ type, id }) => {
    const options = await deps();
    const save = vi.spyOn(options.store, "updateProfile").mockRejectedValueOnce(new Error("synthetic-private-store-detail"));
    const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
    const url = await listen(createApp(options));
    const payload = JSON.stringify({ id, type, data: { object: {
      id: "sub_fixture", customer: "cus_fixture", subscription: "sub_fixture", status: "active",
      success_url: `${options.appBaseUrl}/?checkout=success`,
      items: { data: [{ price: options.stripePriceMonthly }] }, metadata: { scope_user_id: "user-1" }
    } } });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = crypto.createHmac("sha256", options.stripeWebhookSecret).update(`${timestamp}.${payload}`).digest("hex");
    const send = (signatureValue: string) => fetch(`${url}/billing/webhook`, {
      method: "POST", headers: { "content-type": "application/json", "stripe-signature": `t=${timestamp},v1=${signatureValue}` }, body: payload
    });
    const invalid = await send("0".repeat(signature.length));
    expect(invalid.status).toBe(400);
    expect(save).not.toHaveBeenCalled();
    expect(diagnostic).not.toHaveBeenCalled();
    const failed = await send(signature);
    expect(failed.status).toBe(503);
    expect(await failed.text()).toBe("Webhook could not be processed");
    expect(diagnostic.mock.calls).toEqual([[`Scope webhook store update failed. event_id=${id} event_type=${type}`]]);
    expect(save).toHaveBeenCalledTimes(1);
    expect((await options.store.getProfile("user-1")).subscriptionStatus).toBe("none");
    const retried = await send(signature);
    expect(retried.status).toBe(200);
    expect(await retried.json()).toEqual({ received: true });
    expect(save).toHaveBeenCalledTimes(2);
    expect(diagnostic).toHaveBeenCalledTimes(1);
  });

  it.each(["xevt_abc", "evt_a-b", "evt_", undefined, { private: "payload-detail" }, "evt_bad\nprivate-detail", "evt_bad\r", "evt_bad\u2028", "evt_bad\u2029", `evt_${"x".repeat(129)}`])("omits malformed or oversized event IDs from failure diagnostics (%j)", async (id) => {
    const options = await deps();
    vi.spyOn(options.store, "updateProfile").mockRejectedValue(new Error("private-store-error"));
    const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
    const url = await listen(createApp(options));
    const payload = JSON.stringify({ id, type: "customer.subscription.updated", data: { object: {
      id: "sub_private", status: "active", items: { data: [{ price: options.stripePriceMonthly }] },
      metadata: { scope_user_id: "user-1", private: "private-payload-detail" }
    } } });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = crypto.createHmac("sha256", options.stripeWebhookSecret).update(`${timestamp}.${payload}`).digest("hex");
    const response = await fetch(`${url}/billing/webhook`, {
      method: "POST", headers: { "content-type": "application/json", "stripe-signature": `t=${timestamp},v1=${signature}` }, body: payload
    });
    expect(response.status).toBe(503);
    expect(await response.text()).toBe("Webhook could not be processed");
    expect(diagnostic.mock.calls).toEqual([["Scope webhook store update failed. event_id=unavailable event_type=customer.subscription.updated"]]);
  });

  it.each(["customer.subscription.updated", "checkout.session.completed"])("preserves committed state after a lost save response and signed %s redelivery", async (type) => {
    // Local HTTP RPC fixture: exercise the real store transport and webhook.
    // The fixture commits the document, then closes the socket without a response.
    type Doc = { version: 1; profiles: Record<string, Profile>; engagements: Record<string, Engagement[]>; supportRequests: unknown[] };
    let row: { doc: Doc; revision: number } | null = null;
    let dropNextResponse = false;
    let saves = 0;
    let commits = 0;
    const rpc = express();
    rpc.use(express.json());
    rpc.post("/rest/v1/rpc/scope_store_load", (_req, res) => { res.json(row); });
    rpc.post("/rest/v1/rpc/scope_store_save", (req, res) => {
      saves++;
      if (req.body.p_id !== "main") { res.status(400).end(); return; }
      if (req.body.p_expected_revision !== (row?.revision ?? 0)) {
        res.json({ ok: false, conflict: true }); return;
      }
      row = { doc: structuredClone(req.body.p_doc), revision: (row?.revision ?? 0) + 1 };
      commits++;
      if (dropNextResponse) { dropNextResponse = false; res.destroy(); return; }
      res.json({ ok: true, revision: row.revision });
    });
    const rpcUrl = await listen(rpc);
    const newStore = () => createSupabaseScopeStore({ supabaseUrl: rpcUrl, serviceRoleKey: "synthetic-local-key" });
    const store = newStore();
    await store.updateProfile("user-1", { subscriptionStatus: "none" });
    await store.updateProfile("other-user", { subscriptionStatus: "trialing", stripeCustomerId: "cus_unrelated" });
    await store.createEngagement("user-1", { clientName: "Fixture", title: "Preserved work", currency: "USD" });
    const snapshot = (): { doc: Doc; revision: number } => structuredClone(row!);
    const before = snapshot();
    const expected = structuredClone(before.doc);
    expected.profiles["user-1"] = {
      ...expected.profiles["user-1"], stripeCustomerId: "cus_fixture", stripeSubscriptionId: "sub_fixture",
      ...(type === "customer.subscription.updated" ? {
        subscriptionStatus: "active", currentPeriodEnd: "2030-01-01T00:00:00.000Z", cancelAtPeriodEnd: false
      } : {})
    };
    saves = 0; commits = 0;
    const options = await deps();
    const url = await listen(createApp({ ...options, store }));
    const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
    const payload = JSON.stringify({ id: "evt_commit_response_lost", type, data: { object: {
      id: "sub_fixture", customer: "cus_fixture", subscription: "sub_fixture", status: "active",
      current_period_end: 1893456000, cancel_at_period_end: false,
      success_url: `${options.appBaseUrl}/?checkout=success`,
      items: { data: [{ price: options.stripePriceMonthly }] }, metadata: { scope_user_id: "user-1" }
    } } });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = crypto.createHmac("sha256", options.stripeWebhookSecret).update(`${timestamp}.${payload}`).digest("hex");
    const send = (baseUrl: string) => fetch(`${baseUrl}/billing/webhook`, {
      method: "POST", headers: { "content-type": "application/json", "stripe-signature": `t=${timestamp},v1=${signature}` }, body: payload
    });
    dropNextResponse = true;
    const failed = await send(url);
    expect(failed.status).toBe(503);
    expect(await failed.text()).toBe("Webhook could not be processed");
    expect(saves).toBe(1); expect(commits).toBe(1);
    expect(snapshot()).toEqual({ revision: before.revision + 1, doc: expected });
    expect(diagnostic).toHaveBeenCalledTimes(1);

    // Resend the exact signed event through a fresh app/store instance, so no
    // in-process memo can masquerade as durable recovery. Profile set repeats;
    // this proves identical final data, not exactly-once event processing.
    const retryStore = newStore();
    const retryUrl = await listen(createApp({ ...options, store: retryStore }));
    const retry = await send(retryUrl);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ received: true });
    expect(saves).toBe(2); expect(commits).toBe(2);
    expect(snapshot()).toEqual({ revision: before.revision + 2, doc: expected });
    expect(await retryStore.getProfile("user-1")).toEqual(expected.profiles["user-1"]);
    expect(diagnostic).toHaveBeenCalledTimes(1);
  });

  it("serves the OpenAI domain challenge as plain text and a Continuity-grade privacy page", async () => {
    const previous = process.env.OPENAI_APPS_CHALLENGE;
    const options = await deps();
    const url = await listen(createApp(options));
    try {
      delete process.env.OPENAI_APPS_CHALLENGE;
      const missing = await fetch(`${url}/.well-known/openai-apps-challenge`);
      expect(missing.status).toBe(404);
      expect(missing.headers.get("content-type")).toMatch(/text\/plain/);
      const missingBody = await missing.text();
      expect(missingBody).toBe("Verification is not configured.");
      expect(missingBody).not.toContain("<");

      process.env.OPENAI_APPS_CHALLENGE = "portal-token-value";
      const present = await fetch(`${url}/.well-known/openai-apps-challenge`);
      expect(present.status).toBe(200);
      expect(present.headers.get("content-type")).toMatch(/text\/plain/);
      expect(await present.text()).toBe("portal-token-value");

      const privacy = await fetch(`${url}/privacy`);
      expect(privacy.status).toBe(200);
      expect(privacy.headers.get("content-type")).toMatch(/text\/html/);
      const html = await privacy.text();
      for (const section of [
        "Effective October 5, 2026",
        "Ouroboros Apps",
        "Lawrence Hutchins",
        "href=\"/support\"",
        "Information we process",
        "Why and where",
        "Control and retention",
        "Security and changes",
        "do not sell scope records",
        "ChatGPT",
        "Claude",
        "Gemini",
        "Grok",
        "Cursor",
        "Supabase",
        "Stripe",
        "Google"
      ]) {
        expect(html).toContain(section);
      }
      expect(html).not.toMatch(/\$\d/);

      const home = await fetch(`${url}/`);
      const homeHtml = await home.text();
      expect(homeHtml).toContain("Continue with Google");
      expect(homeHtml).toContain('provider:"google"');
    } finally {
      if (previous === undefined) delete process.env.OPENAI_APPS_CHALLENGE;
      else process.env.OPENAI_APPS_CHALLENGE = previous;
    }
  });
});
