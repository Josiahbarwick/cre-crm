-- schema_v17: owner contact info and outreach on Deal Radar leads.
-- Safe to run more than once.

alter table leads add column if not exists contact_name text;
alter table leads add column if not exists contact_title text;
alter table leads add column if not exists contact_email text;
alter table leads add column if not exists contact_phone2 text;
alter table leads add column if not exists contact_source text;
alter table leads add column if not exists has_contact boolean not null default false;
alter table leads add column if not exists do_not_contact boolean not null default false;
alter table leads add column if not exists last_touch_at timestamptz;
alter table leads add column if not exists last_touch text;
alter table leads add column if not exists touch_count int not null default 0;
alter table leads add column if not exists next_followup date;

update leads set has_contact = true
 where not has_contact and (coalesce(contact_phone,'') <> '' or coalesce(contact_email,'') <> '');

create index if not exists leads_has_contact_idx on leads (has_contact) where radar;
create index if not exists leads_followup_idx on leads (next_followup) where next_followup is not null;

-- Every call, voicemail and email, so the team can see the history on a lead.
create table if not exists lead_touches (
  id uuid primary key default gen_random_uuid(),
  lead_id uuid not null references leads(id) on delete cascade,
  kind text not null,            -- Call, Email, Note
  outcome text,                  -- No answer, Left voicemail, Talked, Interested, ...
  note text,
  by_email text not null default lower(auth.jwt() ->> 'email'),
  created_at timestamptz not null default now()
);
create index if not exists lead_touches_lead_idx on lead_touches (lead_id, created_at desc);
alter table lead_touches enable row level security;
drop policy if exists "team reads touches" on lead_touches;
drop policy if exists "team logs touches" on lead_touches;
drop policy if exists "own touches delete" on lead_touches;
create policy "team reads touches" on lead_touches for select using (auth.role() = 'authenticated');
create policy "team logs touches" on lead_touches for insert with check (auth.role() = 'authenticated' and by_email = lower(auth.jwt() ->> 'email'));
create policy "own touches delete" on lead_touches for delete using (by_email = lower(auth.jwt() ->> 'email'));

select 'contact tools ready' as result;
