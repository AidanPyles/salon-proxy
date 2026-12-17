// Provider reads only. Never end a chat, complete a turn, or replay an intake.
// The service-only RPC revalidates the snapshot under locks after the GET.
function endedEvidence(candidate,chat){
 if(!Number.isFinite(Date.parse(candidate.created_at))||!chat||chat.chat_status!=='ended'||chat.chat_type!=='api_chat'||
    chat.chat_id!==candidate.chat_id||chat.agent_id!==candidate.agent_id||
    !Number.isSafeInteger(chat.agent_version)||String(chat.agent_version)!==candidate.agent_version||
    chat.metadata?.inbox_session_id!==candidate.session_id||
    !Number.isSafeInteger(chat.end_timestamp)||chat.end_timestamp<Date.parse(candidate.created_at)||
    chat.end_timestamp>Date.now())return null;
 return {...candidate,provider_status:'ended',ended_at:new Date(chat.end_timestamp).toISOString()};
}
function createReviewReconciler({supabase,salon,apiKey,fetcher,recordDiagnostic}){
 const rpc=async(action,payload)=>{
  const {data,error}=await supabase.rpc('cleaning_review_session',{p_salon:salon,p_action:action,p_payload:payload});
  if(error)throw Error('REVIEW_EVIDENCE_UNAVAILABLE');
  return data;
 };
 let nextSweep=0;
 const checked=new Map();
 return async function reconcile(phone){
  if(!salon||!apiKey)return;
  if(phone===undefined){
   const now=Date.now();
   if(now<nextSweep)return;
   nextSweep=now+60000;
   for(const [id,expiry] of checked)if(expiry<now)checked.delete(id);
  }else if(typeof phone!=='string'||!/^\+[1-9]\d{7,14}$/.test(phone))return;
  try{
   const sessions=await rpc(phone?'lookup':'recent',phone?{phone}:{});
   for(const candidate of sessions){
    if(!/^chat_[A-Za-z0-9_-]+$/.test(candidate.chat_id))continue;
    if(!phone){
     if(checked.has(candidate.session_id))continue;
     checked.set(candidate.session_id,Date.now()+600000);
    }
    let httpStatus;
    try{
     const res=await fetcher('https://api.retellai.com/get-chat/'+encodeURIComponent(candidate.chat_id),
      {method:'GET',headers:{Authorization:'Bearer '+apiKey},redirect:'error',signal:AbortSignal.timeout(3500)});
     httpStatus=res.status;
     if(!res.ok)throw Error('REVIEW_LOOKUP_FAILED');
     const chat=await res.json();
     if(chat?.chat_status==='ongoing')continue;
     const evidence=endedEvidence(candidate,chat);
     if(!evidence)throw Error('REVIEW_EVIDENCE_MISMATCH');
     await rpc('confirm',evidence);
    }catch{
     recordDiagnostic({stage:'review_session',code:'END_NOT_VERIFIED',correlationId:candidate.session_id,httpStatus});
    }
   }
  }catch{
   // Intake still stores the lead. Existing active-session protections apply.
   recordDiagnostic({stage:'review_session',code:'REVIEW_EVIDENCE_UNAVAILABLE'});
  }
 };
}
module.exports={endedEvidence,createReviewReconciler};
