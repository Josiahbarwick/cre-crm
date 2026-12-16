/* =====================================================================
   Deal Radar — the organized view of what the radar finds.

   The radar fills the `leads` table with a few thousand properties
   (radar = true). That's too many to hold in memory, so this page asks
   Supabase for one filtered page at a time and counts each group on
   the server. Hand-added and old Lead Finder leads stay on the
   "Saved leads" side, which is the original page.
   ===================================================================== */

const RADAR_GROUPS = [
  { key:'top',      label:'Top picks',          hint:'Score 60+ across every type' },
  { key:'distress', label:'Distressed sellers', hint:'Foreclosure, back taxes, vacant buildings', kind:'Seller — distress' },
  { key:'owner',    label:'Owner-users',        hint:'Businesses that own their building and have held it a long time', kind:'Seller — owner-user' },
  { key:'long',     label:'Long-term owners',   hint:'Held 20+ years, or owner lives out of state', kind:'Seller — long-term owner' },
  { key:'dev',      label:'Development sites',  hint:'Large land and county-owned parcels', kind:'Development site' },
  { key:'buyers',   label:'Active buyers',      hint:'Bought 2+ commercial or apartment properties since 2025', kind:'Buyer — active acquirer' },
  { key:'news',     label:'In the news',        hint:'Expansions, relocations, closings, new projects' },
];
const RADAR_AREAS = [
  { key:'', label:'All areas' },
  { key:'MKE', label:'City of Milwaukee' },
  { key:'MKC', label:'Milwaukee County suburbs' },
  { key:'WAU', label:'Waukesha County' },
];
const RADAR_TYPES = [
  { key:'',            label:'All property types' },
  { key:'commercial',  label:'Commercial / retail / office', or:'property_type_guess.ilike.*commercial*' },
  { key:'industrial',  label:'Industrial',  or:'property_type_guess.ilike.*industrial*,property_type_guess.ilike.*manufactur*' },
  { key:'multifamily', label:'Multifamily', or:'property_type_guess.ilike.*multifamily*,property_type_guess.ilike.*apartment*' },
  { key:'land',        label:'Land',        or:'property_type_guess.ilike.*land*,property_type_guess.ilike.*agricult*' },
  { key:'homes',       label:'Homes (foreclosures)', or:'property_type_guess.ilike.*residential*' },
];
const RADAR_STATUSES = [
  { key:'open', label:'Open (not dismissed)' },
  { key:'New', label:'New only' },
  { key:'Reviewed', label:'Reviewed' },
  { key:'Contacted', label:'Contacted' },
  { key:'Converted', label:'Converted' },
  { key:'Dismissed', label:'Dismissed' },
];
const RADAR_PAGE = 50;
const RADAR = {
  mode: 'radar', group: 'top', area: '', type: '', status: 'open', town: '', minScore: 1,
  mine: false, q: '', sort: 'score', page: 0, open: null, counts: {}, lastRun: null, seq: 0,
};

function radarQuery(select, opts, skipGroup){
  let q = supabaseClient.from('leads').select(select, opts).eq('radar', true);
  if(!skipGroup){
    const g = RADAR_GROUPS.find(x=>x.key===RADAR.group);
    if(g && g.kind) q = q.eq('lead_kind', g.kind);
    if(RADAR.group==='top') q = q.gte('confidence_score', 60);
    if(RADAR.group==='news') q = q.like('property_key', 'NEWS|%');
  }
  if(RADAR.area) q = q.like('property_key', RADAR.area + '|%');
  const t = RADAR_TYPES.find(x=>x.key===RADAR.type);
  if(t && t.or) q = q.or(t.or);
  else q = q.or('property_type_guess.is.null,property_type_guess.not.ilike.*residential*'); // homes hidden unless asked for
  if(RADAR.town) q = q.ilike('municipality', '%' + RADAR.town + '%');
  if(RADAR.minScore) q = q.gte('confidence_score', RADAR.minScore);
  if(RADAR.status==='open') q = q.in('status', ['New','Reviewed','Contacted']);
  else if(RADAR.status) q = q.eq('status', RADAR.status);
  if(RADAR.mine) q = q.eq('owner_email', currentUserEmail().toLowerCase());
  if(RADAR.q) q = q.ilike('title', '%' + RADAR.q.replace(/[%,()]/g,' ') + '%');
  return q;
}
function radarSorted(q){
  if(RADAR.sort==='value') return q.order('assessed_value', { ascending:false, nullsFirst:false });
  if(RADAR.sort==='held') return q.order('years_held', { ascending:false, nullsFirst:false });
  if(RADAR.sort==='newest') return q.order('created_at', { ascending:false });
  return q.order('confidence_score', { ascending:false }).order('assessed_value', { ascending:false, nullsFirst:false });
}

