/* =====================================================================
   Planner — personal To-Do list, team Calendar, and "Your profile".

   To-dos are private: each person only ever sees their own (database rule).
   Calendar: everyone sees everyone's entries; only the owner can add,
   change or delete their own (database rule, schema_v15.sql). If you've
   connected Outlook, your Outlook events show on your calendar too, and you
   can see teammates' Outlook busy times.
   ===================================================================== */

const CAL_COLORS = ['#7ea6d8','#c9a35e','#7bbf9f','#d98272','#b59ad8','#6fc3c3','#d6ad62','#e08fb3'];
const MEETING_TYPES = ['Meeting','Call','Tour','Showing','Closing','Prospecting','Personal','Out of office'];
const TODO_PRIORITIES = ['High','Normal','Low'];
const CAL_START_HOUR = 7, CAL_END_HOUR = 20, CAL_HOUR_PX = 48;

const PLANNER = {
  calView: 'week',
  calAnchor: new Date(),
  calPeople: null,          // null = everyone; otherwise a Set of emails
  showOutlook: true,
  showTeamBusy: false,
  outlookCache: {},         // rangeKey -> events
  busyCache: {},
  todoTab: 'open',
};
try{
  const saved = JSON.parse(localStorage.getItem('crm_planner_prefs')||'{}');
  if(saved.calView) PLANNER.calView = saved.calView;
  if(typeof saved.showOutlook === 'boolean') PLANNER.showOutlook = saved.showOutlook;
  if(typeof saved.showTeamBusy === 'boolean') PLANNER.showTeamBusy = saved.showTeamBusy;
}catch(e){}
// On a phone, a 7-column week is cramped — start on the list view.
if(window.innerWidth < 700 && PLANNER.calView === 'week') PLANNER.calView = 'agenda';
function savePlannerPrefs(){
  try{ localStorage.setItem('crm_planner_prefs', JSON.stringify({ calView:PLANNER.calView, showOutlook:PLANNER.showOutlook, showTeamBusy:PLANNER.showTeamBusy })); }catch(e){}
}

/* ---------------- people & profiles ---------------- */
function me(){ return (currentUserEmail()||'').toLowerCase(); }
function profileFor(email){ email=(email||'').toLowerCase(); return (state.profiles||[]).find(p=>(p.email||'').toLowerCase()===email) || null; }
function personName(email){
  const p = profileFor(email);
  if(p && p.display_name) return p.display_name;
  const local = (email||'').split('@')[0] || 'Unassigned';
  return local.charAt(0).toUpperCase() + local.slice(1);
}
function personColor(email){
  const p = profileFor(email);
  if(p && p.color) return p.color;
  let h = 0; for(const ch of (email||'')) h = (h*31 + ch.charCodeAt(0)) >>> 0;
  return CAL_COLORS[h % CAL_COLORS.length];
}
function teamPeople(){
  const set = new Set([me()]);
  (state.profiles||[]).forEach(p=>p.email && set.add(p.email.toLowerCase()));
  state.meetings.forEach(m=>m.ownerEmail && set.add(m.ownerEmail.toLowerCase()));
  if(typeof knownStaffEmails==='function') knownStaffEmails().forEach(e=>e && set.add(e.toLowerCase()));
  return [...set].filter(Boolean).sort((a,b)=> a===me() ? -1 : b===me() ? 1 : personName(a).localeCompare(personName(b)));
}

/* ---------------- dates ---------------- */
const pad2 = n => String(n).padStart(2,'0');
function ymd(d){ return `${d.getFullYear()}-${pad2(d.getMonth()+1)}-${pad2(d.getDate())}`; }
function hm(d){ return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; }
function startOfWeek(d){ const x = new Date(d); x.setHours(0,0,0,0); const dow = (x.getDay()+6)%7; x.setDate(x.getDate()-dow); return x; }
function addDays(d,n){ const x = new Date(d); x.setDate(x.getDate()+n); return x; }
function sameDay(a,b){ return a.getFullYear()===b.getFullYear() && a.getMonth()===b.getMonth() && a.getDate()===b.getDate(); }
function timeLabel(d){ return d.toLocaleTimeString('en-US',{ hour:'numeric', minute:'2-digit' }).replace(':00',''); }
function dayLabel(d){ return d.toLocaleDateString('en-US',{ weekday:'short', month:'short', day:'numeric' }); }

/* =====================================================================
   TO-DO LIST
   ===================================================================== */
function myTodos(){ return state.todos.filter(t=>t.userId===currentUserId()); }
function todoGroup(t){
  if(!t.dueDate) return 'nodate';
  const d = daysUntil(t.dueDate);
  if(d < 0) return 'overdue';
  if(d === 0) return 'today';
  if(d === 1) return 'tomorrow';
  if(d <= 7) return 'week';
  return 'later';
}
const TODO_GROUPS = [['overdue','Overdue'],['today','Today'],['tomorrow','Tomorrow'],['week','Next 7 days'],['later','Later'],['nodate','No due date']];

