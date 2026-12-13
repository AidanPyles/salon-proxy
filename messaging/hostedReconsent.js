// Same signed receipt + bounded provider GET verification as the owner-test flow.
// Fresh consent is the authenticated, reviewed Perspective checkbox, not START.
const express=require('express');
const {createHash}=require('node:crypto');
const {verifyInboundEvidence}=require('./verifiedInboundEvidence');
function createHostedReconsent({supabase,repository,security,salonId,enabled=false,twilioClient,recordDiagnostic=()=>{},clock={now:Date.now,sleep:ms=>new Promise(r=>setTimeout(r,ms))}}){
 const router=express.Router(),jobs=new Set();
 router.post('/sms-webhook',security.signature,async(req,res,next)=>{
  if(!enabled||!salonId||!['START','UNSTOP'].includes(String(req.body.Body||'').trim().toUpperCase()))return next();
  try{
   const {data:salon,error}=await supabase.from('salons').select('id').eq('twilio_number',req.body.To).maybeSingle();
   if(error)throw Error('CLEANING_REOPTIN_STORAGE');if(salon?.id!==salonId)return next();
   const binding=await supabase.rpc('cleaning_connection_action',{p_salon:salonId,p_action:'status',p_payload:{}});
   if(binding.error)throw Error('CLEANING_REOPTIN_STORAGE');if(!binding.data?.intake_enabled)return next();
   const payload=req.body;
   await repository.action(salonId,null,'inbound',{account:payload.AccountSid,sid:payload.MessageSid,customer:payload.From,body:payload.Body,optout:payload.OptOutType||null,media:[]});
   const rpc=async(action,p={})=>{const r=await supabase.rpc('cleaning_reoptin_action',{p_salon:salonId,p_action:action,p_payload:{...p,sid:payload.MessageSid}});if(r.error)throw Error('CLEANING_REOPTIN_STORAGE');return r.data;};
   const claim=await rpc('claim_evidence');
   if(claim.claimed){
    const state=await rpc('get'),started=clock.now(),evidenceRef=createHash('sha256').update(salonId+':'+payload.MessageSid).digest('hex');
    res.once('finish',()=>{const job=verifyInboundEvidence({payload,account:payload.AccountSid,recipient:payload.From,sender:payload.To,claim,state,rpc,twilioClient,validApproval:()=>true,evidenceClock:clock,started,
     diagnostic:(event,details)=>recordDiagnostic({stage:'cleaning_reconsent',event,evidenceRef,...details})
    }).catch(()=>recordDiagnostic({stage:'cleaning_reconsent',event:'evidence_worker_failed_unverified',evidenceRef})).finally(()=>jobs.delete(job));jobs.add(job);});
   }
   res.type('text/xml').send('<Response/>');
  }catch{recordDiagnostic({stage:'cleaning_reconsent',event:'receipt_or_claim_failed'});res.status(503).type('text/xml').send('<Response/>');}
 });
 return {router,waitForEvidence:async()=>{while(jobs.size)await Promise.all([...jobs]);}};
}
module.exports={createHostedReconsent};