function renderLeadFinder(){
  if(!leadsSchemaReady || RADAR.mode==='saved'){
    renderLeads();
    const head = document.querySelector('#view .page-head');
    if(head) head.insertAdjacentHTML('afterend', radarSwitchHtml());
    wireRadarSwitch();
    return;
  }
  const view = document.getElementById('view');
  view.className = 'view';
  view.innerHTML = `
    <div class="page-head">
      <div><h1>Lead Finder</h1><p id="rdSub">Properties across Milwaukee and Waukesha counties that look ready to sell, lease, develop or buy</p></div>
      <div style="display:flex;gap:8px;">
        <button class="btn outline" id="rdCsv">Download CSV</button>
      </div>
    </div>
    ${radarSwitchHtml()}
    <div class="rd-groups" id="rdGroups">${RADAR_GROUPS.map(g=>`
      <button class="rd-group ${RADAR.group===g.key?'on':''}" data-g="${g.key}" title="${esc(g.hint)}">
        <span class="rd-g-label">${esc(g.label)}</span><span class="rd-g-n" data-n="${g.key}">…</span>
      </button>`).join('')}</div>
    <p class="cell-sub rd-hint" id="rdHint">${esc((RADAR_GROUPS.find(g=>g.key===RADAR.group)||{}).hint||'')}</p>
    <div class="filters-row rd-filters">
      <input type="search" id="rdQ" placeholder="Address or owner" value="${esc(RADAR.q)}">
      <select id="rdArea">${RADAR_AREAS.map(a=>`<option value="${a.key}" ${a.key===RADAR.area?'selected':''}>${esc(a.label)}</option>`).join('')}</select>
      <input type="text" id="rdTown" placeholder="City / village / town" value="${esc(RADAR.town)}" style="width:170px;">
      <select id="rdType">${RADAR_TYPES.map(a=>`<option value="${a.key}" ${a.key===RADAR.type?'selected':''}>${esc(a.label)}</option>`).join('')}</select>
      <select id="rdScore">${[[1,'Any score'],[40,'Score 40+'],[60,'Score 60+'],[80,'Score 80+'],[0,'Include faded']].map(([v,l])=>`<option value="${v}" ${Number(RADAR.minScore)===v?'selected':''}>${l}</option>`).join('')}</select>
      <select id="rdStatus">${RADAR_STATUSES.map(a=>`<option value="${a.key}" ${a.key===RADAR.status?'selected':''}>${esc(a.label)}</option>`).join('')}</select>
      <select id="rdSort">${[['score','Highest score'],['value','Highest value'],['held','Held longest'],['newest','Newest found']].map(([v,l])=>`<option value="${v}" ${RADAR.sort===v?'selected':''}>Sort: ${l}</option>`).join('')}</select>
      <label class="rd-mine"><input type="checkbox" id="rdMine" ${RADAR.mine?'checked':''}> Claimed by me</label>
    </div>
    <div class="table-wrap"><table class="rd-table">
      <thead><tr><th style="width:64px;">Score</th><th>Property</th><th>Owner</th><th>Why it's here</th><th>Size</th><th style="text-align:right;">Assessed</th><th style="width:110px;">Status</th></tr></thead>
      <tbody id="rdBody"><tr><td colspan="7" class="cell-sub" style="padding:28px;text-align:center;">Loading…</td></tr></tbody>
    </table></div>
    <div class="rd-pager" id="rdPager"></div>
  `;
  wireRadarSwitch();
  view.querySelectorAll('.rd-group').forEach(b=> b.onclick = ()=>{ RADAR.group = b.dataset.g; RADAR.page = 0; renderLeadFinder(); });
  let qTimer;
  const reload = ()=>{ RADAR.page = 0; radarLoad(true); };
  document.getElementById('rdQ').oninput = e=>{ clearTimeout(qTimer); qTimer = setTimeout(()=>{ RADAR.q = e.target.value.trim(); reload(); }, 300); };
  document.getElementById('rdTown').oninput = e=>{ clearTimeout(qTimer); qTimer = setTimeout(()=>{ RADAR.town = e.target.value.trim(); reload(); }, 300); };
  document.getElementById('rdArea').onchange = e=>{ RADAR.area = e.target.value; reload(); };
  document.getElementById('rdType').onchange = e=>{ RADAR.type = e.target.value; reload(); };
  document.getElementById('rdScore').onchange = e=>{ RADAR.minScore = Number(e.target.value); reload(); };
  document.getElementById('rdStatus').onchange = e=>{ RADAR.status = e.target.value; reload(); };
  document.getElementById('rdSort').onchange = e=>{ RADAR.sort = e.target.value; RADAR.page = 0; radarLoad(false); };
  document.getElementById('rdMine').onchange = e=>{ RADAR.mine = e.target.checked; reload(); };
  document.getElementById('rdCsv').onclick = radarCsv;
  radarLoad(true);
}

