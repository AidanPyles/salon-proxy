// Explicit, isolated manual operation only. No Retell, calendar, worker or SDK construction.
const express=require('express');
const {createSecurity,createControlledRouter,createExecutor}=require('./controlledMessaging');
const BODY='ClearSunday Cleaning TEST ONLY: DELIVERY CHECK 1.';
const {createHash}=require('node:crypto');
const safeTime=value=>value&&Number.isFinite(new Date(value).getTime())?new Date(value).toISOString():null;
const safeInteger=value=>Number.isInteger(value)?value:null;
const safeProviderCode=value=>safeInteger(value)??(['ETIMEDOUT','ESOCKETTIMEDOUT','ECONNRESET','ECONNREFUSED','ENOTFOUND','EAI_AGAIN','ABORT_ERR'].includes(value)?value:null);
const knownValue=(value,allowed)=>allowed.includes(value)?value:value==null?'missing':'unrecognized';
function evidenceError(check){return Object.assign(new Error('OWNER_TEST_EVIDENCE_REJECTED'),{evidenceCheck:check});}
function httpEvidence(response){
 const headers=response?.headers||{};
 const id=Object.entries(headers).find(([k])=>['twilio-request-id','x-twilio-request-id','x-request-id'].includes(k.toLowerCase()))?.[1];
 return {httpStatus:safeInteger(response?.statusCode??response?.status),requestId:typeof id==='string'&&/^(?:RQ[0-9a-f]{32}|[0-9a-f-]{36})$/i.test(id)?id:null};
}
const EVIDENCE_POLICY=Object.freeze({maxReads:5,deadlineMs:20000,intervalMs:1000,readTimeoutMs:3000});
function createOwnerDeliveryCheck({repository,supabase,scope,twilioClient,sms,approval,record=()=>{},profile='manual-delivery',evidenceClock={now:Date.now,sleep:ms=>new Promise(r=>setTimeout(r,ms))}}){
 if(!['manual-delivery','owner-ai-one-reply-v1','owner-booking-journey-v1'].includes(profile))throw Error('OWNER_TEST_PROFILE_REQUIRED');
 const booking=profile==='owner-booking-journey-v1',ai=profile!=='manual-delivery';
 const {salon,conversation,run,operation,user,recipient,sender,account,publicBaseUrl,authToken,ownerToken}=scope;
 if(!/^[a-f0-9]{64}$/.test(ownerToken||'')||sender!=='+17608914229'||recipient===sender||!/^\+1\d{10}$/.test(recipient||''))throw Error('OWNER_TEST_CONFIGURATION');
 const {timingSafeEqual}=require('node:crypto');
 const rpc=async(action,payload={})=>{const {data,error}=await supabase.rpc(booking?'inbox_owner_booking_action':ai?'inbox_owner_ai_action':'inbox_owner_delivery_action',{p_salon:salon,p_conversation:conversation,p_action:action,p_payload:{...payload,user,run}});if(error)throw Error(/INBOX_[A-Z_]+/.exec(error.message||'')?.[0]||'INBOX_STORAGE_UNAVAILABLE');return data;};
 const security=createSecurity({supabase,authToken,accountSid:account,publicBaseUrl});
 const validApproval=()=>approval?.approved===true&&approval.allowanceUsd===(ai?1:0.10)&&approval.acceptsInFlightCostUncertainty===true&&approval.run===run&&approval.ownerAvailable===true&&approval.maxAttempts===(booking?4:1)&&approval.maxSegments===(ai?3:1)&&(ai?approval.maxChats===1&&approval.maxCompletions===(booking?4:1):approval.maxRetellCalls===0);
 const executor=createExecutor(repository,{send:async p=>{
  if(!validApproval()||p.to!==recipient||p.from!==sender||p.body!==BODY||p.operation!==operation||p.salon!==salon||p.conversation!==conversation)throw Error('OWNER_TEST_SEND_BLOCKED');
  const current=await rpc('get');
  if(current.state!=='attempted'||Date.now()>=Date.parse(current.expires_at))throw Error('OWNER_TEST_SEND_BLOCKED');
  return sms.send(p);
 }});
 const jobs=new Set();let stopping=false;
 const waitForEvidence=async()=>{while(jobs.size)await Promise.all([...jobs]);};
 const stopVerification=async()=>{stopping=true;await waitForEvidence();};
 async function prepareInbound(payload){
  if(payload.AccountSid!==account||payload.From!==recipient||payload.To!==sender||Number(payload.NumMedia||0)!==0)return;
  await repository.action(salon,conversation,'inbound',{account,sid:payload.MessageSid,customer:recipient,body:payload.Body||'',optout:payload.OptOutType||null});
  const state=await rpc('get');
  const keyword=String(payload.Body||'').trim().toUpperCase();
  if(!['START','UNSTOP'].includes(keyword)&&payload.Body!==state.consent_text)return;
  const started=evidenceClock.now();let phase='claim',kind,reads=0;
  // Correlate without logging phone numbers, body, credentials or the consent challenge.
  const evidenceRef=createHash('sha256').update(run+':'+payload.MessageSid).digest('hex');
  const diagnostic=(event,details={})=>record({event,evidenceRef,phase,kind,reads,...details,elapsedMs:evidenceClock.now()-started,at:new Date().toISOString()});
  // Persist and claim BEFORE acknowledging. Duplicate deliveries/restarts cannot
  // create another polling budget. A crash leaves unverified evidence, never a send.
  const claim=await rpc('claim_evidence',{sid:payload.MessageSid});if(!claim.claimed)return;kind=claim.kind;
  const deadline=Math.min(started+EVIDENCE_POLICY.deadlineMs,Date.parse(state.expires_at));
  return async()=>{try{
   phase='signed_webhook';
   diagnostic('evidence_webhook_accepted',{signatureVerified:true,scopeMatches:true,optOutType:knownValue(payload.OptOutType,['START','STOP','HELP']),keyword:kind==='start'?keyword:'run_consent'});
   if(claim.kind==='start'&&payload.OptOutType&&payload.OptOutType!=='START')throw evidenceError('webhook_optout_type');
   for(;;){
   phase='run_check';
   const current=await rpc('get');
   if(stopping||!validApproval()||!['awaiting','authorized'].includes(current.state)||evidenceClock.now()>=Math.min(deadline,Date.parse(current.expires_at)))throw evidenceError('verification_deadline_or_ineligible');
   if(reads>=EVIDENCE_POLICY.maxReads)throw evidenceError('verification_read_limit');
   phase='provider_read';reads++;
   const resource=twilioClient.messages(payload.MessageSid);let timeout;
   // GET only. One in flight; any lookup error/timeout closes this run, no retry.
   // A late result cannot verify evidence. The real read SDK also has a 3s timeout.
   const response=await Promise.race([
    typeof resource.fetchWithHttpInfo==='function'?resource.fetchWithHttpInfo():resource.fetch().then(body=>({body})),
    new Promise((_,reject)=>{timeout=setTimeout(()=>reject(evidenceError('provider_read_timeout')),Math.max(1,Math.min(EVIDENCE_POLICY.readTimeoutMs,deadline-evidenceClock.now())));}),
   ]).finally(()=>clearTimeout(timeout));
   const m=response.body;
   phase='provider_validation';
   const checks={sid:m?.sid===payload.MessageSid,account:m?.accountSid===account,from:m?.from===recipient,to:m?.to===sender,body:m?.body===payload.Body,direction:m?.direction==='inbound',status:m?.status==='received',media:Number(m?.numMedia)===0,error:!!m&&!m.errorCode};
   diagnostic('evidence_provider_observed',{...httpEvidence(response),checks,provider:{direction:knownValue(m?.direction,['inbound','outbound-api','outbound-reply']),status:knownValue(m?.status,['receiving','received','failed','queued','sent','delivered','undelivered']),numMedia:typeof m?.numMedia==='string'&&/^\d{1,3}$/.test(m.numMedia)?m.numMedia:null,errorCode:safeInteger(m?.errorCode),dateSent:safeTime(m?.dateSent),dateCreated:safeTime(m?.dateCreated),dateUpdated:safeTime(m?.dateUpdated)}});
   // Only a matching record still being processed is pollable. Missing/mismatched
   // identity, body, media or terminal/unknown status must fail immediately.
   const mismatch=Object.keys(checks).find(check=>check!=='status'&&!checks[check]);if(mismatch)throw evidenceError(mismatch);
   if(m.status==='receiving'){
    diagnostic('evidence_processing_pending');
    if(reads>=EVIDENCE_POLICY.maxReads)throw evidenceError('verification_read_limit');
    if(evidenceClock.now()+EVIDENCE_POLICY.intervalMs>=deadline)throw evidenceError('verification_deadline_or_ineligible');
    await evidenceClock.sleep(EVIDENCE_POLICY.intervalMs);continue;
   }
   if(!checks.status)throw evidenceError('status');
   const latest=await rpc('get');
   if(stopping||!validApproval()||!['awaiting','authorized'].includes(latest.state)||evidenceClock.now()>=Math.min(deadline,Date.parse(latest.expires_at)))throw evidenceError('verification_deadline_or_ineligible');
   const at=m.dateSent||m.dateCreated;if(!safeTime(at))throw evidenceError('provider_time');
   // Standard START/UNSTOP semantics are documented; this is NOT a blocklist API read.
   const source=claim.kind==='consent'?'twilio_signed_consent_and_get':payload.OptOutType==='START'?'twilio_signed_optouttype_and_get':'twilio_standard_keyword_and_get';
   phase='database_verification';
   await rpc('verify_evidence',{sid:m.sid,provider_at:new Date(at).toISOString(),source});
   diagnostic('evidence_verified',{source,providerAt:new Date(at).toISOString()});
   return;
   }
  }catch(error){
   diagnostic('evidence_unverified_no_retry',{check:error.evidenceCheck||null,code:phase==='provider_read'?safeProviderCode(error.code):/^INBOX_[A-Z_]+$/.test(error.message)?error.message:null,...httpEvidence(error),outcome:phase==='claim'?'not_claimed':'unverified_run_closed'});
   await rpc('close');
  }};
 }
 const publicRouter=express.Router();
 publicRouter.post('/sms-webhook',security.signature,async(q,r)=>{try{
  const verify=await prepareInbound(q.body);
  // Twilio can complete inbound processing once this empty TwiML is acknowledged.
  // Never wait for provider status polling inside the webhook response.
  if(verify)r.once('finish',()=>{
   const job=verify().catch(()=>{record({event:'evidence_worker_failed_unverified',at:new Date().toISOString()});}).finally(()=>jobs.delete(job));jobs.add(job);
  });
  r.type('text/xml').send('<Response/>');
 }catch{r.status(409).type('text/xml').send('<Response/>');}});
 const callbacks=createControlledRouter({repository,supabase,security,enabledSalonIds:[salon]});
 publicRouter.post('/message-status-webhook',(q,r,n)=>callbacks(q,r,n));
 const gateway=express();gateway.disable('x-powered-by');gateway.use(express.urlencoded({extended:false,limit:'16kb',parameterLimit:32,inflate:false}));
 gateway.get('/health',(_q,r)=>r.json({mode:'owner-delivery-only',run,aiDispatchEnabled:false}));gateway.use(publicRouter);gateway.use((_q,r)=>r.status(404).end());gateway.use((_e,_q,r,_n)=>r.status(400).json({error:'OWNER_TEST_REQUEST_REJECTED'}));
 const owner=express();owner.disable('x-powered-by');owner.use((q,r,n)=>{
  const token=(q.get('authorization')||'').replace(/^Bearer /,'');const valid=Buffer.byteLength(token)===Buffer.byteLength(ownerToken)&&timingSafeEqual(Buffer.from(token),Buffer.from(ownerToken));
  if(!valid||q.get('origin')||!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(q.socket.remoteAddress))return r.status(403).json({error:'OWNER_TEST_AUTH_REQUIRED'});n();
 });owner.use(express.json({limit:'2kb'}));
 async function send(){if(ai||!validApproval())throw Error('OWNER_TEST_APPROVAL_REQUIRED');
  await repository.action(salon,conversation,'manual',{user,operation,customer:recipient,body:BODY});
  return executor.send(salon,conversation,operation);
 }
 owner.post('/delivery/:action',async(q,r)=>{try{
  const action=q.params.action;let data;
  if(action==='arm'){if(!validApproval())throw Error('OWNER_TEST_APPROVAL_REQUIRED');data=await rpc('arm',{approved:true});}
  else if(action==='send')data=await send();
  else if(['get','close'].includes(action))data=await rpc(action);else return r.status(404).end();
  r.json(data);
 }catch(e){r.status(409).json({error:/^(?:INBOX|OWNER_TEST)_[A-Z_]+$/.test(e.message)?e.message:'OWNER_TEST_UNAVAILABLE'});}});
 return {gateway,owner,send,rpc,waitForEvidence,stopVerification,aiDispatchEnabled:false};
}
module.exports={createOwnerDeliveryCheck,BODY,EVIDENCE_POLICY};
