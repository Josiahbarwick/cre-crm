// Supabase Edge Function: "deal-radar"
// Pulls free public data for the City of Milwaukee, the rest of Milwaukee County and
// Waukesha County, turns it into signals (tax delinquent, foreclosure sale, vacant,
// long-term owner, out-of-state owner, development land...), scores every property,
// and writes the best opportunities into the CRM's Lead Finder.
//
// Call:  GET/POST  .../functions/v1/deal-radar?source=<name>   (or source=all)
// Sources: mke_parcels, mke_delinquent, mke_vacant, mkc_foreclosures, mkc_parcels,
//          wau_parcels, mke_buyers, mke_council, news, rescore
// Uses the service role key Supabase gives every Edge Function (no secrets to set).

import { createClient } from "npm:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

const MKE_CKAN = "https://data.milwaukee.gov/api/3/action";
const MPROP = "0a2c7f31-cd15-4151-8222-09dd57d5f16d";
const DELINQ = "8f1367e1-6f8f-44cc-8ed6-2eecd8267ec7";
const VACANT = "46dca88b-fec0-48f1-bda6-7296249ea61f";
const SALES = ["f4b2cf5c-8a7d-4299-bc3b-b2d976c80fc5", "1f2dbf65-3ff9-49a2-a9ef-eb0b6c503017"]; // 2026, 2025
const MCLIO = "https://services2.arcgis.com/s1wgJQKbKJihhhaT/ArcGIS/rest/services";
const MKC_PARCELS = `${MCLIO}/Milwaukee_County_Parcels_Property_Information_view/FeatureServer/58`;
const MKC_FORECLOSE = `${MCLIO}/Foreclosed_Parcels/FeatureServer/25`;
const MKC_COUNTY_OWNED = `${MCLIO}/Milwaukee_County_Owned_Property/FeatureServer/58`;
const WAU_PARCELS = "https://gis.waukeshacounty.gov/host/rest/services/Web_Tax_Parcel/FeatureServer/2";
const LEGISTAR = "https://webapi.legistar.com/v1/milwaukee";
const UA = { "User-Agent": "NAI-CRM-DealRadar/1.0 (team CRM; contact josiahb@naipfefferle.com)" };

const YEAR_MS = 31557600000;
const now = () => new Date();
const clean = (s: unknown) => (s == null ? "" : String(s)).replace(/\s+/g, " ").trim();
const num = (s: unknown) => { const n = Number(String(s ?? "").replace(/[^0-9.\-]/g, "")); return Number.isFinite(n) ? n : null; };
const money = (n: number | null) => n == null ? "" : "$" + Math.round(n).toLocaleString("en-US");
const titleCase = (s: string) => s.toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase()).replace(/\b(Llc|Inc|Lp|Llp|Ltd|Co)\b/g, (m) => m.toUpperCase());
const stateOf = (cityState: string) => { const m = clean(cityState).match(/\b([A-Z]{2})\b\s*$/); return m ? m[1] : ""; };

async function getJSON(url: string, init: RequestInit = {}) {
  for (let i = 0; i < 3; i++) {
    const r = await fetch(url, { ...init, headers: { ...UA, Accept: "application/json", ...(init.headers || {}) } });
    if (r.ok) return await r.json();
    if (r.status < 500) throw new Error(`${r.status} from ${new URL(url).host}`);
    await new Promise((res) => setTimeout(res, 1500 * (i + 1)));
  }
  throw new Error(`Gave up on ${new URL(url).host}`);
}
async function ckanSQL(sql: string) {
  const j = await getJSON(`${MKE_CKAN}/datastore_search_sql?sql=${encodeURIComponent(sql)}`);
  if (!j.success) throw new Error("Milwaukee data API: " + JSON.stringify(j.error).slice(0, 200));
  return j.result.records as Record<string, any>[];
}
async function ckanAll(resource: string, pageSize = 5000) {
  const out: Record<string, any>[] = [];
  for (let offset = 0; ; offset += pageSize) {
    const j = await getJSON(`${MKE_CKAN}/datastore_search?resource_id=${resource}&limit=${pageSize}&offset=${offset}`);
    const recs = j.result.records as Record<string, any>[];
    out.push(...recs);
    if (recs.length < pageSize) break;
  }
  return out;
}
async function arcgisAll(layer: string, where: string, fields: string, page = 2000) {
  const out: Record<string, any>[] = [];
  for (let offset = 0; offset < 200000; offset += page) {
    const url = `${layer}/query?where=${encodeURIComponent(where)}&outFields=${encodeURIComponent(fields)}&returnGeometry=false&orderByFields=OBJECTID&resultOffset=${offset}&resultRecordCount=${page}&f=json`;
    const j = await getJSON(url);
    if (j.error) throw new Error(`${new URL(layer).host}: ${j.error.message}`);
    const feats = (j.features || []).map((f: any) => f.attributes);
    out.push(...feats);
    if (feats.length < page && !j.exceededTransferLimit) break;
  }
  return out;
}