function radarSwitchHtml(){
  return `<div class="rd-switch"><div class="seg">
    <button data-mode="radar" class="${RADAR.mode==='radar'?'on':''}">Deal Radar</button>
    <button data-mode="saved" class="${RADAR.mode==='saved'?'on':''}">Saved &amp; manual leads</button>
  </div><span class="cell-sub" id="rdRun"></span></div>`;
}
function wireRadarSwitch(){
  document.querySelectorAll('.rd-switch [data-mode]').forEach(b=> b.onclick = ()=>{ RADAR.mode = b.dataset.mode; renderLeadFinder(); });
  radarLastRun().then(t=>{ const el = document.getElementById('rdRun'); if(el && t) el.textContent = 'Radar last checked the public records ' + timeAgo(t); });
}
async function radarLastRun(){
  if(RADAR.lastRun) return RADAR.lastRun;
  const { data } = await supabaseClient.from('radar_runs').select('finished_at').eq('ok', true).order('finished_at', { ascending:false }).limit(1);
  RADAR.lastRun = data && data[0] ? data[0].finished_at : null;
  return RADAR.lastRun;
}

async function radarLoad(withCounts){
  const seq = ++RADAR.seq;
  const body = document.getElementById('rdBody');
  if(!body) return;
  const from = RADAR.page * RADAR_PAGE;
  const cols = 'id,title,address,municipality,owner_name,owner_mailing,owner_email,lead_kind,property_key,property_type_guess,confidence_score,reasons,building_sf,units,acres,assessed_value,years_held,status,source_url,snippet,signal_type,contact_id,notes,created_at,source,location_text';
  const res = await radarSorted(radarQuery(cols, { count:'exact' })).range(from, from + RADAR_PAGE - 1);
  if(seq !== RADAR.seq) return;
  if(res.error){ body.innerHTML = `<tr><td colspan="7" class="cell-sub" style="padding:28px;">Couldn't load the radar: ${esc(res.error.message)}</td></tr>`; return; }
  const rows = res.data || [];
  RADAR.rows = rows;
  body.innerHTML = rows.length ? rows.map(radarRowHtml).join('') :
    `<tr><td colspan="7" class="cell-sub" style="padding:28px;text-align:center;">Nothing matches these filters. Try another area, a lower score, or clear the search.</td></tr>`;
  body.querySelectorAll('tr[data-id]').forEach(tr=> tr.onclick = ()=> radarOpen(tr.dataset.id));
  const total = res.count || 0;
  const pages = Math.max(1, Math.ceil(total / RADAR_PAGE));
  document.getElementById('rdPager').innerHTML = `
    <span class="cell-sub">${total ? `${(from+1).toLocaleString()}–${Math.min(from+RADAR_PAGE,total).toLocaleString()} of ${total.toLocaleString()}` : '0 results'}</span>
    <span style="display:flex;gap:6px;">
      <button class="btn outline sm" id="rdPrev" ${RADAR.page===0?'disabled':''}>Previous</button>
      <button class="btn outline sm" id="rdNext" ${RADAR.page>=pages-1?'disabled':''}>Next</button>
    </span>`;
  document.getElementById('rdPrev').onclick = ()=>{ RADAR.page--; radarLoad(false); window.scrollTo({top:0}); };
  document.getElementById('rdNext').onclick = ()=>{ RADAR.page++; radarLoad(false); window.scrollTo({top:0}); };
  const n = document.querySelector(`[data-n="${RADAR.group}"]`); if(n) n.textContent = total.toLocaleString();
  if(withCounts) radarCounts(seq);
}

