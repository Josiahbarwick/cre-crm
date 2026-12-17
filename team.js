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