function renderTodos(){
  const view = document.getElementById('view');
  view.className = 'view';
  if(!todosGoalsSchemaReady){ view.innerHTML = `<div class="panel"><div class="panel-body"><div class="empty">Run <code>schema_v5.sql</code> to turn on to-do lists.</div></div></div>`; return; }
  const all = myTodos();
  const open = all.filter(t=>!t.done);
  const done = all.filter(t=>t.done).sort((a,b)=>String(b.completedAt||b.createdAt).localeCompare(String(a.completedAt||a.createdAt)));
  const overdue = open.filter(t=>todoGroup(t)==='overdue').length;
  const today = open.filter(t=>todoGroup(t)==='today').length;
  const reminders = crmReminders();

  view.innerHTML = `
    <div class="page-head">
      <div><h1>My to-do list</h1><p>${open.length} open${overdue? ` · <span class="tx-clay">${overdue} overdue</span>`:''}${today? ` · ${today} due today`:''}. Only you can see this list.</p></div>
    </div>
    <div class="todo-layout">
      <div>
        <div class="panel todo-add">
          <input type="text" id="td_title" placeholder="Add a to-do — e.g. Send Okafor the space survey" autocomplete="off">
          <div class="todo-add-opts">
            <label>Due<input type="date" id="td_due"></label>
            <label>Priority<select id="td_pri">${TODO_PRIORITIES.map(p=>`<option ${p==='Normal'?'selected':''}>${p}</option>`).join('')}</select></label>
            <label class="grow">Contact<select id="td_contact"><option value="">None</option>${contactOptionsSorted()}</select></label>
            <button class="btn gold" id="td_add">Add</button>
          </div>
          <div class="quick-dates">
            <button type="button" data-d="0">Today</button><button type="button" data-d="1">Tomorrow</button>
            <button type="button" data-d="${(8-new Date().getDay())%7||7}">Next Monday</button><button type="button" data-d="">No date</button>
          </div>
        </div>
        <div class="seg" id="td_tabs">
          <button data-t="open" class="${PLANNER.todoTab==='open'?'on':''}">Open (${open.length})</button>
          <button data-t="done" class="${PLANNER.todoTab==='done'?'on':''}">Done (${done.length})</button>
        </div>
        <div id="td_list"></div>
        <div id="td_assigned"></div>
      </div>
      <div class="panel">
        <div class="panel-head"><h3>Reminders from the CRM</h3></div>
        <div class="panel-body">
          <p class="cell-sub" style="margin-top:0;">Your follow-ups and listing expirations coming up. Turn any into a to-do.</p>
          ${reminders.length ? `<div class="row-list">${reminders.map(r=>`
            <div class="row-item rem-item" data-kind="${r.kind}" data-id="${esc(r.id)}">
              <div class="row-main"><div class="row-title">${esc(r.label)}</div><div class="row-sub">${esc(r.sub)}</div></div>
              <span class="${daysUntil(r.date)<0?'tx-clay':'cell-sub'}" style="white-space:nowrap;">${esc(fmtDate(r.date))}</span>
              <button class="btn sm outline rem-add" title="Add as a to-do">+ To-do</button>
            </div>`).join('')}</div>` : `<div class="empty">Nothing coming up.</div>`}
        </div>
      </div>
    </div>`;

  const titleEl = view.querySelector('#td_title');
  view.querySelectorAll('.quick-dates button').forEach(b=>b.onclick = ()=>{
    view.querySelector('#td_due').value = b.dataset.d==='' ? '' : ymd(addDays(new Date(), Number(b.dataset.d)));
    view.querySelectorAll('.quick-dates button').forEach(x=>x.classList.toggle('on', x===b));
  });
  const add = async ()=>{
    const title = titleEl.value.trim(); if(!title){ titleEl.focus(); return; }
    const row = { user_id: currentUserId(), title, due_date: view.querySelector('#td_due').value || null };
    if(v15Ready){ row.priority = view.querySelector('#td_pri').value; row.contact_id = view.querySelector('#td_contact').value || null; }
    const btn = view.querySelector('#td_add'); btn.disabled = true;
    const { error } = await supabaseClient.from('todos').insert(row);
    btn.disabled = false;
    if(error){ toast('Could not add: '+error.message); return; }
    await loadAllData(); PLANNER.todoTab = 'open'; renderTodos();
    document.getElementById('td_title').focus();
  };
  view.querySelector('#td_add').onclick = add;
  titleEl.addEventListener('keydown', e=>{ if(e.key==='Enter') add(); });
  view.querySelectorAll('#td_tabs button').forEach(b=>b.onclick = ()=>{ PLANNER.todoTab = b.dataset.t; renderTodos(); });
  view.querySelectorAll('.rem-add').forEach(b=>b.onclick = async ()=>{
    const it = b.closest('.rem-item'); const r = reminders.find(x=>x.kind===it.dataset.kind && String(x.id)===it.dataset.id);
    const row = { user_id: currentUserId(), title: r.label, due_date: r.date };
    if(v15Ready && r.kind==='callback') row.contact_id = r.id;
    const { error } = await supabaseClient.from('todos').insert(row);
    if(error){ toast('Could not add: '+error.message); return; }
    toast('Added to your list'); await loadAllData(); renderTodos();
  });
  renderTodoList(open, done);
  renderAssignedTasks();
}
function renderAssignedTasks(){
  const box = document.getElementById('td_assigned');
  if(!box || typeof myCollabTasks!=='function') return;
  const list = myCollabTasks().sort((a,b)=>String(a.due_date||'9999').localeCompare(String(b.due_date||'9999')));
  if(!list.length){ box.innerHTML = ''; return; }
  box.innerHTML = `<div class="td-group-label">Assigned to you on projects &amp; listings <span>${list.length}</span></div>
    <div class="panel td-group">${list.map(t=>`<div class="td-row" data-id="${esc(t.id)}" data-kind="${esc(t.entity_type)}" data-eid="${esc(t.entity_id)}">
      <input type="checkbox" class="as-check" aria-label="Mark done">
      <div class="td-main"><div class="td-title">${esc(t.title)}</div><div class="td-sub"><a href="#" class="as-open">${esc(t.entity_type==='project'?'Project':'Listing')}: ${esc(t.parentName)}</a>${t.created_by && t.created_by!==me() ? `<span>from ${esc(personName(t.created_by))}</span>` : ''}</div></div>
      <span class="td-due ${t.due_date && daysUntil(t.due_date)<0 ? 'tx-clay':'cell-sub'}">${t.due_date ? esc(fmtDate(t.due_date)) : ''}</span>
    </div>`).join('')}</div>`;
  box.querySelectorAll('.td-row').forEach(r=>{
    r.querySelector('.as-check').onchange = async ()=>{
      const { error } = await supabaseClient.from('collab_tasks').update({ done:true, completed_at:new Date().toISOString() }).eq('id', r.dataset.id);
      if(error){ toast('Failed: '+error.message); return; }
      toast('Done ✓'); await loadAllData(); renderTodos();
    };
    r.querySelector('.as-open').onclick = e=>{
      e.preventDefault();
      if(r.dataset.kind==='project'){ PROJ.open = r.dataset.eid; location.hash = '#projects'; if(location.hash==='#projects') renderProjects(); }
      else { listingModalTab = 'collab'; openListingModal(listingById(r.dataset.eid)); setTimeout(()=>{ const b = document.querySelector('.modal-tab[data-tab="collab"]'); if(b) b.click(); }, 0); }
    };
  });
}
function contactOptionsSorted(sel){
  return state.contacts.slice().sort((a,b)=>a.name.localeCompare(b.name))
    .map(c=>`<option value="${esc(c.id)}" ${c.id===sel?'selected':''}>${esc(c.name)}${c.company?' — '+esc(c.company):''}</option>`).join('');
}
function crmReminders(){
  const mine = me();
  const out = [];
  state.contacts.filter(c=>(c.ownerEmail||'').toLowerCase()===mine && c.nextFollowUp && c.status!=='Dead' && daysUntil(c.nextFollowUp)<=3)
    .forEach(c=>out.push({ kind:'callback', id:c.id, label:`Follow up with ${c.name}`, sub:c.company||c.status, date:c.nextFollowUp }));
  state.listings.filter(l=>((l.ownerEmail||'').toLowerCase()===mine || (l.brokerEmails||[]).map(x=>x.toLowerCase()).includes(mine)) && l.expirationDate && daysUntil(l.expirationDate)<=30 && l.status==='Active')
    .forEach(l=>out.push({ kind:'listing', id:l.id, label:`Listing expires: ${l.address}`, sub:'Renew or talk to the owner', date:l.expirationDate }));
  return out.sort((a,b)=>a.date.localeCompare(b.date));
}
function todoRowHtml(t){
  const c = t.contactId ? contactById(t.contactId) : null;
  const d = t.dueDate ? daysUntil(t.dueDate) : null;
  const dueCls = t.done ? 'cell-sub' : d==null ? 'cell-sub' : d<0 ? 'tx-clay' : d===0 ? 'tx-amber' : 'cell-sub';
  return `<div class="td-row ${t.done?'done':''} pri-${(t.priority||'Normal').toLowerCase()}" data-id="${esc(t.id)}">
    <input type="checkbox" class="td-check" ${t.done?'checked':''} aria-label="Mark done">
    <div class="td-main">
      <div class="td-title">${t.priority==='High' && !t.done ? '<span class="pri-flag" title="High priority"></span>' : ''}${esc(t.title)}</div>
      ${(c || t.notes) ? `<div class="td-sub">${c ? `<span class="td-contact">${esc(c.name)}</span>` : ''}${t.notes ? `<span>${esc(t.notes)}</span>` : ''}</div>` : ''}
    </div>
    <span class="td-due ${dueCls}">${t.dueDate ? esc(d===0?'Today':d===1?'Tomorrow':fmtDate(t.dueDate)) : ''}</span>
    <button class="icon-btn td-edit" title="Edit"><svg viewBox="0 0 24 24"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg></button>
    <button class="icon-btn td-del" title="Delete"><svg viewBox="0 0 24 24"><path d="M6 7h12l-1 14H7L6 7zm3-3h6l1 2H8l1-2z"/></svg></button>
  </div>`;
}
function renderTodoList(open, done){
  const box = document.getElementById('td_list'); if(!box) return;
  if(PLANNER.todoTab==='done'){
    box.innerHTML = done.length ? `<div class="panel td-group">${done.slice(0,60).map(todoRowHtml).join('')}</div>
      <div style="margin-top:10px;"><button class="btn sm outline" id="td_clear">Clear completed</button></div>` : `<div class="empty">Nothing completed yet.</div>`;
  }else{
    const rank = { High:0, Normal:1, Low:2 };
    const html = TODO_GROUPS.map(([key,label])=>{
      const items = open.filter(t=>todoGroup(t)===key).sort((a,b)=>(a.dueDate||'').localeCompare(b.dueDate||'') || (rank[a.priority]??1)-(rank[b.priority]??1));
      if(!items.length) return '';
      return `<div class="td-group-label ${key==='overdue'?'tx-clay':''}">${label} <span>${items.length}</span></div><div class="panel td-group">${items.map(todoRowHtml).join('')}</div>`;
    }).join('');
    box.innerHTML = html || `<div class="empty td-empty">You're all caught up. Add something above.</div>`;
  }
  box.querySelectorAll('.td-row').forEach(row=>{
    const t = state.todos.find(x=>x.id===row.dataset.id);
    row.querySelector('.td-check').onchange = async e=>{
      const patch = { done: e.target.checked }; if(v15Ready) patch.completed_at = e.target.checked ? new Date().toISOString() : null;
      row.classList.toggle('done', e.target.checked);
      const { error } = await supabaseClient.from('todos').update(patch).eq('id', t.id);
      if(error){ toast('Failed: '+error.message); return; }
      if(e.target.checked) toast('Done ✓');
      await loadAllData(); setTimeout(renderTodos, 250);
    };
    row.querySelector('.td-del').onclick = async ()=>{
      const { error } = await supabaseClient.from('todos').delete().eq('id', t.id);
      if(error){ toast('Failed: '+error.message); return; }
      await loadAllData(); renderTodos();
    };
    row.querySelector('.td-edit').onclick = ()=>openTodoModal(t);
  });
  const clr = document.getElementById('td_clear');
  if(clr) clr.onclick = async ()=>{
    const ids = done.map(t=>t.id); if(!ids.length) return;
    const { error } = await supabaseClient.from('todos').delete().in('id', ids);
    if(error){ toast('Failed: '+error.message); return; }
    await loadAllData(); renderTodos();
  };
}
function openTodoModal(t){
  const root = document.getElementById('modalRoot');
  root.innerHTML = `<div class="modal-overlay"><div class="modal">
    <div class="modal-head"><h3>Edit to-do</h3><button class="modal-close">&times;</button></div>
    <div class="modal-body"><div class="form-grid">
      <label class="full">To-do<input type="text" id="te_title" value="${esc(t.title)}"></label>
      <label>Due date<input type="date" id="te_due" value="${esc(t.dueDate||'')}"></label>
      ${v15Ready ? `<label>Priority<select id="te_pri">${TODO_PRIORITIES.map(p=>`<option ${p===(t.priority||'Normal')?'selected':''}>${p}</option>`).join('')}</select></label>
      <label class="full">Contact<select id="te_contact"><option value="">None</option>${contactOptionsSorted(t.contactId)}</select></label>
      <label class="full">Notes<textarea id="te_notes" rows="3">${esc(t.notes||'')}</textarea></label>` : ''}
    </div></div>
    <div class="modal-foot"><button class="btn outline" id="te_cancel">Cancel</button><button class="btn gold" id="te_save">Save</button></div>
  </div></div>`;
  const close = ()=>root.innerHTML='';
  root.querySelector('.modal-close').onclick = close; root.querySelector('#te_cancel').onclick = close;
  root.querySelector('.modal-overlay').addEventListener('click', e=>{ if(e.target.classList.contains('modal-overlay')) close(); });
  root.querySelector('#te_save').onclick = async ()=>{
    const title = root.querySelector('#te_title').value.trim(); if(!title){ toast('Give it a title'); return; }
    const patch = { title, due_date: root.querySelector('#te_due').value || null };
    if(v15Ready){ patch.priority = root.querySelector('#te_pri').value; patch.contact_id = root.querySelector('#te_contact').value || null; patch.notes = root.querySelector('#te_notes').value.trim() || null; }
    const { error } = await supabaseClient.from('todos').update(patch).eq('id', t.id);
    if(error){ toast('Failed: '+error.message); return; }
    close(); await loadAllData(); if(location.hash==='#todos') renderTodos(); else navigate();
  };
}

