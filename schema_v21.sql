-- schema_v21.sql: private links so a person's phone widget can show and tick off their own to-dos.
-- Safe to run more than once.
--
-- Each person can make one link. The link holds a long random code; the database keeps only its hash,
-- so nobody can read a working link out of the table. A link reaches that person's to-dos and nothing else.

create table if not exists widget_links (
  user_id uuid primary key references auth.users(id) on delete cascade,
  token_hash text not null unique,
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);
alter table widget_links enable row level security;
revoke all on widget_links from anon, authenticated;
grant select (user_id, created_at, last_used_at), delete on widget_links to authenticated;
drop policy if exists "own widget link select" on widget_links;
drop policy if exists "own widget link delete" on widget_links;
create policy "own widget link select" on widget_links for select using (auth.uid() = user_id);
create policy "own widget link delete" on widget_links for delete using (auth.uid() = user_id);

-- Makes a new code for the signed-in person and returns it once. An older code stops working.
create or replace function public.create_widget_link() returns text
language plpgsql security definer set search_path = '' as $$
declare code text;
begin
  if auth.uid() is null or not public.is_team() then raise exception 'Team members only'; end if;
  code := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  insert into public.widget_links (user_id, token_hash)
    values (auth.uid(), encode(sha256(convert_to(code, 'UTF8')), 'hex'))
    on conflict (user_id) do update set token_hash = excluded.token_hash, created_at = now(), last_used_at = null;
  return code;
end $$;

-- Whose code is this? Nobody's if it is wrong, or if the person has left the team or is banned.
create or replace function public.widget_link_user(p_code text) returns uuid
language sql stable security definer set search_path = '' as $$
  select w.user_id from public.widget_links w join auth.users u on u.id = w.user_id
  where length(p_code) = 64
    and w.token_hash = encode(sha256(convert_to(p_code, 'UTF8')), 'hex')
    and (u.banned_until is null or u.banned_until < now())
    and (lower(u.email) like '%@naipfefferle.com'
         or exists (select 1 from public.team_allowlist a where lower(a.email) = lower(u.email)))
$$;

-- The open to-dos of the link's owner: overdue and soonest first, then those with no date.
create or replace function public.widget_todos(p_code text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare who uuid := public.widget_link_user(p_code); items jsonb; total int;
begin
  if who is null then return null; end if;
  update public.widget_links set last_used_at = now() where user_id = who;
  select count(*) into total from public.todos where user_id = who and not done;
  select coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'title', left(x.title, 160), 'due', x.due_date, 'priority', x.priority) order by x.n), '[]'::jsonb)
    into items
    from (select t.id, t.title, t.due_date, t.priority,
            row_number() over (order by t.due_date nulls last,
              case t.priority when 'High' then 0 when 'Low' then 2 else 1 end, t.created_at) as n
          from public.todos t where t.user_id = who and not t.done order by n limit 40) x;
  return jsonb_build_object('total', total, 'todos', items);
end $$;

-- Marks one of the owner's to-dos done, or open again. Returns false if it isn't theirs.
create or replace function public.widget_todo_done(p_code text, p_id uuid, p_done boolean default true) returns boolean
language plpgsql security definer set search_path = '' as $$
declare who uuid := public.widget_link_user(p_code);
begin
  if who is null then return null; end if;
  update public.todos set done = p_done, completed_at = case when p_done then now() end where id = p_id and user_id = who;
  return found;
end $$;

revoke all on function public.create_widget_link() from public, anon;
revoke all on function public.widget_link_user(text) from public, anon, authenticated;
revoke all on function public.widget_todos(text) from public;
revoke all on function public.widget_todo_done(text, uuid, boolean) from public;
grant execute on function public.create_widget_link() to authenticated;
grant execute on function public.widget_todos(text) to anon, authenticated;
grant execute on function public.widget_todo_done(text, uuid, boolean) to anon, authenticated;

select 'phone widget links ready' as result;
