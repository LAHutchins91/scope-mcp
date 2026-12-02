import { afterEach, describe, expect, it, vi } from "vitest";
import { createSupabaseScopeStore, type Engagement, type Profile } from "../src/scope-store.js";
import { REFUSED_NEW_WORK, ScopeRefusal, ScopeUserError } from "../src/scope-policy.js";

type Doc = {
  version: 1;
  profiles: Record<string, Profile>;
  engagements: Record<string, Engagement[]>;
  supportRequests: { id: string; email: string; message: string; createdAt: string }[];
};
type Row = { doc: Doc; revision: number };
type Actor = "a" | "b";
type Save = { actor: Actor; doc: Doc; expected: number; ok: boolean };

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

// Exercise the real HTTP backend without any network access. RPC responses use
// the JSONB object/null shape returned by the existing SQL functions.
function revisionedRpc(initiallyEmpty = false) {
  let row: Row | null = initiallyEmpty ? null : {
    revision: 1,
    doc: { version: 1, profiles: {}, engagements: {}, supportRequests: [] }
  };
  const loads: { actor: Actor; revision: number }[] = [];
  const saves: Save[] = [];
  const hooks: {
    load?: (actor: Actor) => Promise<void>;
    save?: (actor: Actor) => Promise<void>;
    saved?: (actor: Actor) => void;
    saveResponse?: () => Response;
    forceConflict?: boolean;
  } = {};
  vi.stubGlobal("fetch", vi.fn(async (url: string, options: RequestInit) => {
    const parsed = new URL(url);
    const actor = parsed.hostname === "scope-race-a.invalid" ? "a" : "b";
    expect(["scope-race-a.invalid", "scope-race-b.invalid"]).toContain(parsed.hostname);
    expect(options.method).toBe("POST");
    const body = JSON.parse(options.body as string);
    expect(body.p_id).toBe("main");
    if (parsed.pathname === "/rest/v1/rpc/scope_store_load") {
      const snapshot = structuredClone(row);
      loads.push({ actor, revision: snapshot?.revision ?? 0 });
      await hooks.load?.(actor);
      return Response.json(snapshot);
    }
    expect(parsed.pathname).toBe("/rest/v1/rpc/scope_store_save");
    await hooks.save?.(actor);
    if (hooks.saveResponse) return hooks.saveResponse();
    const ok = !hooks.forceConflict && body.p_expected_revision === (row?.revision ?? 0);
    saves.push({ actor, doc: structuredClone(body.p_doc), expected: body.p_expected_revision, ok });
    if (!ok) return Response.json({ ok: false, conflict: true });
    row = { doc: structuredClone(body.p_doc), revision: (row?.revision ?? 0) + 1 };
    hooks.saved?.(actor);
    return Response.json({ ok: true, revision: row.revision });
  }));
  const create = (actor: Actor) => createSupabaseScopeStore({
    supabaseUrl: `https://scope-race-${actor}.invalid`, serviceRoleKey: "synthetic-test-key"
  });
  return { a: create("a"), b: create("b"), hooks, loads, saves, snapshot: () => structuredClone(row) };
}

type Rpc = ReturnType<typeof revisionedRpc>;
type Interleaving = "A commits before B receives its stale read" | "both saves start at the same revision";

