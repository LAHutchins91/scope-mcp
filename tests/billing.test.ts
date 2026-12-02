import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { TRIAL_PERIOD_DAYS, checkoutForm, readStripeEvent, webhookStoreFailureDiagnostic } from "../src/billing.js";

describe("billing", () => {
  it("logs each allowed event type without depending on HTTP routing", () => {
    for (const type of ["checkout.session.completed", "customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted"]) {
      expect(webhookStoreFailureDiagnostic({ id: "evt_fixture", type })).toBe(
        `Scope webhook store update failed. event_id=evt_fixture event_type=${type}`
      );
    }
  });

  it("does not log unhandled or malformed event types even if future routing accepts them", () => {
    for (const type of [undefined, null, 7, { private: "payload" }, "customer.subscription.paused", "customer.subscription.updated\nprivate-detail", "customer.subscription.updated\r", "customer.subscription.updated\u2028", "customer.subscription.updated\u2029", "x".repeat(1000)]) {
      expect(webhookStoreFailureDiagnostic({ id: "evt_fixture", type })).toBe(
        "Scope webhook store update failed. event_id=evt_fixture event_type=unavailable"
      );
    }
  });

  it("starts checkout with a 14-day trial and no amount", () => {
    expect(TRIAL_PERIOD_DAYS).toBe(14);
    const params = checkoutForm({
      userId: "user-1",
      email: "freelancer@example.com",
      priceId: "catalog_monthly",
      appBaseUrl: "http://127.0.0.1:3000"
    });
    expect(params.get("subscription_data[trial_period_days]")).toBe("14");
    expect(params.get("metadata[scope_user_id]")).toBe("user-1");
    expect(params.toString()).not.toMatch(/\$\d/);
    expect(params.toString().toLowerCase()).not.toContain("dollar");
  });

  it("verifies a Stripe signature", () => {
    const secret = "whsec_test";
    const payload = JSON.stringify({
      type: "customer.subscription.updated",
      data: { object: { id: "sub_1", status: "trialing", metadata: { scope_user_id: "user-1" } } }
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = crypto.createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
    const event = readStripeEvent(Buffer.from(payload), `t=${timestamp},v1=${signature}`, secret);
    expect(event.type).toBe("customer.subscription.updated");
    expect(() => readStripeEvent(Buffer.from(payload), `t=${timestamp},v1=${"0".repeat(signature.length)}`, secret)).toThrow(/Invalid Stripe signature/);
  });
});