async function upsert(table: string, rows: any[], onConflict: string, chunk = 800) {
  // Postgres refuses two rows with the same key in one batch: keep the last one for each key.
  const keyCols = onConflict.split(",");
  const byKey = new Map<string, any>();
  for (const r of rows) byKey.set(keyCols.map((k) => r[k]).join("\u0001"), r);
  rows = [...byKey.values()];
  for (let i = 0; i < rows.length; i += chunk) {
    const { error } = await sb.from(table).upsert(rows.slice(i, i + chunk), { onConflict });
    if (error) throw new Error(`${table}: ${error.message}`);
  }
}
// Mark a set of signals inactive before a source re-adds the ones it still sees.
async function resetSignals(county: string | string[], signals: string[]) {
  const counties = Array.isArray(county) ? county : [county];
  const { error } = await sb.from("radar_signals").update({ active: false }).in("county", counties).in("signal", signals);
  if (error) throw new Error("reset signals: " + error.message);
}
type Sig = { county: string; taxkey: string; signal: string; weight: number; detail: string; data?: any; source: string; source_url?: string | null };
async function putSignals(sigs: Sig[]) {
  const ts = now().toISOString();
  // When a property shows up twice for the same signal, the stronger one wins.
  const sorted = [...sigs].sort((x, y) => x.weight - y.weight);
  await upsert("radar_signals", sorted.map((s) => ({ ...s, active: true, last_seen: ts })), "county,taxkey,signal");
}

/* ------------------------------------------------------------------ sources */

// City of Milwaukee: every commercial, industrial, special-commercial and apartment parcel.
async function mkeParcels() {
  const cols = `"TAXKEY","HOUSE_NR_LO","HOUSE_NR_HI","SDIR","STREET","STTYPE","C_A_CLASS","LAND_USE","OWNER_NAME_1","OWNER_MAIL_ADDR","OWNER_CITY_STATE","OWNER_ZIP","CONVEY_DATE","OWN_OCPD","BLDG_AREA","NR_UNITS","LOT_AREA","YR_BUILT","C_A_TOTAL","ZONING"`;
  const rows: any[] = [];
  for (let off = 0; ; off += 5000) {
    const recs = await ckanSQL(`select ${cols} from "${MPROP}" where "C_A_CLASS" in ('2','3','4','7') order by "TAXKEY" limit 5000 offset ${off}`);
    rows.push(...recs);
    if (recs.length < 5000) break;
  }
  const props: any[] = [], sigs: Sig[] = [];
  const t = now().getTime();
  for (const r of rows) {
    const taxkey = clean(r.TAXKEY); if (!taxkey) continue;
    const lu = clean(r.LAND_USE);
    const cls = r.C_A_CLASS === "7" ? "Multifamily" : r.C_A_CLASS === "3" ? "Industrial" : lu === "8880" ? "Land" : r.C_A_CLASS === "4" ? "Commercial / industrial" : "Commercial";
    const addr = [clean(r.HOUSE_NR_LO) + (r.HOUSE_NR_HI && r.HOUSE_NR_HI !== r.HOUSE_NR_LO ? "-" + clean(r.HOUSE_NR_HI) : ""), clean(r.SDIR), clean(r.STREET), clean(r.STTYPE)].filter(Boolean).join(" ");
    const sale = r.CONVEY_DATE ? new Date(String(r.CONVEY_DATE).replace(" ", "T")) : null;
    const owner = clean(r.OWNER_NAME_1);
    const mailing = [clean(r.OWNER_MAIL_ADDR), clean(r.OWNER_CITY_STATE), clean(r.OWNER_ZIP).slice(0, 5)].filter(Boolean).join(", ");
    const st = stateOf(r.OWNER_CITY_STATE || "");
    const occupied = r.OWN_OCPD === "O";
    props.push({
      county: "MKE", taxkey, address: addr ? titleCase(addr) : null, municipality: "Milwaukee",
      owner_name: owner ? titleCase(owner) : null, owner_mailing: mailing ? titleCase(mailing) : null, owner_state: st || null,
      property_class: cls, land_use: lu || null, building_sf: num(r.BLDG_AREA) || null, units: num(r.NR_UNITS) || null,
      acres: r.LOT_AREA ? Math.round(num(r.LOT_AREA)! / 43560 * 100) / 100 : null, year_built: num(r.YR_BUILT) || null,
      assessed_value: num(r.C_A_TOTAL), last_sale_date: sale && !isNaN(+sale) ? sale.toISOString().slice(0, 10) : null,
      owner_occupied: occupied, assessor_url: `https://pp-milwaukee-co-wi-fb.app.landnav.com/login/index/?ReturnUrl=/Search/RealEstate/Search/ParcelRedirect?ParcelNumber=${taxkey}`, updated_at: now().toISOString(),
    });
    if (owner && /CITY OF MILWAUKEE|HOUSING AUTH|REDEVELOPMENT AUTH|MILWAUKEE COUNTY/i.test(owner)) continue;
    if (sale && !isNaN(+sale)) {
      const yrs = (t - +sale) / YEAR_MS;
      if (yrs >= 30) sigs.push({ county: "MKE", taxkey, signal: "long_hold", weight: 20, detail: `Same owner ${Math.floor(yrs)} years (since ${sale.getFullYear()})`, source: "Milwaukee property file" });
      else if (yrs >= 20) sigs.push({ county: "MKE", taxkey, signal: "long_hold", weight: 12, detail: `Same owner ${Math.floor(yrs)} years (since ${sale.getFullYear()})`, source: "Milwaukee property file" });
      if (occupied && yrs >= 20 && cls !== "Multifamily") sigs.push({ county: "MKE", taxkey, signal: "owner_user_long_hold", weight: 12, detail: "Owner occupies the building — retirement sale or sale-leaseback candidate", source: "Milwaukee property file" });
    }
    if (st && st !== "WI") sigs.push({ county: "MKE", taxkey, signal: "out_of_state_owner", weight: 8, detail: `Owner is out of state (${st})`, source: "Milwaukee property file" });
    if (cls === "Land" && (num(r.LOT_AREA) || 0) >= 43560 * 2) sigs.push({ county: "MKE", taxkey, signal: "large_land", weight: 22, detail: `Vacant land, ${Math.round(num(r.LOT_AREA)! / 43560 * 10) / 10} acres, zoned ${clean(r.ZONING) || "?"}`, source: "Milwaukee property file" });
  }
  await upsert("radar_properties", props, "county,taxkey");
  await resetSignals("MKE", ["long_hold", "owner_user_long_hold", "out_of_state_owner", "large_land"]);
  await putSignals(sigs);
  return { rows: props.length, signals: sigs.length };
}

