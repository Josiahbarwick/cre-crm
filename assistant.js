/* =====================================================================
   Assistant — agents that write email, run email blasts, manage the
   Outlook calendar, clean up the inbox and plan the day.

   How it fits together
   - Microsoft 365: each person signs in with their own Microsoft account
     (MSAL, delegated permissions). Mail and calendar calls go straight
     from the browser to Microsoft Graph with that person's token.
   - The AI runs through the Supabase Edge Function "assistant" so the
     Anthropic key never ships in this public website.
   - Anything that leaves the building or can't be undone (sending,
     scheduling, moving mail) stops on an approval card. Reading,
     searching, drafting and to-dos run without asking. Nothing is ever
     permanently deleted.
   ===================================================================== */

const ASSIST = {
  settings: {},            // crm_settings rows: ms_client_id, ms_tenant_id
  settingsLoaded: false,
  msal: null,
  msAccount: null,
  ai: { checked:false, ok:false, configured:false, error:'' },
  agentKey: 'organizer',
  messages: [],            // Anthropic-format conversation
  busy: false,
  pendingApprovals: new Map(),
};
const GRAPH = 'https://graph.microsoft.com/v1.0';
const GRAPH_SCOPES = ['User.Read', 'Mail.ReadWrite', 'Mail.Send', 'Calendars.ReadWrite'];
const BLAST_LIMIT = 50;
const MAX_STEPS = 16;
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Chicago';

/* ---------------- settings & connections ---------------- */
async function assistLoadSettings(force){
  if(ASSIST.settingsLoaded && !force) return ASSIST.settings;
  const { data, error } = await supabaseClient.from('crm_settings').select('key,value');
  ASSIST.settingsReady = !error;
  ASSIST.settings = {};
  (data||[]).forEach(r=>{ ASSIST.settings[r.key] = r.value; });
  ASSIST.settingsLoaded = true;
  return ASSIST.settings;
}
async function assistSaveSetting(key, value){
  const { error } = await supabaseClient.from('crm_settings').upsert({ key, value, updated_by: currentUserEmail(), updated_at: new Date().toISOString() });
  if(error) throw new Error(error.message);
  ASSIST.settings[key] = value;
}

function msConfigured(){ return Boolean(ASSIST.settings.ms_client_id); }
async function msInit(){
  if(ASSIST.msal || !msConfigured()) return ASSIST.msal;
  if(typeof msal === 'undefined') throw new Error('The Microsoft sign-in library did not load. Check your connection and reload.');
  ASSIST.msal = new msal.PublicClientApplication({
    auth: {
      clientId: ASSIST.settings.ms_client_id,
      authority: 'https://login.microsoftonline.com/' + (ASSIST.settings.ms_tenant_id || 'organizations'),
      redirectUri: new URL('redirect.html', location.href).href,
    },
    cache: { cacheLocation: 'localStorage' },
  });
  await ASSIST.msal.initialize();
  try{ await ASSIST.msal.handleRedirectPromise(); }catch(e){ console.warn(e); }
  const me = (currentUserEmail()||'').toLowerCase();
  const accts = ASSIST.msal.getAllAccounts();
  ASSIST.msAccount = accts.find(a=>(a.username||'').toLowerCase()===me) || accts[0] || null;
  return ASSIST.msal;
}
async function msConnect(){
  await msInit();
  if(!ASSIST.msal) throw new Error('An admin needs to add the Microsoft app ID in Settings first.');
  const res = await ASSIST.msal.loginPopup({ scopes: GRAPH_SCOPES, loginHint: currentUserEmail(), prompt: 'select_account' });
  ASSIST.msAccount = res.account;
  return res.account;
}
async function msDisconnect(){
  if(!ASSIST.msal || !ASSIST.msAccount) return;
  try{ await ASSIST.msal.clearCache({ account: ASSIST.msAccount }); }catch(e){}
  ASSIST.msAccount = null;
}
async function msToken(){
  await msInit();
  if(!ASSIST.msal || !ASSIST.msAccount) throw new Error('Outlook isn\'t connected. Click "Connect Outlook" first.');
  try{
    return (await ASSIST.msal.acquireTokenSilent({ scopes: GRAPH_SCOPES, account: ASSIST.msAccount })).accessToken;
  }catch(e){
    return (await ASSIST.msal.acquireTokenPopup({ scopes: GRAPH_SCOPES, account: ASSIST.msAccount })).accessToken;
  }
}
async function graph(method, path, body, extraHeaders){
  const token = await msToken();
  const res = await fetch(path.startsWith('http') ? path : GRAPH + path, {
    method,
    headers: Object.assign({ Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Prefer: `outlook.timezone="${TZ}"` }, extraHeaders||{}),
    body: body ? JSON.stringify(body) : undefined,
  });
  if(res.status === 204 || res.status === 202) return {};
  const data = await res.json().catch(()=>({}));
  if(!res.ok) throw new Error((data.error && data.error.message) || ('Microsoft Graph error ' + res.status));
  return data;
}

