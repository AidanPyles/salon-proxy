// Read-only evidence ports only. No send/book/retry capability is accepted here.
const { createHash } = require('node:crypto');
function error(code,status=409){return Object.assign(new Error(code),{code,status});}
function createReconciler({repository,evidenceProvider}){
 return {
  list:(salon,conversation,user)=>repository.reconcile(salon,conversation,'list',{user}),
  async resolve({salon,conversation,user,operation,requestId,reference}){
   if(typeof reference!=='string'||!/^[A-Za-z0-9_.:-]{0,200}$/.test(reference))throw error('INBOX_INVALID_EVIDENCE_REFERENCE',400);
   const snapshot=await repository.reconcile(salon,conversation,'list',{user});
   const action=snapshot.actions.find(a=>a.operation===operation);
   // Durable RPC owns idempotency; missing action may be a successful prior resolution.
   let proof=null;
   if(action&&evidenceProvider){try{proof=await evidenceProvider.lookup({salon,conversation,operation,kind:action.kind,reference});}catch{ /* missing/timeout evidence never implies not performed */ }}
   let outcome='unresolved',evidence={reference,source:'unavailable'};
   if(proof?.verified===true&&proof.salon_id===salon&&proof.conversation_id===conversation&&proof.operation===operation&&proof.kind===action?.kind&&
      ['accepted','sent','delivered','failed','undelivered','confirmed','not_performed'].includes(proof.outcome)&&
      (proof.outcome!=='not_performed'||proof.authoritativeNegative===true)){
    const providerId=proof.provider_id||'';
    if(typeof providerId==='string'&&/^[A-Za-z0-9_.:-]{0,200}$/.test(providerId)){
     outcome=proof.outcome;
     // Persist only references and digest of the minimised evidence, not customer data.
     evidence={salon_id:salon,conversation_id:conversation,operation,kind:action.kind,verified:true,provider_id:providerId,
      account:proof.account||null,terminal_negative:proof.authoritativeNegative===true,reference,source:'provider_lookup',checked_at:new Date().toISOString()};
     evidence.digest=createHash('sha256').update(JSON.stringify({...evidence,outcome})).digest('hex');
    }
   }
   return repository.reconcile(salon,conversation,'resolve',{user,operation,request_id:requestId,outcome,evidence});
  }
 };
}
module.exports={createReconciler};
