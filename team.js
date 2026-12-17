/* =====================================================================
   Team rules in the app: everyone can see everything, but you only
   change your own records or ones you've been added to.
   (The database enforces the same rule — schema_v18.sql.)

   Also: the top search looks across prospects, radar leads, deals and
   listings, matches phone numbers by digits, and shows who last called.
   ===================================================================== */

/* ---------- read-only forms for other people's records ---------- */
const LOCK = { item:null, what:'' };
function applyLock(){
  const root = document.getElementById('modalRoot');
  const modal = root && root.querySelector('.modal');
  if(!LOCK.item || !modal){ if(!modal) LOCK.item = null; return; }
  const body = modal.querySelector('.modal-body');
  if(body && !body.querySelector('.lock-note')) body.insertAdjacentHTML('afterbegin', lockNoteHtml(LOCK.item, LOCK.what));
  modal.querySelectorAll('input, select, textarea').forEach(el=>{ if(!el.disabled) el.disabled = true; });
  modal.querySelectorAll('button').forEach(b=>{
    if(b.classList.contains('modal-close') || b.dataset.tab || b.classList.contains('modal-tab')) return;
    if(/^(save|delete)/i.test(b.id) || /save|delete|remove|add|post|upload|\+/i.test(b.textContent)) b.hidden = true;
  });
}
new MutationObserver(applyLock).observe(document.getElementById('modalRoot'), { childList:true, subtree:true });

function lockedOpen(original, what, getItem){
  return function(...args){
    const item = getItem(...args);
    LOCK.item = item && !canEditItem(item) ? item : null;
    LOCK.what = what;
    const out = original.apply(this, args);
    applyLock();
    return out;
  };
}
openDealModal = lockedOpen(openDealModal, 'deal', d=>d);
openListingModal = lockedOpen(openListingModal, 'listing', l=>l);

const _openContactModal = openContactModal;
openContactModal = function(contact){
  LOCK.item = contact && !canEditItem(contact) ? contact : null;
  LOCK.what = 'prospect';
  const out = _openContactModal.apply(this, arguments);
  applyLock();
  // "Shared with" picker — only the owner (or whoever is creating it) decides who else can edit.
  const me = (currentUserEmail()||'').toLowerCase();
  const isOwner = !contact || !contact.ownerEmail || contact.ownerEmail.toLowerCase()===me;
  const grid = document.querySelector('#modalRoot .modal .form-grid');
  if(grid && isOwner && contactsCollabReady){
    const owner = (contact && contact.ownerEmail || me).toLowerCase();
    const current = new Set((contact && contact.collaborators || []).map(e=>e.toLowerCase()));
    const people = teamEmails().filter(e=>e!==owner);
    grid.insertAdjacentHTML('beforeend', `<div class="full collab-pick" id="f_collabs">
      <div class="cp-label">Shared with <span class="cell-sub">— they can edit and log calls too. Everyone else can only view.</span></div>
      ${people.length ? people.map(e=>`<label class="cp-chip"><input type="checkbox" value="${esc(e)}" ${current.has(e)?'checked':''}> ${esc(ownerLabel(e))}</label>`).join('') : '<span class="cell-sub">No teammates have signed in yet.</span>'}
    </div>`);
  }
  return out;
};

