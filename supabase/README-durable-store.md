# Durable Supabase JSON store (Scope)

Keeps the exact same JSON document shape as the local file store, but persists one row in `scope_private.store`.

## Activate

1. Apply `durable_json_store.sql` (creates private table + public `SECURITY DEFINER` RPCs `scope_store_load` / `scope_store_save` granted only to `service_role`).
2. Set Vercel env `SUPABASE_SERVICE_ROLE_KEY` (server-only). `SUPABASE_URL` already present.
3. Redeploy. No PostgREST schema exposure is required — the app calls `/rest/v1/rpc/...` in the public schema.

Writes load the document together with its `revision`, apply the requested mutation to a clone, and compare-and-swap using that same revision. A conflict reloads the latest document and reapplies the entire mutation, including refusal and validation checks; it never retries a stale document with a newer revision. Only the successful attempt's result is returned. There are at most eight attempts, with bounded jittered backoff between conflicts; exhaustion throws instead of reporting success. Transport failures are not automatically retried because the save outcome may be unknown.

All users currently share the `main` row. This retry handling preserves unrelated concurrent mutations; it does not add per-user rows, idempotency for lost responses, or ordering for Stripe events. The local file backend remains a single-instance development option with no cross-instance compare-and-swap.