/* =====================================================================
   CALENDAR
   ===================================================================== */
function calRange(){
  if(PLANNER.calView==='month'){
    const first = new Date(PLANNER.calAnchor.getFullYear(), PLANNER.calAnchor.getMonth(), 1);
    const start = startOfWeek(first);
    return { start, end: addDays(start, 42), first };
  }
  if(PLANNER.calView==='agenda'){ const s = new Date(); s.setHours(0,0,0,0); return { start: s, end: addDays(s, 30) }; }
  const start = startOfWeek(PLANNER.calAnchor);
  return { start, end: addDays(start, 7) };
}
function crmEvents(range){
  return state.meetings.filter(m=>m.meetingDate).map(m=>{
    const allDay = !m.meetingTime;
    const start = new Date(m.meetingDate + 'T' + (m.meetingTime || '00:00') + ':00');
    let end = m.endTime ? new Date(m.meetingDate + 'T' + m.endTime + ':00') : new Date(start.getTime() + 60*60000);
    if(end <= start) end = new Date(start.getTime() + 30*60000);
    const owner = (m.ownerEmail||'').toLowerCase();
    return { key:'m'+m.id, source:'crm', id:m.id, title:m.title, start, end, allDay, owner, editable: owner===me(),
      location:m.location, type:m.meetingType||'Meeting', contactId:m.contactId, notes:m.notes, outlookEventId:m.outlookEventId };
  }).filter(e=>e.start < range.end && e.end > range.start);
}
function outlookConnected(){ return typeof ASSIST!=='undefined' && ASSIST.msAccount && typeof graph==='function'; }
async function loadOutlookOverlay(range){
  if(!outlookConnected() || !PLANNER.showOutlook) return [];
  const key = ymd(range.start)+'_'+ymd(range.end);
  if(PLANNER.outlookCache[key]) return PLANNER.outlookCache[key];
  try{
    const r = await graph('GET', `/me/calendarView?startDateTime=${encodeURIComponent(range.start.toISOString())}&endDateTime=${encodeURIComponent(range.end.toISOString())}&$top=250&$select=id,subject,start,end,location,isAllDay,isCancelled,webLink,showAs`);
    const linked = new Set(state.meetings.map(m=>m.outlookEventId).filter(Boolean));
    const evs = (r.value||[]).filter(e=>!e.isCancelled && !linked.has(e.id)).map(e=>({
      key:'o'+e.id, source:'outlook', id:e.id, title:e.subject||'(no title)', start:new Date(e.start.dateTime), end:new Date(e.end.dateTime),
      allDay:!!e.isAllDay, owner:me(), editable:false, location:e.location && e.location.displayName, webLink:e.webLink, type:'Outlook' }));
    PLANNER.outlookCache[key] = evs; return evs;
  }catch(e){ console.warn(e); return []; }
}
async function loadTeamBusy(range){
  if(!outlookConnected() || !PLANNER.showTeamBusy || PLANNER.calView==='month') return [];
  const others = teamPeople().filter(p=>p!==me()).slice(0, 20);
  if(!others.length) return [];
  const key = ymd(range.start)+'_'+others.join(',');
  if(PLANNER.busyCache[key]) return PLANNER.busyCache[key];
  try{
    const r = await graph('POST', '/me/calendar/getSchedule', {
      schedules: others, availabilityViewInterval: 30,
      startTime:{ dateTime: ymd(range.start)+'T00:00:00', timeZone: TZ }, endTime:{ dateTime: ymd(range.end)+'T00:00:00', timeZone: TZ } });
    const out = [];
    (r.value||[]).forEach(s=>(s.scheduleItems||[]).forEach((it,i)=>{
      if(it.status==='free') return;
      out.push({ key:'b'+s.scheduleId+i+it.start.dateTime, source:'busy', title: it.status==='oof' ? 'Out of office' : it.status==='tentative' ? 'Tentative' : 'Busy',
        start:new Date(it.start.dateTime), end:new Date(it.end.dateTime), allDay:false, owner:(s.scheduleId||'').toLowerCase(), editable:false, type:'Busy' });
    }));
    PLANNER.busyCache[key] = out; return out;
  }catch(e){ console.warn(e); toast('Could not load teammates\' Outlook availability: '+e.message); return []; }
}
function visibleEvent(e){ return !PLANNER.calPeople || PLANNER.calPeople.has(e.owner); }