// City of Milwaukee delinquent real estate taxes.
async function mkeDelinquent() {
  const rows = await ckanAll(DELINQ);
  const by = new Map<string, { total: number; years: Set<string>; owner: string }>();
  for (const r of rows) {
    const k = clean(r["Tax Key #"]); if (!k) continue;
    const e = by.get(k) || { total: 0, years: new Set<string>(), owner: clean(r["Owner's Name"]) };
    e.total += num(r["Total Tax Principal"]) || 0; e.years.add(clean(r["Levy Year"]));
    by.set(k, e);
  }
  const sigs: Sig[] = [];
  for (const [taxkey, e] of by) {
    if (e.total < 500) continue;
    const yrs = [...e.years].filter(Boolean).sort();
    sigs.push({
      county: "MKE", taxkey, signal: "tax_delinquent", weight: yrs.length >= 2 || e.total >= 25000 ? 40 : 30,
      detail: `Behind on property taxes: ${money(e.total)}${yrs.length ? ` (levy ${yrs.join(", ")})` : ""}`,
      data: { total: e.total, years: yrs }, source: "Milwaukee delinquent tax accounts",
      source_url: "https://data.milwaukee.gov/dataset/delinquent-real-estate-tax-accounts",
    });
  }
  await resetSignals("MKE", ["tax_delinquent"]);
  await putSignals(sigs);
  return { rows: rows.length, signals: sigs.length };
}

// City of Milwaukee registered vacant buildings.
async function mkeVacant() {
  const rows = await ckanAll(VACANT);
  const sigs: Sig[] = rows.filter((r) => clean(r.PARCELNBR)).map((r) => ({
    county: "MKE", taxkey: clean(r.PARCELNBR), signal: "vacant_building", weight: 25,
    detail: `Registered vacant building${r.DATEOPENED ? " since " + String(r.DATEOPENED).slice(0, 10) : ""}`,
    source: "Milwaukee vacant building registry", source_url: "https://data.milwaukee.gov/dataset/accelavacantbuilding",
  }));
  await resetSignals("MKE", ["vacant_building"]);
  await putSignals(sigs);
  return { rows: rows.length, signals: sigs.length };
}

