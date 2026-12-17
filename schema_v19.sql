-- schema_v19: what each building is used for (office, retail, ...) and printable call sheets.
-- Safe to run more than once.

-- 1. Use type from the City of Milwaukee land-use code (standard industry codes).
--    Suburban and Waukesha records only say "commercial", so they stay blank.
create or replace function public.radar_use_group(code text) returns text
language sql immutable as $$
  select case
    when code is null or code !~ '^\d{4}$' then null
    when code in ('8830','8820','7021') then 'Apartments'
    when code in ('8880','8885') then 'Land'
    when code like '80%' then 'Medical'
    when code between '6000' and '6799' or code like '81%' or code like '87%' or code like '73%' then 'Office'
    when code in ('5812','5813') then 'Restaurant & bar'
    when code = '7523' then 'Parking'
    when code like '55%' or code like '75%' then 'Auto'
    when code like '70%' then 'Hotel'
    when code between '5200' and '5999' or code like '72%' or code like '78%' or code like '79%' then 'Retail & service'
    when code between '2000' and '3999' or code like '42%' or code like '50%' or code like '51%' or code like '15%' or code like '16%' or code like '17%' then 'Industrial & warehouse'
    when code like '82%' or code like '83%' or code like '84%' or code like '86%' or code like '91%' or code like '92%' or code like '93%' or code like '94%' or code like '95%' or code like '96%' or code like '97%' then 'Church, school & institutional'
    else null end
$$;

alter table leads add column if not exists use_group text;
create index if not exists leads_use_group_idx on leads (use_group) where radar;

create or replace function public.leads_set_use_group() returns trigger
language plpgsql as $$
begin
  if new.property_key like 'MKE|%' then
    select public.radar_use_group(p.land_use) into new.use_group
      from radar_properties p where p.county = 'MKE' and p.taxkey = split_part(new.property_key, '|', 2);
  end if;
  return new;
end $$;
drop trigger if exists leads_use_group on leads;
create trigger leads_use_group before insert or update of property_key, address on leads
  for each row execute function public.leads_set_use_group();

update leads l set use_group = public.radar_use_group(p.land_use)
  from radar_properties p
 where l.property_key = 'MKE|' || p.taxkey and p.county = 'MKE'
   and l.use_group is distinct from public.radar_use_group(p.land_use);

-- 2. Call sheets: a list of leads printed for a calling session, then results entered back.
create table if not exists call_sheets (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_by text not null default lower(auth.jwt() ->> 'email'),
  created_at timestamptz not null default now(),
  filters jsonb,
  lead_ids uuid[] not null default '{}',
  status text not null default 'Open',      -- Open, Done
  results jsonb,                            -- counts after results are entered
  finished_at timestamptz
);
alter table call_sheets enable row level security;
drop policy if exists "team sees call sheets" on call_sheets;
drop policy if exists "own call sheets insert" on call_sheets;
drop policy if exists "own call sheets update" on call_sheets;
drop policy if exists "own call sheets delete" on call_sheets;
create policy "team sees call sheets" on call_sheets for select using (public.is_team());
create policy "own call sheets insert" on call_sheets for insert with check (public.is_team() and created_by = lower(auth.jwt() ->> 'email'));
create policy "own call sheets update" on call_sheets for update using (created_by = lower(auth.jwt() ->> 'email'));
create policy "own call sheets delete" on call_sheets for delete using (created_by = lower(auth.jwt() ->> 'email'));

select 'call sheets ready' as result, count(*) filter (where use_group is not null) as leads_with_use from leads;
