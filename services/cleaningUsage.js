// Narrow durable provider-capacity guard. No approval/configuration side effects.
const {fail}=require('./cleaningPricing');
const GSM='@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const EXT='\f^{}\\[~]|€';
function smsSegments(body){
 if(typeof body!=='string'||!body.trim())throw fail('CLEANING_SMS_BODY_REQUIRED');
 let n=0;for(const ch of body){if(GSM.includes(ch))n++;else if(EXT.includes(ch))n+=2;else return body.length<=70?1:Math.ceil(body.length/67);}
 return n<=160?1:Math.ceil(n/153);
}
function createCleaningUsage(db){
 const action=async(s,op,p)=>{if(!s?.salonId||!s.conversationId)throw fail('CLEANING_USAGE_SCOPE_REQUIRED');const r=await db.rpc('cleaning_usage_action',{p_salon:s.salonId,p_conversation:s.conversationId,p_action:op,p_payload:p,p_actor:null});if(r.error)throw fail('CLEANING_USAGE_UNAVAILABLE');return r.data;};
 return {async profile(salonId){const r=await db.rpc('cleaning_usage_action',{p_salon:salonId,p_conversation:null,p_action:'profile',p_payload:{},p_actor:null});if(r.error)throw fail('CLEANING_USAGE_UNAVAILABLE');return r.data;},async run(s,kind,operation,body,call){
  for(let attempt=0;;attempt++){
   const p={kind,operation,...(body===undefined?{}:{body,segments:smsSegments(body)})};
   const claim=await action(s,'reserve',p);
   if(attempt>0&&kind==='completion'&&claim?.deferred_busy)return {deferred_busy:true};
   if(!claim?.allowed)throw fail('CLEANING_USAGE_BLOCKED');
   let result;
   try{result=await call(claim);}
   catch(error){
    if(kind==='completion'&&error.code==='INBOX_RETELL_STORAGE_BUSY'&&error.status===503){
     const next=await action(s,'finish',{kind,operation,status:'rejected_busy'});
     if(attempt>=2||!next?.retry_operation)throw error;
     await new Promise(resolve=>setTimeout(resolve,attempt===0?1200:3000));
     // The DB rechecks capacity, consent, generation, live turn, revision
     // and absence of tool results before accepting the replacement key.
     operation=next.retry_operation;
     continue;
    }
    try{await action(s,'finish',{kind,operation,status:'uncertain'});}catch{/* reservation remains spent */}
    throw error;
   }
   // A failed persistence acknowledgement is never a reason to call again.
   await action(s,'finish',{kind,operation,status:'accepted'});
   return result;
  }
 }};
}
module.exports={createCleaningUsage,smsSegments};
