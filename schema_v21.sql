-- schema_v21: change history + trash (undo edits, restore deleted records),
-- and instant error alerts to Josiah's phone. Safe to run more than once.

-- =========================================================
-- 1. Change history: every edit and delete keeps the old copy
-- =========================================================
create table if not exists change_history (
  id bigint generated always as identity primary key,
  table_name text not null,
  row_id text not null,
  action text not null,                 -- update | delete
  old_row jsonb not null,
  changed_by text,
  changed_at timestamptz not null default now(),
  restored_at timestamptz,
  restored_by text
);
create index if not exists change_history_row_idx on change_history (table_name, row_id, changed_at desc);
create index if not exists change_history_recent_idx on change_history (changed_at desc);
alter table change_history enable row level security;
drop policy if exists "team reads history" on change_history;
create policy "team reads history" on change_history for select using (public.is_team());
-- No insert/update/delete policies: only the trigger below writes here.

create or replace function public.track_changes() returns trigger
language plpgsql security definer set search_path = public as $$
declare who text := nullif(lower(coalesce(auth.jwt() ->> 'email','')), '');
begin
  if tg_op = 'UPDATE' then
    -- Skip background jobs (the weekly radar refresh) and edits that changed nothing.
    if who is null or to_jsonb(old) = to_jsonb(new) then return new; end if;
    insert into change_history(table_name, row_id, action, old_row, changed_by)
      values (tg_table_name, old.id::text, 'update', to_jsonb(old), who);
    return new;
  else
    insert into change_history(table_name, row_id, action, old_row, changed_by)
      values (tg_table_name, old.id::text, 'delete', to_jsonb(old), coalesce(who, 'system'));
    return old;
  end if;
end $$;

do $$
declare t text;
begin
  foreach t in array array['contacts','deals','listings','calls','goals','market_comps','listing_interests',
                           'projects','meetings','leads','lead_touches','call_sheets','collab_tasks','collab_updates'] loop
    if to_regclass('public.'||t) is null then continue; end if;
    execute format('drop trigger if exists track_changes on public.%I', t);
    execute format('create trigger track_changes after update or delete on public.%I for each row execute function public.track_changes()', t);
  end loop;
end $$;

-- Put a deleted record back, or roll an edited record back to an earlier version.
-- You can only do this for records you're allowed to edit (same rules as the rest of the CRM).
create or replace function public.crm_restore(history_id bigint) returns text
language plpgsql security definer set search_path = public as $$
declare h change_history; me text := lower(coalesce(auth.jwt() ->> 'email','')); cols text; shared text[];
begin
  if not public.is_team() then raise exception 'Team members only'; end if;
  select * into h from change_history where id = history_id;
  if h.id is null then raise exception 'That history entry no longer exists'; end if;
  if h.table_name not in ('contacts','deals','listings','calls','goals','market_comps','listing_interests','projects','meetings','leads','lead_touches','call_sheets','collab_tasks','collab_updates') then
    raise exception 'That kind of record can''t be restored here';
  end if;
  shared := coalesce(array(select jsonb_array_elements_text(coalesce(h.old_row->'collaborators', h.old_row->'broker_emails', h.old_row->'members', '[]'::jsonb))), '{}');
  if not (public.can_edit(h.old_row->>'owner_email', shared)
          or lower(coalesce(h.old_row->>'logged_by', h.old_row->>'by_email', h.old_row->>'created_by', h.old_row->>'author_email','')) = me
          or (h.old_row->>'owner_email' is null and h.changed_by = me)) then
    raise exception 'Only the owner (or people it''s shared with) can restore this';
  end if;
  -- Every stored column except generated ones (like phone_digits).
  select string_agg(quote_ident(a.attname), ',' order by a.attnum) into cols
    from pg_attribute a
   where a.attrelid = ('public.'||h.table_name)::regclass and a.attnum > 0 and not a.attisdropped and a.attgenerated = ''
     and h.old_row ? a.attname;
  if h.action = 'delete' then
    execute format('insert into public.%I (%s) select %s from jsonb_populate_record(null::public.%I, $1) on conflict (id) do nothing',
                   h.table_name, cols, cols, h.table_name) using h.old_row;
  else
    execute format('update public.%I t set (%s) = (select %s from jsonb_populate_record(null::public.%I, $1)) where t.id::text = $2',
                   h.table_name, cols, cols, h.table_name) using h.old_row, h.row_id;
  end if;
  update change_history set restored_at = now(), restored_by = me where id = history_id;
  return 'restored';
