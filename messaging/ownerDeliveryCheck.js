// Explicit, isolated manual operation only. No Retell, calendar, worker or SDK construction.
const express=require('express');
const {createSecurity,createControlledRouter,createExecutor}=require('./controlledMessaging');
const BODY='ClearSunday Cleaning TEST ONLY: DELIVERY CHECK 1.';
const {createHash}=require('node:crypto');
const {verifyInboundEvidence,EVIDENCE_POLICY}=require('./verifiedInboundEvidence');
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
  return ()=>verifyInboundEvidence({payload,account,recipient,sender,claim,state,rpc,twilioClient,validApproval,stopping:()=>stopping,evidenceClock,diagnostic,started});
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