/* ---------- search everywhere, including phone numbers ---------- */
(function(){
  const input = document.getElementById('globalSearch');
  const drop = document.getElementById('searchDrop');
  if(!input || !drop) return;
  let timer, seq = 0;
  const hide = ()=>{ drop.hidden = true; };
  input.addEventListener('input', ()=>{ clearTimeout(timer); timer = setTimeout(run, 220); });
  input.addEventListener('focus', ()=>{ if(input.value.trim().length>=2) run(); });
  input.addEventListener('keydown', e=>{ if(e.key==='Escape'){ hide(); input.blur(); } });
  document.addEventListener('click', e=>{ if(!e.target.closest('.search-wrap')) hide(); });

  async function run(){
    const raw = input.value.trim();
    const q = raw.toLowerCase();
    const my = ++seq;
    if(q.length<2){ hide(); return; }
    const digits = q.replace(/\D/g,'');
    const phoneSearch = digits.length>=4 && digits.length>=q.replace(/[\s().+-]/g,'').length; // typed mostly a number

    const contacts = state.contacts.filter(c=>qHit(q, `${c.name} ${c.company} ${c.email} ${c.address}`, c.phone)).slice(0,8);
    const deals = phoneSearch ? [] : state.deals.filter(d=>qHit(q, `${d.title} ${d.propertyAddress}`)).slice(0,4);
    const listings = phoneSearch ? [] : state.listings.filter(l=>qHit(q, l.address)).slice(0,4);

    drop.innerHTML = section(contacts, deals, listings, null);
    drop.hidden = false; wire();

    // Radar leads live on the server (thousands of them).
    let leads = [];
    if(typeof supabaseClient!=='undefined'){
      const safe = raw.replace(/[,()*%]/g,' ').trim();
      const ors = [`title.ilike.*${safe}*`, `contact_name.ilike.*${safe}*`, `owner_name.ilike.*${safe}*`];
      if(digits.length>=4) ors.push(`phone_digits.like.*${digits}*`);
      let res = await supabaseClient.from('leads').select('id,title,address,municipality,owner_name,owner_email,contact_name,contact_phone,contact_email,last_touch,last_touch_at,status,radar')
        .eq('radar', true).or(ors.join(',')).order('confidence_score', { ascending:false }).limit(6);
      if(res.error && digits.length>=4) res = await supabaseClient.from('leads').select('id,title,address,municipality,owner_name,owner_email,contact_name,contact_phone,contact_email,last_touch,last_touch_at,status,radar')
        .eq('radar', true).or(ors.slice(0,3).join(',')).limit(6);
      leads = res.data || [];
    }
    if(my!==seq) return;
    drop.innerHTML = section(contacts, deals, listings, leads);
    drop.hidden = false; wire();
  }

  function who(email){ return email ? ownerLabel(email) : 'Nobody yet'; }
  function section(contacts, deals, listings, leads){
    const parts = [];
    if(contacts.length) parts.push(`<div class="sd-h">Prospects</div>` + contacts.map(c=>{
      const called = state.calls.some(x=>x.contactId===c.id);
      return `<button class="sd-item" data-kind="contact" data-id="${esc(c.id)}">
        <div class="sd-main"><b>${esc(c.name)}</b>${c.company?` · ${esc(c.company)}`:''}<div class="cell-sub">${esc(c.phone||'No phone')} · Owner: ${esc(who(c.ownerEmail))}</div></div>
        <div class="sd-side ${called?'called':''}">${called ? lastCallHtml(c.id) : 'Not called yet'}</div></button>`;
    }).join(''));
    if(leads===null) parts.push(`<div class="sd-h">Deal Radar</div><div class="sd-empty">Searching…</div>`);
    else if(leads.length) parts.push(`<div class="sd-h">Deal Radar</div>` + leads.map(l=>`
      <button class="sd-item" data-kind="lead" data-id="${esc(l.id)}">
        <div class="sd-main"><b>${esc(l.contact_name || l.owner_name || l.title)}</b><div class="cell-sub">${esc([l.address, l.municipality].filter(Boolean).join(', '))}${l.contact_phone?` · ${esc(l.contact_phone)}`:''}</div></div>
        <div class="sd-side ${l.last_touch?'called':''}">${l.last_touch ? `${esc(l.last_touch)} by ${esc(who(l.owner_email))} · ${esc(timeAgo(l.last_touch_at))}` : l.owner_email ? `Claimed by ${esc(who(l.owner_email))}` : 'Not contacted yet'}</div></button>`).join(''));
    if(deals.length) parts.push(`<div class="sd-h">Deals</div>` + deals.map(d=>`
      <button class="sd-item" data-kind="deal" data-id="${esc(d.id)}"><div class="sd-main"><b>${esc(d.title)}</b><div class="cell-sub">${esc(d.stage)} · ${esc(who(d.ownerEmail))}</div></div></button>`).join(''));
    if(listings.length) parts.push(`<div class="sd-h">Listings</div>` + listings.map(l=>`
      <button class="sd-item" data-kind="listing" data-id="${esc(l.id)}"><div class="sd-main"><b>${esc(l.address)}</b><div class="cell-sub">${esc(l.status||'')} · ${esc(who(l.ownerEmail))}</div></div></button>`).join(''));
    return parts.join('') || `<div class="sd-empty">No one matches "${esc(input.value.trim())}" — nobody on the team has this person yet.</div>`;
  }
  function wire(){
    drop.querySelectorAll('.sd-item').forEach(b=> b.onclick = ()=>{
      hide();
      const id = b.dataset.id;
      if(b.dataset.kind==='contact') openContactViewModal(contactById(id));
      if(b.dataset.kind==='deal') openDealModal(dealById(id));
      if(b.dataset.kind==='listing') openListingModal(state.listings.find(l=>l.id===id));
      if(b.dataset.kind==='lead'){
        input.value = ''; currentSearch = '';
        if(typeof RADAR!=='undefined'){ RADAR.mode = 'radar'; }
        if(location.hash!=='#leads') location.hash = '#leads'; else navigate();
        setTimeout(()=> typeof radarOpen==='function' && radarOpen(id), 400);
      }
    });
  }
})();