async function renderCalendar(){
  const view = document.getElementById('view');
  view.className = 'view';
  if(!meetingsSchemaReady){ view.innerHTML = `<div class="panel"><div class="panel-body"><div class="empty">Run <code>schema_v7.sql</code> to turn on the calendar.</div></div></div>`; return; }
  const range = calRange();
  const people = teamPeople();
  const title = PLANNER.calView==='month' ? range.first.toLocaleDateString('en-US',{ month:'long', year:'numeric' })
    : PLANNER.calView==='agenda' ? 'Next 30 days'
    : `${range.start.toLocaleDateString('en-US',{ month:'short', day:'numeric' })} – ${addDays(range.end,-1).toLocaleDateString('en-US',{ month:'short', day:'numeric', year:'numeric' })}`;
  view.innerHTML = `
    <div class="page-head">
      <div><h1>Calendar</h1><p>Everyone's schedule in one place. You can change only your own entries.</p></div>
      <button class="btn gold" id="cal_new">+ New event</button>
    </div>
    <div class="cal-toolbar">
      <div class="cal-nav">
        <button class="btn outline sm" id="cal_prev" aria-label="Previous">‹</button>
        <button class="btn outline sm" id="cal_today">Today</button>
        <button class="btn outline sm" id="cal_next" aria-label="Next">›</button>
        <h3 class="cal-title">${esc(title)}</h3>
      </div>
      <div class="seg" id="cal_views">${[['week','Week'],['month','Month'],['agenda','List']].map(([k,l])=>`<button data-v="${k}" class="${PLANNER.calView===k?'on':''}">${l}</button>`).join('')}</div>
    </div>
    <div class="cal-people">
      <button class="person-chip ${!PLANNER.calPeople?'on':''}" data-p="*">Everyone</button>
      ${people.map(p=>`<button class="person-chip ${PLANNER.calPeople && PLANNER.calPeople.has(p)?'on':''}" data-p="${esc(p)}" title="${esc(p)}"><i style="background:${personColor(p)}"></i>${esc(p===me() ? personName(p)+' (you)' : personName(p))}</button>`).join('')}
      <span class="cal-toggles">
        ${outlookConnected() ? `
          <label><input type="checkbox" id="cal_ol" ${PLANNER.showOutlook?'checked':''}> My Outlook</label>
          <label title="Teammates' busy times from Outlook. Details stay private."><input type="checkbox" id="cal_busy" ${PLANNER.showTeamBusy?'checked':''}> Team availability</label>`
          : `<a href="#assistant" class="cell-sub">Connect Outlook to see your Outlook events here</a>`}
      </span>
    </div>
    <div id="cal_body" class="cal-body"><div class="empty">Loading…</div></div>`;

  view.querySelector('#cal_new').onclick = ()=>openEventModal(null, { date: sameDay(range.start, startOfWeek(new Date())) || PLANNER.calView!=='week' ? ymd(new Date()) : ymd(range.start) });
  const step = PLANNER.calView==='month' ? 'month' : 'week';
  view.querySelector('#cal_prev').onclick = ()=>{ if(step==='month') PLANNER.calAnchor = new Date(PLANNER.calAnchor.getFullYear(), PLANNER.calAnchor.getMonth()-1, 1); else PLANNER.calAnchor = addDays(PLANNER.calAnchor,-7); renderCalendar(); };
  view.querySelector('#cal_next').onclick = ()=>{ if(step==='month') PLANNER.calAnchor = new Date(PLANNER.calAnchor.getFullYear(), PLANNER.calAnchor.getMonth()+1, 1); else PLANNER.calAnchor = addDays(PLANNER.calAnchor,7); renderCalendar(); };
  view.querySelector('#cal_today').onclick = ()=>{ PLANNER.calAnchor = new Date(); renderCalendar(); };
  view.querySelectorAll('#cal_views button').forEach(b=>b.onclick = ()=>{ PLANNER.calView = b.dataset.v; savePlannerPrefs(); renderCalendar(); });
  view.querySelectorAll('.person-chip').forEach(b=>b.onclick = ()=>{
    const p = b.dataset.p;
    if(p==='*') PLANNER.calPeople = null;
    else{
      const s = PLANNER.calPeople ? new Set(PLANNER.calPeople) : new Set();
      s.has(p) ? s.delete(p) : s.add(p);
      PLANNER.calPeople = s.size ? s : null;
    }
    renderCalendar();
  });
  const ol = view.querySelector('#cal_ol'); if(ol) ol.onchange = ()=>{ PLANNER.showOutlook = ol.checked; savePlannerPrefs(); renderCalendar(); };
  const bz = view.querySelector('#cal_busy'); if(bz) bz.onchange = ()=>{ PLANNER.showTeamBusy = bz.checked; savePlannerPrefs(); renderCalendar(); };

  const [ol1, busy] = await Promise.all([loadOutlookOverlay(range), loadTeamBusy(range)]);
  if(location.hash !== '#calendar') return;
  const events = [...crmEvents(range), ...ol1, ...busy].filter(visibleEvent);
  const body = document.getElementById('cal_body'); if(!body) return;
  if(PLANNER.calView==='month') drawMonth(body, range, events);
  else if(PLANNER.calView==='agenda') drawAgenda(body, events);
  else drawWeek(body, range, events);
}