// Milwaukee County sheriff foreclosure sales (all municipalities), upcoming and recent.
async function mkcForeclosures() {
  const since = new Date(now().getTime() - 45 * 86400000).toISOString().slice(0, 10);
  const rows = await arcgisAll(MKC_FORECLOSE, `Sale_Date >= DATE '${since}'`, "MCLIO_TAXKEY,MUNINAME,Sale_Date,Plaintiff,Defendant,Case_No,Address,Comment,Sale_Price,Purchaser");
  const sigs: Sig[] = [];
  const missing: string[] = [];
  for (const r of rows) {
    const taxkey = clean(r.MCLIO_TAXKEY); if (!taxkey) continue;
    const county = /^milwaukee$/i.test(clean(r.MUNINAME)) ? "MKE" : "MKC";
    const d = r.Sale_Date ? new Date(r.Sale_Date) : null;
    const adj = /ADJOURNED/i.test(clean(r.Comment)) ? " (adjourned before)" : "";
    sigs.push({
      county, taxkey, signal: "foreclosure_sale", weight: 45,
      detail: `Sheriff foreclosure sale ${d ? d.toISOString().slice(0, 10) : "scheduled"}${adj} — ${clean(r.Plaintiff)} (case ${clean(r.Case_No)})`,
      data: { plaintiff: clean(r.Plaintiff), defendant: clean(r.Defendant), case: clean(r.Case_No), address: clean(r.Address) },
      source: "Milwaukee County sheriff sales", source_url: `https://wcca.wicourts.gov/caseDetail.html?caseNo=${encodeURIComponent(clean(r.Case_No))}&countyNo=40`,
    });
    missing.push(taxkey);
  }
  // Make sure each foreclosure has a property record (it may be residential or a suburb).
  await ensureCountyParcels(missing);
  await resetSignals(["MKE", "MKC"], ["foreclosure_sale"]);
  await putSignals(sigs);
  return { rows: rows.length, signals: sigs.length };
}

function mkcClass(_code: string, desc: string) {
  if (/^COMMERCIAL$/i.test(desc)) return "Commercial";
  if (/^MANUFACTURING$/i.test(desc)) return "Industrial";
  if (/UNDEVELOPED|AGRICULTURAL/i.test(desc)) return "Land";
  if (/^RESIDENTIAL$/i.test(desc)) return "Residential";
  return desc ? titleCase(desc) : "Other";
}
function mkcProp(r: any) {
  const muni = clean(r.MUNINAME);
  const county = /^milwaukee$/i.test(muni) ? "MKE" : "MKC";
  const owner = clean(r.OWNERNAME1);
  const mailing = [clean(r.OWNERADDR), clean(r.OwnerCtySt), clean(r.OwnerZip).slice(0, 5)].filter(Boolean).join(", ");
  return {
    county, taxkey: clean(r.TAXKEY), address: r.ADDRESS ? titleCase(clean(r.ADDRESS)) : null, municipality: muni || null,
    owner_name: owner ? titleCase(owner) : null, owner_mailing: mailing ? titleCase(mailing) : null, owner_state: stateOf(r.OwnerCtySt || "") || null,
    property_class: mkcClass(clean(r.Code), clean(r.DESCRIPTION)), land_use: clean(r.DESCRIPTION) || null, acres: num(r.ACRES),
    assessor_url: clean(r.Assessment_URL) || null, updated_at: now().toISOString(),
  };
}
async function ensureCountyParcels(taxkeys: string[]) {
  const uniq = [...new Set(taxkeys)];
  for (let i = 0; i < uniq.length; i += 80) {
    const list = uniq.slice(i, i + 80).map((k) => `'${k.replace(/'/g, "")}'`).join(",");
    const rows = await arcgisAll(MKC_PARCELS, `TAXKEY IN (${list})`, "TAXKEY,MUNINAME,OWNERNAME1,OWNERADDR,OwnerCtySt,OwnerZip,ADDRESS,ACRES,Code,DESCRIPTION,Assessment_URL");
    const props = rows.map(mkcProp).filter((p) => p.taxkey);
    // Don't overwrite the richer City of Milwaukee record if we already have it.
    const mkeKeys = props.filter((p) => p.county === "MKE").map((p) => p.taxkey);
    let have = new Set<string>();
    if (mkeKeys.length) {
      const { data } = await sb.from("radar_properties").select("taxkey").eq("county", "MKE").in("taxkey", mkeKeys);
      have = new Set((data || []).map((d: any) => d.taxkey));
    }
    await upsert("radar_properties", props.filter((p) => !(p.county === "MKE" && have.has(p.taxkey))), "county,taxkey");
  }
}