async function radarCounts(seq){
  const out = await Promise.all(RADAR_GROUPS.map(async g=>{
    let q = radarQuery('id', { count:'exact', head:true }, true);
    if(g.kind) q = q.eq('lead_kind', g.kind);
    if(g.key==='top') q = q.gte('confidence_score', 60);
    if(g.key==='news') q = q.like('property_key', 'NEWS|%');
    const { count } = await q;
    return [g.key, count||0];
  }));
  if(seq !== RADAR.seq) return;
  out.forEach(([k,c])=>{ const el = document.querySelector(`[data-n="${k}"]`); if(el) el.textContent = c.toLocaleString(); });
}

function radarScoreHtml(s){
  s = Math.round(s||0);
  const cls = s>=80 ? 'hot' : s>=60 ? 'warm' : s>=40 ? 'mid' : 'low';
  return `<span class="rd-score ${cls}">${s}</span>`;
}
function radarArea(key){
  const p = String(key||'').split('|')[0];
  return { MKE:'Milwaukee', MKC:'Milwaukee Co.', WAU:'Waukesha Co.', BUYER:'Buyer', NEWS:'News', LEG:'Council' }[p] || '';
}
function radarSize(r){
  const b = [];
  if(r.building_sf) b.push(Number(r.building_sf).toLocaleString() + ' SF');
  if(r.units) b.push(r.units + ' units');
  if(r.acres) b.push((Math.round(r.acres*10)/10) + ' ac');
  return b.join(' · ');
}
function radarReasons(r){
  let a = r.reasons;
  if(typeof a === 'string'){ try{ a = JSON.parse(a); }catch(e){ a = [a]; } }
  return Array.isArray(a) ? a : [];
}
function radarRowHtml(r){
  const reasons = radarReasons(r);
  const place = r.address || r.title || '';
  const sub = [r.municipality || r.location_text, radarArea(r.property_key)!=='Milwaukee' ? radarArea(r.property_key) : '', r.property_type_guess].filter(Boolean).join(' · ');
  const claimed = r.owner_email ? avatarHtml(r.owner_email, 20) : '';
  return `<tr data-id="${esc(r.id)}" class="rd-row ${RADAR.open===r.id?'sel':''}">
    <td>${radarScoreHtml(r.confidence_score)}</td>
    <td><div class="cell-name">${esc(place.length>70?place.slice(0,68)+'…':place)}</div><div class="cell-sub">${esc(sub)}</div></td>
    <td><div>${esc(r.owner_name||'')}</div>${r.owner_mailing && !/^\s*$/.test(r.owner_mailing) ? `<div class="cell-sub">${esc(String(r.owner_mailing).slice(0,48))}</div>`:''}</td>
    <td><div class="rd-why">${esc(reasons[0]||r.lead_kind||'')}</div>${reasons.length>1?`<div class="cell-sub">+${reasons.length-1} more</div>`:''}</td>
    <td class="cell-sub">${esc(radarSize(r))}</td>
    <td style="text-align:right;">${r.assessed_value ? esc(money(r.assessed_value)) : ''}</td>
    <td><span class="rd-status s-${esc(String(r.status||'New').toLowerCase())}">${esc(r.status||'New')}</span> ${claimed}</td>
  </tr>`;
}

