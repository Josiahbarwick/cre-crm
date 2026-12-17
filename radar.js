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
  { key:'ready',    label:'Ready to contact',   hint:'Leads with an owner phone or email — start your calls here' },
  { key:'followup', label:'Follow-ups due',     hint:'Leads with a follow-up date of today or earlier' },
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
const RADAR_USES = ['Office','Medical','Retail & service','Restaurant & bar','Auto','Industrial & warehouse','Hotel','Apartments','Parking','Church, school & institutional'];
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
  mode: 'radar', group: 'top', area: '', type: '', use: '', status: 'open', town: '', minScore: 1,
  mine: false, q: '', sort: 'score', page: 0, open: null, counts: {}, lastRun: null, seq: 0,
};

function radarApplyGroup(q, key){
  const g = RADAR_GROUPS.find(x=>x.key===key);
  if(g && g.kind) q = q.eq('lead_kind', g.kind);
  if(key==='top') q = q.gte('confidence_score', 60);
  if(key==='news') q = q.like('property_key', 'NEWS|%');
  if(key==='ready') q = q.eq('has_contact', true).eq('do_not_contact', false);
  if(key==='followup') q = q.lte('next_followup', new Date().toLocaleDateString('en-CA'));
  return q;
}
function radarQuery(select, opts, skipGroup){
  let q = supabaseClient.from('leads').select(select, opts).eq('radar', true);
  if(!skipGroup) q = radarApplyGroup(q, RADAR.group);
  if(RADAR.area) q = q.like('property_key', RADAR.area + '|%');
  const t = RADAR_TYPES.find(x=>x.key===RADAR.type);
  if(t && t.or) q = q.or(t.or);
  else q = q.or('property_type_guess.is.null,property_type_guess.not.ilike.*residential*'); // homes hidden unless asked for
  if(RADAR.town) q = q.ilike('municipality', '%' + RADAR.town + '%');
  if(RADAR.use) q = q.eq('use_group', RADAR.use);
  if(RADAR.minScore) q = q.gte('confidence_score', RADAR.minScore);
  if(RADAR.status==='open') q = q.in('status', ['New','Reviewed','Contacted']);
  else if(RADAR.status) q = q.eq('status', RADAR.status);
  if(RADAR.mine) q = q.eq('owner_email', currentUserEmail().toLowerCase());
  if(RADAR.q) q = q.ilike('title', '%' + RADAR.q.replace(/[%,()]/g,' ') + '%');
  return q;
}
function radarSorted(q){
  if(RADAR.group==='followup') return q.order('next_followup', { ascending:true }).order('confidence_score', { ascending:false });
  if(RADAR.sort==='value') return q.order('assessed_value', { ascending:false, nullsFirst:false });
  if(RADAR.sort==='held') return q.order('years_held', { ascending:false, nullsFirst:false });
  if(RADAR.sort==='newest') return q.order('created_at', { ascending:false });
  return q.order('confidence_score', { ascending:false }).order('assessed_value', { ascending:false, nullsFirst:false });
}

function renderLeadFinder(){
  if(RADAR.mode==='sheets') return renderCallSheets();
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
        <button class="btn gold" id="rdSheet">Make call sheet</button>
        <button class="btn outline" id="rdImport">Import CoStar contacts</button>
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
      <select id="rdUse" title="Building use — City of Milwaukee properties only"><option value="">Any use</option>${RADAR_USES.map(u=>`<option ${u===RADAR.use?'selected':''}>${esc(u)}</option>`).join('')}</select>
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
  document.getElementById('rdUse').onchange = e=>{ RADAR.use = e.target.value; if(RADAR.use && !RADAR.area){ RADAR.area = 'MKE'; document.getElementById('rdArea').value = 'MKE'; } reload(); };
  document.getElementById('rdScore').onchange = e=>{ RADAR.minScore = Number(e.target.value); reload(); };
  document.getElementById('rdStatus').onchange = e=>{ RADAR.status = e.target.value; reload(); };
  document.getElementById('rdSort').onchange = e=>{ RADAR.sort = e.target.value; RADAR.page = 0; radarLoad(false); };
  document.getElementById('rdMine').onchange = e=>{ RADAR.mine = e.target.checked; reload(); };
  document.getElementById('rdCsv').onclick = radarCsv;
  document.getElementById('rdImport').onclick = openCostarImport;
  document.getElementById('rdSheet').onclick = openSheetBuilder;
  radarLoad(true);
}