// Rest of Milwaukee County (suburbs): commercial, industrial and undeveloped land parcels.
async function mkcParcels() {
  const rows = await arcgisAll(MKC_PARCELS, "MUNINAME <> 'Milwaukee' AND DESCRIPTION IN ('COMMERCIAL','MANUFACTURING','UNDEVELOPED LAND','AGRICULTURAL')",
    "TAXKEY,MUNINAME,OWNERNAME1,OWNERADDR,OwnerCtySt,OwnerZip,ADDRESS,ACRES,Code,DESCRIPTION,Assessment_URL", 2000);
  const props = rows.map(mkcProp).filter((p) => p.taxkey && p.county === "MKC");
  const sigs: Sig[] = [];
  for (const p of props) {
    if (/MILWAUKEE COUNTY|CITY OF|VILLAGE OF|STATE OF|SCHOOL|SEWERAGE/i.test(p.owner_name || "")) continue;
    if (p.owner_state && p.owner_state !== "WI") sigs.push({ county: "MKC", taxkey: p.taxkey, signal: "out_of_state_owner", weight: 8, detail: `Owner is out of state (${p.owner_state})`, source: "Milwaukee County parcels" });
    if (p.property_class === "Land" && (p.acres || 0) >= 3) sigs.push({ county: "MKC", taxkey: p.taxkey, signal: "large_land", weight: (p.acres || 0) >= 10 ? 30 : 22, detail: `Undeveloped land, ${p.acres} acres in ${p.municipality}`, source: "Milwaukee County parcels" });
  }
  // County-owned parcels that aren't parks or roads: possible surplus sites.
  const owned = await arcgisAll(MKC_COUNTY_OWNED, "1=1", "TAXKEY,MUNINAME,DESCRIPTION,Zoning_Desc,ADDRESS", 2000);
  for (const o of owned) {
    if (/PARK|PARKWAY|ROAD|HIGHWAY|EXPRESSWAY|ZOO|AIRPORT|COURTHOUSE/i.test(clean(o.DESCRIPTION) + " " + clean(o.Zoning_Desc))) continue;
    const county = /^milwaukee$/i.test(clean(o.MUNINAME)) ? "MKE" : "MKC";
    sigs.push({ county, taxkey: clean(o.TAXKEY), signal: "county_owned", weight: 12, detail: "Owned by Milwaukee County — possible surplus / RFP site", source: "Milwaukee County owned property" });
  }
  await upsert("radar_properties", props, "county,taxkey");
  await ensureCountyParcels(owned.map((o) => clean(o.TAXKEY)).filter(Boolean));
  await resetSignals("MKC", ["out_of_state_owner", "large_land", "county_owned"]);
  await resetSignals("MKE", ["county_owned"]);
  await putSignals(sigs);
  return { rows: props.length, signals: sigs.length };
}

// Waukesha County: commercial, manufacturing and larger undeveloped parcels.
async function wauParcels() {
  const rows = await arcgisAll(WAU_PARCELS,
    "PROPCLASS LIKE '%2%' OR PROPCLASS LIKE '%3%' OR ((PROPCLASS LIKE '%5%' OR PROPCLASS LIKE '%4%') AND GISAcres >= 5)",
    "TAXKEY,SITEADRESS,PLACENAME,OWNERNAMEFULL,PSTLADRESS,PSTLADRESSLINE1,PSTLADRESSLINE2,PROPCLASS,LNDVALUE,IMPVALUE,CNTASSDVALUE,GISAcres,TIFDIST", 3000);
  const props: any[] = [], sigs: Sig[] = [];
  for (const r of rows) {
    const taxkey = clean(r.TAXKEY); if (!taxkey) continue;
    const pc = clean(r.PROPCLASS);
    const cls = /3/.test(pc) ? "Industrial" : /2/.test(pc) ? "Commercial" : "Land";
    const st = stateOf(clean(r.PSTLADRESSLINE2).replace(/\s+\d{5}(-\d{4})?$/, ""));
    const site = clean(r.SITEADRESS);
    const occupied = !!site && clean(r.PSTLADRESSLINE1).toUpperCase() === site.toUpperCase();
    const acres = r.GISAcres ? Math.round(r.GISAcres * 100) / 100 : null;
    const owner = clean(r.OWNERNAMEFULL);
    props.push({
      county: "WAU", taxkey, address: site ? titleCase(site) : null, municipality: r.PLACENAME ? titleCase(clean(r.PLACENAME)) : null,
      owner_name: owner ? titleCase(owner) : null, owner_mailing: r.PSTLADRESS ? titleCase(clean(r.PSTLADRESS)) : null, owner_state: st || null,
      property_class: cls, land_use: pc || null, acres, assessed_value: num(r.CNTASSDVALUE) ?? ((num(r.LNDVALUE) || 0) + (num(r.IMPVALUE) || 0) || null),
      owner_occupied: occupied, tif_district: clean(r.TIFDIST) || null,
      assessor_url: `https://tax.waukeshacounty.gov/TaxDetail.aspx?taxkey=${encodeURIComponent(taxkey)}`, updated_at: now().toISOString(),
    });
    if (/COUNTY|CITY OF|VILLAGE OF|TOWN OF|STATE OF|SCHOOL DIST|DNR/i.test(owner)) continue;
    if (st && st !== "WI") sigs.push({ county: "WAU", taxkey, signal: "out_of_state_owner", weight: 8, detail: `Owner is out of state (${st})`, source: "Waukesha County parcels" });
    if (cls === "Land" && (acres || 0) >= 5) sigs.push({ county: "WAU", taxkey, signal: "large_land", weight: (acres || 0) >= 20 ? 30 : 22, detail: `Undeveloped / ag land, ${acres} acres in ${titleCase(clean(r.PLACENAME))}`, source: "Waukesha County parcels" });
    if (clean(r.TIFDIST) && cls !== "Industrial") sigs.push({ county: "WAU", taxkey, signal: "tif_district", weight: 8, detail: `In TIF district ${clean(r.TIFDIST)} — municipality wants it developed`, source: "Waukesha County parcels" });
  }
  await upsert("radar_properties", props, "county,taxkey");
  await resetSignals("WAU", ["out_of_state_owner", "large_land", "tif_district"]);
  await putSignals(sigs);
  return { rows: props.length, signals: sigs.length };
}

