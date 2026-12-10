/* =====================================================================
   Projects + collaboration.

   Projects: things the team is working on that aren't listings (yet) —
   pursuits, BOVs and pitches, off-market deals, development, internal work.
   Everyone can see every project; the owner and members can edit it.

   Collaboration (projects and listings): a shared checklist with assignees,
   and an updates thread. Tasks assigned to you also show on your To-Do page.
   ===================================================================== */

const PROJECT_TYPES = ['Pursuit','BOV / Pitch','Off-market deal','Development','Investment','Tenant rep','Internal','Other'];
const PROJECT_STATUSES = ['Idea','Active','On hold','Done'];
const PROJ = { open: null, statusTab: 'Active', mineOnly: false, type: '' };

function projectById(id){ return (state.projects||[]).find(p=>p.id===id); }
function projectCanEdit(p){ const m = me(); return (p.owner_email||'').toLowerCase()===m || (p.members||[]).map(x=>x.toLowerCase()).includes(m); }
function tasksFor(type, id){ return (state.collabTasks||[]).filter(t=>t.entity_type===type && t.entity_id===id); }
function updatesFor(type, id){ return (state.collabUpdates||[]).filter(u=>u.entity_type===type && u.entity_id===id).sort((a,b)=>String(b.created_at).localeCompare(String(a.created_at))); }
function avatarHtml(email, size){
  return `<span class="av" style="--av:${personColor(email)};${size?`width:${size}px;height:${size}px;font-size:${Math.round(size*.42)}px;`:''}" title="${esc(personName(email))}">${esc(initials(personName(email)))}</span>`;
}
function relTime(iso){ return typeof timeAgo==='function' ? timeAgo(iso) : fmtDate(iso); }
function linkify(text){
  return esc(text).replace(/(https?:\/\/[^\s<]+)/g, u=>`<a href="${u}" target="_blank" rel="noopener">${u.length>48 ? u.slice(0,45)+'…' : u}</a>`).replace(/\n/g,'<br>');
}

