-- schema_v15.sql — personal to-dos, personal calendars the team can see,
-- user profiles (name/title/phone/signature for the Assistant), listing links and brochures.
-- Run AFTER schema_v14.sql. Safe to re-run.

-- 1. To-dos: private to each person (already owner-only since v5). Add detail fields.
alter table todos add column if not exists priority text not null default 'Normal';
alter table todos add column if not exists notes text;
alter table todos add column if not exists contact_id uuid references contacts(id) on delete set null;
alter table todos add column if not exists deal_id uuid references deals(id) on delete set null;
alter table todos add column if not exists completed_at timestamptz;

-- 2. Calendar: everyone on the team can SEE every calendar entry,
--    but only the person who owns an entry can add, change or delete it.
alter table meetings add column if not exists end_time text;
alter table meetings add column if not exists location text;
alter table meetings add column if not exists meeting_type text not null default 'Meeting';
alter table meetings add column if not exists contact_id uuid references contacts(id) on delete set null;
alter table meetings add column if not exists outlook_event_id text;
alter table meetings add column if not exists updated_at timestamptz not null default now();
update meetings set owner_email = lower(owner_email) where owner_email <> lower(owner_email);

drop policy if exists "auth select meetings" on meetings;
drop policy if exists "auth insert meetings" on meetings;
drop policy if exists "auth update meetings" on meetings;
drop policy if exists "auth delete meetings" on meetings;
drop policy if exists "team sees meetings" on meetings;
drop policy if exists "owner adds meetings" on meetings;
drop policy if exists "owner edits meetings" on meetings;
drop policy if exists "owner deletes meetings" on meetings;
create policy "team sees meetings" on meetings for select using (public.is_team());
create policy "owner adds meetings" on meetings for insert
  with check (public.is_team() and lower(owner_email) = lower(auth.jwt() ->> 'email'));
create policy "owner edits meetings" on meetings for update
  using (public.is_team() and lower(owner_email) = lower(auth.jwt() ->> 'email'))
  with check (lower(owner_email) = lower(auth.jwt() ->> 'email'));
create policy "owner deletes meetings" on meetings for delete
  using (public.is_team() and lower(owner_email) = lower(auth.jwt() ->> 'email'));

-- 3. Profiles: each person's display name, title, phone and email signature.
--    Everyone can read them (names and colors on the team calendar); only you edit yours.
create table if not exists user_profiles (
  user_id uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  email text not null default lower(auth.jwt() ->> 'email'),
  display_name text,
  title text,
  phone text,
  signature text,
  color text,
  updated_at timestamptz not null default now()
);
alter table user_profiles enable row level security;
drop policy if exists "team reads profiles" on user_profiles;
drop policy if exists "own profile insert" on user_profiles;
drop policy if exists "own profile update" on user_profiles;
create policy "team reads profiles" on user_profiles for select using (public.is_team());
create policy "own profile insert" on user_profiles for insert with check (public.is_team() and user_id = auth.uid());
create policy "own profile update" on user_profiles for update using (user_id = auth.uid()) with check (user_id = auth.uid());

-- 4. Listings: link to the online listing, and a printable brochure.
alter table listings add column if not exists listing_url text;
alter table listings add column if not exists brochure_url text;
alter table listings add column if not exists brochure_path text;
alter table listings add column if not exists brochure_name text;

-- Brochure files live in a storage bucket. Brochures are marketing pieces meant to be
-- handed out, so the files can be opened by link; only the team can upload or remove them.
insert into storage.buckets (id, name, public)
values ('listing-brochures', 'listing-brochures', true)
on conflict (id) do update set public = true;
drop policy if exists "team uploads brochures" on storage.objects;
drop policy if exists "team updates brochures" on storage.objects;
drop policy if exists "team deletes brochures" on storage.objects;
create policy "team uploads brochures" on storage.objects for insert
  with check (bucket_id = 'listing-brochures' and public.is_team());
create policy "team updates brochures" on storage.objects for update
  using (bucket_id = 'listing-brochures' and public.is_team());
create policy "team deletes brochures" on storage.objects for delete
  using (bucket_id = 'listing-brochures' and public.is_team());

-- 5. Live updates for the new table.
do $$ begin
  begin alter publication supabase_realtime add table user_profiles; exception when others then null; end;