function radarSwitchHtml(){
  return `<div class="rd-switch"><div class="seg">
    <button data-mode="radar" class="${RADAR.mode==='radar'?'on':''}">Deal Radar</button>
    <button data-mode="sheets" class="${RADAR.mode==='sheets'?'on':''}">Call sheets</button>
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
  const cols = 'id,title,address,municipality,owner_name,owner_mailing,owner_email,lead_kind,property_key,property_type_guess,confidence_score,reasons,building_sf,units,acres,assessed_value,years_held,status,source_url,snippet,signal_type,contact_id,notes,created_at,source,location_text,contact_name,contact_phone,contact_email,has_contact,last_touch,last_touch_at,next_followup';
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
    const { count } = await radarApplyGroup(radarQuery('id', { count:'exact', head:true }, true), g.key);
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
    <td><div>${esc(r.contact_name || r.owner_name || '')}</div>${r.contact_phone || r.contact_email
      ? `<div class="rd-has-contact">${esc(r.contact_phone || r.contact_email)}</div>`
      : (r.owner_mailing && !/^\s*$/.test(r.owner_mailing) ? `<div class="cell-sub">${esc(String(r.owner_mailing).slice(0,48))}</div>`:'')}
      ${r.last_touch ? `<div class="cell-sub">${esc(r.last_touch)} · ${esc(timeAgo(r.last_touch_at))}</div>` : ''}${r.next_followup ? `<div class="cell-sub ${r.next_followup<=new Date().toLocaleDateString('en-CA')?'tx-clay':''}">Follow up ${esc(fmtDate(r.next_followup))}</div>`:''}</td>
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
  const [{ data }, touchesRes] = await Promise.all([
    supabaseClient.from('leads').select('*').eq('id', id).maybeSingle(),
    supabaseClient.from('lead_touches').select('*').eq('lead_id', id).order('created_at', { ascending:false }).limit(30),
  ]);
  if(data) r = data;
  if(!r) return;
  const touches = touchesRes && !touchesRes.error ? (touchesRes.data||[]) : [];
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
  const hasContact = !!(r.contact_phone || r.contact_phone2 || r.contact_email);
  const tel = p => `<a href="tel:${esc(String(p).replace(/[^\d+]/g,''))}" class="rd-tel">${esc(p)}</a>`;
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
        <section class="rd-contact ${hasContact?'':'empty'}">
          <div class="rd-c-head"><h4>Owner contact</h4>${hasContact ? `<button class="btn outline sm" id="rdEditContact">Edit</button>` : ''}</div>
          ${r.do_not_contact ? `<div class="rd-dnc">Marked do not contact${r.last_touch?` (${esc(r.last_touch)})`:''}. <button class="btn outline sm" id="rdUndoDnc">Undo</button></div>` : ''}
          <div id="rdContactView">${hasContact ? `
            ${r.contact_name ? `<div class="rd-c-name">${esc(r.contact_name)}${r.contact_title?` <span class="cell-sub">· ${esc(r.contact_title)}</span>`:''}</div>` : ''}
            <div class="rd-c-lines">
              ${r.contact_phone ? `<div>${tel(r.contact_phone)}</div>` : ''}
              ${r.contact_phone2 ? `<div>${tel(r.contact_phone2)} <span class="cell-sub">alt</span></div>` : ''}
              ${r.contact_email ? `<div><a href="mailto:${esc(r.contact_email)}">${esc(r.contact_email)}</a></div>` : ''}
            </div>
            ${r.contact_source ? `<div class="cell-sub">From ${esc(r.contact_source)}</div>` : ''}
            ${r.do_not_contact ? '' : `<div class="rd-c-actions">
              ${r.contact_phone ? `<a class="btn gold sm" href="tel:${esc(String(r.contact_phone).replace(/[^\d+]/g,''))}" id="rdCallBtn">Call ${esc(r.contact_phone)}</a>` : ''}
              ${r.contact_email ? `<button class="btn ${r.contact_phone?'outline':'gold'} sm" id="rdEmailBtn">Write email in Outlook</button>` : ''}
            </div>`}`
          : `<p class="cell-sub" style="margin:0 0 10px;">No phone or email yet. Look the owner up in CoStar and add it here, or bring in a whole CoStar export with <b>Import CoStar contacts</b>.</p>
             <button class="btn gold sm" id="rdEditContact">Add contact info</button>`}</div>
          <div id="rdContactForm" hidden>
            <div class="form-grid">
              <label>Contact name<input type="text" id="rc_name" value="${esc(r.contact_name||'')}" placeholder="Who to ask for"></label>
              <label>Title<input type="text" id="rc_title" value="${esc(r.contact_title||'')}" placeholder="Owner, manager…"></label>
              <label>Phone<input type="tel" id="rc_phone" value="${esc(r.contact_phone||'')}"></label>
              <label>Other phone<input type="tel" id="rc_phone2" value="${esc(r.contact_phone2||'')}"></label>
              <label class="full">Email<input type="email" id="rc_email" value="${esc(r.contact_email||'')}"></label>
              <label class="full">Where it's from<input type="text" id="rc_source" value="${esc(r.contact_source||'CoStar')}"></label>
            </div>
            <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:10px;">
              <button class="btn outline sm" id="rcCancel">Cancel</button><button class="btn gold sm" id="rcSave">Save contact</button>
            </div>
          </div>
        </section>

        ${hasContact && !r.do_not_contact ? `
        <section>
          <h4>Log a call</h4>
          <div class="rd-outcomes">${['No answer','Left voicemail','Talked','Interested','Not interested','Wrong number','Do not contact'].map(o=>`<button class="rd-out" data-o="${o}">${o}</button>`).join('')}</div>
          <div class="rd-log-row">
            <input type="text" id="rdLogNote" placeholder="What happened? (optional)">
            <label class="cell-sub">Follow up <input type="date" id="rdLogDate" value="${esc(r.next_followup||'')}"></label>
          </div>
          <div class="rd-quick">${[[2,'2 days'],[7,'1 week'],[30,'1 month'],[90,'3 months']].map(([d,l])=>`<button data-d="${d}">${l}</button>`).join('')}</div>
        </section>` : ''}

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
        <textarea id="rdNotes" rows="3" placeholder="Anything the team should know">${esc(r.notes||'')}</textarea>
        <div style="display:flex;gap:8px;justify-content:space-between;margin-top:10px;">
          <button class="btn outline sm" id="rdSaveNotes">Save notes</button>
          ${r.status==='Converted' ? `<span class="cell-sub">Already added as a contact</span>` : `<button class="btn outline sm" id="rdConvert">Add owner to Prospects</button>`}
        </div>
        <h4>History</h4>
        <div class="rd-history">${touches.length ? touches.map(t=>`
          <div class="rd-h-row">${avatarHtml(t.by_email, 20)}<div><b>${esc(t.kind)}${t.outcome?` — ${esc(t.outcome)}`:''}</b>${t.note?`<div>${esc(t.note)}</div>`:''}<div class="cell-sub">${esc(personName(t.by_email))} · ${esc(fmtDateTime(t.created_at))}</div></div></div>`).join('')
          : `<div class="cell-sub">No calls or emails logged yet.</div>`}</div>
      </div>
    </aside>`;
  const close = ()=>{ root.innerHTML=''; RADAR.open = null; document.querySelectorAll('.rd-row.sel').forEach(tr=>tr.classList.remove('sel')); };
  root.querySelector('.modal-close').onclick = close;
  root.querySelector('.rd-drawer-bg').onclick = close;
  const $ = sel => root.querySelector(sel);
  // Claimed by a teammate: everyone can look, only they work it.
  if(r.owner_email && r.owner_email.toLowerCase() !== currentUserEmail().toLowerCase()){
    $('.rd-d-body').insertAdjacentHTML('afterbegin', `<div class="lock-note">🔒 <b>${esc(personName(r.owner_email))}</b> is working this lead${r.last_touch?` (last: ${esc(r.last_touch)}, ${esc(timeAgo(r.last_touch_at))})`:''}. You can view it, but calls, notes and status are theirs.</div>`);
    root.querySelectorAll('.rd-outcomes, .rd-log-row, .rd-quick, .rd-c-actions, #rdDStatus, #rdEditContact, #rdSaveNotes, #rdConvert').forEach(el=> el.hidden = true);
    const logSec = $('.rd-outcomes'); if(logSec && logSec.closest('section')) logSec.closest('section').hidden = true;
    $('#rdNotes').disabled = true;
  }
  const save = async (patch, msg)=>{
    const { error } = await supabaseClient.from('leads').update(patch).eq('id', id);
    if(error){ toast("Couldn't save: " + error.message); return false; }
    if(msg) toast(msg);
    await radarLoad(true); radarOpen(id); return true;
  };
  root.querySelectorAll('#rdDStatus [data-s]').forEach(b=> b.onclick = ()=> save({ status:b.dataset.s }, b.dataset.s==='Dismissed' ? 'Dismissed — it won\'t show in open leads' : 'Status saved'));
  if($('#rdClaim')) $('#rdClaim').onclick = ()=> save({ owner_email: currentUserEmail().toLowerCase(), status: r.status==='New' ? 'Reviewed' : r.status }, 'Claimed');
  if($('#rdUnclaim')) $('#rdUnclaim').onclick = ()=> save({ owner_email: null }, 'Released');
  $('#rdSaveNotes').onclick = ()=> save({ notes: $('#rdNotes').value.trim() || null }, 'Notes saved');
  if($('#rdUndoDnc')) $('#rdUndoDnc').onclick = ()=> save({ do_not_contact:false }, 'Back on the contact list');

  // contact edit
  if($('#rdEditContact')) $('#rdEditContact').onclick = ()=>{ $('#rdContactView').hidden = true; $('#rdContactForm').hidden = false; $('#rc_name').focus(); };
  $('#rcCancel').onclick = ()=>{ $('#rdContactView').hidden = false; $('#rdContactForm').hidden = true; };
  $('#rcSave').onclick = ()=>{
    const v = k => $('#rc_'+k).value.trim() || null;
    const patch = { contact_name:v('name'), contact_title:v('title'), contact_phone:v('phone'), contact_phone2:v('phone2'), contact_email:v('email'), contact_source:v('source') };
    if(patch.contact_email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(patch.contact_email)){ toast('That email address doesn\'t look right'); return; }
    patch.has_contact = !!(patch.contact_phone || patch.contact_phone2 || patch.contact_email);
    if(!r.owner_email && patch.has_contact) patch.owner_email = currentUserEmail().toLowerCase();
    save(patch, 'Contact saved');
  };

  // call logging
  const dateEl = $('#rdLogDate');
  root.querySelectorAll('.rd-quick [data-d]').forEach(b=> b.onclick = ()=>{
    const d = new Date(); d.setDate(d.getDate() + Number(b.dataset.d)); dateEl.value = d.toLocaleDateString('en-CA');
    root.querySelectorAll('.rd-quick button').forEach(x=>x.classList.toggle('on', x===b));
  });
  root.querySelectorAll('.rd-out').forEach(b=> b.onclick = async ()=>{
    const outcome = b.dataset.o;
    const note = $('#rdLogNote').value.trim();
    let follow = dateEl ? dateEl.value : '';
    if(!follow && ['No answer','Left voicemail'].includes(outcome)){ const d = new Date(); d.setDate(d.getDate()+3); follow = d.toLocaleDateString('en-CA'); }
    await radarLogTouch(r, 'Call', outcome, note, follow);
  });
  if($('#rdEmailBtn')) $('#rdEmailBtn').onclick = ()=> openRadarEmail(r);

  const conv = $('#rdConvert');
  if(conv) conv.onclick = ()=>{
    const lead = Object.assign(leadFromRow(r), { author: r.contact_name || r.owner_name || '', locationText: addr || r.location_text || '', contactPhone: r.contact_phone || '' });
    if(!PROPERTY_TYPES.includes(lead.propertyTypeGuess)) lead.propertyTypeGuess = radarPropertyType(r.property_type_guess);
    lead.snippet = [reasons.join('\n'), r.owner_name && r.contact_name ? 'Owner: '+r.owner_name : '', r.contact_email ? 'Email: '+r.contact_email : '', r.owner_mailing ? 'Owner mailing: '+r.owner_mailing : ''].filter(Boolean).join('\n');
    lead.signalType = /Buyer/.test(r.lead_kind||'') ? 'Buy' : 'Sell';
    openConvertLeadModal(lead);
  };
}