/* ---------------- shared collaboration panel ---------------- */
function renderCollab(box, type, id){
  if(!box) return;
  if(!v15Ready){ box.innerHTML = `<div class="empty">Collaboration turns on after the database update (schema_v15.sql).</div>`; return; }
  const tasks = tasksFor(type, id).sort((a,b)=>(a.done-b.done) || String(a.due_date||'9999').localeCompare(String(b.due_date||'9999')));
  const updates = updatesFor(type, id);
  const people = teamPeople();
  const open = tasks.filter(t=>!t.done).length;
  box.innerHTML = `
    <div class="collab">
      <section>
        <div class="collab-h"><h4>Checklist</h4><span class="cell-sub">${open} open · ${tasks.length-open} done</span></div>
        <div class="ck-list">${tasks.length ? tasks.map(t=>`
          <div class="ck-row ${t.done?'done':''}" data-id="${esc(t.id)}">
            <input type="checkbox" class="ck-check" ${t.done?'checked':''} aria-label="Done">
            <span class="ck-title">${esc(t.title)}</span>
            ${t.due_date ? `<span class="ck-due ${!t.done && daysUntil(t.due_date)<0 ? 'tx-clay':''}">${esc(fmtDate(t.due_date))}</span>` : ''}
            ${t.assignee_email ? avatarHtml(t.assignee_email, 22) : '<span class="cell-sub ck-un">Unassigned</span>'}
            ${[t.created_by, t.assignee_email].map(x=>(x||'').toLowerCase()).includes(me()) ? `<button class="icon-btn ck-del" title="Remove"><svg viewBox="0 0 24 24"><path d="M6 7h12l-1 14H7L6 7zm3-3h6l1 2H8l1-2z"/></svg></button>` : ''}
          </div>`).join('') : `<div class="cell-sub" style="padding:6px 0 10px;">No tasks yet — add the first step below.</div>`}</div>
        <div class="ck-add">
          <input type="text" class="ck-new" placeholder="Add a task — e.g. Order Phase I">
          <select class="ck-who"><option value="">Assign to…</option>${people.map(p=>`<option value="${esc(p)}">${esc(personName(p))}${p===me()?' (me)':''}</option>`).join('')}</select>
          <input type="date" class="ck-date">
          <button class="btn gold sm ck-btn">Add</button>
        </div>
      </section>
      <section>
        <div class="collab-h"><h4>Updates</h4><span class="cell-sub">${updates.length}</span></div>
        <div class="up-post">
          ${avatarHtml(me(), 30)}
          <textarea class="up-text" rows="2" placeholder="Post an update for the team — what changed, what's next"></textarea>
          <button class="btn gold sm up-btn">Post</button>
        </div>
        <div class="up-list">${updates.length ? updates.slice(0,40).map(u=>`
          <div class="up-item" data-id="${esc(u.id)}">
            ${avatarHtml(u.author_email, 30)}
            <div class="up-main">
              <div class="up-meta"><b>${esc(personName(u.author_email))}</b> <span class="cell-sub">${esc(relTime(u.created_at))}</span>
                ${(u.author_email||'').toLowerCase()===me() ? `<button class="link-btn up-del">Delete</button>` : ''}</div>
              <div class="up-body">${linkify(u.body)}</div>
            </div>
          </div>`).join('') : `<div class="cell-sub" style="padding:8px 0;">No updates yet.</div>`}</div>
      </section>
    </div>`;
  const rerender = async ()=>{ await loadAllData(); renderCollab(box, type, id); if(location.hash==='#projects' && PROJ.open) {/* detail re-renders itself */} };
  box.querySelectorAll('.ck-row').forEach(r=>{
    r.querySelector('.ck-check').onchange = async e=>{
      const { error } = await supabaseClient.from('collab_tasks').update({ done:e.target.checked, completed_at:e.target.checked ? new Date().toISOString() : null }).eq('id', r.dataset.id);
      if(error){ toast('Failed: '+error.message); return; }
      rerender();
    };
    const d = r.querySelector('.ck-del'); if(d) d.onclick = async ()=>{
      const { error } = await supabaseClient.from('collab_tasks').delete().eq('id', r.dataset.id);
      if(error){ toast('Failed: '+error.message); return; } rerender();
    };
  });
  const addTask = async ()=>{
    const title = box.querySelector('.ck-new').value.trim(); if(!title) return;
    const row = { entity_type:type, entity_id:id, title, assignee_email: box.querySelector('.ck-who').value || null, due_date: box.querySelector('.ck-date').value || null, created_by: me() };
    const { error } = await supabaseClient.from('collab_tasks').insert(row);
    if(error){ toast('Failed: '+error.message); return; }
    touchProject(type, id); rerender();
  };
  box.querySelector('.ck-btn').onclick = addTask;
  box.querySelector('.ck-new').addEventListener('keydown', e=>{ if(e.key==='Enter') addTask(); });
  box.querySelector('.up-btn').onclick = async ()=>{
    const body = box.querySelector('.up-text').value.trim(); if(!body) return;
    const { error } = await supabaseClient.from('collab_updates').insert({ entity_type:type, entity_id:id, body, author_email: me() });
    if(error){ toast('Failed: '+error.message); return; }
    touchProject(type, id); rerender();
  };
  box.querySelectorAll('.up-del').forEach(b=>b.onclick = async ()=>{
    const { error } = await supabaseClient.from('collab_updates').delete().eq('id', b.closest('.up-item').dataset.id);
    if(error){ toast('Failed: '+error.message); return; } rerender();
  });
}
function touchProject(type, id){
  if(type!=='project') return;
  const p = projectById(id);
  if(p && projectCanEdit(p)) supabaseClient.from('projects').update({ updated_at: new Date().toISOString() }).eq('id', id).then(()=>{});
}