/* ---------------- detail panel ---------------- */
async function radarOpen(id){
  RADAR.open = id;
  document.querySelectorAll('.rd-row').forEach(tr=> tr.classList.toggle('sel', tr.dataset.id===id));
  let r = (RADAR.rows||[]).find(x=>x.id===id);
  const { data } = await supabaseClient.from('leads').select('*').eq('id', id).maybeSingle();
  if(data) r = data;
  if(!r) return;
  const reasons = radarReasons(r);
  const addr = r.address ? `${r.address}, ${r.municipality||''}, WI` : '';
  const assessor = r.source_url && /^https?:/.test(r.source_url) ? r.source_url : '';
  const isNews = String(r.property_key||'').startsWith('NEWS|');
  const facts = [
    ['Type', r.property_type_guess], ['Area', [...new Set([r.municipality, radarArea(r.property_key)].filter(Boolean))].join(' · ')],
    ['Building', r.building_sf ? Number(r.building_sf).toLocaleString()+' SF' : ''], ['Units', r.units], ['Land', r.acres ? (Math.round(r.acres*100)/100)+' acres' : ''],
    ['Assessed', r.assessed_value ? money(r.assessed_value) : ''], ['Owned for', r.years_held ? Math.round(r.years_held)+' years' : ''],
    ['Found', timeAgo(r.created_at)],
  ].filter(([,v])=>v!==null && v!==undefined && v!=='');
  const root = document.getElementById('modalRoot');
  root.innerHTML = `
    <div class="rd-drawer-bg"></div>
    <aside class="rd-drawer" role="dialog" aria-label="Lead details">
      <div class="rd-d-head">
        <div style="min-width:0;">
          <div class="cell-sub">${esc(r.lead_kind||'Lead')}</div>
          <h3>${esc(r.address || r.title || '')}</h3>
          ${r.owner_name ? `<div class="rd-d-owner">${esc(r.owner_name)}</div>` : ''}
          ${r.owner_mailing ? `<div class="cell-sub">Mailing: ${esc(r.owner_mailing)}</div>` : ''}
        </div>
        <div style="display:flex;align-items:flex-start;gap:10px;">${radarScoreHtml(r.confidence_score)}<button class="modal-close" aria-label="Close">&times;</button></div>
      </div>
      <div class="rd-d-body">
        <h4>Why it's here</h4>
        <ul class="rd-reasons">${(reasons.length?reasons:[r.snippet||'—']).map(x=>`<li>${esc(x)}</li>`).join('')}</ul>
        ${isNews && r.snippet ? `<p class="cell-sub">${esc(r.snippet)}</p>` : ''}
        <div class="view-detail-grid">${facts.map(([k,v])=>`<div><div class="ik">${esc(k)}</div><div class="iv">${esc(v)}</div></div>`).join('')}</div>
        <div class="rd-links">
          ${assessor ? `<a class="btn outline sm" href="${esc(assessor)}" target="_blank" rel="noopener">${isNews?'Read the article':'Tax / assessor record'}</a>` : ''}
          ${addr ? `<a class="btn outline sm" href="https://www.google.com/maps/search/${encodeURIComponent(addr)}" target="_blank" rel="noopener">Map</a>` : ''}
          ${r.owner_name ? `<a class="btn outline sm" href="https://www.google.com/search?q=${encodeURIComponent('"'+r.owner_name+'" Wisconsin')}" target="_blank" rel="noopener">Look up owner</a>` : ''}
          ${r.owner_name && /\b(LLC|INC|CORP|CO|LP|LTD|COMPANY|TRUST)\b/i.test(r.owner_name) ? `<a class="btn outline sm" href="https://apps.dfi.wi.gov/apps/corpsearch/Results.aspx?type=Simple&q=${encodeURIComponent(r.owner_name)}" target="_blank" rel="noopener">WI business record</a>` : ''}
        </div>
        <h4>Status</h4>
        <div class="seg" id="rdDStatus">${['New','Reviewed','Contacted','Dismissed'].map(s=>`<button data-s="${s}" class="${(r.status||'New')===s?'on':''}">${s}</button>`).join('')}</div>
        <div class="rd-claim">${r.owner_email
          ? `${avatarHtml(r.owner_email, 24)} <span>Claimed by ${esc(personName(r.owner_email))}</span>${r.owner_email.toLowerCase()===currentUserEmail().toLowerCase()?` <button class="btn outline sm" id="rdUnclaim">Release</button>`:''}`
          : `<button class="btn outline sm" id="rdClaim">Claim this lead</button> <span class="cell-sub">so the team knows you're working it</span>`}</div>
        <h4>Notes</h4>
        <textarea id="rdNotes" rows="3" placeholder="Called, left a message…">${esc(r.notes||'')}</textarea>
        <div style="display:flex;gap:8px;justify-content:space-between;margin-top:10px;">
          <button class="btn outline sm" id="rdSaveNotes">Save notes</button>
          ${r.status==='Converted' ? `<span class="cell-sub">Already added as a contact</span>` : `<button class="btn gold sm" id="rdConvert">Add owner as a contact</button>`}
        </div>
      </div>
    </aside>`;
  const close = ()=>{ root.innerHTML=''; RADAR.open = null; document.querySelectorAll('.rd-row.sel').forEach(tr=>tr.classList.remove('sel')); };
  root.querySelector('.modal-close').onclick = close;
  root.querySelector('.rd-drawer-bg').onclick = close;
  const save = async (patch, msg)=>{
    const { error } = await supabaseClient.from('leads').update(patch).eq('id', id);
    if(error){ toast("Couldn't save: " + error.message); return false; }
    if(msg) toast(msg);
    await radarLoad(true); radarOpen(id); return true;
  };
  root.querySelectorAll('#rdDStatus [data-s]').forEach(b=> b.onclick = ()=> save({ status:b.dataset.s }, b.dataset.s==='Dismissed' ? 'Dismissed — it won\'t show in open leads' : 'Status saved'));
  const claim = root.querySelector('#rdClaim'); if(claim) claim.onclick = ()=> save({ owner_email: currentUserEmail().toLowerCase(), status: r.status==='New' ? 'Reviewed' : r.status }, 'Claimed');
  const unclaim = root.querySelector('#rdUnclaim'); if(unclaim) unclaim.onclick = ()=> save({ owner_email: null }, 'Released');
  root.querySelector('#rdSaveNotes').onclick = ()=> save({ notes: document.getElementById('rdNotes').value.trim() || null }, 'Notes saved');
  const conv = root.querySelector('#rdConvert');
  if(conv) conv.onclick = ()=>{
    const lead = Object.assign(leadFromRow(r), { author: r.owner_name || '', locationText: addr || r.location_text || '' });
    if(!PROPERTY_TYPES.includes(lead.propertyTypeGuess)) lead.propertyTypeGuess = radarPropertyType(r.property_type_guess);
    lead.snippet = [reasons.join('\n'), r.owner_mailing ? 'Owner mailing: '+r.owner_mailing : ''].filter(Boolean).join('\n');
    lead.signalType = /Buyer/.test(r.lead_kind||'') ? 'Buy' : 'Sell';
    openConvertLeadModal(lead);
  };
}
function radarPropertyType(t){
  t = String(t||'').toLowerCase();
  const pick = (re)=> PROPERTY_TYPES.find(p=>re.test(p.toLowerCase()));
  return (/(industrial|manufactur)/.test(t) && pick(/industrial/)) || (/(multifamily|apartment)/.test(t) && pick(/multi/)) ||
    (/land|agricult/.test(t) && pick(/land/)) || (/retail/.test(t) && pick(/retail/)) || (/office/.test(t) && pick(/office/)) || PROPERTY_TYPES[0];
}

/* ---------------- CSV ---------------- */
async function radarCsv(){
  const btn = document.getElementById('rdCsv'); btn.disabled = true; btn.textContent = 'Preparing…';
  const cols = 'confidence_score,lead_kind,address,municipality,property_type_guess,owner_name,owner_mailing,building_sf,units,acres,assessed_value,years_held,reasons,status,owner_email,source_url,title';
  let all = [];
  for(let from=0; from<10000; from+=1000){
    const { data, error } = await radarSorted(radarQuery(cols)).range(from, from+999);
    if(error){ toast('Download failed: '+error.message); break; }
    all = all.concat(data||[]);
    if(!data || data.length<1000) break;
  }
  const head = ['Score','Kind','Address','Municipality','Type','Owner','Owner mailing','Building SF','Units','Acres','Assessed','Years owned','Why','Status','Claimed by','Record link','Title'];
  const cell = v=>{ v = v==null ? '' : String(v); return /[",\n]/.test(v) ? '"'+v.replace(/"/g,'""')+'"' : v; };
  const lines = [head.join(',')].concat(all.map(r=>[r.confidence_score,r.lead_kind,r.address,r.municipality,r.property_type_guess,r.owner_name,r.owner_mailing,r.building_sf,r.units,r.acres,r.assessed_value,r.years_held,radarReasons(r).join('; '),r.status,r.owner_email,r.source_url,r.title].map(cell).join(',')));
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([lines.join('\n')], { type:'text/csv' }));
  a.download = `deal-radar-${(RADAR_GROUPS.find(g=>g.key===RADAR.group)||{}).label.replace(/\W+/g,'-').toLowerCase()}-${new Date().toISOString().slice(0,10)}.csv`;
  a.click();
  btn.disabled = false; btn.textContent = 'Download CSV';
  toast(`Downloaded ${all.length.toLocaleString()} leads`);
}

if(typeof routes !== 'undefined') routes.leads = renderLeadFinder;
// The app may draw its first page before this file loads; if that page was the old Lead Finder, redraw it.
if(location.hash==='#leads' && document.getElementById('leadsBody')) renderLeadFinder();
