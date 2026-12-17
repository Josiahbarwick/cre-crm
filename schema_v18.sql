-- schema_v18: everyone sees everything, but you only change your own work
-- (or work you've been added to as a collaborator). Plus phone search.
-- Safe to run more than once.
--
-- Contacts:  owner + "shared with" people can edit; only the owner deletes.
-- Deals:     owner + brokers on the deal can edit; only the owner deletes.
-- Listings:  owner + brokers on the listing can edit; only the owner deletes.
-- Radar leads: whoever claimed it can change it; unclaimed leads are open to the team.
-- Anything with no owner yet stays editable by the whole team, so it can be claimed.

alter table contacts add column if not exists collaborators text[] not null default '{}';

create or replace function public.my_email() returns text
language sql stable as $$ select lower(coalesce(auth.jwt() ->> 'email','')) $$;

create or replace function public.can_edit(owner text, shared text[]) returns boolean
language sql stable as $$
  select public.is_team() and (
    coalesce(owner,'') = ''
    or lower(owner) = public.my_email()
    or exists (select 1 from unnest(coalesce(shared,'{}')) s where lower(s) = public.my_email())
  )
$$;
grant execute on function public.my_email() to authenticated;
grant execute on function public.can_edit(text, text[]) to authenticated;

do $$
declare t text; p record;
begin
  foreach t in array array['contacts','deals','listings'] loop
    for p in select policyname from pg_policies where schemaname='public' and tablename=t and cmd in ('UPDATE','DELETE','INSERT') loop
      execute format('drop policy %I on public.%I', p.policyname, t);
    end loop;
  end loop;
end $$;

create policy "team adds contacts" on contacts for insert with check (public.is_team());
create policy "owner or shared edits contacts" on contacts for update
  using (public.can_edit(owner_email, collaborators)) with check (public.is_team());
create policy "owner deletes contacts" on contacts for delete
  using (public.can_edit(owner_email, '{}'));

create policy "team adds deals" on deals for insert with check (public.is_team());
create policy "owner or brokers edit deals" on deals for update
  using (public.can_edit(owner_email, broker_emails)) with check (public.is_team());
create policy "owner deletes deals" on deals for delete
  using (public.can_edit(owner_email, '{}'));

create policy "team adds listings" on listings for insert with check (public.is_team());
create policy "owner or brokers edit listings" on listings for update
  using (public.can_edit(owner_email, broker_emails)) with check (public.is_team());
create policy "owner deletes listings" on listings for delete
  using (public.can_edit(owner_email, '{}'));

-- Radar / Lead Finder leads: whoever claimed a lead is the one who works it.
do $$
declare p record;
begin
  for p in select policyname from pg_policies where schemaname='public' and tablename='leads' and cmd in ('UPDATE','DELETE') loop
    execute format('drop policy %I on public.leads', p.policyname);
  end loop;
end $$;
create policy "claimer edits leads" on leads for update
  using (public.can_edit(owner_email, '{}')) with check (public.is_team());
create policy "claimer deletes leads" on leads for delete
  using (public.can_edit(owner_email, '{}'));

-- Calls and call logs on leads: you can only log calls as yourself.
do $$
declare p record;
begin
  for p in select policyname from pg_policies where schemaname='public' and tablename='calls' and cmd in ('UPDATE','DELETE') loop
    execute format('drop policy %I on public.calls', p.policyname);
  end loop;
end $$;
create policy "own calls edit" on calls for update using (public.is_team() and lower(coalesce(logged_by,'')) = public.my_email());
create policy "own calls delete" on calls for delete using (public.is_team() and lower(coalesce(logged_by,'')) = public.my_email());

-- Phone numbers stored as digits only, so "(414) 555-0150" and "414.555.0150" both match "4145550150".
alter table contacts add column if not exists phone_digits text
  generated always as (regexp_replace(coalesce(phone,''), '\D', '', 'g')) stored;
alter table leads add column if not exists phone_digits text
  generated always as (regexp_replace(coalesce(contact_phone,''), '\D', '', 'g') || '|' || regexp_replace(coalesce(contact_phone2,''), '\D', '', 'g')) stored;
create index if not exists contacts_phone_digits_idx on contacts (phone_digits);
create index if not exists leads_phone_digits_idx on leads (phone_digits) where phone_digits <> '|';

select 'ownership rules ready' as result;