end $$;

-- 6. Projects: work the team is doing that isn't a listing (yet) — pursuits, BOVs,
--    off-market deals, development, internal work. The whole team can see every project;
--    the owner and the members they add can edit it.
create table if not exists projects (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  project_type text not null default 'Pursuit',
  status text not null default 'Active',
  description text,
  address text,
  owner_email text not null default lower(auth.jwt() ->> 'email'),
  members text[] not null default '{}',
  contact_id uuid references contacts(id) on delete set null,
  listing_id uuid references listings(id) on delete set null,
  deal_id uuid references deals(id) on delete set null,
  due_date date,
  links jsonb not null default '[]',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table projects enable row level security;
drop policy if exists "team sees projects" on projects;
drop policy if exists "team creates projects" on projects;
drop policy if exists "members edit projects" on projects;
drop policy if exists "owner deletes projects" on projects;
create policy "team sees projects" on projects for select using (public.is_team());
create policy "team creates projects" on projects for insert
  with check (public.is_team() and lower(owner_email) = lower(auth.jwt() ->> 'email'));
create policy "members edit projects" on projects for update
  using (public.is_team() and (lower(owner_email) = lower(auth.jwt() ->> 'email') or lower(auth.jwt() ->> 'email') = any(members)))
  with check (public.is_team());
create policy "owner deletes projects" on projects for delete
  using (lower(owner_email) = lower(auth.jwt() ->> 'email'));

-- 7. Collaboration on listings and projects: a shared checklist and an updates thread.
create table if not exists collab_tasks (
  id uuid primary key default gen_random_uuid(),
  entity_type text not null check (entity_type in ('listing','project')),
  entity_id uuid not null,
  title text not null,
  assignee_email text,
  due_date date,
  done boolean not null default false,
  completed_at timestamptz,
  created_by text not null default lower(auth.jwt() ->> 'email'),
  created_at timestamptz not null default now()
);
create index if not exists collab_tasks_entity on collab_tasks(entity_type, entity_id);
alter table collab_tasks enable row level security;
drop policy if exists "team sees collab tasks" on collab_tasks;
drop policy if exists "team adds collab tasks" on collab_tasks;
drop policy if exists "team updates collab tasks" on collab_tasks;
drop policy if exists "creator or assignee deletes collab tasks" on collab_tasks;
create policy "team sees collab tasks" on collab_tasks for select using (public.is_team());
create policy "team adds collab tasks" on collab_tasks for insert with check (public.is_team() and lower(created_by) = lower(auth.jwt() ->> 'email'));
create policy "team updates collab tasks" on collab_tasks for update using (public.is_team()) with check (public.is_team());
create policy "creator or assignee deletes collab tasks" on collab_tasks for delete
  using (public.is_team() and lower(auth.jwt() ->> 'email') in (lower(created_by), lower(coalesce(assignee_email,''))));

create table if not exists collab_updates (
  id uuid primary key default gen_random_uuid(),
  entity_type text not null check (entity_type in ('listing','project')),
  entity_id uuid not null,
  body text not null,
  author_email text not null default lower(auth.jwt() ->> 'email'),
  created_at timestamptz not null default now(),
  edited_at timestamptz
);
create index if not exists collab_updates_entity on collab_updates(entity_type, entity_id, created_at desc);
alter table collab_updates enable row level security;
drop policy if exists "team sees updates" on collab_updates;
drop policy if exists "team posts updates" on collab_updates;
drop policy if exists "author edits updates" on collab_updates;
drop policy if exists "author deletes updates" on collab_updates;
create policy "team sees updates" on collab_updates for select using (public.is_team());
create policy "team posts updates" on collab_updates for insert with check (public.is_team() and lower(author_email) = lower(auth.jwt() ->> 'email'));
create policy "author edits updates" on collab_updates for update using (lower(author_email) = lower(auth.jwt() ->> 'email'));
create policy "author deletes updates" on collab_updates for delete using (lower(author_email) = lower(auth.jwt() ->> 'email'));

do $$ begin
  begin alter publication supabase_realtime add table projects; exception when others then null; end;
  begin alter publication supabase_realtime add table collab_tasks; exception when others then null; end;
  begin alter publication supabase_realtime add table collab_updates; exception when others then null; end;
end $$;
