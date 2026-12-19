// SDK clients are injected. Construction never makes a network request.
function createTwilioAdapter({client,repository,publicBaseUrl,enabled=false,lookupEnabled=enabled,allowedRecipients=[],maxSends=0,statusPath='/message-status-webhook',recordDiagnostic=()=>{}}){
 const allow=new Set(allowedRecipients);let used=0;
 return {
  isAllowed:to=>enabled&&allow.has(to),
  canSend:to=>enabled&&allow.has(to)&&Number.isSafeInteger(maxSends)&&used<maxSends,
  async send({salon,conversation,operation,from,to,body}){
   if(!enabled||!allow.has(to)||!Number.isSafeInteger(maxSends)||used>=maxSends)throw Error('INBOX_PROVIDER_DISABLED');
   const url=new URL(statusPath,publicBaseUrl);
   if(url.protocol!=='https:')throw Error('INBOX_PUBLIC_URL_REQUIRED');
   url.searchParams.set('inbox_operation',operation);url.searchParams.set('inbox_conversation',conversation);url.searchParams.set('inbox_salon',salon);
   // Twilio SDK must be constructed with autoRetry:false by the composition root.
   used++;
   try{return await client.messages.create({from,to,body,statusCallback:url.href});}
   catch(error){require('./operationDiagnostics').reportOperationFailure(recordDiagnostic,'sms_send',error,operation);throw error;}
  },
  async lookup(input){
   if(!lookupEnabled)return null;
   const context=await repository.provider(input.salon,input.conversation,'context',{operation:input.operation});
   // Only a SID persisted by acceptance or a validated operation-specific callback
   // is attributable. An operator-entered SID alone is never trusted.
   if(!context.provider_sid||input.reference&&input.reference!==context.provider_sid)return null;
   const m=await client.messages(context.provider_sid).fetch();
   if(m.sid!==context.provider_sid||m.accountSid!==context.provider_account||m.from!==context.sender||m.to!==context.customer)return null;
   const outcome={queued:'accepted',accepted:'accepted',sending:'accepted',sent:'sent',delivered:'delivered',failed:'failed',undelivered:'undelivered'}[m.status];
   return outcome?{...input,salon_id:input.salon,conversation_id:input.conversation,kind:'sms',verified:true,outcome,account:m.accountSid,provider_id:m.sid}:null;
  }
 };
}
function createRetellTransport({apiKey,enabled=false,fetcher=fetch,maxRequests=0,timeoutMs=20000,recordDiagnostic=()=>{}}){
 let used=0;const diagnostics=require('./retellDiagnostics').createRetellDiagnostics({record:recordDiagnostic,fetchImpl:fetcher});
 const post=async(path,body)=>{
  if(!enabled||!apiKey||!Number.isSafeInteger(maxRequests)||used>=maxRequests)throw Error('INBOX_CHAT_DISABLED');
  used++;
  const r=await diagnostics.fetch('https://api.retellai.com'+path,{method:'POST',headers:{Authorization:`Bearer ${apiKey}`,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(timeoutMs)});
  if(!r.ok){
   // Only this explicit pre-processing refusal can get a new reservation.
   // Never retain the response body or retry an ambiguous HTTP/transport error.
   if(path==='/create-chat-completion'&&r.status===503){
    const detail=await r.json().catch(()=>null);
    if(detail?.message==='Chat messages are still being stored, please retry')
     throw Object.assign(Error('INBOX_RETELL_STORAGE_BUSY'),{code:'INBOX_RETELL_STORAGE_BUSY',status:503});
   }
   throw Object.assign(Error('INBOX_RETELL_UNCERTAIN'),{status:r.status});
  }
  return r.json();
 };
 return {mode:'external',createChat:async body=>{const version=Number(body.agent_version);if(!Number.isSafeInteger(version)||version<0)throw Error('INBOX_AGENT_VERSION_REQUIRED');return diagnostics.run('create',()=>post('/create-chat',{...body,agent_version:version}));},createChatCompletion:body=>diagnostics.run('complete',()=>post('/create-chat-completion',body))};
}
// getOperation must return the guarded backend ledger row, never browser input.
function createGoogleEvidence({getOperation,getCalendar,enabled=false}){
 return {async lookup(input){
  if(!enabled)return null;const row=await getOperation(input);
  if(!row||row.salon_id!==input.salon||row.conversation_id!==input.conversation||row.operation!==input.operation||!row.eventId||!row.calendarId||!row.tenantId||!row.locationId)return null;
  if(input.reference&&input.reference!==row.eventId)return null;
  const scoped=await getCalendar(row.tenantId,row.locationId);if(scoped.calendarId!==row.calendarId)return null;
  let event;try{event=(await scoped.calendar.events.get({calendarId:row.calendarId,eventId:row.eventId},{retry:false})).data;}catch{return null;}
  const props=event.extendedProperties?.private;
  if(event.id!==row.eventId||event.status!=='confirmed'||props?.inbox_operation!==input.operation||props?.inbox_conversation!==input.conversation||props?.tenant_id!==row.tenantId||props?.location_id!==row.locationId||Date.parse(event.start?.dateTime)!==Date.parse(row.start)||Date.parse(event.end?.dateTime)!==Date.parse(row.end))return null;
  return {...input,salon_id:input.salon,conversation_id:input.conversation,kind:'booking',verified:true,outcome:'confirmed',provider_id:event.id};
 }};
}
function createBookingEvidenceBridge({url,key,enabled=false,fetcher=fetch}){
 return {async lookup(input){
  if(!enabled||!url||!key)return null;const u=new URL(url);if(u.protocol!=='https:')return null;
  const response=await fetcher(u,{method:'POST',headers:{'Content-Type':'application/json','x-internal-api-key':key},body:JSON.stringify(input),signal:AbortSignal.timeout(15000)});
  return response.ok?response.json():null;
 }};
}
module.exports={createBookingEvidenceBridge,createTwilioAdapter,createRetellTransport,createGoogleEvidence};