function forceRace(rpc: Rpc, interleaving: Interleaving) {
  const bRead = latch();
  const bSave = latch();
  const aSaved = latch();
  const counts = { a: 0, b: 0 };
  rpc.hooks.load = async (actor) => {
    if (++counts[actor] !== 1) return;
    if (actor === "a") await bRead.promise;
    else {
      bRead.resolve();
      if (interleaving === "A commits before B receives its stale read") await aSaved.promise;
    }
  };
  rpc.hooks.save = async (actor) => {
    if (interleaving !== "both saves start at the same revision") return;
    if (actor === "a") await bSave.promise;
    else { bSave.resolve(); await aSaved.promise; }
  };
  rpc.hooks.saved = (actor) => { if (actor === "a") aSaved.resolve(); };
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("Supabase store concurrent mutations", () => {
  for (const interleaving of ["A commits before B receives its stale read", "both saves start at the same revision"] as const) {
    it.each([false, true])(`${interleaving}; missing row=%s preserves both users`, async (missing) => {
      const rpc = revisionedRpc(missing);
      forceRace(rpc, interleaving);
      const [a, b] = await Promise.all([
        rpc.a.updateProfile("user-a", { subscriptionStatus: "active" }),
        rpc.b.updateProfile("user-b", { subscriptionStatus: "trialing" })
      ]);
      expect(rpc.snapshot()!.doc.profiles).toEqual({ "user-a": a, "user-b": b });
      expect(rpc.saves.map(({ actor, expected, ok }) => ({ actor, expected, ok }))).toEqual([
        { actor: "a", expected: missing ? 0 : 1, ok: true },
        { actor: "b", expected: missing ? 0 : 1, ok: false },
        { actor: "b", expected: missing ? 1 : 2, ok: true }
      ]);
    });
  }

  it("reapplies patches to the same profile and returns only the winning result", async () => {
    const rpc = revisionedRpc();
    forceRace(rpc, "both saves start at the same revision");
    const [, winner] = await Promise.all([
      rpc.a.updateProfile("user", { stripeCustomerId: "cus_fixture" }),
      rpc.b.updateProfile("user", { subscriptionStatus: "active" })
    ]);
    expect(winner).toMatchObject({ stripeCustomerId: "cus_fixture", subscriptionStatus: "active" });
    expect(rpc.snapshot()!.doc.profiles.user).toEqual(winner);
  });

  it("returns the ID from the committed attempt without duplicate creations", async () => {
    const rpc = revisionedRpc();
    forceRace(rpc, "both saves start at the same revision");
    const [, result] = await Promise.all([
      rpc.a.updateProfile("user", { subscriptionStatus: "active" }),
      rpc.b.createEngagement("user", { clientName: "Test client", title: "Test", currency: "USD" })
    ]);
    const attempts = rpc.saves.filter((save) => save.actor === "b");
    expect(attempts).toHaveLength(2);
    expect(attempts[0].doc.engagements.user[0].id).not.toBe(result.id);
    expect(rpc.snapshot()!.doc.engagements.user).toEqual([result]);
    expect(rpc.snapshot()!.doc.profiles.user.subscriptionStatus).toBe("active");
  });

  it("rechecks refusal when another instance approves the scope during a save", async () => {
    const rpc = revisionedRpc();
    const engagement = await rpc.a.createEngagement("user", { clientName: "Test", title: "Test", currency: "USD" });
    await rpc.a.saveScopeItem("user", { engagementId: engagement.id, title: "Existing", description: "Work" });
    rpc.saves.length = 0;
    forceRace(rpc, "A commits before B receives its stale read");
    const outcomes = await Promise.allSettled([
      rpc.a.approveScope("user", engagement.id),
      rpc.b.saveScopeItem("user", { engagementId: engagement.id, title: "Unapproved", description: "New work" })
    ]);
    expect(outcomes[0].status).toBe("fulfilled");
    expect(outcomes[1]).toMatchObject({ status: "rejected", reason: new ScopeRefusal(REFUSED_NEW_WORK) });
    expect(rpc.snapshot()!.doc.engagements.user[0]).toMatchObject({ status: "approved", items: [{ title: "Existing" }] });
    expect(rpc.saves.filter((save) => save.actor === "b")).toHaveLength(1);
  });

  it("rechecks the engagement limit on retry", async () => {
    const rpc = revisionedRpc();
    const input = { clientName: "Test", title: "Test", currency: "USD" };
    for (let i = 0; i < 49; i++) await rpc.a.createEngagement("user", input);
    forceRace(rpc, "both saves start at the same revision");
    const outcomes = await Promise.allSettled([
      rpc.a.createEngagement("user", input), rpc.b.createEngagement("user", input)
    ]);
    expect(outcomes[0].status).toBe("fulfilled");
    expect(outcomes[1]).toMatchObject({ status: "rejected", reason: new ScopeUserError("Engagement limit reached.") });
    expect(rpc.snapshot()!.doc.engagements.user).toHaveLength(50);
  });

  it("throws after eight conflicts and leaves the queue usable", async () => {
    const rpc = revisionedRpc();
    rpc.hooks.forceConflict = true;
    await expect(rpc.a.updateProfile("user", { subscriptionStatus: "active" })).rejects.toThrow("Scope data could not be saved.");
    expect(rpc.saves).toHaveLength(8);
    expect(rpc.loads).toHaveLength(8);
    expect(rpc.snapshot()!.doc.profiles).toEqual({});
    rpc.hooks.forceConflict = false;
    await expect(rpc.a.updateProfile("user", { subscriptionStatus: "trialing" })).resolves.toMatchObject({ subscriptionStatus: "trialing" });
    expect(rpc.snapshot()!.doc.profiles.user.subscriptionStatus).toBe("trialing");
  });

  it.each([
    { random: 0, delays: [3, 5, 10, 20, 40, 50, 50] },
    { random: 0.999, delays: [5, 10, 20, 40, 80, 100, 100] }
  ])("waits for bounded proportional jitter before retrying (random=$random)", async ({ random, delays }) => {
    vi.useFakeTimers();
    const randomSource = vi.spyOn(Math, "random").mockReturnValue(random);
    const rpc = revisionedRpc();
    rpc.hooks.forceConflict = true;
    const outcome = rpc.a.updateProfile("user", { subscriptionStatus: "active" })
      .then(() => null, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(rpc.saves).toHaveLength(1);
    for (const [index, delay] of delays.entries()) {
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(rpc.saves).toHaveLength(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(rpc.saves).toHaveLength(index + 2);
    }
    expect(await outcome).toEqual(new ScopeUserError("Scope data could not be saved."));
    expect(randomSource).toHaveBeenCalledTimes(7);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["transport", "invalid JSON"])("sanitizes an ambiguous %s failure without retrying", async (failure) => {
    const rpc = revisionedRpc();
    let attempts = 0;
    rpc.hooks.save = async () => {
      attempts++;
      if (failure === "transport") throw new Error("synthetic-private-error-detail");
    };
    if (failure === "invalid JSON") rpc.hooks.saveResponse = () => new Response("synthetic-private-error-detail");
    await expect(rpc.a.updateProfile("user", { subscriptionStatus: "active" }))
      .rejects.toEqual(new ScopeUserError("Scope data could not be saved."));
    expect(attempts).toBe(1);
    expect(rpc.snapshot()!.doc.profiles).toEqual({});
  });
});