function eventChipStyle(e){
  const c = personColor(e.owner);
  if(e.source==='busy') return `--ev:${c};`;
  return `--ev:${c};`;
}
function eventClass(e){ return `ev ev-${e.source}${e.editable?' mine':''}`; }

function drawWeek(body, range, events){
  const days = [...Array(7)].map((_,i)=>addDays(range.start,i));
  const today = new Date();
  const hours = [...Array(CAL_END_HOUR-CAL_START_HOUR)].map((_,i)=>CAL_START_HOUR+i);
  const timed = events.filter(e=>!e.allDay);
  const allDay = events.filter(e=>e.allDay);
  const nowTop = (today.getHours() + today.getMinutes()/60 - CAL_START_HOUR) * CAL_HOUR_PX;
  body.innerHTML = `
    <div class="wk">
      <div class="wk-head"><div></div>${days.map(d=>`<div class="wk-day-h ${sameDay(d,today)?'today':''}"><span>${d.toLocaleDateString('en-US',{weekday:'short'})}</span><b>${d.getDate()}</b></div>`).join('')}</div>
      <div class="wk-allday"><div class="wk-gut">all day</div>${days.map(d=>`<div class="wk-ad-cell" data-date="${ymd(d)}">${allDay.filter(e=>sameDay(e.start,d)).map(e=>`<button class="${eventClass(e)}" style="${eventChipStyle(e)}" data-key="${esc(e.key)}">${esc(e.title)}</button>`).join('')}</div>`).join('')}</div>
      <div class="wk-scroll"><div class="wk-grid" style="height:${hours.length*CAL_HOUR_PX}px">
        <div class="wk-gut">${hours.map(h=>`<div class="wk-hour" style="height:${CAL_HOUR_PX}px"><span>${h===12?'12 PM':h>12?(h-12)+' PM':h+' AM'}</span></div>`).join('')}</div>
        ${days.map(d=>{
          const dayEvents = layoutDay(timed.filter(e=>sameDay(e.start,d)));
          return `<div class="wk-col ${sameDay(d,today)?'today':''}" data-date="${ymd(d)}">
            ${hours.map(h=>`<div class="wk-slot" data-h="${h}" style="height:${CAL_HOUR_PX}px"></div>`).join('')}
            ${sameDay(d,today) && nowTop>0 && nowTop<hours.length*CAL_HOUR_PX ? `<div class="wk-now" style="top:${nowTop}px"></div>` : ''}
            ${dayEvents.map(({e,lane,lanes})=>{
              const startH = Math.max(e.start.getHours()+e.start.getMinutes()/60, CAL_START_HOUR);
              const endH = Math.min(e.end.getHours()+e.end.getMinutes()/60 + (sameDay(e.end,e.start)?0:24), CAL_END_HOUR);
              const top = (startH-CAL_START_HOUR)*CAL_HOUR_PX, h = Math.max((endH-startH)*CAL_HOUR_PX - 2, 20);
              return `<button class="${eventClass(e)} wk-ev" data-key="${esc(e.key)}" style="${eventChipStyle(e)}top:${top}px;height:${h}px;left:calc(${lane*100/lanes}% + 2px);width:calc(${100/lanes}% - 4px);" title="${esc(personName(e.owner))}: ${esc(e.title)}">
                <b>${esc(e.title)}</b><span>${timeLabel(e.start)}${e.source!=='busy' && e.owner!==me() ? ' · '+esc(personName(e.owner)) : ''}${e.location? ' · '+esc(e.location):''}</span></button>`;
            }).join('')}
          </div>`;
        }).join('')}
      </div></div>
    </div>`;
  const sc = body.querySelector('.wk-scroll');
  sc.scrollTop = Math.max(0, (Math.min(Math.max(today.getHours(), 8), 16) - CAL_START_HOUR - 1) * CAL_HOUR_PX);
  bindEvents(body, events);
  body.querySelectorAll('.wk-slot').forEach(s=>s.onclick = ()=>{
    const date = s.closest('.wk-col').dataset.date, h = Number(s.dataset.h);
    openEventModal(null, { date, start: `${pad2(h)}:00`, end: `${pad2(h+1)}:00` });
  });
  body.querySelectorAll('.wk-ad-cell').forEach(c=>c.addEventListener('click', e=>{ if(e.target===c) openEventModal(null, { date:c.dataset.date }); }));
}
function layoutDay(evs){
  evs = evs.slice().sort((a,b)=>a.start-b.start || b.end-a.end);
  const out = []; let cluster = [], clusterEnd = 0;
  const flush = ()=>{
    const laneEnds = [];
    cluster.forEach(o=>{ let l = laneEnds.findIndex(t=>t<=o.e.start.getTime()); if(l<0){ l = laneEnds.length; laneEnds.push(0); } laneEnds[l] = o.e.end.getTime(); o.lane = l; });
    cluster.forEach(o=>{ o.lanes = laneEnds.length; out.push(o); });
    cluster = []; clusterEnd = 0;
  };
  evs.forEach(e=>{ if(cluster.length && e.start.getTime() >= clusterEnd) flush(); cluster.push({ e }); clusterEnd = Math.max(clusterEnd, e.end.getTime()); });
  if(cluster.length) flush();
  return out;
}
function drawMonth(body, range, events){
  const today = new Date();
  const days = [...Array(42)].map((_,i)=>addDays(range.start,i));
  body.innerHTML = `<div class="mo">
    ${['Mon','Tue','Wed','Thu','Fri','Sat','Sun'].map(d=>`<div class="mo-h">${d}</div>`).join('')}
    ${days.map(d=>{
      const list = events.filter(e=>sameDay(e.start,d)).sort((a,b)=>(a.allDay?0:1)-(b.allDay?0:1) || a.start-b.start);
      return `<div class="mo-cell ${d.getMonth()!==range.first.getMonth()?'dim':''} ${sameDay(d,today)?'today':''}" data-date="${ymd(d)}">
        <div class="mo-num">${d.getDate()}</div>
        ${list.slice(0,3).map(e=>`<button class="${eventClass(e)} mo-ev" style="${eventChipStyle(e)}" data-key="${esc(e.key)}">${e.allDay?'':`<span>${timeLabel(e.start)}</span> `}${esc(e.title)}</button>`).join('')}
        ${list.length>3 ? `<button class="mo-more" data-date="${ymd(d)}">+${list.length-3} more</button>` : ''}
      </div>`;
    }).join('')}
  </div>`;
  bindEvents(body, events);
  body.querySelectorAll('.mo-more, .mo-num').forEach(b=>b.onclick = e=>{ e.stopPropagation(); const d = b.dataset.date || b.closest('.mo-cell').dataset.date; PLANNER.calAnchor = new Date(d+'T12:00:00'); PLANNER.calView='week'; savePlannerPrefs(); renderCalendar(); });
  body.querySelectorAll('.mo-cell').forEach(c=>c.addEventListener('click', e=>{ if(e.target===c) openEventModal(null, { date:c.dataset.date }); }));
}
function drawAgenda(body, events){
  const sorted = events.slice().sort((a,b)=>a.start-b.start);
  if(!sorted.length){ body.innerHTML = `<div class="empty">Nothing on the calendar in the next 30 days.</div>`; return; }
  const byDay = {};
  sorted.forEach(e=>{ const k = ymd(e.start); (byDay[k] = byDay[k] || []).push(e); });
  body.innerHTML = `<div class="ag">${Object.entries(byDay).map(([k,list])=>`
    <div class="ag-day"><div class="ag-date">${esc(dayLabel(new Date(k+'T12:00:00')))}</div>
      <div class="ag-list">${list.map(e=>`<button class="ag-item" data-key="${esc(e.key)}">
        <span class="ag-time">${e.allDay ? 'All day' : `${timeLabel(e.start)} – ${timeLabel(e.end)}`}</span>
        <i style="background:${personColor(e.owner)}"></i>
        <span class="ag-main"><b>${esc(e.title)}</b><span>${esc(personName(e.owner))}${e.location?' · '+esc(e.location):''}${e.source==='outlook'?' · Outlook':''}</span></span>
        ${e.editable ? '' : `<span class="cell-sub" title="Only ${esc(personName(e.owner))} can change this">🔒</span>`}
      </button>`).join('')}</div></div>`).join('')}</div>`;
  bindEvents(body, events);
}
function bindEvents(body, events){
  body.querySelectorAll('[data-key]').forEach(b=>b.onclick = ev=>{
    ev.stopPropagation();
    const e = events.find(x=>x.key===b.dataset.key); if(!e) return;
    if(e.source==='crm' && e.editable) openEventModal(state.meetings.find(m=>m.id===e.id));
    else openEventDetails(e);
  });
}
function openEventDetails(e){
  const root = document.getElementById('modalRoot');
  const c = e.contactId ? contactById(e.contactId) : null;
  const when = e.allDay ? dayLabel(e.start) + ' · all day' : `${dayLabel(e.start)} · ${timeLabel(e.start)} – ${timeLabel(e.end)}`;
  root.innerHTML = `<div class="modal-overlay"><div class="modal" style="width:440px;">
    <div class="modal-head"><h3>${esc(e.title)}</h3><button class="modal-close">&times;</button></div>
    <div class="modal-body">
      <div class="ev-detail">
        <div><span>When</span>${esc(when)}</div>
        <div><span>Whose</span><b style="color:${personColor(e.owner)}">●</b> ${esc(personName(e.owner))}${e.owner===me()?' (you)':''}</div>
        ${e.type && e.source==='crm' ? `<div><span>Type</span>${esc(e.type)}</div>` : ''}
        ${e.location ? `<div><span>Where</span>${esc(e.location)}</div>` : ''}
        ${c ? `<div><span>Contact</span>${esc(c.name)}${c.company?' — '+esc(c.company):''}</div>` : ''}
        ${e.notes ? `<div><span>Notes</span>${esc(e.notes)}</div>` : ''}
      </div>
      <p class="cell-sub" style="margin-bottom:0;">${e.source==='busy' ? 'From their Outlook. Only free/busy is shared — no details.'
        : e.source==='outlook' ? 'From your Outlook. Teammates can\'t see this until you add it to the team calendar.'
        : `🔒 Only ${esc(personName(e.owner))} can change this.`}</p>
    </div>
    <div class="modal-foot">
      ${e.source==='outlook' ? `<button class="btn outline" id="evd_share">Add to team calendar</button>${e.webLink?`<a class="btn outline" href="${esc(safeHref(e.webLink))}" target="_blank" rel="noopener">Open in Outlook</a>`:''}` : ''}
      <button class="btn gold" id="evd_close">Close</button>
    </div></div></div>`;
  const close = ()=>root.innerHTML='';
  root.querySelector('.modal-close').onclick = close; root.querySelector('#evd_close').onclick = close;
  root.querySelector('.modal-overlay').addEventListener('click', ev=>{ if(ev.target.classList.contains('modal-overlay')) close(); });
  const sh = root.querySelector('#evd_share');
  if(sh) sh.onclick = async ()=>{
    const row = meetingToRow({ title:e.title, meetingDate:ymd(e.start), meetingTime:e.allDay?null:hm(e.start), endTime:e.allDay?null:hm(e.end), location:e.location||'', ownerEmail:me(), outlookEventId:e.id, meetingType:'Meeting' });
    const { error } = await supabaseClient.from('meetings').insert(row);
    if(error){ toast('Could not add: '+error.message); return; }
    PLANNER.outlookCache = {}; close(); toast('Added — your team can see it now'); await loadAllData(); renderCalendar();
  };
}
function openEventModal(m, prefill){
  const isEdit = !!m;
  if(isEdit && (m.ownerEmail||'').toLowerCase() !== me()){ toast('Only the owner can change this'); return; }
  prefill = prefill || {};
  const f = isEdit ? { title:m.title, date:m.meetingDate, start:m.meetingTime||'', end:m.endTime||'', location:m.location||'', type:m.meetingType||'Meeting', contactId:m.contactId||'', notes:m.notes||'' }
    : { title:'', date:prefill.date||ymd(new Date()), start:prefill.start||'', end:prefill.end||'', location:'', type:'Meeting', contactId:'', notes:'' };
  const canOutlook = outlookConnected();
  const root = document.getElementById('modalRoot');
  root.innerHTML = `<div class="modal-overlay"><div class="modal">
    <div class="modal-head"><h3>${isEdit?'Edit event':'New event'}</h3><button class="modal-close">&times;</button></div>
    <div class="modal-body"><div class="form-grid">
      <label class="full">Title<input type="text" id="ev_title" value="${esc(f.title)}" placeholder="Tour with Pat Lindgren"></label>
      <label>Date<input type="date" id="ev_date" value="${esc(f.date)}"></label>
      ${v15Ready ? `<label>Type<select id="ev_type">${MEETING_TYPES.map(t=>`<option ${t===f.type?'selected':''}>${t}</option>`).join('')}</select></label>` : '<span></span>'}
      <label>Starts<input type="time" id="ev_start" value="${esc(f.start)}"></label>
      <label>Ends<input type="time" id="ev_end" value="${esc(f.end)}" ${v15Ready?'':'disabled'}></label>
      ${v15Ready ? `<label class="full">Where<input type="text" id="ev_loc" value="${esc(f.location)}" placeholder="Address, office or Teams"></label>
      <label class="full">Contact<select id="ev_contact"><option value="">None</option>${contactOptionsSorted(f.contactId)}</select></label>` : ''}
      <label class="full">Notes<textarea id="ev_notes" rows="3">${esc(f.notes)}</textarea></label>
      <p class="cell-sub full" style="margin:0;">Leave the start time empty for an all-day entry. Your team will see this; only you can change it.</p>
      ${canOutlook ? `<label class="full check-row"><input type="checkbox" id="ev_ol" ${isEdit ? (m.outlookEventId?'checked disabled':'') : 'checked'}> ${isEdit && m.outlookEventId ? 'Linked to your Outlook calendar — changes update it too' : 'Also put it on my Outlook calendar'}</label>` : ''}
    </div></div>
    <div class="modal-foot">
      ${isEdit ? '<button class="btn danger" id="ev_del" style="margin-right:auto;">Delete</button>' : ''}
      <button class="btn outline" id="ev_cancel">Cancel</button><button class="btn gold" id="ev_save">${isEdit?'Save':'Add event'}</button>
    </div></div></div>`;
  const close = ()=>root.innerHTML='';
  root.querySelector('.modal-close').onclick = close; root.querySelector('#ev_cancel').onclick = close;
  root.querySelector('.modal-overlay').addEventListener('click', e=>{ if(e.target.classList.contains('modal-overlay')) close(); });
  const startEl = root.querySelector('#ev_start'), endEl = root.querySelector('#ev_end');
  startEl.addEventListener('change', ()=>{
    if(!startEl.value || (endEl.value && endEl.value > startEl.value)) return;
    const [h, mi] = startEl.value.split(':').map(Number); const d = new Date(2000,0,1,h,mi+60); endEl.value = hm(d);
  });
  root.querySelector('#ev_save').onclick = async ()=>{
    const v = id => { const el = root.querySelector(id); return el ? el.value.trim() : ''; };
    const data = { title:v('#ev_title'), meetingDate:v('#ev_date'), meetingTime:v('#ev_start')||null, endTime:v('#ev_start') ? (v('#ev_end')||null) : null,
      location:v('#ev_loc'), meetingType:v('#ev_type')||'Meeting', contactId:v('#ev_contact')||null, notes:v('#ev_notes'), ownerEmail:me(),
      outlookEventId: isEdit ? m.outlookEventId : null };
    if(!data.title || !data.meetingDate){ toast('Add a title and a date'); return; }
    if(data.endTime && data.meetingTime && data.endTime <= data.meetingTime){ toast('The end time is before the start time'); return; }
    const btn = root.querySelector('#ev_save'); btn.disabled = true;
    const olBox = root.querySelector('#ev_ol');
    try{
      if(canOutlook && ((olBox && olBox.checked && !data.outlookEventId) || data.outlookEventId)) data.outlookEventId = await syncOutlookEvent(data);
    }catch(e){ toast('Saved to the CRM, but Outlook said: '+e.message); }
    const res = isEdit ? await supabaseClient.from('meetings').update(meetingToRow(data)).eq('id', m.id)
                       : await supabaseClient.from('meetings').insert(meetingToRow(data));
    if(res.error){ toast('Could not save: '+res.error.message); btn.disabled = false; return; }
    if(data.contactId && typeof logActivity==='function' && !isEdit) await logActivity('meeting', `${esc(data.meetingType)} scheduled: ${esc(data.title)} (${esc(fmtDate(data.meetingDate))})`, data.contactId, null);
    PLANNER.outlookCache = {};
    close(); toast(isEdit?'Saved':'Added to the calendar'); await loadAllData();
    if(location.hash==='#calendar') renderCalendar(); else navigate();
  };
  const del = root.querySelector('#ev_del');
  if(del) del.onclick = async ()=>{
    if(!confirm('Delete this event from the team calendar?')) return;
    const { error } = await supabaseClient.from('meetings').delete().eq('id', m.id);
    if(error){ toast('Could not delete: '+error.message); return; }
    if(m.outlookEventId) toast('Removed from the team calendar. It\'s still in your Outlook — delete it there if needed.');
    close(); await loadAllData(); PLANNER.outlookCache = {}; if(location.hash==='#calendar') renderCalendar(); else navigate();
  };
}
async function syncOutlookEvent(d){
  const allDay = !d.meetingTime;
  const startDT = allDay ? d.meetingDate+'T00:00:00' : `${d.meetingDate}T${d.meetingTime}:00`;
  let endDT;
  if(allDay){ endDT = ymd(addDays(new Date(d.meetingDate+'T12:00:00'),1))+'T00:00:00'; }
  else if(d.endTime){ endDT = `${d.meetingDate}T${d.endTime}:00`; }
  else { endDT = localIso(new Date(new Date(startDT).getTime()+3600000))+':00'; }
  const body = { subject:d.title, isAllDay:allDay, start:{ dateTime:startDT, timeZone:TZ }, end:{ dateTime:endDT, timeZone:TZ },
    location: d.location ? { displayName:d.location } : undefined, body:{ contentType:'Text', content:d.notes||'' } };
  if(d.outlookEventId){ await graph('PATCH', `/me/events/${encodeURIComponent(d.outlookEventId)}`, body); return d.outlookEventId; }
  const ev = await graph('POST', '/me/events', body);
  return ev.id || null;
}