end $$;
revoke all on function public.crm_restore(bigint) from public, anon;
grant execute on function public.crm_restore(bigint) to authenticated;

-- =========================================================
-- 2. Error alerts
-- =========================================================
do $x$ begin create extension if not exists pg_net; exception when others then raise notice 'pg_net not available here'; end $x$;

-- Private settings (no one can read these through the app; only the functions below).
create table if not exists alert_settings (key text primary key, value text);
alter table alert_settings enable row level security;
-- The alert channel name is private, so it's set separately in the SQL editor, not saved in this file:
--   insert into alert_settings(key, value) values ('ntfy_topic', '<channel>') on conflict (key) do update set value = excluded.value;

create table if not exists app_errors (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  user_email text default lower(auth.jwt() ->> 'email'),
  source text not null default 'app',   -- app, radar, assistant, database
  page text,
  message text not null,
  detail text,
  user_agent text,
  alerted boolean not null default false
);
create index if not exists app_errors_recent_idx on app_errors (created_at desc);
alter table app_errors enable row level security;
drop policy if exists "team logs errors" on app_errors;
drop policy if exists "team reads errors" on app_errors;
create policy "team logs errors" on app_errors for insert with check (public.is_team());
create policy "team reads errors" on app_errors for select using (public.is_team());

-- Sends a push notification. Same problem again within 10 minutes = no repeat buzz.
create or replace function public.send_alert(p_title text, p_body text, p_priority text default 'high') returns void
language plpgsql security definer set search_path = public, extensions as $$
declare topic text;
begin
  select value into topic from alert_settings where key = 'ntfy_topic';
  if topic is null then return; end if;
  perform net.http_post(
    url := 'https://ntfy.sh/' || topic,
    body := jsonb_build_object('topic', topic, 'title', left(p_title, 120), 'message', left(p_body, 900),
                               'priority', case p_priority when 'max' then 5 when 'high' then 4 else 3 end,
                               'tags', jsonb_build_array('warning'),
                               'click', 'https://josiahbarwick.github.io/cre-crm/#settings'),
    headers := '{"Content-Type":"application/json"}'::jsonb);
end $$;
revoke all on function public.send_alert(text, text, text) from public, anon, authenticated;

create or replace function public.alert_on_error() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from app_errors e where e.id <> new.id and e.alerted
               and left(e.message, 60) = left(new.message, 60) and e.created_at > now() - interval '10 minutes') then
    return new;
  end if;
  perform public.send_alert('CRM error: ' || coalesce(new.source,'app'),
    left(new.message, 300) || E'\n' || coalesce('Page: ' || new.page || E'\n', '') || coalesce('User: ' || new.user_email, ''));
  update app_errors set alerted = true where id = new.id;
  return new;
end $$;
drop trigger if exists alert_on_error on app_errors;
create trigger alert_on_error after insert on app_errors for each row execute function public.alert_on_error();

-- Deal Radar runs that fail also alert.
create or replace function public.alert_on_radar_fail() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.ok is false and (tg_op = 'INSERT' or old.ok is distinct from false) then
    insert into app_errors(source, page, message, detail, user_email)
      values ('radar', new.source, 'Deal Radar source "' || new.source || '" failed', left(coalesce(to_jsonb(new)->>'message', to_jsonb(new)->>'error', to_jsonb(new)::text), 1000), null);
  end if;
  return new;
end $$;
do $$ begin
  if to_regclass('public.radar_runs') is not null then
    execute 'drop trigger if exists alert_on_radar_fail on public.radar_runs';
    execute 'create trigger alert_on_radar_fail after insert or update on public.radar_runs for each row execute function public.alert_on_radar_fail()';
  end if;
end $$;

-- =========================================================
-- 3. Housekeeping: keep 90 days of history and errors
-- =========================================================
do $$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'crm-history-cleanup';
    perform cron.schedule('crm-history-cleanup', '17 8 * * *',
      $c$delete from public.change_history where changed_at < now() - interval '90 days';
          delete from public.app_errors where created_at < now() - interval '90 days';$c$);
  end if;
end $$;

select 'history, trash and alerts ready' as result;