/* Record a call or email on the lead and move it along. */
async function radarLogTouch(r, kind, outcome, note, follow){
  const res = await radarTouchCore(r, kind, outcome, note, follow);
  if(!res) return;
  toast(follow && !res.dnc ? `Logged — follow-up on your To-Do for ${fmtDate(follow)}` : 'Logged');
  await radarLoad(true); radarOpen(r.id);
}
async function radarTouchCore(r, kind, outcome, note, follow){
  const ins = await supabaseClient.from('lead_touches').insert({ lead_id: r.id, kind, outcome, note: note || null, by_email: currentUserEmail().toLowerCase() });
  if(ins.error){ toast("Couldn't log it: " + ins.error.message); return null; }
  const patch = { last_touch: kind==='Email' ? 'Emailed' : outcome, last_touch_at: new Date().toISOString(), touch_count: (r.touch_count||0) + 1, next_followup: follow || null };
  if(['Left voicemail','Talked','Interested'].includes(outcome) || kind==='Email') patch.status = 'Contacted';
  if(outcome==='Not interested') patch.status = 'Dismissed';
  if(outcome==='Do not contact'){ patch.do_not_contact = true; patch.status = 'Dismissed'; patch.next_followup = null; }
  if(outcome==='Wrong number'){ patch.contact_phone = r.contact_phone2 || null; patch.contact_phone2 = null; patch.has_contact = !!(r.contact_phone2 || r.contact_email); }
  if(!r.owner_email) patch.owner_email = currentUserEmail().toLowerCase();
  if(note) patch.notes = [r.notes, `${new Date().toLocaleDateString('en-US')} ${kind} — ${outcome}: ${note}`].filter(Boolean).join('\n');
  const { error } = await supabaseClient.from('leads').update(patch).eq('id', r.id);
  if(error){ toast("Couldn't save: " + error.message); return null; }
  if(follow && typeof currentUserId==='function' && !patch.do_not_contact){
    await supabaseClient.from('todos').insert({ user_id: currentUserId(), title: `Follow up: ${r.contact_name || r.owner_name || ''} — ${r.address || r.title || ''}`.slice(0,200), due_date: follow });
  }
  return { dnc: !!patch.do_not_contact };
}