/* ---------------- Projects page ---------------- */
function renderProjects(){
  const view = document.getElementById('view');
  view.className = 'view';
  if(!v15Ready){ view.innerHTML = `<div class="panel"><div class="panel-body"><h3 style="margin-top:0;">Setup needed</h3><p class="cell-sub">Projects turn on after the database update: run <code>schema_v15.sql</code> in Supabase.</p></div></div>`; return; }
  if(PROJ.open && projectById(PROJ.open)) return renderProjectDetail(projectById(PROJ.open));
  PROJ.open = null;
  const q = (typeof currentSearch==='string' ? currentSearch : '').toLowerCase();
  const all = state.projects||[];
  const counts = Object.fromEntries(PROJECT_STATUSES.map(s=>[s, all.filter(p=>p.status===s).length]));
  let list = all.filter(p=>
    (PROJ.statusTab==='All' || p.status===PROJ.statusTab) &&
    (!PROJ.mineOnly || projectCanEdit(p)) &&
    (!PROJ.type || p.project_type===PROJ.type) &&
    (!q || [p.name,p.address,p.description].some(v=>(v||'').toLowerCase().includes(q))));
  list.sort((a,b)=>String(b.updated_at).localeCompare(String(a.updated_at)));
  view.innerHTML = `
    <div class="page-head">
      <div><h1>Projects</h1><p>Work in progress that isn't a listing — pursuits, pitches, off-market deals, development.</p></div>
      <button class="btn gold" id="pj_new">+ New project</button>
    </div>
    <div class="filters-row">
      <div class="seg" id="pj_tabs">${[...PROJECT_STATUSES,'All'].map(s=>`<button data-s="${s}" class="${PROJ.statusTab===s?'on':''}">${s}${s!=='All'?` (${counts[s]})`:''}</button>`).join('')}</div>
      <select id="pj_type"><option value="">All types</option>${PROJECT_TYPES.map(t=>`<option ${t===PROJ.type?'selected':''}>${t}</option>`).join('')}</select>
      <label class="check-row"><input type="checkbox" id="pj_mine" ${PROJ.mineOnly?'checked':''}> Only mine</label>
    </div>
    ${list.length ? `<div class="pj-grid">${list.map(projectCardHtml).join('')}</div>`
      : `<div class="panel"><div class="panel-body"><div class="empty">${all.length ? 'No projects match.' : 'No projects yet. Start one for anything you\'re working on that isn\'t listed.'}</div></div></div>`}`;
  view.querySelector('#pj_new').onclick = ()=>openProjectModal();
  view.querySelectorAll('#pj_tabs button').forEach(b=>b.onclick = ()=>{ PROJ.statusTab = b.dataset.s; renderProjects(); });
  view.querySelector('#pj_type').onchange = e=>{ PROJ.type = e.target.value; renderProjects(); };
  view.querySelector('#pj_mine').onchange = e=>{ PROJ.mineOnly = e.target.checked; renderProjects(); };
  view.querySelectorAll('.pj-card').forEach(c=>c.onclick = ()=>{ PROJ.open = c.dataset.id; renderProjects(); window.scrollTo(0,0); });
}
function projectCardHtml(p){
  const tasks = tasksFor('project', p.id), done = tasks.filter(t=>t.done).length;
  const last = updatesFor('project', p.id)[0];
  const next = tasks.filter(t=>!t.done).sort((a,b)=>String(a.due_date||'9999').localeCompare(String(b.due_date||'9999')))[0];
  const people = [p.owner_email, ...(p.members||[])].filter((v,i,a)=>v && a.indexOf(v)===i);
  return `<button class="pj-card" data-id="${esc(p.id)}">
    <div class="pj-top"><span class="pj-type">${esc(p.project_type)}</span><span class="pj-status st-${esc((p.status||'').toLowerCase().replace(/\s+/g,'-'))}">${esc(p.status)}</span></div>
    <h3>${esc(p.name)}</h3>
    ${p.address ? `<div class="cell-sub">${esc(p.address)}</div>` : ''}
    ${tasks.length ? `<div class="pj-prog"><div style="width:${Math.round(done*100/tasks.length)}%"></div></div><div class="cell-sub">${done} of ${tasks.length} tasks done</div>` : ''}
    ${next ? `<div class="pj-next"><span>Next:</span> ${esc(next.title)}${next.due_date?` · <span class="${daysUntil(next.due_date)<0?'tx-clay':''}">${esc(fmtDate(next.due_date))}</span>`:''}</div>` : ''}
    ${last ? `<div class="pj-last">“${esc(oneLineText(last.body, 90))}” <span class="cell-sub">— ${esc(personName(last.author_email))}, ${esc(relTime(last.created_at))}</span></div>` : ''}
    <div class="pj-foot"><span class="av-stack">${people.slice(0,5).map(e=>avatarHtml(e,24)).join('')}</span>${p.due_date ? `<span class="cell-sub">Due ${esc(fmtDate(p.due_date))}</span>` : ''}</div>
  </button>`;
}
function oneLineText(s, n){ s=(s||'').replace(/\s+/g,' ').trim(); return s.length>n ? s.slice(0,n-1)+'…' : s; }