/* =====================================================================
   Error alerts: anything that breaks in the app is logged to app_errors,
   which pushes an alert to Josiah's phone (schema_v21.sql).
   ===================================================================== */
const ERR = { sent:0, last:{} };
function reportError(message, detail, source){
  try{
    if(typeof currentUser==='undefined' || !currentUser || typeof supabaseClient==='undefined') return;
    message = String(message||'Unknown error');
    if(/^Script error\.?$|ResizeObserver loop|extension:\/\//i.test(message)) return;
    const key = message.slice(0,80), now = Date.now();
    if(ERR.last[key] && now - ERR.last[key] < 60000) return;
    ERR.last[key] = now;
    if(++ERR.sent > 30) return;   // a runaway loop shouldn't flood anyone
    supabaseClient.from('app_errors').insert({
      source: source || 'app', page: location.hash || '#dashboard',
      message: message.slice(0,500), detail: String(detail||'').slice(0,1500), user_agent: navigator.userAgent.slice(0,200),
    }).then(()=>{}, ()=>{});
  }catch(e){}
}
window.addEventListener('error', e=> reportError(e.message, (e.error && e.error.stack) || `${e.filename}:${e.lineno}`));
window.addEventListener('unhandledrejection', e=> reportError('Unhandled: ' + ((e.reason && e.reason.message) || e.reason), e.reason && e.reason.stack));
const _toast = toast;
toast = function(msg){
  if(/fail|couldn.t|error|denied|violates|not allowed/i.test(String(msg))) reportError(msg, 'Shown to the user as a pop-up');
  return _toast.apply(this, arguments);
};

/* =====================================================================
   Settings: Excel backup, trash & history, alerts
   ===================================================================== */
const HIST_LABELS = { contacts:'Prospect', deals:'Deal', listings:'Listing', calls:'Call', goals:'Goal', market_comps:'Comp',
  listing_interests:'Listing interest', projects:'Project', meetings:'Calendar entry', leads:'Lead', lead_touches:'Lead call log',
  call_sheets:'Call sheet', collab_tasks:'Checklist item', collab_updates:'Update' };
function histName(h){
  const r = h.old_row || {};
  return r.name || r.title || r.address || r.contact_name || r.owner_name || r.label || r.outcome || r.body || r.note || r.id;
}
function histCanRestore(h){
  const r = h.old_row || {}, me = currentUserEmail().toLowerCase();
  if([r.logged_by, r.by_email, r.created_by, r.author_email].some(e=>e && e.toLowerCase()===me)) return true;
  if(!r.owner_email) return h.changed_by === me || !h.changed_by;
  return canEditItem({ ownerEmail:r.owner_email, collaborators: r.collaborators || r.broker_emails || r.members || [] });
}

async function fetchAll(table, order){
  let out = [];
  for(let from=0; from<50000; from+=1000){
    let q = supabaseClient.from(table).select('*').range(from, from+999);
    if(order) q = q.order(order, { ascending:true });
    const { data, error } = await q;
    if(error) return { error };
    out = out.concat(data||[]);
    if(!data || data.length<1000) break;
  }
  return { data: out };
}
async function downloadExcelBackup(btn){
  if(typeof XLSX==='undefined'){ toast('The Excel tool is still loading — try again in a moment'); return; }
  const label = btn.textContent; btn.disabled = true;
  const sheets = [
    ['Prospects','contacts'], ['Deals','deals'], ['Listings','listings'], ['Listing interests','listing_interests'],
    ['Calls','calls'], ['Activity log','activities'], ['Calendar','meetings'], ['Goals','goals'], ['Market comps','market_comps'],
    ['Projects','projects'], ['Project tasks','collab_tasks'], ['Project updates','collab_updates'], ['My to-dos','todos'],
    ['Radar leads','leads'], ['Lead calls','lead_touches'], ['Call sheets','call_sheets'], ['Team profiles','user_profiles'],
  ];
  const wb = XLSX.utils.book_new();
  const summary = [['NAI Pfefferle CRM backup'], ['Downloaded', new Date().toLocaleString()], ['By', currentUserEmail()], [], ['Sheet','Rows']];
  for(const [name, table] of sheets){
    btn.textContent = `Downloading ${name}…`;
    const { data, error } = await fetchAll(table, 'created_at');
    const rows = error ? [] : data.map(r=>{
      const o = {};
      for(const [k,v] of Object.entries(r)) o[k] = v==null ? '' : (typeof v==='object' ? JSON.stringify(v) : v);
      return o;
    });
    summary.push([name, error ? `Skipped (${error.message})` : rows.length]);
    XLSX.utils.book_append_sheet(wb, rows.length ? XLSX.utils.json_to_sheet(rows) : XLSX.utils.aoa_to_sheet([['(empty)']]), name.slice(0,31));
  }
  const s = XLSX.utils.aoa_to_sheet(summary);
  wb.SheetNames.unshift('Summary'); wb.Sheets['Summary'] = s;
  XLSX.writeFile(wb, `NAI-CRM-backup-${new Date().toISOString().slice(0,10)}.xlsx`);
  btn.disabled = false; btn.textContent = label;
  try{ localStorage.setItem('crmLastExcelBackup', new Date().toISOString()); }catch(e){}
  toast('Backup downloaded — keep it somewhere safe like OneDrive');
}

async function renderHistoryPanel(panel, tab){
  tab = tab || 'delete';
  const body = panel.querySelector('.panel-body');
  body.innerHTML = `<div class="seg" style="margin-bottom:12px;">
      <button data-h="delete" class="${tab==='delete'?'on':''}">Trash</button>
      <button data-h="update" class="${tab==='update'?'on':''}">Recent edits</button></div>
    <div class="cell-sub" id="histList">Loading…</div>`;
  body.querySelectorAll('[data-h]').forEach(b=> b.onclick = ()=> renderHistoryPanel(panel, b.dataset.h));
  const { data, error } = await supabaseClient.from('change_history').select('*').eq('action', tab).is('restored_at', null)
    .neq('table_name', tab==='update' ? 'leads' : '__none__').order('changed_at', { ascending:false }).limit(60);
  const list = body.querySelector('#histList');
  if(error){ list.textContent = 'History isn\'t set up yet: ' + error.message; return; }
  if(!data.length){ list.textContent = tab==='delete' ? 'Nothing in the trash. Deleted records stay here for 90 days.' : 'No edits in the last 90 days.'; return; }
  list.className = 'hist-list';
  list.innerHTML = data.map(h=>`
    <div class="hist-row">
      <div class="hist-main"><b>${esc(HIST_LABELS[h.table_name]||h.table_name)}:</b> ${esc(String(histName(h)).slice(0,80))}
        <div class="cell-sub">${tab==='delete'?'Deleted':'Changed'} by ${esc(ownerLabel(h.changed_by))} · ${esc(timeAgo(h.changed_at))}</div></div>
      ${histCanRestore(h) ? `<button class="btn outline sm" data-restore="${h.id}">${tab==='delete'?'Restore':'Undo this edit'}</button>` : `<span class="cell-sub" title="Only the owner can restore this">🔒</span>`}
    </div>`).join('');
  list.querySelectorAll('[data-restore]').forEach(b=> b.onclick = async ()=>{
    if(tab==='update' && !confirm('Put this record back the way it was before this edit? Any changes made after it will be replaced.')) return;
    b.disabled = true;
    const { error } = await supabaseClient.rpc('crm_restore', { history_id: Number(b.dataset.restore) });
    if(error){ toast("Couldn't restore: " + error.message); b.disabled = false; return; }
    toast(tab==='delete' ? 'Restored' : 'Edit undone');
    if(typeof loadAllData==='function') await loadAllData();
    renderHistoryPanel(panel, tab);
  });
}

async function renderAlertsPanel(panel){
  const body = panel.querySelector('.panel-body');
  const { data, error } = await supabaseClient.from('app_errors').select('*').order('created_at', { ascending:false }).limit(15);
  body.innerHTML = `
    <p style="margin-top:0;">When something breaks — a save that fails, a page error, or a Deal Radar run that doesn't finish — it's logged here and a push alert goes to Josiah's phone right away.</p>
    <div class="settings-actions" style="margin-bottom:12px;"><button class="btn outline sm" id="al_test">Send a test alert</button></div>
    ${error ? `<div class="cell-sub">Alerts aren't set up yet: ${esc(error.message)}</div>` :
      !data.length ? `<div class="cell-sub">No errors. 🎉</div>` :
      `<div class="hist-list">${data.map(e=>`<div class="hist-row"><div class="hist-main"><b>${esc(e.message.slice(0,140))}</b>
        <div class="cell-sub">${esc(e.source)}${e.page?` · ${esc(e.page)}`:''}${e.user_email?` · ${esc(ownerLabel(e.user_email))}`:''} · ${esc(timeAgo(e.created_at))}</div></div></div>`).join('')}</div>`}`;
  body.querySelector('#al_test').onclick = async ()=>{
    const { error } = await supabaseClient.from('app_errors').insert({ source:'test', page:'#settings', message:`Test alert from ${ownerLabel(currentUserEmail())} — alerts are working`, user_agent:navigator.userAgent.slice(0,200) });
    _toast(error ? 'Test failed: ' + error.message : 'Test alert sent — check your phone');
    renderAlertsPanel(panel);
  };
}

const _renderSettings = renderSettings;
function renderSettingsPlus(){
  _renderSettings();
  const grid = document.querySelector('#view .settings-grid'); if(!grid) return;
  const exportBtn = document.getElementById('st_export');
  if(exportBtn){
    exportBtn.insertAdjacentHTML('beforebegin', `<button class="btn gold" id="st_excel">Download everything (Excel)</button>`);
    exportBtn.className = 'btn outline'; exportBtn.textContent = 'Download backup file';
    document.getElementById('st_excel').onclick = e=> downloadExcelBackup(e.currentTarget);
    let last = null; try{ last = localStorage.getItem('crmLastExcelBackup'); }catch(e){}
    exportBtn.closest('.panel-body').insertAdjacentHTML('beforeend', `<p class="cell-sub" style="margin-bottom:0;">${last ? `Your last Excel backup: ${esc(timeAgo(last))}.` : 'You haven\'t downloaded an Excel backup on this computer yet.'} Doing one every week or two and saving it to OneDrive is a good habit while we're on Supabase's free plan.</p>`);
  }
  const backups = exportBtn && exportBtn.closest('.panel');
  const html = `
    <div class="panel" id="st_history"><div class="panel-head"><h3>Trash &amp; history</h3></div><div class="panel-body"></div></div>
    <div class="panel" id="st_alerts"><div class="panel-head"><h3>Error alerts</h3></div><div class="panel-body"><p>Loading…</p></div></div>`;
  if(backups) backups.insertAdjacentHTML('afterend', html); else grid.insertAdjacentHTML('beforeend', html);
  renderHistoryPanel(document.getElementById('st_history'));
  renderAlertsPanel(document.getElementById('st_alerts'));
}
routes.settings = renderSettingsPlus;
if(location.hash==='#settings' && document.getElementById('st_export') && !document.getElementById('st_history')) renderSettingsPlus();
