import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, type ScopeDeps } from "../src/app.js";

const servers: Server[] = [];
const userId = "fake_authenticated_user";
const customer = "fake_owned_customer";
const baseUrl = "https://scope-route-fixture.invalid";
const upstreamError = "private fake_provider_error fake_upstream_customer";
type Route = "checkout" | "portal";
type Plan = "monthly" | "annual";

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => error ? reject(error) : resolve());
  })));
  vi.restoreAllMocks();
});

async function fixture(options: {
  authFailure?: boolean;
  providerFailure?: boolean;
  providerStatus?: 402;
  customer?: string | null;
  config?: Partial<Pick<ScopeDeps, "stripeSecretKey" | "stripePriceMonthly" | "stripePriceYearly">>;
} = {}) {
  const getProfile = vi.fn(async (id: string) => {
    if (id !== userId) throw new Error("Wrong fixture owner");
    return { stripeCustomerId: options.customer === undefined ? customer : options.customer };
  });
  const authenticate = vi.fn(async () => {
    if (options.authFailure) throw new Error("private fake_auth_error");
    return { user: { id: userId, email: "owner@example.invalid" }, token: "synthetic-auth-fixture" };
  });
  const providerCalls: Array<{ path: string; form: URLSearchParams }> = [];
  // Every provider request terminates here. There is deliberately no network fallback.
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== "https://api.stripe.com" ||
        !["/v1/checkout/sessions", "/v1/billing_portal/sessions"].includes(url.pathname) ||
        url.search || init?.method !== "POST" || !init.body) {
      throw new Error("Unexpected provider request in isolated fixture");
    }
    providerCalls.push({ path: url.pathname, form: new URLSearchParams(String(init.body)) });
    if (options.providerFailure) throw new Error(upstreamError);
    return Response.json(
      { id: "fake_session", url: "https://provider-fixture.invalid/session", private: "fake_private_field" },
      { status: options.providerStatus ?? 200 }
    );
  });
  const deps: ScopeDeps = {
    appBaseUrl: baseUrl,
    supabaseUrl: "", supabaseAnonKey: "",
    stripeSecretKey: "synthetic-provider-fixture-not-a-credential",
    stripeWebhookSecret: "",
    stripePriceMonthly: "fake_monthly_price", stripePriceYearly: "fake_annual_price",
    // Only route-level profile selection is exercised; no store implementation is used.
    store: { getProfile } as unknown as ScopeDeps["store"],
    authenticate, validateClaims: () => {}, fetchImpl,
    ...options.config
  };
  const server = createServer(createApp(deps));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  async function post(route: Route, plan: unknown = "monthly", omitPlan = false) {
    return fetch(`${url}/billing/${route}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...(omitPlan ? {} : { plan }), userId: "fake_attacker_user", customer: "fake_attacker_customer",
        customerId: "fake_attacker_customer", email: "attacker@example.invalid",
        priceId: "fake_attacker_price", return_url: "https://attacker.invalid/",
        success_url: "https://attacker.invalid/", cancel_url: "https://attacker.invalid/"
      })
    });
  }
  function postWithoutBody() {
    // Genuine absent parsed body: no serialized object, body option or content type.
    return fetch(`${url}/billing/checkout`, { method: "POST" });
  }
  return { post, postWithoutBody, getProfile, authenticate, fetchImpl, providerCalls, deps };
}

async function validControl(route: Route, plan: Plan = "monthly") {
  const test = await fixture();
  const response = await test.post(route, plan);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(route === "checkout"
    ? { id: "fake_session", url: "https://provider-fixture.invalid/session" }
    : { url: "https://provider-fixture.invalid/session" });
  expect(test.authenticate).toHaveBeenCalledTimes(1);
  expect(test.getProfile.mock.calls).toEqual([[userId]]);
  expect(test.fetchImpl).toHaveBeenCalledTimes(1);
  expect(test.providerCalls).toHaveLength(1);
  const call = test.providerCalls[0];
  expect(call.path).toBe(route === "checkout" ? "/v1/checkout/sessions" : "/v1/billing_portal/sessions");
  expect(call.form.get("customer")).toBe(customer);
  expect(call.form.toString()).not.toContain("attacker");
  if (route === "checkout") {
    expect(call.form.get("metadata[scope_user_id]")).toBe(userId);
    expect(call.form.get("line_items[0][price]")).toBe(plan === "annual" ? test.deps.stripePriceYearly : test.deps.stripePriceMonthly);
    expect(call.form.get("success_url")).toBe(`${baseUrl}/?checkout=success`);
    expect(call.form.get("cancel_url")).toBe(`${baseUrl}/?checkout=cancelled`);
  } else {
    expect(call.form.get("return_url")).toBe(baseUrl);
  }
}

const errors: Record<Route, string> = {
  checkout: "Unable to create checkout. Verify sign-in and retry.",
  portal: "Unable to open billing management. Verify sign-in and retry."
};

describe("isolated billing route authorization", () => {
  it("defaults a genuine no-body checkout request to verified monthly checkout", async () => {
    const test = await fixture();
    const response = await test.postWithoutBody();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: "fake_session", url: "https://provider-fixture.invalid/session" });
    expect(test.authenticate).toHaveBeenCalledTimes(1);
    expect(test.getProfile).toHaveBeenCalledExactlyOnceWith(userId);
    expect(test.fetchImpl).toHaveBeenCalledTimes(1);
    expect(test.providerCalls).toHaveLength(1);
    const call = test.providerCalls[0];
    expect(call.path).toBe("/v1/checkout/sessions");
    expect(call.form.get("customer")).toBe(customer);
    expect(call.form.get("metadata[scope_user_id]")).toBe(userId);
    expect(call.form.get("line_items[0][price]")).toBe(test.deps.stripePriceMonthly);
    expect(call.form.get("success_url")).toBe(`${baseUrl}/?checkout=success`);
    expect(call.form.get("cancel_url")).toBe(`${baseUrl}/?checkout=cancelled`);
    expect(call.form.toString()).not.toContain("attacker");
  });

  it.each([
    { label: "omitted", plan: undefined, omitPlan: true },
    { label: "null", plan: null, omitPlan: false },
    { label: "wrong-case annual", plan: "Annual", omitPlan: false }
  ])("defaults a $label checkout plan to the configured monthly price", async ({ plan, omitPlan }) => {
    const test = await fixture();
    const response = await test.post("checkout", plan, omitPlan);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: "fake_session", url: "https://provider-fixture.invalid/session" });
    expect(test.authenticate).toHaveBeenCalledTimes(1);
    expect(test.getProfile.mock.calls).toEqual([[userId]]);
    expect(test.fetchImpl).toHaveBeenCalledTimes(1);
    expect(test.providerCalls).toHaveLength(1);
    const call = test.providerCalls[0];
    expect(call.path).toBe("/v1/checkout/sessions");
    expect(call.form.get("customer")).toBe(customer);
    expect(call.form.get("metadata[scope_user_id]")).toBe(userId);
    expect(call.form.get("line_items[0][price]")).toBe(test.deps.stripePriceMonthly);
    expect(call.form.get("success_url")).toBe(`${baseUrl}/?checkout=success`);
    expect(call.form.get("cancel_url")).toBe(`${baseUrl}/?checkout=cancelled`);
    expect(call.form.toString()).not.toContain("attacker");
  });

  it.each([
    { route: "checkout" as const, plan: "monthly" as const },
    { route: "checkout" as const, plan: "annual" as const },
    { route: "portal" as const, plan: "monthly" as const }
  ])("uses verified ownership and configuration for $route $plan", async ({ route, plan }) => {
    await validControl(route, plan);
  });

  it.each<Route>(["checkout", "portal"])("refuses unauthenticated %s before profile/provider work", async (route) => {
    await validControl(route);
    const test = await fixture({ authFailure: true });
    const response = await test.post(route);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: errors[route] });
    expect(test.authenticate).toHaveBeenCalledTimes(1);
    expect(test.getProfile).not.toHaveBeenCalled();
    expect(test.fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    { label: "checkout secret", route: "checkout" as const, plan: "monthly" as const, config: { stripeSecretKey: "" } },
    { label: "monthly price", route: "checkout" as const, plan: "monthly" as const, config: { stripePriceMonthly: "" } },
    { label: "annual price", route: "checkout" as const, plan: "annual" as const, config: { stripePriceYearly: "" } },
    { label: "portal secret", route: "portal" as const, plan: "monthly" as const, config: { stripeSecretKey: "" } },
    { label: "stored customer", route: "portal" as const, plan: "monthly" as const, customer: null }
  ])("refuses missing $label without calling the provider", async ({ route, plan, ...missing }) => {
    await validControl(route, plan);
    const test = await fixture(missing);
    const response = await test.post(route, plan);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: route === "checkout"
      ? "Billing is not configured on this server."
      : "Billing management is not available for this account yet." });
    expect(test.authenticate).toHaveBeenCalledTimes(1);
    expect(test.getProfile.mock.calls).toEqual(route === "checkout" ? [] : [[userId]]);
    expect(test.fetchImpl).not.toHaveBeenCalled();
  });

  it.each<Route>(["checkout", "portal"])("sanitizes an isolated %s provider failure", async (route) => {
    await validControl(route);
    const test = await fixture({ providerFailure: true });
    const response = await test.post(route);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: errors[route] });
    expect(test.getProfile.mock.calls).toEqual([[userId]]);
    // The deliberately failing fake is called once; no real provider is contacted.
    expect(test.fetchImpl).toHaveBeenCalledTimes(1);
    expect(test.providerCalls).toHaveLength(1);
  });

  it.each<Route>(["checkout", "portal"])("sanitizes an isolated %s non-OK response", async (route) => {
    await validControl(route);
    const test = await fixture({ providerStatus: 402 });
    const response = await test.post(route);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: errors[route] });
    expect(test.authenticate).toHaveBeenCalledTimes(1);
    expect(test.getProfile.mock.calls).toEqual([[userId]]);
    // Valid JSON with a session-shaped body ensures status checking is exercised.
    expect(test.fetchImpl).toHaveBeenCalledTimes(1);
    expect(test.providerCalls).toHaveLength(1);
  });

  it("uses the authenticated email when checkout has no stored customer", async () => {
    const test = await fixture({ customer: null });
    const response = await test.post("checkout");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: "fake_session", url: "https://provider-fixture.invalid/session" });
    expect(test.authenticate).toHaveBeenCalledTimes(1);
    expect(test.getProfile.mock.calls).toEqual([[userId]]);
    expect(test.fetchImpl).toHaveBeenCalledTimes(1);
    expect(test.providerCalls).toHaveLength(1);
    const call = test.providerCalls[0];
    expect(call.path).toBe("/v1/checkout/sessions");
    expect(call.form.get("customer_email")).toBe("owner@example.invalid");
    expect(call.form.has("customer")).toBe(false);
    expect(call.form.get("metadata[scope_user_id]")).toBe(userId);
    expect(call.form.toString()).not.toContain("attacker");
  });
});