/* =====================================================================
   PROFILE (Settings)
   ===================================================================== */
function myProfile(){ return (state.profiles||[]).find(p=>p.user_id===currentUserId()) || null; }
async function renderProfileSettings(panel){
  if(!panel) return;
  const body = panel.querySelector('.panel-body');
  if(!v15Ready){ body.innerHTML = `<p>Your name, title, phone and email signature live here after the database update (<b>schema_v15.sql</b>).</p>`; return; }
  const p = myProfile() || {};
  const color = p.color || personColor(me());
  body.innerHTML = `
    <p class="cell-sub" style="margin-top:0;">Shown to your team and used by the Assistant when it writes emails for you.</p>
    <div class="form-grid">
      <label>Name<input type="text" id="pf_name" value="${esc(p.display_name||'')}" placeholder="Josiah Barwick"></label>
      <label>Title<input type="text" id="pf_title" value="${esc(p.title||'')}" placeholder="Associate Advisor"></label>
      <label class="full">Phone<input type="tel" id="pf_phone" value="${esc(p.phone||'')}" placeholder="262-555-0100"></label>
      <label class="full">Email signature<textarea id="pf_sig" rows="4" placeholder="Name&#10;Title, NAI Pfefferle&#10;Phone">${esc(p.signature||'')}</textarea></label>
      <div class="full"><span class="bf-label">Calendar color</span>
        <div class="swatches">${CAL_COLORS.map(c=>`<button type="button" class="swatch ${c===color?'on':''}" data-c="${c}" style="background:${c}" aria-label="Color ${c}"></button>`).join('')}</div></div>
    </div>
    <div class="settings-actions"><button class="btn gold" id="pf_save">Save profile</button></div>`;
  let chosen = color;
  body.querySelectorAll('.swatch').forEach(s=>s.onclick = ()=>{ chosen = s.dataset.c; body.querySelectorAll('.swatch').forEach(x=>x.classList.toggle('on', x===s)); });
  body.querySelector('#pf_save').onclick = async ()=>{
    const row = { user_id: currentUserId(), email: me(), display_name: body.querySelector('#pf_name').value.trim()||null,
      title: body.querySelector('#pf_title').value.trim()||null, phone: body.querySelector('#pf_phone').value.trim()||null,
      signature: body.querySelector('#pf_sig').value.trim()||null, color: chosen, updated_at: new Date().toISOString() };
    const { error } = await supabaseClient.from('user_profiles').upsert(row);
    if(error){ toast('Could not save: '+error.message); return; }
    toast('Profile saved'); await loadAllData();
  };
}

