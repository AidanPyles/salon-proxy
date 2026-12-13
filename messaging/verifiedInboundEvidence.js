// Shared signed-inbound/provider-GET verifier extracted unchanged from owner delivery tests.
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
async function verifyInboundEvidence({payload,account,recipient,sender,claim,state,rpc,twilioClient,validApproval,stopping=()=>false,evidenceClock,diagnostic,started}) {
 let phase='signed_webhook',kind=claim.kind,reads=0;
 const keyword=String(payload.Body||'').trim().toUpperCase();
 const deadline=Math.min(started+EVIDENCE_POLICY.deadlineMs,Date.parse(state.expires_at));
 const report=diagnostic;diagnostic=(event,details={})=>report(event,{phase,kind,reads,...details,elapsedMs:evidenceClock.now()-started});
 try{
   phase='signed_webhook';
   diagnostic('evidence_webhook_accepted',{signatureVerified:true,scopeMatches:true,optOutType:knownValue(payload.OptOutType,['START','STOP','HELP']),keyword:kind==='start'?keyword:'run_consent'});
   if(claim.kind==='start'&&payload.OptOutType&&payload.OptOutType!=='START')throw evidenceError('webhook_optout_type');
   for(;;){
   phase='run_check';
   const current=await rpc('get');
   if(stopping()||!validApproval()||!['awaiting','authorized'].includes(current.state)||evidenceClock.now()>=Math.min(deadline,Date.parse(current.expires_at)))throw evidenceError('verification_deadline_or_ineligible');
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
   if(stopping()||!validApproval()||!['awaiting','authorized'].includes(latest.state)||evidenceClock.now()>=Math.min(deadline,Date.parse(latest.expires_at)))throw evidenceError('verification_deadline_or_ineligible');
   const at=m.dateSent||m.dateCreated;if(!safeTime(at))throw evidenceError('provider_time');
   // Standard START/UNSTOP semantics are documented; this is NOT a blocklist API read.
   const source=claim.kind==='consent'?'twilio_signed_consent_and_get':payload.OptOutType==='START'?'twilio_signed_optouttype_and_get':'twilio_standard_keyword_and_get';
   phase='database_verification';
   const verified=await rpc('verify_evidence',{sid:m.sid,provider_at:new Date(at).toISOString(),source});
   if(!['awaiting','authorized'].includes(verified?.state))throw evidenceError('verification_deadline_or_ineligible');
   diagnostic('evidence_verified',{source,providerAt:new Date(at).toISOString()});
   return;
   }
  }catch(error){
   diagnostic('evidence_unverified_no_retry',{check:error.evidenceCheck||null,code:phase==='provider_read'?safeProviderCode(error.code):/^INBOX_[A-Z_]+$/.test(error.message)?error.message:null,...httpEvidence(error),outcome:phase==='claim'?'not_claimed':'unverified_run_closed'});
   await rpc('close');
  }
}
module.exports={verifyInboundEvidence,EVIDENCE_POLICY};