// Active buyers: owners who bought 2+ commercial / apartment properties in Milwaukee in the last ~2 years.
async function mkeBuyers() {
  const sales: any[] = [];
  for (const res of SALES) {
    const recs = await ckanSQL(`select "taxkey","Address","PropType","Style","FinishedSqft","Units","Sale_date","Sale_price" from "${res}" where "PropType" in ('Commercial','Lg Apartment','Manufacturing')`);
    sales.push(...recs);
  }
  const keys = [...new Set(sales.map((s) => clean(s.taxkey)).filter(Boolean))];
  const owners = new Map<string, { owner: string; mailing: string }>();
  for (let i = 0; i < keys.length; i += 300) {
    const list = keys.slice(i, i + 300).map((k) => `'${k}'`).join(",");
    const recs = await ckanSQL(`select "TAXKEY","OWNER_NAME_1","OWNER_MAIL_ADDR","OWNER_CITY_STATE","OWNER_ZIP" from "${MPROP}" where "TAXKEY" in (${list})`);
    for (const r of recs) owners.set(clean(r.TAXKEY), { owner: clean(r.OWNER_NAME_1), mailing: [clean(r.OWNER_MAIL_ADDR), clean(r.OWNER_CITY_STATE), clean(r.OWNER_ZIP).slice(0, 5)].filter(Boolean).join(", ") });
  }
  const byOwner = new Map<string, { mailing: string; buys: any[] }>();
  for (const s of sales) {
    const o = owners.get(clean(s.taxkey)); if (!o || !o.owner) continue;
    if (/CITY OF MILWAUKEE|REDEVELOPMENT|HOUSING AUTH/i.test(o.owner)) continue;
    const e = byOwner.get(o.owner) || { mailing: o.mailing, buys: [] };
    e.buys.push(s); byOwner.set(o.owner, e);
  }
  const leads: any[] = [];
  for (const [owner, e] of byOwner) {
    if (e.buys.length < 2) continue;
    const total = e.buys.reduce((a, b) => a + (num(b.Sale_price) || 0), 0);
    const types = [...new Set(e.buys.map((b) => clean(b.PropType).replace("Lg Apartment", "Apartment")))].join(", ");
    leads.push({
      source: "Deal Radar", source_url: `radar://buyer/${encodeURIComponent(owner)}`, property_key: `BUYER|${owner}`,
      title: `Active buyer: ${titleCase(owner)} — ${e.buys.length} purchases`,
      snippet: e.buys.slice(0, 6).map((b) => `${titleCase(clean(b.Address))} (${clean(b.PropType)}, ${money(num(b.Sale_price))}, ${clean(b.Sale_date)})`).join(" · "),
      location_text: "Milwaukee", signal_type: "Buyer", lead_kind: "Buyer — active acquirer", property_type_guess: types,
      confidence_score: Math.min(95, 45 + e.buys.length * 10), owner_name: titleCase(owner), owner_mailing: e.mailing ? titleCase(e.mailing) : null,
      municipality: "Milwaukee", reasons: [`Bought ${e.buys.length} ${types.toLowerCase()} properties since 2025 (${money(total)} total)`, "Likely buying more — pitch off-market listings or a buy-side search"],
      radar: true, status: "New", posted_at: now().toISOString(), updated_at: now().toISOString(),
    });
  }
  await upsertLeads(leads);
  return { rows: sales.length, leads: leads.length };
}

