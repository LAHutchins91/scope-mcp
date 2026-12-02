-- S10 REVIEW PROPOSAL ONLY. NOT A MIGRATION. DO NOT APPLY.
-- Derived from oauth_resource_binding.sql; the installed hook remains unchanged.
-- H1 must first approve the future APP_BASE_URL. Replace BOTH marked NULL::text
-- slots below with the exact approved HTTPS MCP resource (origin + /mcp).
-- No future production hostname has been selected or asserted by this proposal.
-- H9 belongs to Hutch: independently review and rehearse the hook, then explicitly
-- remove the stop block below before any separately authorized application.
-- Keep the legacy resource while existing clients reconnect. Each token is bound
-- to ONE resource, never both. Mixed outstanding grants are intentionally refused.
-- Review cases before H9: old-only, future-only, repeated same-resource grants,
-- mixed old/future grants, NULL/unknown resources, saved-session refresh, web login,
-- concurrent first binding, revocation, and cross-resource token rejection.
-- This file has only been inspected as text. No SQL has been executed.

begin;
do $proposal_stop$
begin
  raise exception 'UNAPPLIED S10 PROPOSAL: H1 host approval and H9 review are required';
end
$proposal_stop$;

-- Bind OAuth tokens to this MCP resource while preserving the authenticated audience for RLS.
-- After H1/H9 review and separately authorized application, configure the hook:
-- Authentication → Auth Hooks → Customize Access Token Claims → public.scope_access_token_hook
-- Then revoke existing grants at /connections and reconnect ChatGPT.

create schema if not exists scope_private;
revoke all on schema scope_private from public, anon, authenticated;
grant usage on schema scope_private to supabase_auth_admin;

create table if not exists scope_private.oauth_resources (
  session_id uuid primary key references auth.sessions (id) on delete cascade,
  resource text not null
);
grant select, insert on scope_private.oauth_resources to supabase_auth_admin;

create or replace function public.scope_access_token_hook(event jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $fn$
declare
  claims jsonb := event->'claims';
  cid text := claims->>'client_id';
  sid uuid;
  resource text;
  matching boolean;
  -- H1_FUTURE_RESOURCE_SLOT: replace NULL only after the exact resource is approved.
  allowed_resources constant text[] := array_remove(array[
    'https://scope-continuity2.vercel.app/mcp',
    NULL::text
  ], NULL);
begin
  -- Google/web sessions retain their current claims and flow.
  if cid is null or cid = '' then
    return event;
  end if;

  sid := (claims->>'session_id')::uuid;
  select r.resource into resource from scope_private.oauth_resources r where r.session_id = sid;

  if resource is null and event->>'authentication_method' = 'oauth_provider/authorization_code' then
    -- Native Supabase checks code, client, redirect URI, PKCE, and resource before invoking this hook.
    -- Reject ambiguous outstanding grants to another resource rather than guess one.
    select count(*) > 0
           and count(distinct a.resource) = 1
           and bool_and(coalesce(a.resource = any(allowed_resources), false)),
           min(a.resource)
      into matching, resource
      from auth.oauth_authorizations a
     where a.client_id = cid::uuid
       and a.user_id = (claims->>'sub')::uuid
       and a.status::text = 'approved'
       and a.expires_at > now();
    if matching then
      insert into scope_private.oauth_resources (session_id, resource)
      values (sid, resource)
      on conflict (session_id) do nothing;
      -- Preserve the first binding even if another issuance won the insert race.
      select r.resource into resource from scope_private.oauth_resources r where r.session_id = sid;
    else
      resource := null;
    end if;
  end if;

  if resource is not null and resource = any(allowed_resources) then
    claims := jsonb_set(claims, '{aud}', jsonb_build_array('authenticated', resource));
  end if;

  return jsonb_set(event, '{claims}', claims);
end
$fn$;

revoke all on function public.scope_access_token_hook(jsonb) from public, anon, authenticated;
grant execute on function public.scope_access_token_hook(jsonb) to supabase_auth_admin;

create or replace function public.verify_scope_connection()
returns boolean
language sql
security definer
set search_path = ''
as $fn$
  select exists (
    select 1
      from auth.sessions s
      join scope_private.oauth_resources r on r.session_id = s.id
      join auth.oauth_consents c on c.user_id = s.user_id and c.client_id = s.oauth_client_id
     where s.id = (auth.jwt()->>'session_id')::uuid
       and s.user_id = auth.uid()
       and s.oauth_client_id = (auth.jwt()->>'client_id')::uuid
       and (s.not_after is null or s.not_after > now())
       and c.revoked_at is null
       and 'email' = any (string_to_array(coalesce(s.scopes, ''), ' '))
       and r.resource = any(array_remove(array[
         'https://scope-continuity2.vercel.app/mcp',
         -- H1_FUTURE_RESOURCE_SLOT: must match the approved resource above.
         NULL::text
       ], NULL))
  );
$fn$;

revoke all on function public.verify_scope_connection() from public, anon;
grant execute on function public.verify_scope_connection() to authenticated;

commit;
