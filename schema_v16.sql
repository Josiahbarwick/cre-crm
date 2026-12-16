-- schema_v16.sql — Deal Radar: public-data signals scored into Lead Finder leads.
-- Run after schema_v15.sql. Safe to re-run.

-- Properties the radar knows about (commercial, industrial, multifamily, land).
create table if not exists radar_properties (
  county text not null,                 -- 'MKE' (City of Milwaukee), 'MKC' (rest of Milwaukee County), 'WAU' (Waukesha County)
  taxkey text not null,
  address text,
  municipality text,
  owner_name text,
  owner_mailing text,
  owner_state text,
  property_class text,                  -- Commercial / Industrial / Multifamily / Land / Mixed / Other
  land_use text,
  building_sf numeric,
  units int,
  acres numeric,
  year_built int,
  assessed_value numeric,
  last_sale_date date,
  owner_occupied boolean,
  tif_district text,
  assessor_url text,
  updated_at timestamptz not null default now(),
  primary key (county, taxkey)
);

-- One row per (property, signal). Each source refresh re-marks what it still sees.
create table if not exists radar_signals (
  county text not null,
  taxkey text not null,
  signal text not null,                 -- e.g. tax_delinquent, foreclosure_sale, vacant_building, long_hold_30
  weight int not null default 0,
  detail text,
  data jsonb,
  source text,
  source_url text,
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  active boolean not null default true,
  primary key (county, taxkey, signal)
);
create index if not exists radar_signals_active on radar_signals(active);

-- Run log so the team can see when each source last refreshed.
create table if not exists radar_runs (
  id bigserial primary key,
  source text not null,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  rows_in int,
  leads_touched int,
  ok boolean,
  message text
);

-- Lead Finder gets the fields a property lead needs.
alter table leads add column if not exists lead_kind text;          -- Seller / Buyer / Tenant / Development / Landlord
alter table leads add column if not exists property_key text;       -- county|taxkey for parcel leads
alter table leads add column if not exists address text;
alter table leads add column if not exists owner_name text;
alter table leads add column if not exists owner_mailing text;
alter table leads add column if not exists municipality text;
alter table leads add column if not exists building_sf numeric;
alter table leads add column if not exists units int;
alter table leads add column if not exists acres numeric;
alter table leads add column if not exists assessed_value numeric;
alter table leads add column if not exists years_held numeric;
alter table leads add column if not exists reasons jsonb not null default '[]';
alter table leads add column if not exists radar boolean not null default false;
alter table leads add column if not exists updated_at timestamptz;
create unique index if not exists leads_property_key_key on leads(property_key);
create index if not exists leads_score_idx on leads(confidence_score desc);

alter table radar_properties enable row level security;
alter table radar_signals enable row level security;
alter table radar_runs enable row level security;
drop policy if exists "team reads radar properties" on radar_properties;
drop policy if exists "team reads radar signals" on radar_signals;
drop policy if exists "team reads radar runs" on radar_runs;
create policy "team reads radar properties" on radar_properties for select using (public.is_team());
create policy "team reads radar signals" on radar_signals for select using (public.is_team());
create policy "team reads radar runs" on radar_runs for select using (public.is_team());
-- (Writes come only from the deal-radar function, which uses the service role.)

-- Turn the signals on each property into one scored lead.
create or replace function public.radar_rescore(min_score int default 30)
returns int language plpgsql security definer set search_path = public as $$
declare n int;
begin
  with s as (
    select county, taxkey,
           least(100, sum(weight))::numeric as score,
           jsonb_agg(detail order by weight desc) as reasons,
           array_agg(signal) as signals
    from radar_signals where active
    group by county, taxkey
  ), scored as (
    select p.*, s.score, s.reasons, s.signals
    from s join radar_properties p using (county, taxkey)
    where s.score >= min_score
       or exists (select 1 from leads x where x.property_key = p.county || '|' || p.taxkey)
  ), up as (
    insert into leads as l (
      source, source_url, title, snippet, location_text, signal_type, property_type_guess,
      keywords_matched, confidence_score, status, lead_kind, property_key, address, owner_name,
      owner_mailing, municipality, building_sf, units, acres, assessed_value, years_held, reasons,
      radar, posted_at, updated_at)
    select
      'Deal Radar',
      coalesce(assessor_url, 'radar://' || county || '/' || taxkey),
      coalesce(address, 'Parcel ' || taxkey) || coalesce(' — ' || owner_name, ''),
      array_to_string(array(select jsonb_array_elements_text(reasons)), ' · '),
      municipality,
      case when signals && array['foreclosure_sale','tax_delinquent','vacant_building','brownfield'] then 'Seller'
           when signals && array['large_land','county_owned'] then 'Development'
           else 'Seller' end,
      property_class,
      to_jsonb(signals),
      score,
      'New',
      case when signals && array['foreclosure_sale','tax_delinquent','vacant_building','brownfield'] then 'Seller — distress'
           when signals && array['large_land','county_owned'] then 'Development site'
           when signals && array['owner_user_long_hold'] then 'Seller — owner-user'
           else 'Seller — long-term owner' end,
      county || '|' || taxkey,
      address, owner_name, owner_mailing, municipality, building_sf, units, acres, assessed_value,
      case when last_sale_date is not null then round(extract(epoch from (now() - last_sale_date::timestamptz)) / 31557600.0, 1) end,
      reasons, true, now(), now()
    from scored
    on conflict (property_key) do update set
      title = excluded.title, snippet = excluded.snippet, location_text = excluded.location_text,
      signal_type = excluded.signal_type, property_type_guess = excluded.property_type_guess,
      keywords_matched = excluded.keywords_matched, confidence_score = excluded.confidence_score,
      lead_kind = excluded.lead_kind, address = excluded.address, owner_name = excluded.owner_name,
      owner_mailing = excluded.owner_mailing, municipality = excluded.municipality,
      building_sf = excluded.building_sf, units = excluded.units, acres = excluded.acres,
      assessed_value = excluded.assessed_value, years_held = excluded.years_held,
      reasons = excluded.reasons, updated_at = now()
      -- status, notes and contact links the team set are never overwritten
    returning 1
  )
  select count(*) into n from up;
  -- Properties whose signals all went away (taxes paid, sale cancelled...): score drops to 0.
  update leads l set confidence_score = 0, reasons = '["No active signals right now"]'::jsonb, updated_at = now()
  where l.radar and l.property_key like '%|%' and l.property_key not like 'BUYER|%' and l.property_key not like 'LEG|%' and l.property_key not like 'NEWS|%'
    and l.confidence_score > 0
    and not exists (select 1 from radar_signals r where r.active and r.county || '|' || r.taxkey = l.property_key);
  return n;
end $$;
revoke all on function public.radar_rescore(int) from public, anon, authenticated;

-- Weekly schedule (pg_cron + pg_net call the deal-radar function; no keys involved).
create extension if not exists pg_cron;
create extension if not exists pg_net;