// Common Council: land sales, rezonings, planned developments, TIFs, development agreements.
// Not in the automatic run: Milwaukee's Legistar server refuses requests from Supabase's servers.
async function mkeCouncil() {
  const since = new Date(now().getTime() - 120 * 86400000).toISOString().slice(0, 19);
  const terms = ["sale of", "rezon", "zoning change", "Planned Development", "tax incremental", "development agreement", "surplus", "conveyance", "Request for Proposal"];
  const filter = `MatterIntroDate ge datetime'${since}' and (` + terms.map((t) => `substringof('${t}',MatterTitle)`).join(" or ") + ")";
  const items = await getJSON(`${LEGISTAR}/matters?$filter=${encodeURIComponent(filter)}&$orderby=MatterIntroDate desc&$top=200`);
  const leads = (items as any[]).filter((m) => !/appointment|commendation|reappointment/i.test(m.MatterTypeName || "")).map((m) => {
    const t = clean(m.MatterTitle);
    const kind = /sale of|conveyance|surplus|request for proposal/i.test(t) ? "Development — city land / sale" : /tax incremental|TID|development agreement/i.test(t) ? "Development — TIF / incentive" : "Development — rezoning";
    const addr = (t.match(/\b\d{2,5}(?:-\d{1,5})?\s+(?:[NSEW]\.?\s+)?[A-Z0-9][A-Za-z0-9.'-]*(?:\s+[A-Z][A-Za-z.'-]*){0,3}\s+(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Drive|Dr|Place|Pl|Lane|Ln|Court|Ct|Parkway|Pkwy|Way)\b\.?/) || [])[0];
    return {
      source: "Milwaukee Common Council", source_url: `https://milwaukee.legistar.com/LegislationDetail.aspx?ID=${m.MatterId}&GUID=${m.MatterGuid}`,
      property_key: `LEG|${m.MatterId}`, title: t.length > 220 ? t.slice(0, 217) + "…" : t,
      snippet: `File ${m.MatterFile} · ${clean(m.MatterTypeName)} · ${clean(m.MatterStatusName)} · introduced ${String(m.MatterIntroDate).slice(0, 10)}`,
      location_text: "Milwaukee", signal_type: "Development", lead_kind: kind, confidence_score: /sale of|surplus|request for proposal/i.test(t) ? 60 : 45,
      address: addr || null, municipality: "Milwaukee", posted_at: m.MatterIntroDate, reasons: [kind, `Council status: ${clean(m.MatterStatusName)}`],
      radar: true, status: "New", updated_at: now().toISOString(),
    };
  });
  await upsertLeads(leads);
  return { rows: (items as any[]).length, leads: leads.length };
}