/* ---------------- email drafts ---------------- */
function radarSignature(){
  const p = (typeof myProfile==='function' && myProfile()) || {};
  const email = currentUserEmail();
  const name = p.display_name || (typeof personName==='function' ? personName(email) : email);
  return [name, p.title || 'Commercial Real Estate', 'NAI Pfefferle', p.phone, email].filter(Boolean).join('\n');
}
function radarEmailTemplates(r){
  const first = (r.contact_name||'').trim().split(/\s+/)[0];
  const hi = first ? `Hi ${first},` : 'Hello,';
  const prop = r.address ? `${titleCase(r.address)}${r.municipality ? ' in '+titleCase(r.municipality) : ''}` : 'your property';
  const type = String(r.property_type_guess||'').toLowerCase().replace(/ \/ /g,'/') || 'commercial';
  const sig = radarSignature();
  const out = "\n\nIf you'd rather I not reach out again, just reply and let me know.";
  const t = [];
  t.push({ key:'value', label:'What is it worth today', subject:`${r.address ? titleCase(r.address) : 'Your property'} — quick question`,
    body:`${hi}\n\nI'm a commercial broker with NAI Pfefferle and I work a lot of ${type} properties around ${titleCase(r.municipality||'the Milwaukee area')}. I wanted to reach out about ${prop}.\n\nValues have moved quite a bit over the last couple of years, and I've got buyers actively looking in the area. Would you be open to a quick call? I'm happy to put together a no-cost opinion of value so you know where things stand, whether you're thinking about selling or not.\n\nThanks,\n${sig}${out}` });
  if(/owner-user/.test(r.lead_kind||'')) t.push({ key:'olu', label:'Owner-user: sell, lease back or move', subject:`Your building at ${r.address ? titleCase(r.address) : 'your location'}`,
    body:`${hi}\n\nI'm a commercial broker with NAI Pfefferle. I noticed your business owns and occupies ${prop}, and I wanted to reach out.\n\nA lot of owner-users I work with are looking at options right now — selling and leasing the building back to free up cash, moving into something that fits better, or just knowing what the real estate is worth. If any of that is on your radar, I'd be glad to talk it through.\n\nWould you have 15 minutes this week or next?\n\nThanks,\n${sig}${out}` });
  if(/Development/.test(r.lead_kind||'')) t.push({ key:'land', label:'Land / development site', subject:`Your land${r.address ? ' at '+titleCase(r.address) : ''}`,
    body:`${hi}\n\nI'm a commercial broker with NAI Pfefferle. I'm working with developers and users looking for sites in ${titleCase(r.municipality||'the area')}, and your land${r.acres ? ` (about ${Math.round(r.acres*10)/10} acres)` : ''} came up.\n\nWould you consider selling, or a ground lease or joint venture if the right group came along? Happy to share what similar sites have been going for.\n\nThanks,\n${sig}${out}` });
  if(/Buyer/.test(r.lead_kind||'')) t.push({ key:'buyer', label:'Active buyer: off-market deals', subject:'Off-market opportunities in Milwaukee',
    body:`${hi}\n\nI'm a commercial broker with NAI Pfefferle. I saw you've been active buying ${type} properties in Milwaukee and wanted to introduce myself.\n\nI come across off-market opportunities regularly. If you tell me what you're looking for — size, area, price range — I'll send over anything that fits before it hits the market.\n\nThanks,\n${sig}${out}` });
  if(String(r.property_key||'').startsWith('NEWS|')) t.push({ key:'news', label:'In the news: space needs', subject:'Saw the news — congrats',
    body:`${hi}\n\nI saw the recent news about your company and wanted to reach out. I'm a commercial broker with NAI Pfefferle, and I help companies in the Milwaukee and Waukesha area find, lease and sell space.\n\nIf the move or growth means you'll need more (or different) space, I'd be glad to help line up options.\n\nThanks,\n${sig}${out}` });
  t.push({ key:'follow', label:'Follow-up after a call or voicemail', subject:`Following up — ${r.address ? titleCase(r.address) : 'your property'}`,
    body:`${hi}\n\nThanks for your time${r.last_touch==='Left voicemail' ? ' — I left you a voicemail earlier' : ' today'}. As mentioned, I'm with NAI Pfefferle and work a lot of ${type} properties in the area.\n\nWhenever it's convenient, I'm happy to put together numbers on ${prop} or just answer questions. Best way to reach me is below.\n\nThanks,\n${sig}${out}` });
  return t;
}
function titleCase(s){ return String(s||'').toLowerCase().replace(/\b([a-z])/g, c=>c.toUpperCase()).replace(/\b(Llc|Inc|Lp|Wi|N|S|E|W|Ne|Nw|Se|Sw)\b/g, m=>m.toUpperCase()); }
function openRadarEmail(r){
  const temps = radarEmailTemplates(r);
  const pickKey = /owner-user/.test(r.lead_kind||'') ? 'olu' : /Development/.test(r.lead_kind||'') ? 'land' : /Buyer/.test(r.lead_kind||'') ? 'buyer'
    : String(r.property_key||'').startsWith('NEWS|') ? 'news' : r.touch_count ? 'follow' : 'value';
  const start = temps.find(t=>t.key===pickKey) || temps[0];
  const root = document.getElementById('modalRoot');
  const wrap = document.createElement('div');
  wrap.className = 'modal-overlay rd-email-modal';
  wrap.innerHTML = `
    <div class="modal" style="max-width:640px;">
      <div class="modal-head"><h3>Email ${esc(r.contact_name || r.owner_name || '')}</h3><button class="modal-close">&times;</button></div>
      <div class="modal-body">
        <div class="form-grid">
          <label class="full">Start from<select id="re_t">${temps.map(t=>`<option value="${t.key}" ${t===start?'selected':''}>${esc(t.label)}</option>`).join('')}</select></label>
          <label class="full">To<input type="email" id="re_to" value="${esc(r.contact_email||'')}"></label>
          <label class="full">Subject<input type="text" id="re_s" value="${esc(start.subject)}"></label>
          <label class="full">Message<textarea id="re_b" rows="14">${esc(start.body)}</textarea></label>
        </div>
        <p class="cell-sub" style="margin:8px 0 0;">Opens a draft in Outlook so you can review it and hit send yourself. It's logged on the lead as an email.</p>
      </div>
      <div class="modal-foot">
        <button class="btn outline" id="re_app">Open in Outlook app</button>
        <button class="btn gold" id="re_web">Open in Outlook</button>
      </div>
    </div>`;
  root.appendChild(wrap);
  const close = ()=> wrap.remove();
  wrap.querySelector('.modal-close').onclick = close;
  wrap.addEventListener('click', e=>{ if(e.target===wrap) close(); });
  wrap.querySelector('#re_t').onchange = e=>{ const t = temps.find(x=>x.key===e.target.value); wrap.querySelector('#re_s').value = t.subject; wrap.querySelector('#re_b').value = t.body; };
  const go = async (web)=>{
    const to = wrap.querySelector('#re_to').value.trim(), subject = wrap.querySelector('#re_s').value, body = wrap.querySelector('#re_b').value;
    const url = web
      ? `https://outlook.office.com/mail/deeplink/compose?to=${encodeURIComponent(to)}&subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`
      : `mailto:${encodeURIComponent(to)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
    window.open(url, web ? '_blank' : '_self');
    close();
    const d = new Date(); d.setDate(d.getDate()+5);
    await radarLogTouch(r, 'Email', subject.slice(0,120), '', r.next_followup || d.toLocaleDateString('en-CA'));
  };
  wrap.querySelector('#re_web').onclick = ()=> go(true);
  wrap.querySelector('#re_app').onclick = ()=> go(false);
}

/* ---------------- CoStar import ---------------- */
const STREET_TYPES = { STREET:'ST', ST:'ST', AVENUE:'AV', AVE:'AV', AV:'AV', ROAD:'RD', RD:'RD', DRIVE:'DR', DR:'DR', BOULEVARD:'BL', BLVD:'BL', BL:'BL',
  LANE:'LN', LN:'LN', LA:'LN', COURT:'CT', CT:'CT', PLACE:'PL', PL:'PL', PARKWAY:'PKWY', PKWY:'PKWY', PK:'PKWY', TERRACE:'TER', TER:'TER', TR:'TER',
  CIRCLE:'CIR', CIR:'CIR', CR:'CIR', WAY:'WAY', WA:'WAY', HIGHWAY:'HWY', HWY:'HWY', TRAIL:'TRL', TRL:'TRL', SQUARE:'SQ', SQ:'SQ', PIKE:'PIKE' };
const DIRS = { NORTH:'N', SOUTH:'S', EAST:'E', WEST:'W', N:'N', S:'S', E:'E', W:'W' };
function normAddr(a){
  let s = String(a||'').toUpperCase().replace(/[.,#]/g,' ').replace(/\b(SUITE|STE|UNIT|APT|BLDG|FL)\b.*$/,'').replace(/\s+/g,' ').trim();
  s = s.replace(/^(\d+)[A-Z]?\s*-\s*\d+[A-Z]?\b/, '$1');          // 1200-1220 W MAIN → 1200 W MAIN
  const parts = s.split(' ').map(w=>DIRS[w] || STREET_TYPES[w] || w);
  if(parts.length>2 && Object.values(STREET_TYPES).includes(parts[parts.length-1])) parts.pop();
  return parts.join(' ');
}
function normCity(c){ return String(c||'').toUpperCase().replace(/^(CITY|VILLAGE|TOWN) OF /,'').replace(/[^A-Z ]/g,'').trim(); }
function normParcel(p){ return String(p||'').toUpperCase().replace(/[^A-Z0-9]/g,''); }

const COSTAR_FIELDS = [
  ['address','Property address',[/^property address$/i,/^address$/i,/street address/i,/address/i]],
  ['city','City',[/^city$/i,/property city/i,/city/i]],
  ['parcel','Parcel number',[/parcel/i,/apn/i,/tax ?key/i]],
  ['owner','Owner company',[/true owner name/i,/^owner name/i,/recorded owner name/i,/owner/i]],
  ['name','Contact name',[/true owner contact$/i,/owner contact$/i,/contact name/i,/contact$/i]],
  ['phone','Phone',[/true owner phone/i,/owner phone/i,/contact phone/i,/phone/i]],
  ['email','Email',[/true owner email/i,/owner email/i,/contact email/i,/e-?mail/i]],
];
function openCostarImport(){
  const root = document.getElementById('modalRoot');
  root.innerHTML = `
    <div class="modal-overlay">
      <div class="modal" style="max-width:720px;">
        <div class="modal-head"><h3>Import owner contacts from CoStar</h3><button class="modal-close">&times;</button></div>
        <div class="modal-body" id="ci_body">
          <ol class="rd-steps">
            <li>In CoStar, search the properties you want (for example Milwaukee and Waukesha counties and your property types).</li>
            <li>Export the results to Excel. Include the property address, city and parcel number, plus the true owner's name, contact, phone and email.</li>
            <li>Drop the file here. The CRM matches each row to a radar property by parcel number, or by address and city, and fills in the owner's contact info.</li>
          </ol>
          <label class="rd-drop"><input type="file" id="ci_file" accept=".xlsx,.xls,.csv" hidden><b>Choose a CoStar export</b><span class="cell-sub">.xlsx or .csv</span></label>
        </div>
      </div>
    </div>`;
  const close = ()=> root.innerHTML = '';
  root.querySelector('.modal-close').onclick = close;
  root.querySelector('#ci_file').onchange = async e=>{
    const f = e.target.files[0]; if(!f) return;
    const body = root.querySelector('#ci_body');
    body.innerHTML = `<p class="cell-sub">Reading ${esc(f.name)}…</p>`;
    let rows;
    try{
      const wb = XLSX.read(await f.arrayBuffer(), { type:'array' });
      const grid = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header:1, defval:'', raw:false });
      const hi = grid.findIndex(r=> r.filter(c=>String(c).trim()).length>=3 && r.some(c=>/address/i.test(c)));
      if(hi<0) throw new Error("Couldn't find a header row with an address column");
      const head = grid[hi].map(h=>String(h).trim());
      rows = grid.slice(hi+1).filter(r=>r.some(c=>String(c).trim())).map(r=>Object.fromEntries(head.map((h,i)=>[h, String(r[i]??'').trim()])));
      costarMapStep(body, head, rows, close);
    }catch(err){ body.innerHTML = `<p>That file couldn't be read: ${esc(err.message)}</p>`; }
  };
}
function costarMapStep(body, head, rows, close){
  const used = new Set();
  const guess = {};
  COSTAR_FIELDS.forEach(([k,,res])=>{
    for(const re of res){ const h = head.find(x=>re.test(x) && !used.has(x)); if(h){ guess[k]=h; used.add(h); break; } }
  });
  body.innerHTML = `
    <p style="margin-top:0;"><b>${rows.length.toLocaleString()}</b> rows found. Check that each field points at the right column.</p>
    <div class="form-grid">${COSTAR_FIELDS.map(([k,label])=>`<label>${esc(label)}<select data-f="${k}"><option value="">— not in this file —</option>${head.map(h=>`<option ${guess[k]===h?'selected':''}>${esc(h)}</option>`).join('')}</select></label>`).join('')}</div>
    <label class="rd-mine" style="margin-top:12px;"><input type="checkbox" id="ci_over"> Replace contact info that's already on a lead</label>
    <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:16px;"><button class="btn gold" id="ci_match">Match to radar properties</button></div>`;
  body.querySelector('#ci_match').onclick = async ()=>{
    const map = {}; body.querySelectorAll('[data-f]').forEach(s=> map[s.dataset.f] = s.value);
    if(!map.address && !map.parcel){ toast('Pick the address or parcel column'); return; }
    if(!map.phone && !map.email && !map.name){ toast('Pick at least the phone, email or contact column'); return; }
    const over = body.querySelector('#ci_over').checked;
    body.innerHTML = `<p class="cell-sub">Matching against the radar…</p>`;
    await costarMatch(body, rows, map, over, close);
  };
}
async function costarMatch(body, rows, map, over, close){
  let leads = [];
  for(let from=0; from<20000; from+=1000){
    const { data, error } = await supabaseClient.from('leads').select('id,address,municipality,property_key,has_contact,owner_email,contact_name,contact_phone,contact_email')
      .eq('radar', true).not('address','is',null).order('id').range(from, from+999);
    if(error){ body.innerHTML = `<p>Couldn't load the radar: ${esc(error.message)}</p>`; return; }
    leads = leads.concat(data||[]); if(!data || data.length<1000) break;
  }
  const byParcel = new Map(), byAddrCity = new Map(), byAddr = new Map();
  leads.forEach(l=>{
    const key = String(l.property_key||''); const tk = key.slice(key.indexOf('|')+1);
    if(tk) byParcel.set(normParcel(tk), l);
    const a = normAddr(l.address); if(!a) return;
    byAddrCity.set(a+'|'+normCity(l.municipality), l);
    byAddr.set(a, byAddr.has(a) ? null : l);   // null = more than one, don't guess
  });
  const get = (row,k)=> map[k] ? String(row[map[k]]||'').trim() : '';
  const matches = [], unmatched = []; let kept = 0;
  const cleanPhone = p => { const d = p.replace(/\D/g,''); return d.length===11 && d[0]==='1' ? `(${d.slice(1,4)}) ${d.slice(4,7)}-${d.slice(7)}` : d.length===10 ? `(${d.slice(0,3)}) ${d.slice(3,6)}-${d.slice(6)}` : p; };
  rows.forEach(row=>{
    const phone = cleanPhone(get(row,'phone')), email = get(row,'email').toLowerCase(), name = get(row,'name');
    if(!phone && !email && !name){ return; }
    let l = null;
    if(map.parcel && get(row,'parcel')) l = byParcel.get(normParcel(get(row,'parcel'))) || null;
    if(!l && map.address){ const a = normAddr(get(row,'address')); l = byAddrCity.get(a+'|'+normCity(get(row,'city'))) || byAddr.get(a) || null; }
    if(!l){ unmatched.push(row); return; }
    const already = !!(l.contact_phone || l.contact_email);
    const theirs = l.owner_email && l.owner_email.toLowerCase() !== currentUserEmail().toLowerCase();
    if(theirs || (already && !over)){ kept++; return; }
    matches.push({ lead:l, patch:{ contact_name: name || l.contact_name || null, contact_phone: phone || null, contact_email: /@/.test(email) ? email : null,
      contact_title: get(row,'owner') && name ? get(row,'owner') : null, contact_source:`CoStar (${new Date().toLocaleDateString('en-US')})` } });
  });
  const seen = new Set(); const uniq = matches.filter(m=> !seen.has(m.lead.id) && seen.add(m.lead.id));
  uniq.forEach(m=> m.patch.has_contact = !!(m.patch.contact_phone || m.patch.contact_email));
  const withPhone = uniq.filter(m=>m.patch.contact_phone).length, withEmail = uniq.filter(m=>m.patch.contact_email).length;
  body.innerHTML = `
    <div class="rd-import-sum">
      <div><span>${uniq.length.toLocaleString()}</span>radar properties get contact info</div>
      <div><span>${withPhone.toLocaleString()}</span>with a phone</div>
      <div><span>${withEmail.toLocaleString()}</span>with an email</div>
      <div><span>${unmatched.length.toLocaleString()}</span>rows not on the radar</div>
    </div>
    ${kept ? `<p class="cell-sub">${kept.toLocaleString()} matched leads were left alone because they already had contact info or a teammate has claimed them. To overwrite ones you own, tick "Replace contact info" on the last step.</p>` : ''}
    <p class="cell-sub">Rows not on the radar are CoStar properties the radar didn't flag. You can download them as a separate call list.</p>
    <div style="display:flex;justify-content:space-between;gap:8px;margin-top:14px;">
      <button class="btn outline" id="ci_un" ${unmatched.length?'':'disabled'}>Download rows not on the radar</button>
      <button class="btn gold" id="ci_go" ${uniq.length?'':'disabled'}>Add contact info to ${uniq.length.toLocaleString()} leads</button>
    </div>`;
  body.querySelector('#ci_un').onclick = ()=>{
    const head = Object.keys(unmatched[0]||{});
    const cell = v=>{ v = v==null ? '' : String(v); return /[",\n]/.test(v) ? '"'+v.replace(/"/g,'""')+'"' : v; };
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([[head.map(cell).join(',')].concat(unmatched.map(r=>head.map(h=>cell(r[h])).join(','))).join('\n')], { type:'text/csv' }));
    a.download = 'costar-not-on-radar.csv'; a.click();
  };
  body.querySelector('#ci_go').onclick = async ()=>{
    const btn = body.querySelector('#ci_go'); btn.disabled = true;
    let done = 0, failed = 0;
    for(let i=0; i<uniq.length; i+=8){
      await Promise.all(uniq.slice(i, i+8).map(async m=>{
        const { error } = await supabaseClient.from('leads').update(m.patch).eq('id', m.lead.id);
        if(error) failed++; else done++;
      }));
      btn.textContent = `Saving… ${done.toLocaleString()} of ${uniq.length.toLocaleString()}`;
    }
    toast(`Added contact info to ${done.toLocaleString()} leads${failed?` (${failed} failed)`:''}`);
    close(); RADAR.group = 'ready'; RADAR.page = 0; renderLeadFinder();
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


/* =====================================================================
   Call sheets: pick leads with the current filters, print them, call
   down the list, then type the results back in.
   ===================================================================== */
const SHEET_OUTCOMES = [
  ['NA','No answer'], ['VM','Left voicemail'], ['T','Talked'], ['INT','Interested'],
  ['NI','Not interested'], ['WN','Wrong number'], ['DNC','Do not contact'],
];
const SHEET_COLS = 'id,title,address,municipality,owner_name,owner_mailing,owner_email,lead_kind,property_key,property_type_guess,use_group,confidence_score,reasons,contact_name,contact_title,contact_phone,contact_phone2,contact_email,has_contact,do_not_contact,touch_count,notes,next_followup,last_touch,status';

function radarFilterSummary(){
  const g = RADAR_GROUPS.find(x=>x.key===RADAR.group);
  return [g && g.label, RADAR.use, (RADAR_TYPES.find(t=>t.key===RADAR.type)||{}).key ? RADAR_TYPES.find(t=>t.key===RADAR.type).label : '',
    (RADAR_AREAS.find(a=>a.key===RADAR.area)||{}).key ? RADAR_AREAS.find(a=>a.key===RADAR.area).label : '', RADAR.town, RADAR.q ? `"${RADAR.q}"` : ''].filter(Boolean).join(' · ');
}

async function openSheetBuilder(){
  const root = document.getElementById('modalRoot');
  const me = currentUserEmail().toLowerCase();
  // Leave out leads a teammate has claimed (counted separately, since the filters already use an "or").
  const base = ()=> radarQuery('id', { count:'exact', head:true }).eq('do_not_contact', false);
  const theirs = q=> q.not('owner_email','is',null).neq('owner_email', me);
  const [all, allTheirs, withPhone, phoneTheirs] = await Promise.all([ base(), theirs(base()), base().eq('has_contact', true), theirs(base().eq('has_contact', true)) ]);
  const total = (all.count||0) - (allTheirs.count||0), phones = (withPhone.count||0) - (phoneTheirs.count||0);
  const today = new Date().toLocaleDateString('en-US', { month:'short', day:'numeric' });
  root.innerHTML = `
    <div class="modal-overlay"><div class="modal" style="max-width:560px;">
      <div class="modal-head"><h3>Make a call sheet</h3><button class="modal-close">&times;</button></div>
      <div class="modal-body">
        <p style="margin-top:0;">From what you're looking at now: <b>${esc(radarFilterSummary() || 'all radar leads')}</b></p>
        <div class="rd-import-sum" style="grid-template-columns:repeat(2,1fr);">
          <div><span>${total.toLocaleString()}</span>leads you can call</div>
          <div><span>${phones.toLocaleString()}</span>already have a phone or email</div>
        </div>
        <p class="cell-sub">Leads a teammate has claimed and anyone marked do-not-contact are left off.</p>
        <div class="form-grid">
          <label class="full">Sheet name<input type="text" id="sh_name" value="${esc((RADAR.use || (RADAR_GROUPS.find(g=>g.key===RADAR.group)||{}).label || 'Radar') + ' calls — ' + today)}"></label>
          <label>How many<select id="sh_n">${[25,50,75,100,150].map(n=>`<option ${n===50?'selected':''}>${n}</option>`).join('')}</select></label>
          <label>Which leads<select id="sh_which">
            <option value="phone_first">Ones with a phone first, then the rest</option>
            <option value="phone_only">Only ones with a phone or email</option>
            <option value="score">Highest score, phone or not</option></select></label>
        </div>
        <label class="rd-mine" style="margin-top:12px;"><input type="checkbox" id="sh_claim" checked> Claim these for me, so nobody else calls them today</label>
        <p class="cell-sub" style="margin-bottom:0;">Leads without a number print with a blank line and the owner's mailing address, so you can look them up in CoStar as you go and write the number in.</p>
      </div>
      <div class="modal-foot"><button class="btn outline modal-cancel">Cancel</button><button class="btn gold" id="sh_go" ${total?'':'disabled'}>Make the sheet</button></div>
    </div></div>`;
  const close = ()=> root.innerHTML = '';
  root.querySelector('.modal-close').onclick = close; root.querySelector('.modal-cancel').onclick = close;
  root.querySelector('#sh_go').onclick = async ()=>{
    const btn = root.querySelector('#sh_go'); btn.disabled = true; btn.textContent = 'Building…';
    const n = Number(root.querySelector('#sh_n').value), which = root.querySelector('#sh_which').value;
    const fetchSome = async (hasContact, want)=>{
      let q = radarSorted(radarQuery('id,owner_email').eq('do_not_contact', false));
      if(hasContact!==null) q = q.eq('has_contact', hasContact);
      const { data } = await q.limit(want*3 + 20);
      return (data||[]).filter(r=>!r.owner_email || r.owner_email.toLowerCase()===me).slice(0, want);
    };
    let rows = [];
    if(which==='score') rows = await fetchSome(null, n);
    else {
      rows = await fetchSome(true, n);
      if(which==='phone_first' && rows.length < n) rows = rows.concat(await fetchSome(false, n - rows.length));
    }
    if(!rows.length){ toast('No leads to put on a sheet with these filters'); btn.disabled = false; btn.textContent = 'Make the sheet'; return; }
    const ids = rows.map(r=>r.id);
    if(root.querySelector('#sh_claim').checked){
      for(let i=0;i<ids.length;i+=100){
        await supabaseClient.from('leads').update({ owner_email: me }).in('id', ids.slice(i,i+100)).is('owner_email', null);
      }
    }
    const { data, error } = await supabaseClient.from('call_sheets').insert({
      name: root.querySelector('#sh_name').value.trim() || 'Call sheet', created_by: me, lead_ids: ids,
      filters: { summary: radarFilterSummary(), group: RADAR.group, use: RADAR.use, area: RADAR.area, type: RADAR.type, town: RADAR.town },
    }).select().single();
    if(error){ toast("Couldn't save the sheet: " + error.message); btn.disabled = false; btn.textContent = 'Make the sheet'; return; }
    close();
    RADAR.mode = 'sheets'; RADAR.sheet = data.id;
    renderLeadFinder();
  };
}

async function sheetLeads(sheet){
  let out = [];
  for(let i=0;i<sheet.lead_ids.length;i+=100){
    const { data } = await supabaseClient.from('leads').select(SHEET_COLS).in('id', sheet.lead_ids.slice(i,i+100));
    out = out.concat(data||[]);
  }
  const byId = new Map(out.map(r=>[r.id, r]));
  return sheet.lead_ids.map(id=>byId.get(id)).filter(Boolean);   // keep printed order
}

async function renderCallSheets(){
  const view = document.getElementById('view');
  view.className = 'view';
  if(RADAR.sheet) return renderOneSheet(RADAR.sheet);
  view.innerHTML = `
    <div class="page-head"><div><h1>Lead Finder</h1><p>Print a list, call down it, then enter what happened</p></div>
      <button class="btn gold" id="shNew">Make call sheet</button></div>
    ${radarSwitchHtml()}
    <div class="panel"><div class="panel-body" id="shList"><div class="cell-sub">Loading…</div></div></div>`;
  wireRadarSwitch();
  document.getElementById('shNew').onclick = ()=>{ RADAR.mode = 'radar'; renderLeadFinder(); toast('Set your filters, then click Make call sheet'); };
  const { data, error } = await supabaseClient.from('call_sheets').select('*').order('created_at', { ascending:false }).limit(100);
  const box = document.getElementById('shList'); if(!box) return;
  if(error){ box.innerHTML = `<div class="empty">Call sheets aren't set up yet (${esc(error.message)}).</div>`; return; }
  if(!data.length){ box.innerHTML = `<div class="empty">No call sheets yet. Filter the Deal Radar to what you want to call — say Office in Milwaukee — and click <b>Make call sheet</b>.</div>`; return; }
  const me = currentUserEmail().toLowerCase();
  box.innerHTML = `<table class="sh-list"><thead><tr><th>Sheet</th><th>Caller</th><th>Leads</th><th>Results</th><th></th></tr></thead><tbody>${data.map(s=>`
    <tr data-id="${esc(s.id)}">
      <td><div class="cell-name">${esc(s.name)}</div><div class="cell-sub">${esc((s.filters||{}).summary||'')} · ${esc(fmtDate(s.created_at))}</div></td>
      <td>${avatarHtml(s.created_by, 22)} ${esc(personName(s.created_by))}</td>
      <td>${s.lead_ids.length}</td>
      <td>${s.status==='Done' && s.results ? esc(`${s.results.called||0} called · ${s.results.talked||0} talked · ${s.results.interested||0} interested`) : `<span class="rd-status s-new">Open</span>`}</td>
      <td style="text-align:right;"><button class="btn outline sm">${s.created_by===me && s.status!=='Done' ? 'Open' : 'View'}</button></td>
    </tr>`).join('')}</tbody></table>`;
  box.querySelectorAll('tr[data-id]').forEach(tr=> tr.onclick = ()=>{ RADAR.sheet = tr.dataset.id; renderCallSheets(); });
}

async function renderOneSheet(id){
  const view = document.getElementById('view');
  const { data:sheet } = await supabaseClient.from('call_sheets').select('*').eq('id', id).maybeSingle();
  if(!sheet){ RADAR.sheet = null; return renderCallSheets(); }
  const leads = await sheetLeads(sheet);
  const mine = sheet.created_by === currentUserEmail().toLowerCase();
  const withNum = leads.filter(l=>l.contact_phone||l.contact_email).length;
  view.innerHTML = `
    <div class="page-head">
      <div><button class="link-btn" id="shBack">← All call sheets</button><h1>${esc(sheet.name)}</h1>
        <p>${leads.length} leads · ${withNum} with a phone or email · ${esc((sheet.filters||{}).summary||'')} · ${esc(personName(sheet.created_by))}</p></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button class="btn outline" id="shCsv">Download for Excel</button>
        <button class="btn outline" id="shPrint">Print sheet</button>
        ${mine && sheet.status!=='Done' ? `<button class="btn gold" id="shEnter">Enter call results</button>` : ''}
      </div>
    </div>
    ${radarSwitchHtml()}
    ${sheet.status==='Done' && sheet.results ? `<div class="lock-note" style="background:var(--sage-100);border-color:transparent;">Results entered ${esc(fmtDate(sheet.finished_at))}: ${esc(`${sheet.results.called||0} called, ${sheet.results.talked||0} talked, ${sheet.results.interested||0} interested, ${sheet.results.followups||0} follow-ups set, ${sheet.results.found||0} new numbers found`)}.</div>` : ''}
    <div class="table-wrap"><table class="rd-table sh-preview">
      <thead><tr><th style="width:40px;">#</th><th>Who to call</th><th>Phone / email</th><th>Property</th><th>Why</th><th>Last result</th></tr></thead>
      <tbody>${leads.map((l,i)=>`<tr data-id="${esc(l.id)}">
        <td class="cell-sub">${i+1}</td>
        <td><div class="cell-name">${esc(l.contact_name || l.owner_name || '')}</div>${l.contact_name && l.owner_name ? `<div class="cell-sub">${esc(l.owner_name)}</div>` : ''}</td>
        <td>${l.contact_phone ? esc(l.contact_phone) : '<span class="cell-sub">Look up</span>'}${l.contact_email?`<div class="cell-sub">${esc(l.contact_email)}</div>`:''}</td>
        <td><div>${esc(l.address||l.title||'')}</div><div class="cell-sub">${esc([l.municipality, l.use_group || l.property_type_guess].filter(Boolean).join(' · '))}</div></td>
        <td class="cell-sub">${esc(radarReasons(l)[0]||'')}</td>
        <td class="cell-sub">${esc(l.last_touch||'—')}</td></tr>`).join('')}</tbody></table></div>`;
  wireRadarSwitch();
  document.getElementById('shBack').onclick = ()=>{ RADAR.sheet = null; renderCallSheets(); };
  document.getElementById('shPrint').onclick = ()=> printSheet(sheet, leads);
  document.getElementById('shCsv').onclick = ()=> sheetCsv(sheet, leads);
  view.querySelectorAll('.sh-preview tr[data-id]').forEach(tr=> tr.onclick = ()=> radarOpen(tr.dataset.id));
  const en = document.getElementById('shEnter'); if(en) en.onclick = ()=> enterSheetResults(sheet, leads);
}

function printSheet(sheet, leads){
  let area = document.getElementById('printArea');
  if(!area){ area = document.createElement('div'); area.id = 'printArea'; document.body.appendChild(area); }
  const codes = SHEET_OUTCOMES.map(([c,l])=>`<b>${c}</b> ${l}`).join(' &nbsp; ');
  const rowsPerPage = 9;
  const pages = [];
  for(let i=0;i<leads.length;i+=rowsPerPage) pages.push(leads.slice(i, i+rowsPerPage));
  area.innerHTML = pages.map((chunk, p)=>`
    <section class="ps-page">
      <header class="ps-head">
        <div><div class="ps-title">${esc(sheet.name)}</div><div class="ps-sub">${esc((sheet.filters||{}).summary||'')} · Caller: ${esc(personName(sheet.created_by))} · ${esc(new Date().toLocaleDateString('en-US'))}</div></div>
        <div class="ps-sub">Page ${p+1} of ${pages.length} · ${leads.length} leads</div>
      </header>
      <div class="ps-codes">Circle a result: ${codes}</div>
      <table class="ps-table">
        <thead><tr><th class="c-chk"></th><th class="c-n">#</th><th class="c-who">Who to call</th><th class="c-ph">Phone</th><th class="c-prop">Property / why</th><th class="c-res">Result</th><th class="c-fu">Follow up</th><th class="c-notes">Notes</th></tr></thead>
        <tbody>${chunk.map((l,i)=>{ const n = p*rowsPerPage + i + 1; return `<tr>
          <td class="c-chk"><span class="ps-box"></span></td>
          <td class="c-n">${n}</td>
          <td class="c-who"><b>${esc(l.contact_name || l.owner_name || '')}</b>${l.contact_name && l.owner_name ? `<div>${esc(l.owner_name)}</div>`:''}${!l.contact_phone && l.owner_mailing ? `<div class="ps-small">Mail: ${esc(l.owner_mailing)}</div>`:''}</td>
          <td class="c-ph">${l.contact_phone ? `<b>${esc(l.contact_phone)}</b>` : '<div class="ps-line"></div><div class="ps-small">look up</div>'}${l.contact_phone2?`<div class="ps-small">alt ${esc(l.contact_phone2)}</div>`:''}${l.contact_email?`<div class="ps-small">${esc(l.contact_email)}</div>`:''}</td>
          <td class="c-prop">${esc(l.address||l.title||'')}${l.municipality?`, ${esc(l.municipality)}`:''}<div class="ps-small">${esc([l.use_group||l.property_type_guess, radarReasons(l)[0]].filter(Boolean).join(' — '))}</div></td>
          <td class="c-res">${SHEET_OUTCOMES.map(([c])=>`<span>${c}</span>`).join(' ')}</td>
          <td class="c-fu"><div class="ps-line"></div></td>
          <td class="c-notes"></td></tr>`; }).join('')}</tbody>
      </table>
    </section>`).join('');
  document.body.classList.add('printing-sheet');
  const done = ()=>{ document.body.classList.remove('printing-sheet'); window.removeEventListener('afterprint', done); };
  window.addEventListener('afterprint', done);
  setTimeout(()=>{ window.print(); setTimeout(done, 1500); }, 60);
}

function sheetCsv(sheet, leads){
  const head = ['#','Called','Contact','Owner','Phone','Alt phone','Email','Address','City','Use / type','Why','Result (NA VM T INT NI WN DNC)','Follow-up date','Notes','Lead ID'];
  const cell = v=>{ v = v==null ? '' : String(v); return /[",\n]/.test(v) ? '"'+v.replace(/"/g,'""')+'"' : v; };
  const lines = [head.join(',')].concat(leads.map((l,i)=>[i+1,'',l.contact_name,l.owner_name,l.contact_phone,l.contact_phone2,l.contact_email,l.address||l.title,l.municipality,l.use_group||l.property_type_guess,radarReasons(l)[0],'','','',l.id].map(cell).join(',')));
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([lines.join('\n')], { type:'text/csv' }));
  a.download = `${sheet.name.replace(/[^\w\s-]/g,'').replace(/\s+/g,'-').toLowerCase() || 'call-sheet'}.csv`;
  a.click();
}

function enterSheetResults(sheet, leads){
  const view = document.getElementById('view');
  const todayPlus = d=>{ const x = new Date(); x.setDate(x.getDate()+d); return x.toLocaleDateString('en-CA'); };
  view.innerHTML = `
    <div class="page-head">
      <div><button class="link-btn" id="erBack">← Back to the sheet</button><h1>Enter results: ${esc(sheet.name)}</h1>
        <p>Go down your printout. Rows you leave blank are skipped. Numbers you found get saved to the lead.</p></div>
      <button class="btn gold" id="erSave">Save all results</button>
    </div>
    <div class="er-list">${leads.map((l,i)=>`
      <div class="er-row" data-id="${esc(l.id)}">
        <div class="er-n">${i+1}</div>
        <div class="er-who"><b>${esc(l.contact_name || l.owner_name || '')}</b><div class="cell-sub">${esc(l.address||l.title||'')}${l.municipality?`, ${esc(l.municipality)}`:''}</div></div>
        <div class="er-out">${SHEET_OUTCOMES.map(([c,label])=>`<button type="button" data-o="${esc(label)}" title="${esc(label)}">${c}</button>`).join('')}</div>
        <div class="er-fields">
          <input type="tel" class="er-phone" placeholder="Phone" value="${esc(l.contact_phone||'')}">
          <input type="text" class="er-name" placeholder="Contact name" value="${esc(l.contact_name||'')}">
          <input type="email" class="er-email" placeholder="Email" value="${esc(l.contact_email||'')}">
          <input type="text" class="er-note" placeholder="Notes">
          <span class="er-fu"><input type="date" class="er-date">${[[2,'2d'],[7,'1w'],[30,'1m'],[90,'3m']].map(([d,t])=>`<button type="button" data-d="${d}">${t}</button>`).join('')}</span>
        </div>
      </div>`).join('')}</div>
    <label class="rd-mine" style="margin:14px 0;"><input type="checkbox" id="erRelease" checked> Release the leads I didn't get to, so teammates can call them</label>
    <div style="display:flex;justify-content:flex-end;"><button class="btn gold" id="erSave2">Save all results</button></div>`;
  view.querySelectorAll('.er-row').forEach(row=>{
    row.querySelectorAll('.er-out button').forEach(b=> b.onclick = ()=>{
      const on = !b.classList.contains('on');
      row.querySelectorAll('.er-out button').forEach(x=>x.classList.remove('on'));
      if(on) b.classList.add('on');
      row.classList.toggle('done', on);
      const dateEl = row.querySelector('.er-date');
      if(on && !dateEl.value && ['No answer','Left voicemail'].includes(b.dataset.o)) dateEl.value = todayPlus(3);
    });
    row.querySelectorAll('.er-fu [data-d]').forEach(b=> b.onclick = ()=>{ row.querySelector('.er-date').value = todayPlus(Number(b.dataset.d)); });
  });
  document.getElementById('erBack').onclick = ()=> renderOneSheet(sheet.id);
  const save = async ()=>{
    const btns = [document.getElementById('erSave'), document.getElementById('erSave2')];
    btns.forEach(b=>{ b.disabled = true; b.textContent = 'Saving…'; });
    const byId = new Map(leads.map(l=>[l.id, l]));
    const tally = { called:0, talked:0, interested:0, followups:0, found:0 };
    const untouched = [];
    for(const row of view.querySelectorAll('.er-row')){
      const l = byId.get(row.dataset.id);
      const outcome = (row.querySelector('.er-out .on')||{}).dataset?.o;
      const phone = row.querySelector('.er-phone').value.trim(), email = row.querySelector('.er-email').value.trim(), name = row.querySelector('.er-name').value.trim();
      const note = row.querySelector('.er-note').value.trim(), follow = row.querySelector('.er-date').value;
      const contactPatch = {};
      if(phone !== (l.contact_phone||'')) contactPatch.contact_phone = phone || null;
      if(email !== (l.contact_email||'')) contactPatch.contact_email = email || null;
      if(name !== (l.contact_name||'')) contactPatch.contact_name = name || null;
      if(Object.keys(contactPatch).length){
        if(!l.contact_phone && phone) tally.found++;
        contactPatch.has_contact = !!((contactPatch.contact_phone ?? l.contact_phone) || (contactPatch.contact_email ?? l.contact_email));
        if(!l.contact_source) contactPatch.contact_source = 'Found on call sheet';
        await supabaseClient.from('leads').update(contactPatch).eq('id', l.id);
        Object.assign(l, contactPatch);
      }
      if(outcome){
        await radarTouchCore(l, 'Call', outcome, note, follow);
        tally.called++;
        if(['Talked','Interested','Not interested'].includes(outcome)) tally.talked++;
        if(outcome==='Interested') tally.interested++;
        if(follow && outcome!=='Do not contact') tally.followups++;
      } else if(note || follow){
        await radarTouchCore(l, 'Note', 'Note', note, follow);
      } else if(!Object.keys(contactPatch).length){
        untouched.push(l.id);
      }
    }
    if(document.getElementById('erRelease').checked && untouched.length){
      await supabaseClient.from('leads').update({ owner_email: null }).in('id', untouched).eq('owner_email', currentUserEmail().toLowerCase()).eq('touch_count', 0);
    }
    await supabaseClient.from('call_sheets').update({ status:'Done', results: tally, finished_at: new Date().toISOString() }).eq('id', sheet.id);
    toast(`Saved ${tally.called} calls${tally.followups?`, ${tally.followups} follow-ups added to your To-Do`:''}`);
    renderOneSheet(sheet.id);
  };
  document.getElementById('erSave').onclick = save;
  document.getElementById('erSave2').onclick = save;
}

if(typeof routes !== 'undefined') routes.leads = renderLeadFinder;
// The app may draw its first page before this file loads; if that page was the old Lead Finder, redraw it.
if(location.hash==='#leads' && document.getElementById('leadsBody')) renderLeadFinder();