async function aiCall(payload){
  const { data } = await supabaseClient.auth.getSession();
  const token = data.session && data.session.access_token;
  const res = await fetch(`${SUPABASE_URL}/functions/v1/assistant`, {
    method: payload ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + token, apikey: SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const out = await res.json().catch(()=>({ error: 'The Assistant service did not answer (is the "assistant" function deployed?).' }));
  if(!res.ok) throw new Error(out.error || ('Assistant service error ' + res.status));
  return out;
}
async function aiHealth(){
  try{
    const h = await aiCall(null);
    ASSIST.ai = { checked:true, ok:true, configured:!!h.configured, model:h.model, error: h.configured ? '' : 'The AI key hasn\'t been added yet.' };
  }catch(e){
    ASSIST.ai = { checked:true, ok:false, configured:false, error: e.message };
  }
  return ASSIST.ai;
}

/* ---------------- helpers ---------------- */
function aEsc(s){ return esc(s); }
function textToHtml(t){ return aEsc(t||'').replace(/\n/g,'<br>'); }
function htmlToText(h){
  const d = document.createElement('div');
  d.innerHTML = (h||'').replace(/<(br|\/p|\/div|\/li)\s*\/?>/gi, '\n');
  return (d.textContent||'').replace(/\n{3,}/g,'\n\n').trim();
}
function addr(list){ return (list||[]).filter(Boolean).map(a=>({ emailAddress: typeof a === 'string' ? { address:a } : { address:a.email||a.address, name:a.name } })); }
function addrText(list){ return (list||[]).map(r=>r.emailAddress ? (r.emailAddress.name ? `${r.emailAddress.name} <${r.emailAddress.address}>` : r.emailAddress.address) : r).join(', '); }
function contactByEmail(email){ email=(email||'').toLowerCase(); return state.contacts.find(c=>(c.email||'').toLowerCase()===email); }
async function assistLog(action, summary, detail){
  try{ await supabaseClient.from('assistant_log').insert({ agent: ASSIST.agentKey, action, summary, detail: detail||null }); }catch(e){}
}
function firstName(n){ return (n||'').trim().split(/\s+/)[0] || 'there'; }
function oneLine(s, n){ s=(s||'').replace(/\s+/g,' ').trim(); return s.length>n ? s.slice(0,n-1)+'…' : s; }
function blastFooter(){
  const where = (ASSIST.settings.office_address || '').trim();
  return `\n\n--\nIf you'd rather not get these updates, just reply "unsubscribe" and I'll take you off the list.` + (where ? `\n${where}` : '');
}

/* ---------------- tools ---------------- */
// approval: true = stops on a card until a person approves.
const TOOLS = {
  /* ---- CRM (read) ---- */
  crm_search_contacts: {
    description: 'Search CRM contacts by name, company, email, address, property type or notes. Returns up to 25 matches with id, name, company, email, phone, status, owner, next follow-up.',
    input_schema: { type:'object', properties:{ query:{type:'string'} }, required:['query'] },
    run: async ({query})=>{
      const q = (query||'').toLowerCase();
      const hits = state.contacts.filter(c=>[c.name,c.company,c.email,c.address,c.propertyType,c.notes].some(v=>(v||'').toLowerCase().includes(q))).slice(0,25);
      return hits.map(c=>({ id:c.id, name:c.name, company:c.company, email:c.email, phone:c.phone, status:c.status, propertyType:c.propertyType, owner:c.ownerEmail, nextFollowUp:c.nextFollowUp, lastContacted:c.lastContactedAt }));
    },
  },
  crm_filter_contacts: {
    description: 'List CRM contacts by filters, e.g. to pick recipients for an email blast. All filters optional. Returns up to 200 with id, name, company, email, status, propertyType, owner.',
    input_schema: { type:'object', properties:{
      status:{type:'string', description:'Cold, Warm, Hot, Client or Dead'},
      property_type:{type:'string'}, owner_email:{type:'string'},
      has_email:{type:'boolean'}, mine_only:{type:'boolean', description:'only contacts owned by the signed-in user'} } },
    run: async (f)=>{
      let list = state.contacts.slice();
      if(f.status) list = list.filter(c=>(c.status||'').toLowerCase()===f.status.toLowerCase());
      if(f.property_type) list = list.filter(c=>(c.propertyType||'').toLowerCase().includes(f.property_type.toLowerCase()));
      if(f.owner_email) list = list.filter(c=>(c.ownerEmail||'').toLowerCase()===f.owner_email.toLowerCase());
      if(f.mine_only) list = list.filter(c=>(c.ownerEmail||'').toLowerCase()===currentUserEmail().toLowerCase());
      if(f.has_email) list = list.filter(c=>c.email);
      return { count:list.length, contacts:list.slice(0,200).map(c=>({ id:c.id, name:c.name, company:c.company, email:c.email, status:c.status, propertyType:c.propertyType, owner:c.ownerEmail })) };
    },
  },
  crm_get_contact: {
    description: 'Full CRM record for one contact: details, notes, recent calls and activity, related deals and listings.',
    input_schema: { type:'object', properties:{ id:{type:'string'} }, required:['id'] },
    run: async ({id})=>{
      const c = contactById(id); if(!c) return { error:'No contact with that id.' };
      return { contact:c,
        calls: state.calls.filter(x=>x.contactId===id).slice(0,10),
        activity: state.activities.filter(x=>x.contactId===id).slice(0,15).map(a=>({ when:a.timestamp, type:a.type, what:a.description })),
        deals: state.deals.filter(d=>d.contactId===id).map(d=>({ id:d.id, title:d.title, stage:d.stage, value:d.value, closeDate:d.closeDate })),
        listings: state.listings.filter(l=>l.ownerContactId===id||l.clientContactId===id).map(l=>({ id:l.id, address:l.address, type:l.listingType, status:l.status, price:l.price })) };
    },
  },
  crm_list_deals: {
    description: 'List deals in the pipeline, optionally by stage. Stages: ' + (typeof STAGES!=='undefined' ? STAGES.join(', ') : '') + '.',
    input_schema: { type:'object', properties:{ stage:{type:'string'}, mine_only:{type:'boolean'} } },
    run: async ({stage, mine_only})=>{
      let d = state.deals.slice();
      if(stage) d = d.filter(x=>(x.stage||'').toLowerCase()===stage.toLowerCase());
      if(mine_only) d = d.filter(x=>(x.ownerEmail||'').toLowerCase()===currentUserEmail().toLowerCase());
      return d.slice(0,80).map(x=>({ id:x.id, title:x.title, stage:x.stage, value:x.value, commissionPct:x.commissionPct, closeDate:x.closeDate, contact:(contactById(x.contactId)||{}).name, owner:x.ownerEmail, lastUpdated:x.updatedAt }));
    },
  },
  crm_list_listings: {
    description: 'List the team\'s listings (address, lease/sale, property type, status, price, SF, expiration).',
    input_schema: { type:'object', properties:{ status:{type:'string'} } },
    run: async ({status})=>{
      let l = state.listings.slice();
      if(status) l = l.filter(x=>(x.status||'').toLowerCase()===status.toLowerCase());
      return l.slice(0,80).map(x=>({ id:x.id, address:x.address, type:x.listingType, propertyType:x.propertyType, status:x.status, price:x.price, squareFeet:x.squareFeet, pricePerSf:x.pricePerSf, expires:x.expirationDate, listingLink:x.listingUrl||null, brochureLink:x.brochureUrl||null, notes:oneLine(x.notes,200) }));
    },
  },
  crm_followups: {
    description: 'What needs attention: the signed-in user\'s open to-dos, contacts with follow-ups due or overdue, and upcoming CRM meetings.',
    input_schema: { type:'object', properties:{} },
    run: async ()=>{
      const me = currentUserEmail().toLowerCase(); const today = new Date().toISOString().slice(0,10);
      return {
        todos: state.todos.filter(t=>!t.done && t.userId===currentUserId()).map(t=>({ id:t.id, title:t.title, due:t.dueDate })),
        followUpsDue: state.contacts.filter(c=>c.nextFollowUp && c.nextFollowUp<=today && (!c.ownerEmail || c.ownerEmail.toLowerCase()===me)).slice(0,40).map(c=>({ id:c.id, name:c.name, company:c.company, due:c.nextFollowUp, status:c.status })),
        meetings: state.meetings.filter(m=>m.meetingDate>=today).slice(0,15),
      };
    },
  },
  /* ---- CRM (write, low-risk) ---- */
  todo_list: {
    description: 'The signed-in user\'s own open to-dos (id, title, due date, priority, linked contact). Only their own — to-do lists are private.',
    input_schema: { type:'object', properties:{ include_done:{type:'boolean'} } },
    run: async ({include_done})=>state.todos.filter(t=>t.userId===currentUserId() && (include_done || !t.done))
      .map(t=>({ id:t.id, title:t.title, due:t.dueDate||null, priority:t.priority||'Normal', done:t.done, contact:(contactById(t.contactId)||{}).name||null })),
  },
  todo_add: {
    description: 'Add a to-do to the signed-in user\'s private list. Use contact_id when it\'s about a CRM contact.',
    input_schema: { type:'object', properties:{ title:{type:'string'}, due_date:{type:'string', description:'YYYY-MM-DD'}, priority:{type:'string', enum:['High','Normal','Low']}, contact_id:{type:'string'} }, required:['title'] },
    run: async (a)=>{
      const row = { user_id: currentUserId(), title: a.title, due_date: a.due_date||null };
      if(typeof v15Ready!=='undefined' && v15Ready){ row.priority = a.priority||'Normal'; row.contact_id = a.contact_id||null; }
      const { error } = await supabaseClient.from('todos').insert(row);
      if(error) return { error: error.message };
      return { ok:true };
    },
  },
  todo_complete: {
    description: 'Mark the user\'s to-dos done (easy to undo from the To-Do page).',
    input_schema: { type:'object', properties:{ ids:{type:'array', items:{type:'string'}} }, required:['ids'] },
    run: async ({ids})=>{
      const patch = { done:true }; if(typeof v15Ready!=='undefined' && v15Ready) patch.completed_at = new Date().toISOString();
      const { error } = await supabaseClient.from('todos').update(patch).in('id', ids||[]);
      return error ? { error:error.message } : { ok:true, completed:(ids||[]).length };
    },
  },
  team_calendar_list: {
    description: 'Entries on the CRM team calendar between two dates (everyone\'s, or one person\'s). Each has whose it is. Teammates\' entries are read-only.',
    input_schema: { type:'object', properties:{ start:{type:'string', description:'YYYY-MM-DD'}, end:{type:'string', description:'YYYY-MM-DD'}, person_email:{type:'string'} }, required:['start','end'] },
    run: async ({start, end, person_email})=>state.meetings
      .filter(m=>m.meetingDate>=start && m.meetingDate<=end && (!person_email || (m.ownerEmail||'').toLowerCase()===person_email.toLowerCase()))
      .sort((a,b)=>(a.meetingDate+(a.meetingTime||'')).localeCompare(b.meetingDate+(b.meetingTime||'')))
      .map(m=>({ id:m.id, title:m.title, date:m.meetingDate, start:m.meetingTime||'all day', end:m.endTime||null, type:m.meetingType, location:m.location||null, owner:m.ownerEmail, mine:(m.ownerEmail||'').toLowerCase()===currentUserEmail().toLowerCase(), contact:(contactById(m.contactId)||{}).name||null })),
  },
  team_calendar_add: {
    description: 'Put an entry on the signed-in user\'s CRM calendar (the team can see it; only they can change it). Doesn\'t invite anyone — use cal_create_event for Outlook invites.',
    input_schema: { type:'object', properties:{ title:{type:'string'}, date:{type:'string', description:'YYYY-MM-DD'}, start:{type:'string', description:'HH:MM, omit for all day'}, end:{type:'string', description:'HH:MM'}, type:{type:'string', enum:['Meeting','Call','Tour','Showing','Closing','Prospecting','Personal','Out of office']}, location:{type:'string'}, contact_id:{type:'string'}, notes:{type:'string'} }, required:['title','date'] },
    run: async (a)=>{
      const { error } = await supabaseClient.from('meetings').insert(meetingToRow({ title:a.title, meetingDate:a.date, meetingTime:a.start||null, endTime:a.end||null, meetingType:a.type||'Meeting', location:a.location||'', contactId:a.contact_id||null, notes:a.notes||'', ownerEmail:currentUserEmail() }));
      return error ? { error:error.message } : { ok:true };
    },
  },
  cal_team_availability: {
    description: 'Teammates\' Outlook free/busy times (no details) between two times, to find a time that works for several brokers. Pass their emails; the signed-in user is included automatically.',
    input_schema: { type:'object', properties:{ emails:{type:'array', items:{type:'string'}}, start:{type:'string', description:'YYYY-MM-DDTHH:MM local'}, end:{type:'string'} }, required:['emails','start','end'] },
    run: async ({emails, start, end})=>{
      const list = [...new Set([currentUserEmail(), ...(emails||[])].map(e=>e.toLowerCase()))].slice(0,20);
      const r = await graph('POST', '/me/calendar/getSchedule', { schedules:list, availabilityViewInterval:30,
        startTime:{ dateTime:start.length===16?start+':00':start, timeZone:TZ }, endTime:{ dateTime:end.length===16?end+':00':end, timeZone:TZ } });
      return (r.value||[]).map(x=>({ person:x.scheduleId, busy:(x.scheduleItems||[]).filter(i=>i.status!=='free').map(i=>({ from:i.start.dateTime.slice(0,16), to:i.end.dateTime.slice(0,16), status:i.status })), error:x.error && x.error.message }));
    },
  },
  crm_log_note: {
    description: 'Add a line to a contact\'s CRM activity history (e.g. "Emailed about 643 Meadow Ln").',
    input_schema: { type:'object', properties:{ contact_id:{type:'string'}, note:{type:'string'} }, required:['contact_id','note'] },
    run: async ({contact_id, note})=>{ await logActivity('note', note, contact_id, null); return { ok:true }; },
  },

  /* ---- Outlook mail ---- */
  mail_search: {
    description: 'Search or list the user\'s Outlook mail. Returns id, from, to, subject, received time, preview, read status, folder. Use folder "inbox" (default), "sentitems", "drafts", "archive", or a folder id.',
    input_schema: { type:'object', properties:{
      query:{type:'string', description:'free-text search (sender, subject, words)'},
      folder:{type:'string'}, unread_only:{type:'boolean'},
      received_after:{type:'string', description:'ISO date'}, top:{type:'integer', description:'max results, default 25, max 50'} } },
    run: async (a)=>{
      const top = Math.min(a.top||25, 50);
      const folder = a.folder || 'inbox';
      const sel = '$select=id,subject,from,toRecipients,receivedDateTime,bodyPreview,isRead,hasAttachments,flag,parentFolderId,inferenceClassification';
      let url;
      if(a.query){
        url = `/me/mailFolders/${encodeURIComponent(folder)}/messages?$search="${encodeURIComponent(a.query.replace(/"/g,''))}"&$top=${top}&${sel}`;
      }else{
        const filters = [];
        if(a.unread_only) filters.push('isRead eq false');
        if(a.received_after) filters.push(`receivedDateTime ge ${new Date(a.received_after).toISOString()}`);
        url = `/me/mailFolders/${encodeURIComponent(folder)}/messages?$top=${top}&$orderby=receivedDateTime desc&${sel}` + (filters.length ? `&$filter=${encodeURIComponent(filters.join(' and '))}` : '');
      }
      const r = await graph('GET', url, null, a.query ? { ConsistencyLevel:'eventual' } : null);
      return (r.value||[]).map(m=>({ id:m.id, from: m.from && m.from.emailAddress ? `${m.from.emailAddress.name||''} <${m.from.emailAddress.address}>` : '', to:addrText(m.toRecipients), subject:m.subject, received:m.receivedDateTime, preview:oneLine(m.bodyPreview,220), read:m.isRead, attachments:m.hasAttachments, focused:m.inferenceClassification, flagged: m.flag && m.flag.flagStatus==='flagged' }));
    },
  },
  mail_read: {
    description: 'Read one email in full (plain text).',
    input_schema: { type:'object', properties:{ id:{type:'string'} }, required:['id'] },
    run: async ({id})=>{
      const m = await graph('GET', `/me/messages/${encodeURIComponent(id)}?$select=subject,from,toRecipients,ccRecipients,receivedDateTime,body,conversationId`);
      const text = m.body && m.body.contentType==='html' ? htmlToText(m.body.content) : (m.body && m.body.content)||'';
      return { subject:m.subject, from:m.from && m.from.emailAddress, to:addrText(m.toRecipients), cc:addrText(m.ccRecipients), received:m.receivedDateTime, body:text.slice(0,12000) };
    },
  },
  mail_list_folders: {
    description: 'List the user\'s mail folders (id, name, unread count, total).',
    input_schema: { type:'object', properties:{} },
    run: async ()=>{ const r = await graph('GET', '/me/mailFolders?$top=100&$select=id,displayName,unreadItemCount,totalItemCount'); return (r.value||[]).map(f=>({ id:f.id, name:f.displayName, unread:f.unreadItemCount, total:f.totalItemCount })); },
  },
  mail_create_draft: {
    description: 'Save an email to the user\'s Outlook Drafts folder (nothing is sent). To draft a reply, pass reply_to_message_id and just the reply text as body.',
    input_schema: { type:'object', properties:{
      to:{type:'array', items:{type:'string'}}, cc:{type:'array', items:{type:'string'}},
      subject:{type:'string'}, body:{type:'string', description:'plain text'}, reply_to_message_id:{type:'string'} }, required:['body'] },
    run: async (a)=>{
      let d;
      if(a.reply_to_message_id){
        d = await graph('POST', `/me/messages/${encodeURIComponent(a.reply_to_message_id)}/createReply`, {});
        const existing = d.body && d.body.content || '';
        d = await graph('PATCH', `/me/messages/${encodeURIComponent(d.id)}`, { body:{ contentType:'HTML', content: textToHtml(a.body) + '<br><br>' + existing } });
      }else{
        d = await graph('POST', '/me/messages', { subject:a.subject||'', body:{ contentType:'HTML', content:textToHtml(a.body) }, toRecipients:addr(a.to), ccRecipients:addr(a.cc) });
      }
      await assistLog('draft', `Draft: ${a.subject || '(reply)'}`, { to:a.to, draft_id:d.id });
      return { ok:true, draft_id:d.id, link:d.webLink };
    },
  },
  mail_send: {
    approval: true,
    description: 'Send an email now from the user\'s Outlook. Use only when the user asked to send; otherwise save a draft. The user must approve it.',
    input_schema: { type:'object', properties:{
      to:{type:'array', items:{type:'string'}}, cc:{type:'array', items:{type:'string'}},
      subject:{type:'string'}, body:{type:'string'}, reply_to_message_id:{type:'string'} }, required:['to','subject','body'] },
    preview: (a)=>({ title:'Send this email?', sub:'It goes out from your Outlook as soon as you approve.',
      fields:[['To',(a.to||[]).join(', ')],['Cc',(a.cc||[]).join(', ')],['Subject',a.subject]].filter(f=>f[1]), body:a.body }),
    run: async (a)=>{
      if(a.reply_to_message_id){
        await graph('POST', `/me/messages/${encodeURIComponent(a.reply_to_message_id)}/reply`, { message:{ toRecipients:addr(a.to), ccRecipients:addr(a.cc) }, comment: a.body });
      }else{
        await graph('POST', '/me/sendMail', { message:{ subject:a.subject, body:{ contentType:'HTML', content:textToHtml(a.body) }, toRecipients:addr(a.to), ccRecipients:addr(a.cc) }, saveToSentItems:true });
      }
      for(const t of a.to||[]){ const c = contactByEmail(t); if(c) await logActivity('email', `Emailed ${c.name}: ${a.subject}`, c.id, null); }
      await assistLog('send', `Sent: ${a.subject}`, { to:a.to, cc:a.cc });
      return { ok:true, sent_to:a.to };
    },
  },
  mail_send_blast: {
    approval: true,
    description: `Send one personalized email to each recipient (never one email with everyone on it). Write {first_name} and {company} where they should be filled in. An opt-out line and the office address are added automatically. Max ${BLAST_LIMIT} recipients per blast. The user must approve the list and the message.`,
    input_schema: { type:'object', properties:{
      recipients:{type:'array', items:{type:'object', properties:{ email:{type:'string'}, name:{type:'string'}, company:{type:'string'} }, required:['email']}},
      subject:{type:'string'}, body:{type:'string'} }, required:['recipients','subject','body'] },
    preview: (a)=>{
      const r = (a.recipients||[]).filter(x=>x.email);
      const sample = r[0] || { name:'Pat Example', company:'' };
      return { title:`Send this to ${r.length} people?`, sub:`Each person gets their own copy from your Outlook, one at a time. ${r.length>BLAST_LIMIT ? `Only the first ${BLAST_LIMIT} will be sent.` : ''}`,
        fields:[['Subject',a.subject],['Example to',`${sample.name||''} <${sample.email||''}>`]],
        body: blastPersonalize(a.body, sample) + blastFooter(),
        list: r.map(x=>`${x.name||''} <${x.email}>${x.company? ' — '+x.company:''}`) };
    },
    run: async (a, ui)=>{
      if(!(ASSIST.settings.office_address||'').trim()) return { error:'Add the office mailing address in Settings > Assistant connections first — bulk email has to include one.' };
      const r = (a.recipients||[]).filter(x=>x.email).slice(0, BLAST_LIMIT);
      const sent = [], failed = [];
      for(let i=0;i<r.length;i++){
        ui && ui(`Sending ${i+1} of ${r.length}…`);
        try{
          await graph('POST', '/me/sendMail', { message:{ subject: blastPersonalize(a.subject, r[i]), body:{ contentType:'HTML', content:textToHtml(blastPersonalize(a.body, r[i]) + blastFooter()) }, toRecipients:addr([r[i]]) }, saveToSentItems:true });
          sent.push(r[i].email);
          const c = contactByEmail(r[i].email); if(c) await logActivity('email', `Email blast: ${a.subject}`, c.id, null);
          await new Promise(res=>setTimeout(res, 700));
        }catch(e){ failed.push({ email:r[i].email, error:e.message }); }
      }
      await assistLog('blast', `Blast: ${a.subject} (${sent.length} sent)`, { sent, failed });
      return { sent: sent.length, failed };
    },
  },
  mail_move: {
    approval: true,
    description: 'Move emails to another folder (inbox cleanup). destination: "archive", "deleteditems" (recoverable trash), "junkemail", "inbox", or a folder name (created if it doesn\'t exist). The user must approve.',
    input_schema: { type:'object', properties:{
      message_ids:{type:'array', items:{type:'string'}}, destination:{type:'string'},
      descriptions:{type:'array', items:{type:'string'}, description:'one short line per message, e.g. "LoopNet — New listings digest", shown to the user'} , reason:{type:'string'} },
      required:['message_ids','destination'] },
    preview: (a)=>({ title:`Move ${(a.message_ids||[]).length} emails to "${a.destination}"?`, sub: a.reason || 'Nothing is permanently deleted — you can move them back.',
      fields:[], list:(a.descriptions&&a.descriptions.length ? a.descriptions : (a.message_ids||[]).map((x,i)=>`Message ${i+1}`)) }),
    run: async (a)=>{
      const dest = await mailFolderId(a.destination);
      let moved = 0; const failed = [];
      for(const id of a.message_ids||[]){
        try{ await graph('POST', `/me/messages/${encodeURIComponent(id)}/move`, { destinationId: dest }); moved++; }catch(e){ failed.push(e.message); }
      }
      await assistLog('move', `Moved ${moved} emails to ${a.destination}`, { destination:a.destination, count:moved });
      return { moved, failed };
    },
  },
  mail_mark_read: {
    description: 'Mark emails read or unread (easy to undo, no approval needed).',
    input_schema: { type:'object', properties:{ message_ids:{type:'array', items:{type:'string'}}, read:{type:'boolean'} }, required:['message_ids','read'] },
    run: async ({message_ids, read})=>{ let n=0; for(const id of message_ids||[]){ try{ await graph('PATCH', `/me/messages/${encodeURIComponent(id)}`, { isRead:!!read }); n++; }catch(e){} } return { updated:n }; },
  },
  mail_flag: {
    description: 'Flag emails for follow-up, or clear the flag (easy to undo).',
    input_schema: { type:'object', properties:{ message_ids:{type:'array', items:{type:'string'}}, flagged:{type:'boolean'} }, required:['message_ids','flagged'] },
    run: async ({message_ids, flagged})=>{ let n=0; for(const id of message_ids||[]){ try{ await graph('PATCH', `/me/messages/${encodeURIComponent(id)}`, { flag:{ flagStatus: flagged?'flagged':'notFlagged' } }); n++; }catch(e){} } return { updated:n }; },
  },

  /* ---- Outlook calendar ---- */
  cal_list_events: {
    description: 'List calendar events between two times (ISO, local time). Returns id, subject, start, end, location, attendees, organizer.',
    input_schema: { type:'object', properties:{ start:{type:'string'}, end:{type:'string'} }, required:['start','end'] },
    run: async ({start, end})=>{
      const r = await graph('GET', `/me/calendarView?startDateTime=${encodeURIComponent(new Date(start).toISOString())}&endDateTime=${encodeURIComponent(new Date(end).toISOString())}&$top=100&$orderby=start/dateTime&$select=id,subject,start,end,location,attendees,organizer,isAllDay,showAs,isCancelled`);
      return (r.value||[]).filter(e=>!e.isCancelled).map(e=>({ id:e.id, subject:e.subject, start:e.start.dateTime, end:e.end.dateTime, allDay:e.isAllDay, location:e.location && e.location.displayName, attendees:(e.attendees||[]).map(x=>x.emailAddress.address), organizer:e.organizer && e.organizer.emailAddress.address, showAs:e.showAs }));
    },
  },
  cal_find_free_time: {
    description: 'Find open slots on the user\'s calendar between two dates, within working hours (default 8:00–17:30, Mon–Fri).',
    input_schema: { type:'object', properties:{ start:{type:'string'}, end:{type:'string'}, duration_minutes:{type:'integer'}, day_start:{type:'string', description:'HH:MM'}, day_end:{type:'string', description:'HH:MM'} }, required:['start','end','duration_minutes'] },
    run: async (a)=>{
      const events = await TOOLS.cal_list_events.run({ start:a.start, end:a.end });
      return findFreeSlots(events, a);
    },
  },
  cal_create_event: {
    approval: true,
    description: 'Put a meeting on the user\'s Outlook calendar. If attendees are listed, Outlook sends them invitations. Times are local (' + TZ + '). The user must approve.',
    input_schema: { type:'object', properties:{
      subject:{type:'string'}, start:{type:'string', description:'YYYY-MM-DDTHH:MM'}, end:{type:'string', description:'YYYY-MM-DDTHH:MM'},
      attendees:{type:'array', items:{type:'string'}}, location:{type:'string'}, notes:{type:'string'}, teams_meeting:{type:'boolean'},
      meeting_type:{type:'string', enum:['Meeting','Call','Tour','Showing','Closing','Prospecting']}, share_with_team:{type:'boolean', description:'also show it on the CRM team calendar (default true)'} },
      required:['subject','start','end'] },
    preview: (a)=>({ title: (a.attendees&&a.attendees.length) ? 'Schedule this and send invitations?' : 'Add this to your calendar?',
      sub: (a.attendees&&a.attendees.length) ? 'Invitations go out as soon as you approve.' : 'Only your calendar changes.',
      fields:[['What',a.subject],['When',fmtRange(a.start,a.end)],['Where',a.teams_meeting?'Teams meeting':(a.location||'')],['Invite',(a.attendees||[]).join(', ')]].filter(f=>f[1]),
      body:a.notes||'' }),
    run: async (a)=>{
      const ev = await graph('POST', '/me/events', {
        subject:a.subject, body:{ contentType:'HTML', content:textToHtml(a.notes||'') },
        start:{ dateTime:a.start, timeZone:TZ }, end:{ dateTime:a.end, timeZone:TZ },
        location: a.location ? { displayName:a.location } : undefined,
        attendees:(a.attendees||[]).map(x=>({ emailAddress:{ address:x }, type:'required' })),
        isOnlineMeeting: !!a.teams_meeting, onlineMeetingProvider: a.teams_meeting ? 'teamsForBusiness' : undefined,
      });
      const firstContact = (a.attendees||[]).map(contactByEmail).find(Boolean);
      if(typeof v15Ready!=='undefined' && v15Ready && a.share_with_team !== false){
        await supabaseClient.from('meetings').insert(meetingToRow({ title:a.subject, meetingDate:a.start.slice(0,10), meetingTime:a.start.slice(11,16), endTime:a.end.slice(11,16),
          location: a.teams_meeting ? 'Teams' : (a.location||''), meetingType: a.meeting_type||'Meeting', contactId: firstContact ? firstContact.id : null, ownerEmail: currentUserEmail(), outlookEventId: ev.id, notes:a.notes||'' }));
      }
      for(const t of a.attendees||[]){ const c = contactByEmail(t); if(c) await logActivity('meeting', `Meeting scheduled: ${a.subject} (${fmtRange(a.start,a.end)})`, c.id, null); }
      await assistLog('event', `Scheduled: ${a.subject}`, { start:a.start, attendees:a.attendees });
      return { ok:true, event_id:ev.id, link:ev.webLink };
    },
  },
  cal_update_event: {
    approval: true,
    description: 'Change an existing calendar event (time, title, location, notes) or cancel it. Attendees are notified. The user must approve.',
    input_schema: { type:'object', properties:{
      event_id:{type:'string'}, summary:{type:'string', description:'what the event is, for the approval card'},
      subject:{type:'string'}, start:{type:'string'}, end:{type:'string'}, location:{type:'string'}, notes:{type:'string'},
      cancel:{type:'boolean'}, cancel_message:{type:'string'} }, required:['event_id'] },
    preview: (a)=>({ title: a.cancel ? 'Cancel this meeting?' : 'Change this meeting?', sub: 'Anyone invited is notified.',
      fields:[['Meeting',a.summary||a.subject||''],['New time',(a.start&&a.end)?fmtRange(a.start,a.end):''],['New title',a.cancel?'':(a.subject||'')],['Where',a.location||'']].filter(f=>f[1]),
      body: a.cancel ? (a.cancel_message||'') : (a.notes||'') }),
    run: async (a)=>{
      if(a.cancel){ await graph('POST', `/me/events/${encodeURIComponent(a.event_id)}/cancel`, { comment:a.cancel_message||'' }); await assistLog('event', `Cancelled: ${a.summary||a.event_id}`); return { ok:true, cancelled:true }; }
      const patch = {};
      if(a.subject) patch.subject = a.subject;
      if(a.start) patch.start = { dateTime:a.start, timeZone:TZ };
      if(a.end) patch.end = { dateTime:a.end, timeZone:TZ };
      if(a.location) patch.location = { displayName:a.location };
      if(a.notes) patch.body = { contentType:'HTML', content:textToHtml(a.notes) };
      await graph('PATCH', `/me/events/${encodeURIComponent(a.event_id)}`, patch);
      await assistLog('event', `Updated: ${a.summary||a.subject||a.event_id}`, patch);
      return { ok:true };
    },
  },
};

function blastPersonalize(text, r){
  return (text||'').replace(/\{first_name\}/g, firstName(r.name)).replace(/\{company\}/g, r.company||'your company').replace(/\{name\}/g, r.name||'');
}
function fmtRange(s, e){
  const a = new Date(s), b = new Date(e);
  if(isNaN(a)) return s;
  const day = a.toLocaleDateString('en-US',{ weekday:'short', month:'short', day:'numeric' });
  const t = d=>d.toLocaleTimeString('en-US',{ hour:'numeric', minute:'2-digit' });
  return `${day}, ${t(a)}${isNaN(b)?'':'–'+t(b)}`;
}
async function mailFolderId(name){
  const wellKnown = ['inbox','archive','deleteditems','junkemail','drafts','sentitems'];
  const n = (name||'').trim();
  if(wellKnown.includes(n.toLowerCase().replace(/\s+/g,''))) return n.toLowerCase().replace(/\s+/g,'');
  const r = await graph('GET', `/me/mailFolders?$top=200&$select=id,displayName`);
  const hit = (r.value||[]).find(f=>f.displayName.toLowerCase()===n.toLowerCase());
  if(hit) return hit.id;
  const made = await graph('POST', '/me/mailFolders', { displayName:n });
  return made.id;
}
function findFreeSlots(events, a){
  const dur = (a.duration_minutes||30) * 60000;
  const [sh, sm] = (a.day_start||'08:00').split(':').map(Number);
  const [eh, em] = (a.day_end||'17:30').split(':').map(Number);
  const busy = events.filter(e=>!e.allDay && e.showAs!=='free').map(e=>[new Date(e.start).getTime(), new Date(e.end).getTime()]).sort((x,y)=>x[0]-y[0]);
  const out = [];
  const end = new Date(a.end);
  for(let d = new Date(a.start); d <= end && out.length < 12; d.setDate(d.getDate()+1)){
    if(d.getDay()===0 || d.getDay()===6) continue;
    const ds = new Date(d); ds.setHours(sh, sm, 0, 0);
    const de = new Date(d); de.setHours(eh, em, 0, 0);
    let cur = Math.max(ds.getTime(), Date.now());
    for(const [bs, be] of busy){
      if(be <= cur || bs >= de.getTime()) continue;
      if(bs - cur >= dur) out.push([cur, bs]);
      cur = Math.max(cur, be);
    }
    if(de.getTime() - cur >= dur) out.push([cur, de.getTime()]);
  }
  return out.slice(0, 12).map(([s, e])=>({ from:new Date(s).toLocaleString('en-US',{ weekday:'short', month:'short', day:'numeric', hour:'numeric', minute:'2-digit' }), to:new Date(e).toLocaleTimeString('en-US',{ hour:'numeric', minute:'2-digit' }), start_iso:localIso(new Date(s)) }));
}
function localIso(d){ const p=n=>String(n).padStart(2,'0'); return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; }

/* ---------------- agents ---------------- */
const ICONS = {
  organizer:'<svg viewBox="0 0 24 24"><path d="M19 4h-1V2h-2v2H8V2H6v2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2zm0 16H5V9h14v11zM7 11h5v5H7z"/></svg>',
  email:'<svg viewBox="0 0 24 24"><path d="M20 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2zm0 4-8 5-8-5V6l8 5 8-5v2z"/></svg>',
  blast:'<svg viewBox="0 0 24 24"><path d="M3 10v4h4l5 5V5L7 10H3zm13.5 2A4.5 4.5 0 0 0 14 8v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z"/></svg>',
  calendar:'<svg viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2zm0 18a8 8 0 1 1 8-8 8 8 0 0 1-8 8zm.5-13H11v6l5.2 3.2.8-1.3-4.5-2.7V7z"/></svg>',
  inbox:'<svg viewBox="0 0 24 24"><path d="M19 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2zm0 12h-4a3 3 0 0 1-6 0H5V5h14v10z"/></svg>',
};
const AGENTS = {
  general: {
    name:'Ask anything', desc:'One assistant for everything — CRM, to-dos, team calendar, projects, Outlook mail and calendar.',
    tools:'*',
    prompt:`You're the user's all-round assistant. Work out what they need, use whatever tools help, and get it done in as few steps as you can. If a request is big, say the plan in one line, then do it.`,
    starters:['What should I focus on today?','Add a to-do to call Pat Lindgren Friday','When are Alex and I both free next week?','What\'s happening on our projects?'],
  },
  organizer: {
    name:'Daily briefing', desc:'Your calendar, inbox, to-dos and follow-ups turned into a plan for the day.',
    tools:['cal_list_events','cal_find_free_time','team_calendar_list','mail_search','mail_read','crm_followups','todo_list','todo_add','todo_complete','crm_list_deals','crm_search_contacts','crm_get_contact','project_list','mail_create_draft','mail_flag','cal_create_event','team_calendar_add'],
    prompt:`You plan the user's day. In one round of tool calls, pull: today's and tomorrow's Outlook calendar, their CRM calendar entries, unread mail from the last 2 days, their CRM follow-ups and open to-dos, and their active projects. Then give a short, prioritized plan:
1. Today's schedule with times, and what to prep for each meeting.
2. Who to call or email back and why (overdue first).
3. Deals or projects that need a push.
4. To-dos due today or overdue.
End with 2-3 concrete offers ("Want me to draft the reply to Mike?"). Do those only when asked. If Outlook isn't connected, work from the CRM alone and say so in one line.`,
    starters:['Plan my day','What do I need to prep for tomorrow\'s meetings?','Which follow-ups are overdue?','Block 2 hours tomorrow morning for cold calls'],
  },
  email: {
    name:'Email writer', desc:'Writes emails and replies in your voice using what\'s in the CRM. Saves to Outlook drafts.',
    tools:['crm_search_contacts','crm_get_contact','crm_list_listings','crm_list_deals','mail_search','mail_read','mail_create_draft','mail_send','crm_log_note','todo_add'],
    prompt:`You write emails for a commercial real estate broker. Before writing:
- Look up the contact in the CRM (and the listing or deal it's about), and read the email you're replying to.
- Use real details only — never invent property facts, prices, square footage, dates or numbers. If something's missing, leave a clear [blank] and say so.
- When an email is about one of our listings, include its listing link and brochure link if the CRM has them.
Style: short, plain, confident, casual-professional. Lead with the point. One clear ask or next step. No filler ("I hope this finds you well"), no exclamation points, no buzzwords.
Unless the user clearly says to send, save to Outlook drafts and say it's there. Show the email text in your reply.
After a reply that promises something (sending comps, a tour), offer to add a to-do.`,
    starters:['Draft a follow-up to my last call with…','Reply to the latest email from…','Write an intro to a new prospect about our 137 Wisconsin Ave listing','Check my inbox for anyone waiting on a reply and draft responses'],
  },
  blast: {
    name:'Email blast', desc:'Personalized one-to-one emails to a group from the CRM — listings, market updates, check-ins.',
    tools:['crm_filter_contacts','crm_search_contacts','crm_list_listings','crm_get_contact','mail_create_draft','mail_send_blast'],
    prompt:`You run email blasts.
1. Build the recipient list from the CRM with the user (status, property type, owner) and show the count and who's on it. Skip Dead contacts and anyone without an email. Don't include contacts owned by other brokers unless the user asks.
2. Write one email with {first_name} and {company} merge fields. Short and specific: what the property is, the 2-3 numbers that matter, the listing link and brochure link if the CRM has them, and one ask.
3. Offer to save a test copy to the user's drafts first.
4. Call mail_send_blast — the user approves the final list and message.
Never put everyone on one email. Max ${BLAST_LIMIT} per blast; offer to split bigger lists into batches.`,
    starters:['Send our new industrial listing to my Warm and Hot industrial contacts','Quarterly market check-in to all my clients','Who would be a good fit for 643 Meadow Ln?'],
  },
  calendar: {
    name:'Calendar', desc:'Schedules meetings, finds open time with clients and teammates, reschedules, sends invites.',
    tools:['cal_list_events','cal_find_free_time','cal_team_availability','team_calendar_list','team_calendar_add','cal_create_event','cal_update_event','crm_search_contacts','crm_get_contact','mail_create_draft','todo_add'],
    prompt:`You manage the user's calendar. Today is {today}; time zone ${TZ}.
- Check their Outlook calendar for conflicts before proposing a time. Offer 2-3 options unless they named one.
- For meetings with teammates, use cal_team_availability to find time everyone is free.
- Look up CRM contacts' emails; don't invite outside people the user didn't name.
- Defaults: 30 min for calls, 60 for meetings and tours, plus 30 min travel buffer around property tours. Business hours 8-5:30 unless told otherwise.
- Outlook events you create also go on the CRM team calendar so the team can see them.
- You can only change the user's own entries; teammates' calendars are read-only.`,
    starters:['What does my week look like?','Set up a 30-min call with… next week','When is the whole team free for an hour next week?','Move my 2pm today to tomorrow'],
  },
  inbox: {
    name:'Inbox cleanup', desc:'Sorts the inbox: flags what needs you, drafts replies, files newsletters and noise.',
    tools:['mail_search','mail_read','mail_list_folders','mail_move','mail_mark_read','mail_flag','mail_create_draft','crm_search_contacts','todo_add'],
    prompt:`You clean up the user's Outlook inbox. Look at the most recent 50 messages (more if asked). Sort into:
- Needs a reply → flag it, and offer drafts.
- FYI → leave it.
- Newsletters and listing alerts → move to a "Newsletters" folder.
- Promotions and noise → move to "archive".
Anything from a CRM contact or about a deal is never noise — check names against the CRM when unsure. Show a short summary with counts first, then propose moves with mail_move — one approval per destination, with a description line for each message. Never use "deleteditems" unless asked.`,
    starters:['Clean up my inbox','What in my inbox actually needs a reply?','File all the LoopNet and CoStar alerts','Find emails from CRM contacts I haven\'t answered'],
  },
};
ICONS.general = '<svg viewBox="0 0 24 24"><path d="M12 2l1.9 4.6L18.5 8l-4.6 1.9L12 14.5l-1.9-4.6L5.5 8l4.6-1.4L12 2zm6 11l1 2.4 2.5 1-2.5 1L18 20l-1-2.6-2.5-1 2.5-1L18 13zM6 14l.8 1.9 1.9.8-1.9.8L6 19.4l-.8-1.9-1.9-.8 1.9-.8L6 14z"/></svg>';
ASSIST.agentKey = 'general';
function agentTools(agent){
  const names = agent.tools === '*' ? Object.keys(TOOLS) : agent.tools;
  return names.filter(n=>TOOLS[n]);
}

function systemPrompt(agent){
  const now = new Date();
  const today = now.toLocaleDateString('en-US',{ weekday:'long', year:'numeric', month:'long', day:'numeric' });
  const prof = (typeof myProfile==='function' && myProfile()) || {};
  const team = (typeof teamPeople==='function' ? teamPeople() : []).filter(e=>e!==currentUserEmail().toLowerCase()).map(e=>`${typeof personName==='function'?personName(e):e} <${e}>`).join(', ');
  const who = [prof.display_name || currentUserEmail(), prof.title, 'NAI Pfefferle'].filter(Boolean).join(', ');
  const stable = [
    `You are the Assistant inside the NAI Pfefferle team CRM — a commercial real estate brokerage in southeastern Wisconsin (Waukesha County, Milwaukee and nearby). You work for ${who} <${currentUserEmail()}>.`,
    agent.prompt,
    `Rules:
- Use tools for facts. Never guess contact details, listing facts, prices, square footage or meeting times.
- Sending email, email blasts, scheduling and moving mail each stop for the user's approval. If they reject, ask what to change. Never say something was sent or scheduled unless the tool result says so.
- To-do lists are private; the team calendar is shared but the user can only change their own entries.
- If a tool errors (e.g. Outlook not connected), say so in one line and continue with what you can do.
- Keep replies short and skimmable: lead with the answer, short bullets, no preamble. Dates like "Tue Dec 9, 2:00 PM".`,
    prof.signature ? `Sign emails with exactly this signature:\n${prof.signature}` : `Sign emails with: ${prof.display_name || 'the user\'s name'}${prof.title ? '\n'+prof.title : ''}\nNAI Pfefferle${prof.phone ? '\n'+prof.phone : ''}`,
    team ? `Teammates: ${team}.` : '',
  ].filter(Boolean).join('\n\n');
  const dynamic = `Today is ${today}, ${now.toLocaleTimeString('en-US',{ hour:'numeric', minute:'2-digit' })} (${TZ}).`;
  // The long, unchanging part is cached by Claude between turns, so replies come back faster.
  return [{ type:'text', text: stable.replace('{today}', today), cache_control:{ type:'ephemeral' } }, { type:'text', text: dynamic }];
}
// Older tool results get shortened so long conversations stay fast and focused.
function compactMessages(msgs){
  const keepFrom = Math.max(0, msgs.length - 6);
  return msgs.map((m, i)=>{
    if(i >= keepFrom || m.role!=='user' || typeof m.content==='string') return m;
    return { role:'user', content: m.content.map(b=>b.type==='tool_result' && typeof b.content==='string' && b.content.length>1500 ? Object.assign({}, b, { content: b.content.slice(0,1500)+' …(shortened)' }) : b) };
  });
}

/* ---------------- agent loop ---------------- */
async function runAgentTurn(userText){
  const agent = AGENTS[ASSIST.agentKey];
  ASSIST.messages.push({ role:'user', content:userText });
  renderChatMessage('user', userText);
  setBusy(true);
  try{
    const toolDefs = agentTools(agent).map(n=>({ name:n, description:TOOLS[n].description, input_schema:TOOLS[n].input_schema }));
    if(toolDefs.length) toolDefs[toolDefs.length-1] = Object.assign({}, toolDefs[toolDefs.length-1], { cache_control:{ type:'ephemeral' } });
    for(let step=0; step<MAX_STEPS; step++){
      let resp;
      try{ resp = await aiCall({ system: systemPrompt(agent), messages: compactMessages(ASSIST.messages), tools: toolDefs, max_tokens: 4096 }); }
      catch(e){ if(/busy|network|fetch/i.test(e.message)){ await new Promise(r=>setTimeout(r, 2500)); resp = await aiCall({ system: systemPrompt(agent), messages: compactMessages(ASSIST.messages), tools: toolDefs, max_tokens: 4096 }); } else throw e; }
      ASSIST.messages.push({ role:'assistant', content: resp.content });
      const texts = (resp.content||[]).filter(b=>b.type==='text').map(b=>b.text).join('\n\n').trim();
      if(texts) renderChatMessage('assistant', texts);
      const uses = (resp.content||[]).filter(b=>b.type==='tool_use');
      if(resp.stop_reason !== 'tool_use' || !uses.length) break;
      const results = [];
      for(const u of uses){
        const out = await executeTool(u);
        results.push({ type:'tool_result', tool_use_id:u.id, content: JSON.stringify(out===undefined?{ok:true}:out).slice(0, 60000), ...(out && out.error ? { is_error:true } : {}) });
      }
      ASSIST.messages.push({ role:'user', content: results });
      if(step === MAX_STEPS-1) renderChatMessage('error', 'Stopped after many steps. Tell me how you\'d like to continue.');
    }
  }catch(e){
    renderChatMessage('error', e.message);
  }finally{
    setBusy(false);
  }
}
async function executeTool(use){
  const tool = TOOLS[use.name];
  if(!tool) return { error:'Unknown tool' };
  const label = TOOL_LABELS[use.name] || use.name;
  try{
    if(tool.approval){
      const decision = await askApproval(use, tool);
      if(!decision.ok) return { rejected:true, note: decision.note || 'The user did not approve this. Ask what to change.' };
      const res = await tool.run(decision.input, msg=>decision.card.querySelector('.ap-status').textContent = msg);
      finishApproval(decision.card, res);
      return res;
    }
    renderChatMessage('tool', label + '…');
    return await tool.run(use.input || {});
  }catch(e){
    renderChatMessage('error', `${label}: ${e.message}`);
    return { error: e.message };
  }
}
const TOOL_LABELS = {
  crm_search_contacts:'Searching the CRM', crm_filter_contacts:'Building a contact list', crm_get_contact:'Reading the contact record',
  crm_list_deals:'Checking the deal pipeline', crm_list_listings:'Checking listings', crm_followups:'Checking follow-ups and to-dos',
  todo_list:'Checking your to-dos', todo_add:'Adding a to-do', todo_complete:'Checking off to-dos', team_calendar_list:'Checking the team calendar',
  team_calendar_add:'Adding it to your calendar', cal_team_availability:'Checking the team\'s availability', project_list:'Checking projects',
  project_get:'Reading the project', project_add_task:'Adding a project task', project_post_update:'Posting a project update', crm_log_note:'Noting it on the contact', mail_search:'Looking through your mail', mail_read:'Reading an email',
  mail_list_folders:'Checking your mail folders', mail_create_draft:'Saving a draft to Outlook', mail_mark_read:'Updating read status',
  mail_flag:'Flagging emails', cal_list_events:'Checking your calendar', cal_find_free_time:'Finding open time',
};

function askApproval(use, tool){
  return new Promise(resolve=>{
    const p = tool.preview(use.input || {});
    const card = document.createElement('div');
    card.className = 'approval';
    card.innerHTML = `
      <h5>${aEsc(p.title)}</h5>
      <div class="ap-sub">${aEsc(p.sub||'')}</div>
      ${p.fields && p.fields.length ? `<div class="ap-fields">${p.fields.map(f=>`<div class="k">${aEsc(f[0])}</div><div class="v">${aEsc(f[1])}</div>`).join('')}</div>` : ''}
      ${p.list ? `<div class="ap-list">${p.list.map(x=>`<div>${aEsc(x)}</div>`).join('')}</div>` : ''}
      ${p.body ? `<div class="ap-body" ${use.name==='mail_send' ? 'contenteditable="plaintext-only" title="You can edit this before approving"' : ''}>${aEsc(p.body)}</div>` : ''}
      <div class="ap-actions">
        <button class="btn gold sm ap-yes">Approve</button>
        <button class="btn outline sm ap-no">Don't do it</button>
        <span class="ap-status"></span>
      </div>`;
    appendToLog(card);
    const editable = card.querySelector('.ap-body[contenteditable]');
    card.querySelector('.ap-yes').onclick = ()=>{
      const input = Object.assign({}, use.input);
      if(editable && use.name==='mail_send') input.body = editable.innerText;
      card.querySelectorAll('button').forEach(b=>b.disabled=true);
      card.querySelector('.ap-status').textContent = 'Working…';
      resolve({ ok:true, input, card });
    };
    card.querySelector('.ap-no').onclick = ()=>{
      card.classList.add('rejected');
      card.querySelectorAll('button').forEach(b=>b.disabled=true);
      card.querySelector('.ap-status').textContent = 'Not done.';
      resolve({ ok:false });
    };
  });
}
function finishApproval(card, res){
  card.classList.add('done');
  const s = card.querySelector('.ap-status');
  if(res && res.error){ s.textContent = 'Failed: ' + res.error; card.classList.remove('done'); return; }
  if(res && res.sent!=null) s.textContent = `Sent ${res.sent}` + (res.failed && res.failed.length ? `, ${res.failed.length} failed` : '') + '.';
  else if(res && res.moved!=null) s.textContent = `Moved ${res.moved}.`;
  else s.textContent = 'Done.';
}

/* ---------------- UI ---------------- */
function setBusy(b){
  ASSIST.busy = b;
  const btn = document.getElementById('as_send'); if(btn){ btn.disabled = b; btn.textContent = b ? 'Working…' : 'Send'; }
}
function appendToLog(el){
  const log = document.getElementById('as_log'); if(!log) return;
  const empty = log.querySelector('.chat-empty'); if(empty) empty.remove();
  log.appendChild(el); log.scrollTop = log.scrollHeight;
}
function mdLite(t){
  const lines = aEsc(t).split('\n'); let html = '', inList = false;
  for(const raw of lines){
    const line = raw.replace(/\*\*(.+?)\*\*/g,'<b>$1</b>');
    if(/^\s*[-*•]\s+/.test(line)){ if(!inList){ html += '<ul>'; inList = true; } html += '<li>' + line.replace(/^\s*[-*•]\s+/,'') + '</li>'; continue; }
    if(inList){ html += '</ul>'; inList = false; }
    if(line.trim()==='') continue;
    html += '<p>' + line.replace(/^#{1,4}\s*/,'') + '</p>';
  }
  if(inList) html += '</ul>';
  return html;
}
function renderChatMessage(kind, text){
  const el = document.createElement('div');
  el.className = 'msg ' + kind;
  if(kind==='assistant') el.innerHTML = mdLite(text); else el.textContent = text;
  appendToLog(el);
}
function chatEmptyHtml(agent){
  return `<div class="chat-empty">
    <h4>${aEsc(agent.name)}</h4>
    <p>${aEsc(agent.desc)}</p>
    <div class="starters">${agent.starters.map(s=>`<button class="starter">${aEsc(s)}</button>`).join('')}</div>
  </div>`;
}

async function renderAssistant(){
  const view = document.getElementById('view');
  view.className = 'view';
  const handoff = window.assistantHandoff; window.assistantHandoff = null;
  if(handoff && AGENTS[handoff.agent] && handoff.agent !== ASSIST.agentKey){ ASSIST.agentKey = handoff.agent; ASSIST.messages = []; }
  const agent = AGENTS[ASSIST.agentKey];
  view.innerHTML = `
    <div class="page-head"><div><h1>Assistant</h1><p>Agents that work in your Outlook and the CRM. Anything that sends, schedules or moves mail waits for your OK.</p></div></div>
    <div class="assist-wrap">
      <div class="assist-side">
        <div class="panel"><div class="agent-list">
          ${Object.entries(AGENTS).map(([k,a])=>`<button class="agent-item ${k===ASSIST.agentKey?'active':''}" data-agent="${k}">
              <span class="ai-icon">${ICONS[k]}</span><span><span class="ai-name">${aEsc(a.name)}</span><div class="ai-desc">${aEsc(a.desc)}</div></span></button>`).join('')}
        </div></div>
        <div class="panel" id="as_conn"><div class="conn-row">Checking connections…</div></div>
      </div>
      <div class="chat">
        <div class="chat-head"><div><h3>${aEsc(agent.name)}</h3><p>${aEsc(agent.desc)}</p></div>
          <button class="btn outline sm" id="as_new">New conversation</button></div>
        <div class="chat-log" id="as_log">${ASSIST.messages.length ? '' : chatEmptyHtml(agent)}</div>
        <div class="chat-input">
          <textarea id="as_input" rows="1" placeholder="Ask the ${aEsc(agent.name.toLowerCase())}…"></textarea>
          <button class="btn gold" id="as_send">Send</button>
        </div>
      </div>
    </div>`;
  // replay the visible parts of the current conversation
  for(const m of ASSIST.messages){
    if(m.role==='user' && typeof m.content==='string') renderChatMessage('user', m.content);
    if(m.role==='assistant'){ const t=(m.content||[]).filter(b=>b.type==='text').map(b=>b.text).join('\n\n').trim(); if(t) renderChatMessage('assistant', t); }
  }
  view.querySelectorAll('.agent-item').forEach(b=>b.onclick = ()=>{
    if(ASSIST.busy) return;
    if(b.dataset.agent !== ASSIST.agentKey){ ASSIST.agentKey = b.dataset.agent; ASSIST.messages = []; }
    renderAssistant();
  });
  view.querySelector('#as_new').onclick = ()=>{ if(ASSIST.busy) return; ASSIST.messages = []; renderAssistant(); };
  const input = view.querySelector('#as_input');
  const send = ()=>{
    const t = input.value.trim(); if(!t || ASSIST.busy) return;
    if(!assistReady()){ toast('Finish connecting the Assistant first (see the left panel).'); return; }
    input.value = ''; input.style.height = '';
    runAgentTurn(t);
  };
  view.querySelector('#as_send').onclick = send;
  input.addEventListener('keydown', e=>{ if(e.key==='Enter' && !e.shiftKey){ e.preventDefault(); send(); } });
  input.addEventListener('input', ()=>{ input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 180) + 'px'; });
  view.querySelectorAll('.starter').forEach(b=>b.onclick = ()=>{ input.value = b.textContent; input.focus(); });
  if(handoff && handoff.prompt){ input.value = handoff.prompt; input.focus(); }
  await renderConnections(view.querySelector('#as_conn'));
}
function assistReady(){
  // Inbox cleanup and blasts can't do anything without Outlook; the others fall back to the CRM.
  const needsMs = ['inbox','blast'].includes(ASSIST.agentKey);
  return ASSIST.ai.configured && (!needsMs || ASSIST.msAccount);
}
async function renderConnections(box){
  if(!box) return;
  await assistLoadSettings();
  try{ await msInit(); }catch(e){ console.warn(e); }
  if(!ASSIST.ai.checked) await aiHealth();
  const ms = !ASSIST.settingsReady ? '<span class="status-dot warn"></span>Setup needed (database)'
    : !msConfigured() ? '<span class="status-dot warn"></span>Not set up yet'
    : ASSIST.msAccount ? `<span class="status-dot ok"></span>${aEsc(ASSIST.msAccount.username)}`
    : '<span class="status-dot"></span>Not connected';
  const ai = ASSIST.ai.configured ? '<span class="status-dot ok"></span>Ready' : `<span class="status-dot warn"></span>${aEsc(ASSIST.ai.ok ? 'Key not added' : 'Not set up')}`;
  box.innerHTML = `
    <div class="conn-row"><span>Outlook</span><span>${ms}</span></div>
    ${msConfigured() ? `<div class="conn-row">${ASSIST.msAccount ? '<button class="btn outline sm" id="as_msout">Disconnect</button>' : '<button class="btn gold sm" id="as_msin">Connect Outlook</button>'}</div>` : ''}
    <div class="conn-row"><span>AI</span><span>${ai}</span></div>
    ${(!msConfigured() || !ASSIST.ai.configured) ? `<div class="conn-row"><a href="#settings">Finish setup in Settings</a></div>` : ''}`;
  const i = box.querySelector('#as_msin'); if(i) i.onclick = async ()=>{ try{ await msConnect(); toast('Outlook connected'); renderConnections(box); }catch(e){ toast(e.message); } };
  const o = box.querySelector('#as_msout'); if(o) o.onclick = async ()=>{ await msDisconnect(); renderConnections(box); };
}

/* Settings > Assistant connections panel */
async function renderAssistantSettings(panel){
  if(!panel) return;
  await assistLoadSettings(true);
  try{ await msInit(); }catch(e){}
  await aiHealth();
  const body = panel.querySelector('.panel-body');
  if(!ASSIST.settingsReady){
    body.innerHTML = `<p>The Assistant needs one database update first: run <b>schema_v14.sql</b> in Supabase (SQL Editor). It also closes the open sign-up gap.</p>`;
    return;
  }
  body.innerHTML = `
    <p><span class="status-dot ${ASSIST.ai.configured?'ok':'warn'}"></span><b>AI</b> — ${ASSIST.ai.configured ? `ready (${aEsc(ASSIST.ai.model||'')})` : aEsc(ASSIST.ai.error || 'not set up')}</p>
    <p><span class="status-dot ${msConfigured()?'ok':'warn'}"></span><b>Microsoft 365 app</b> — ${msConfigured() ? 'set up' : 'not set up'}. These two IDs come from the app registration in Microsoft Entra (Azure). They aren't secrets.</p>
    <label class="settings-field">Application (client) ID<input type="text" id="st_msclient" value="${aEsc(ASSIST.settings.ms_client_id||'')}" placeholder="00000000-0000-0000-0000-000000000000"></label>
    <label class="settings-field">Directory (tenant) ID<input type="text" id="st_mstenant" value="${aEsc(ASSIST.settings.ms_tenant_id||'')}" placeholder="NAI Pfefferle's tenant ID, or leave blank"></label>
    <label class="settings-field">Office mailing address (added to the bottom of every email blast — required by law)<input type="text" id="st_addr" value="${aEsc(ASSIST.settings.office_address||'')}" placeholder="Street, City, WI ZIP"></label>
    <div class="settings-actions">
      <button class="btn gold" id="st_mssave">Save</button>
      ${msConfigured() ? (ASSIST.msAccount ? `<span class="status-dot ok"></span><span style="font-size:13px;">Your Outlook: ${aEsc(ASSIST.msAccount.username)}</span>` : '<button class="btn outline" id="st_msconnect">Connect my Outlook</button>') : ''}
    </div>`;
  body.querySelector('#st_mssave').onclick = async ()=>{
    const id = body.querySelector('#st_msclient').value.trim(), tenant = body.querySelector('#st_mstenant').value.trim();
    const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if(id && !guid.test(id)){ toast('The client ID should look like 00000000-0000-0000-0000-000000000000.'); return; }
    if(tenant && !guid.test(tenant) && !/\./.test(tenant)){ toast('The tenant ID should be an ID or a domain like naipfefferle.com.'); return; }
    try{ await assistSaveSetting('ms_client_id', id); await assistSaveSetting('ms_tenant_id', tenant); await assistSaveSetting('office_address', body.querySelector('#st_addr').value.trim()); ASSIST.msal = null; toast('Saved'); renderAssistantSettings(panel); }
    catch(e){ toast('Could not save: ' + e.message); }
  };
  const c = body.querySelector('#st_msconnect'); if(c) c.onclick = async ()=>{ try{ await msConnect(); toast('Outlook connected'); renderAssistantSettings(panel); }catch(e){ toast(e.message); } };
}

if(typeof routes !== 'undefined') routes.assistant = renderAssistant;