function renderProjectDetail(p){
  const view = document.getElementById('view');
  const can = projectCanEdit(p);
  const c = p.contact_id ? contactById(p.contact_id) : null;
  const l = p.listing_id ? listingById(p.listing_id) : null;
  const d = p.deal_id ? state.deals.find(x=>x.id===p.deal_id) : null;
  const links = Array.isArray(p.links) ? p.links : [];
  view.innerHTML = `
    <button class="link-btn back-link" id="pj_back">‹ All projects</button>
    <div class="page-head">
      <div>
        <div class="pj-top" style="margin-bottom:6px;"><span class="pj-type">${esc(p.project_type)}</span><span class="pj-status st-${esc((p.status||'').toLowerCase().replace(/\s+/g,'-'))}">${esc(p.status)}</span></div>
        <h1>${esc(p.name)}</h1>
        <p>${p.address ? esc(p.address)+' · ' : ''}Started by ${esc(personName(p.owner_email))}${p.due_date ? ' · due '+esc(fmtDate(p.due_date)) : ''}</p>
      </div>
      <div style="display:flex;gap:8px;align-items:center;">
        ${can ? `<select id="pj_status">${PROJECT_STATUSES.map(s=>`<option ${s===p.status?'selected':''}>${s}</option>`).join('')}</select><button class="btn outline" id="pj_edit">Edit</button>` : `<span class="cell-sub">🔒 View only — ask ${esc(personName(p.owner_email))} to add you</span>`}
      </div>
    </div>
    <div class="pj-detail">
      <div class="panel"><div class="panel-body" id="pj_collab"></div></div>
      <div class="pj-side">
        <div class="panel"><div class="panel-head"><h3>About</h3></div><div class="panel-body">
          ${p.description ? `<p class="pj-desc">${linkify(p.description)}</p>` : `<p class="cell-sub">No description.</p>`}
          <div class="ev-detail">
            ${c ? `<div><span>Contact</span>${esc(c.name)}${c.company?' — '+esc(c.company):''}</div>` : ''}
            ${l ? `<div><span>Listing</span>${esc(l.address)}</div>` : ''}
            ${d ? `<div><span>Deal</span>${esc(d.title)} · ${esc(d.stage)}</div>` : ''}
          </div>
        </div></div>
        <div class="panel"><div class="panel-head"><h3>Team</h3></div><div class="panel-body">
          <div class="pj-team">${[p.owner_email, ...(p.members||[])].filter((v,i,a)=>v && a.indexOf(v)===i).map(e=>`
            <div class="pj-member">${avatarHtml(e,28)}<span>${esc(personName(e))}${(e||'').toLowerCase()===(p.owner_email||'').toLowerCase()?' <span class="cell-sub">owner</span>':''}</span>
            ${can && (e||'').toLowerCase()!==(p.owner_email||'').toLowerCase() ? `<button class="link-btn pj-rm" data-e="${esc(e)}">Remove</button>`:''}</div>`).join('')}</div>
          ${can ? `<div class="ck-add" style="margin-top:10px;"><select id="pj_addm"><option value="">Add a teammate…</option>${teamPeople().filter(e=>![p.owner_email,...(p.members||[])].map(x=>(x||'').toLowerCase()).includes(e)).map(e=>`<option value="${esc(e)}">${esc(personName(e))}</option>`).join('')}</select></div>` : ''}
        </div></div>
        <div class="panel"><div class="panel-head"><h3>Links &amp; files</h3></div><div class="panel-body">
          ${links.length ? `<div class="pj-links">${links.map((k,i)=>`<div><a href="${esc(safeHref(k.url))}" target="_blank" rel="noopener">${esc(k.label||k.url)}</a>${can?` <button class="link-btn pj-lrm" data-i="${i}">Remove</button>`:''}</div>`).join('')}</div>` : `<p class="cell-sub" style="margin-top:0;">Add links to the OM, comps, Dropbox folder, site plans…</p>`}
          ${can ? `<div class="ck-add" style="margin-top:8px;"><input type="text" id="pj_lname" placeholder="Label"><input type="url" id="pj_lurl" placeholder="https://…"><button class="btn outline sm" id="pj_ladd">Add</button></div>` : ''}
        </div></div>
        ${(p.owner_email||'').toLowerCase()===me() ? `<button class="btn danger sm" id="pj_del" style="align-self:flex-start;">Delete project</button>` : ''}
      </div>
    </div>`;
  renderCollab(view.querySelector('#pj_collab'), 'project', p.id);
  const save = async (patch, msg)=>{
    const { error } = await supabaseClient.from('projects').update(Object.assign(patch, { updated_at:new Date().toISOString() })).eq('id', p.id);
    if(error){ toast('Could not save: '+error.message); return false; }
    if(msg) toast(msg); await loadAllData(); renderProjects(); return true;
  };
  view.querySelector('#pj_back').onclick = ()=>{ PROJ.open = null; renderProjects(); };
  if(can){
    view.querySelector('#pj_status').onchange = e=>save({ status:e.target.value }, 'Status updated');
    view.querySelector('#pj_edit').onclick = ()=>openProjectModal(p);
    const am = view.querySelector('#pj_addm'); if(am) am.onchange = e=>{ if(e.target.value) save({ members:[...(p.members||[]), e.target.value] }, `${personName(e.target.value)} added`); };
    view.querySelectorAll('.pj-rm').forEach(b=>b.onclick = ()=>save({ members:(p.members||[]).filter(x=>x!==b.dataset.e) }, 'Removed'));
    view.querySelectorAll('.pj-lrm').forEach(b=>b.onclick = ()=>save({ links: links.filter((_,i)=>i!==Number(b.dataset.i)) }));
    view.querySelector('#pj_ladd').onclick = ()=>{
      const url = normalizeUrl(view.querySelector('#pj_lurl').value); if(!url){ toast('Paste a link'); return; }
      save({ links:[...links, { label: view.querySelector('#pj_lname').value.trim() || url.replace(/^https?:\/\//,'').slice(0,40), url }] }, 'Link added');
    };
  }
  const del = view.querySelector('#pj_del');
  if(del) del.onclick = async ()=>{
    if(!confirm('Delete this project, its checklist and its updates?')) return;
    await supabaseClient.from('collab_tasks').delete().match({ entity_type:'project', entity_id:p.id });
    await supabaseClient.from('collab_updates').delete().match({ entity_type:'project', entity_id:p.id });
    const { error } = await supabaseClient.from('projects').delete().eq('id', p.id);
    if(error){ toast('Could not delete: '+error.message); return; }
    PROJ.open = null; toast('Project deleted'); await loadAllData(); renderProjects();
  };
}
function openProjectModal(p){
  const isEdit = !!p;
  p = p || { name:'', project_type:'Pursuit', status:'Active', description:'', address:'', members:[], contact_id:'', listing_id:'', deal_id:'', due_date:'' };
  const root = document.getElementById('modalRoot');
  const others = teamPeople().filter(e=>e!==me());
  root.innerHTML = `<div class="modal-overlay"><div class="modal">
    <div class="modal-head"><h3>${isEdit?'Edit project':'New project'}</h3><button class="modal-close">&times;</button></div>
    <div class="modal-body"><div class="form-grid">
      <label class="full">Name<input type="text" id="pm_name" value="${esc(p.name)}" placeholder="Brookfield medical office pursuit"></label>
      <label>Type<select id="pm_type">${PROJECT_TYPES.map(t=>`<option ${t===p.project_type?'selected':''}>${t}</option>`).join('')}</select></label>
      <label>Status<select id="pm_status">${PROJECT_STATUSES.map(t=>`<option ${t===p.status?'selected':''}>${t}</option>`).join('')}</select></label>
      <label class="full">Property / address<input type="text" id="pm_addr" value="${esc(p.address||'')}" placeholder="Optional"></label>
      <label class="full">What's the goal?<textarea id="pm_desc" rows="3" placeholder="What we're trying to win, who's involved, what done looks like">${esc(p.description||'')}</textarea></label>
      <label>Due date<input type="date" id="pm_due" value="${esc(p.due_date||'')}"></label>
      <label>Contact<select id="pm_contact"><option value="">None</option>${contactOptionsSorted(p.contact_id)}</select></label>
      <label>Related listing<select id="pm_listing"><option value="">None</option>${state.listings.map(x=>`<option value="${esc(x.id)}" ${x.id===p.listing_id?'selected':''}>${esc(x.address)}</option>`).join('')}</select></label>
      <label>Related deal<select id="pm_deal"><option value="">None</option>${state.deals.map(x=>`<option value="${esc(x.id)}" ${x.id===p.deal_id?'selected':''}>${esc(x.title)}</option>`).join('')}</select></label>
      ${others.length ? `<div class="full"><span class="bf-label">Who's working on it</span><div class="pm-people">${others.map(e=>`<label class="check-row"><input type="checkbox" class="pm_mem" value="${esc(e)}" ${(p.members||[]).includes(e)?'checked':''}> ${esc(personName(e))}</label>`).join('')}</div></div>` : ''}
    </div></div>
    <div class="modal-foot"><button class="btn outline" id="pm_cancel">Cancel</button><button class="btn gold" id="pm_save">${isEdit?'Save':'Create project'}</button></div>
  </div></div>`;
  const close = ()=>root.innerHTML='';
  root.querySelector('.modal-close').onclick = close; root.querySelector('#pm_cancel').onclick = close;
  root.querySelector('.modal-overlay').addEventListener('click', e=>{ if(e.target.classList.contains('modal-overlay')) close(); });
  root.querySelector('#pm_save').onclick = async ()=>{
    const v = id => root.querySelector(id).value.trim();
    const row = { name:v('#pm_name'), project_type:v('#pm_type'), status:v('#pm_status'), address:v('#pm_addr')||null, description:v('#pm_desc')||null,
      due_date:v('#pm_due')||null, contact_id:v('#pm_contact')||null, listing_id:v('#pm_listing')||null, deal_id:v('#pm_deal')||null,
      members:[...root.querySelectorAll('.pm_mem:checked')].map(x=>x.value), updated_at:new Date().toISOString() };
    if(!row.name){ toast('Give the project a name'); return; }
    const res = isEdit ? await supabaseClient.from('projects').update(row).eq('id', p.id)
                       : await supabaseClient.from('projects').insert(Object.assign(row, { owner_email: me() })).select().single();
    if(res.error){ toast('Could not save: '+res.error.message); return; }
    close(); toast(isEdit?'Saved':'Project created'); await loadAllData();
    if(!isEdit && res.data) PROJ.open = res.data.id;
    if(location.hash!=='#projects') location.hash = '#projects'; else renderProjects();
  };
}

/* ---------------- tasks assigned to me (shown on the To-Do page) ---------------- */
function myCollabTasks(){
  return (state.collabTasks||[]).filter(t=>!t.done && (t.assignee_email||'').toLowerCase()===me()).map(t=>{
    const parent = t.entity_type==='project' ? projectById(t.entity_id) : listingById(t.entity_id);
    return Object.assign({}, t, { parentName: parent ? (parent.name || parent.address) : '(removed)' });
  }).filter(t=>t.parentName!=='(removed)');
}

/* ---------------- Assistant tools for projects ---------------- */
if(typeof TOOLS !== 'undefined'){
  Object.assign(TOOLS, {
    project_list: {
      description: 'List team projects (work that isn\'t a listing): name, type, status, owner, members, open/total tasks, latest update.',
      input_schema: { type:'object', properties:{ status:{type:'string', enum:PROJECT_STATUSES}, mine_only:{type:'boolean'} } },
      run: async ({status, mine_only})=>(state.projects||[]).filter(p=>(!status || p.status===status) && (!mine_only || projectCanEdit(p))).map(p=>{
        const t = tasksFor('project', p.id); const u = updatesFor('project', p.id)[0];
        return { id:p.id, name:p.name, type:p.project_type, status:p.status, address:p.address, owner:p.owner_email, members:p.members, due:p.due_date,
          openTasks:t.filter(x=>!x.done).length, totalTasks:t.length, latestUpdate: u ? `${personName(u.author_email)}: ${oneLineText(u.body,160)}` : null };
      }),
    },
    project_get: {
      description: 'Full detail for one project or one listing\'s collaboration: description, checklist (with assignees), recent updates.',
      input_schema: { type:'object', properties:{ id:{type:'string'}, kind:{type:'string', enum:['project','listing']} }, required:['id'] },
      run: async ({id, kind})=>{
        kind = kind || 'project';
        const p = kind==='project' ? projectById(id) : listingById(id); if(!p) return { error:'Not found' };
        return { item:p, checklist: tasksFor(kind, id).map(t=>({ id:t.id, title:t.title, done:t.done, assignee:t.assignee_email, due:t.due_date })),
          updates: updatesFor(kind, id).slice(0,15).map(u=>({ by:personName(u.author_email), when:u.created_at, text:u.body })) };
      },
    },
    project_add_task: {
      description: 'Add a checklist task to a project or listing, optionally assigned to a teammate (by email) with a due date.',
      input_schema: { type:'object', properties:{ id:{type:'string'}, kind:{type:'string', enum:['project','listing']}, title:{type:'string'}, assignee_email:{type:'string'}, due_date:{type:'string'} }, required:['id','title'] },
      run: async (a)=>{
        const { error } = await supabaseClient.from('collab_tasks').insert({ entity_type:a.kind||'project', entity_id:a.id, title:a.title, assignee_email:a.assignee_email||null, due_date:a.due_date||null, created_by:me() });
        return error ? { error:error.message } : { ok:true };
      },
    },
    project_post_update: {
      description: 'Post an update to a project\'s or listing\'s team thread, as the signed-in user. Only when the user asks to post.',
      input_schema: { type:'object', properties:{ id:{type:'string'}, kind:{type:'string', enum:['project','listing']}, text:{type:'string'} }, required:['id','text'] },
      run: async (a)=>{
        const { error } = await supabaseClient.from('collab_updates').insert({ entity_type:a.kind||'project', entity_id:a.id, body:a.text, author_email:me() });
        return error ? { error:error.message } : { ok:true };
      },
    },
  });
}

if(typeof routes !== 'undefined') routes.projects = renderProjects;