// News: companies expanding, relocating, closing or selling in Milwaukee / Waukesha.
const PLACES = ["Milwaukee", "Waukesha", "Brookfield", "New Berlin", "Pewaukee", "Menomonee Falls", "Wauwatosa", "West Allis", "Oak Creek", "Franklin", "Muskego", "Oconomowoc", "Delafield", "Hartland", "Sussex", "Mukwonago", "Germantown", "Glendale", "Greenfield", "Cudahy", "South Milwaukee", "St. Francis", "Brown Deer", "Mequon", "Hales Corners", "Greendale", "Butler", "Elm Grove", "Lannon", "Merton", "Big Bend", "Wales", "Dousman", "Eagle", "Vernon"];
const NEWS_QUERIES = [
  "Milwaukee company expanding new facility", "Waukesha company expansion", "Milwaukee business relocating", "Waukesha County company relocating headquarters",
  "Milwaukee company outgrowing space", "Brookfield company new headquarters", "New Berlin manufacturer expansion", "Menomonee Falls warehouse lease",
  "Milwaukee business closing building", "Waukesha business closing", "Milwaukee building for sale", "Milwaukee owner retiring selling business",
  "Milwaukee development proposal", "Waukesha County development proposal", "Milwaukee plan commission rezoning", "Oak Creek industrial development",
];
async function news() {
  const seen = new Set<string>(); const leads: any[] = [];
  for (const q of NEWS_QUERIES) {
    let xml = "";
    try {
      const r = await fetch(`https://news.google.com/rss/search?q=${encodeURIComponent(q + " when:30d")}&hl=en-US&gl=US&ceid=US:en`, { headers: UA });
      xml = await r.text();
    } catch { continue; }
    for (const item of xml.split("<item>").slice(1)) {
      const get = (tag: string) => (item.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`)) || [])[1]?.replace(/<!\[CDATA\[|\]\]>/g, "").trim() || "";
      const title = get("title").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"');
      const link = get("link"); if (!link || seen.has(link)) continue; seen.add(link);
      const desc = get("description").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ");
      const text = title + " " + desc;
      const place = PLACES.find((p) => new RegExp(`\\b${p.replace(".", "\\.")}\\b`, "i").test(text));
      if (!place) continue;
      let kind = "", score = 40;
      if (/expan|new (?:facility|headquarters|hq|plant|location)|outgrow|relocat|moving to|lease[sd]? .*(?:square|sq)|hiring \d{2,}/i.test(text)) { kind = "Tenant / buyer — company needs space"; score = 55; }
      if (/clos(?:e|ing|ed)|shut(?:ting)? down|for sale|selling|retir|bankrupt|vacat|consolidat/i.test(text)) { kind = kind ? "Seller / tenant — company moving" : "Seller — business closing or selling"; score = Math.max(score, 55); }
      if (/develop|rezon|apartments|proposal|plan commission|groundbreaking|tif\b/i.test(text) && !kind) { kind = "Development — project nearby"; score = 40; }
      if (!kind) continue;
      leads.push({
        source: "News", source_url: link, property_key: `NEWS|${link.slice(-120)}`, title: title.slice(0, 240),
        snippet: desc.slice(0, 400), location_text: place, signal_type: kind.split(" ")[0].replace(/[^A-Za-z]/g, ""), lead_kind: kind,
        confidence_score: score, municipality: place, posted_at: get("pubDate") ? new Date(get("pubDate")).toISOString() : now().toISOString(),
        reasons: [kind, `Search: ${q}`], radar: true, status: "New", updated_at: now().toISOString(),
      });
    }
  }
  await upsertLeads(leads);
  return { rows: seen.size, leads: leads.length };
}

// Insert new leads; for ones the team already has, refresh the facts but keep their status and notes.
async function upsertLeads(leads: any[]) {
  if (!leads.length) return;
  const keys = leads.map((l) => l.property_key);
  const existing = new Set<string>();
  for (let i = 0; i < keys.length; i += 300) {
    const { data } = await sb.from("leads").select("property_key").in("property_key", keys.slice(i, i + 300));
    (data || []).forEach((d: any) => existing.add(d.property_key));
  }
  // Skip anything already in Lead Finder under the same link (e.g. found earlier by the old finder).
  const urls = leads.map((l) => l.source_url).filter(Boolean);
  const takenUrls = new Set<string>();
  // News links are long, so check them a few at a time to keep each request short.
  for (let i = 0; i < urls.length; i += 15) {
    const { data, error } = await sb.from("leads").select("source_url,property_key").in("source_url", urls.slice(i, i + 15));
    if (error) throw new Error(`checking existing links: ${error.message}`);
    (data || []).forEach((d: any) => { if (!d.property_key || !existing.has(d.property_key)) takenUrls.add(d.source_url); });
  }
  const seenUrl = new Set<string>();
  const fresh = leads.filter((l) => {
    if (existing.has(l.property_key) || takenUrls.has(l.source_url) || seenUrl.has(l.source_url)) return false;
    seenUrl.add(l.source_url); return true;
  });
  const old = leads.filter((l) => existing.has(l.property_key)).map(({ status, ...rest }) => rest);
  if (fresh.length) await upsert("leads", fresh, "property_key");
  for (const l of old) await sb.from("leads").update(l).eq("property_key", l.property_key);
}

/* ------------------------------------------------------------------ runner */
const SOURCES: Record<string, () => Promise<any>> = {
  mke_parcels: mkeParcels, mke_delinquent: mkeDelinquent, mke_vacant: mkeVacant, mkc_foreclosures: mkcForeclosures,
  mkc_parcels: mkcParcels, wau_parcels: wauParcels, mke_buyers: mkeBuyers, news,
  rescore: async () => ({}),
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const url = new URL(req.url);
  const source = url.searchParams.get("source") || "status";
  if (source === "status") {
    const { data } = await sb.from("radar_runs").select("source,started_at,finished_at,ok,rows_in,leads_touched,message").order("started_at", { ascending: false }).limit(30);
    return json({ ok: true, sources: Object.keys(SOURCES), recent: data });
  }
  const list = source === "all" ? Object.keys(SOURCES) : source.split(",");
  const results: Record<string, any> = {};
  for (const s of list) {
    const fn = SOURCES[s]; if (!fn) { results[s] = { error: "unknown source" }; continue; }
    // Light cooldown so repeated clicks can't hammer the public data sites.
    const { data: last } = await sb.from("radar_runs").select("started_at").eq("source", s).eq("ok", true).order("started_at", { ascending: false }).limit(1);
    if (last && last[0] && now().getTime() - new Date(last[0].started_at).getTime() < 20 * 60000 && url.searchParams.get("force") !== "1") {
      results[s] = { skipped: "ran in the last 20 minutes" }; continue;
    }
    const { data: run } = await sb.from("radar_runs").insert({ source: s }).select("id").single();
    try {
      const r = await fn();
      const { data: touched, error } = await sb.rpc("radar_rescore", { min_score: 30 });
      if (error) throw new Error("rescore: " + error.message);
      results[s] = { ...r, scored_leads: touched };
      await sb.from("radar_runs").update({ finished_at: now().toISOString(), ok: true, rows_in: r.rows ?? null, leads_touched: (r.leads ?? 0) + (touched ?? 0), message: JSON.stringify(r) }).eq("id", run!.id);
    } catch (e) {
      results[s] = { error: String((e as Error).message || e) };
      await sb.from("radar_runs").update({ finished_at: now().toISOString(), ok: false, message: String((e as Error).message || e).slice(0, 500) }).eq("id", run!.id);
    }
  }
  return json({ ok: true, results });
});
