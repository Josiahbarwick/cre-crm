-- schema_v14.sql — team-only access, Assistant settings, Assistant audit log.
-- Run once in Supabase: SQL Editor > New query > paste > Run.
-- Safe to re-run.

-- 1. Who counts as "the team": anyone signed in with an @naipfefferle.com email,
--    plus individual addresses added to team_allowlist (e.g. a partner's own domain).
create table if not exists team_allowlist (
  email text primary key,
  added_at timestamptz not null default now()
);
alter table team_allowlist enable row level security;

create or replace function public.is_team() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(
    lower(auth.jwt() ->> 'email') like '%@naipfefferle.com'
    or exists (select 1 from team_allowlist where lower(email) = lower(auth.jwt() ->> 'email')),
    false)
$$;
grant execute on function public.is_team() to authenticated;

-- Team members can see the allowlist; changes are made in the SQL editor by an admin.
drop policy if exists "team select team_allowlist" on team_allowlist;
create policy "team select team_allowlist" on team_allowlist for select using (public.is_team());

-- 2. Every existing "any signed-in user" policy becomes "team members only".
--    (Before this, anyone who created an account on the public site could read the CRM.)
do $$
declare p record; newqual text; newcheck text;
begin
  for p in
    select schemaname, tablename, policyname, cmd, qual, with_check
    from pg_policies
    where schemaname = 'public'
      and (coalesce(qual,'') like '%auth.role() = ''authenticated''%'
           or coalesce(with_check,'') like '%auth.role() = ''authenticated''%')
  loop
    newqual  := replace(p.qual,       '(auth.role() = ''authenticated''::text)', 'public.is_team()');
    newcheck := replace(p.with_check, '(auth.role() = ''authenticated''::text)', 'public.is_team()');
    execute format('drop policy %I on %I.%I', p.policyname, p.schemaname, p.tablename);
    execute format('create policy %I on %I.%I for %s %s %s',
      p.policyname, p.schemaname, p.tablename, p.cmd,
      case when newqual  is not null then 'using (' || newqual || ')' else '' end,
      case when newcheck is not null then 'with check (' || newcheck || ')' else '' end);
  end loop;
end $$;

-- 3. Shared settings (Microsoft 365 app IDs for the Assistant — these are not secrets).
create table if not exists crm_settings (
  key text primary key,
  value text,
  updated_by text,
  updated_at timestamptz not null default now()
);
alter table crm_settings enable row level security;
drop policy if exists "team select crm_settings" on crm_settings;
drop policy if exists "team upsert crm_settings" on crm_settings;
drop policy if exists "team update crm_settings" on crm_settings;
create policy "team select crm_settings" on crm_settings for select using (public.is_team());
create policy "team upsert crm_settings" on crm_settings for insert with check (public.is_team());
create policy "team update crm_settings" on crm_settings for update using (public.is_team());

-- 4. Audit log of everything the Assistant actually did (sent, scheduled, moved).
create table if not exists assistant_log (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  user_email text not null default (auth.jwt() ->> 'email'),
  agent text,
  action text not null,
  summary text,
  detail jsonb
);
alter table assistant_log enable row level security;
drop policy if exists "team select assistant_log" on assistant_log;
drop policy if exists "team insert assistant_log" on assistant_log;
create policy "team select assistant_log" on assistant_log for select using (public.is_team());
create policy "team insert assistant_log" on assistant_log for insert with check (public.is_team());

-- Check: should list every table with policies now using is_team().
-- select tablename, policyname, qual, with_check from pg_policies where schemaname='public' order by 1,2;