/* =====================================================================
   PHONE WIDGET (Settings) — a private link that shows your to-dos on your phone
   ===================================================================== */
async function renderWidgetSettings(panel, freshCode){
  if(!panel) return;
  const body = panel.querySelector('.panel-body');
  const { data, error } = await supabaseClient.from('widget_links').select('created_at,last_used_at').eq('user_id', currentUserId()).maybeSingle();
  if(error){ body.innerHTML = `<p>Your phone widget link lives here after the database update (<b>schema_v21.sql</b>).</p>`; return; }
  const when = d => new Date(d).toLocaleString('en-US',{ month:'short', day:'numeric', hour:'numeric', minute:'2-digit' });
  const url = freshCode ? `${SUPABASE_URL}/functions/v1/todo-widget/${freshCode}` : '';
  body.innerHTML = `
    <p>See your to-dos on your phone and tick them off there. The link works like a password: it opens your to-do list and nothing else, so don't share it.</p>
    ${url ? `<div class="form-grid"><label class="full">Your private link (shown once)<input type="text" id="wl_url" readonly value="${esc(url)}"></label></div>
      <p class="cell-sub" style="margin-top:10px;">In Claude, open Connectors, add a custom connector named <b>CRM To-dos</b>, and paste this link as its address.</p>`
    : data ? `<p class="cell-sub">Link made ${esc(when(data.created_at))}. ${data.last_used_at ? `Last used ${esc(when(data.last_used_at))}.` : 'Not used yet.'}</p>` : ''}
    <div class="settings-actions">
      ${url ? `<button class="btn gold" id="wl_copy">Copy link</button>` : `<button class="btn ${data?'outline':'gold'}" id="wl_make">${data?'Make a new link':'Create my link'}</button>`}
      ${data ? `<button class="btn danger" id="wl_off">Turn off</button>` : ''}
    </div>`;
  const make = body.querySelector('#wl_make'), copy = body.querySelector('#wl_copy'), off = body.querySelector('#wl_off');
  if(make) make.onclick = async ()=>{
    if(data && !confirm('Make a new link? The old one stops working, so you will need to update Claude with the new link.')) return;
    make.disabled = true;
    const { data: code, error: e } = await supabaseClient.rpc('create_widget_link');
    if(e){ make.disabled = false; toast('Could not make a link: '+e.message); return; }
    renderWidgetSettings(panel, code);
  };
  if(copy) copy.onclick = async ()=>{
    try{ await navigator.clipboard.writeText(url); toast('Link copied'); }
    catch(e){ body.querySelector('#wl_url').select(); toast('Press Ctrl+C or Cmd+C to copy'); }
  };
  if(off) off.onclick = async ()=>{
    if(!confirm('Turn off your phone widget link?')) return;
    const { error: e } = await supabaseClient.from('widget_links').delete().eq('user_id', currentUserId());
    if(e){ toast('Failed: '+e.message); return; }
    toast('Link turned off'); renderWidgetSettings(panel);
  };
}

if(typeof routes !== 'undefined'){ routes.todos = renderTodos; routes.calendar = renderCalendar; }
