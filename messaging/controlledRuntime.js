const {createExecutor}=require('./controlledMessaging');
const {createChatRepository,createMockChatAdapter}=require('./retellChatMockAdapter');
const {createReconciler}=require('./operatorReconciliation');
const {reportOperationFailure}=require('./operationDiagnostics');
function createControlledRuntime({enabled=false,repository,supabase,salonIds=[],transport,sms,booking,googleEvidence,finalizeReply,cleaningRuntime,cleaningSalonIds=[],recordDiagnostic=()=>{}}){
 const cleaningSet=new Set(cleaningSalonIds),chatRepository=createChatRepository(supabase);
 // Empty list in the normal server. Other tenants retain their existing path.
 const finish=cleaningRuntime&&cleaningSet.size?async args=>{
  if(cleaningSet.has(args.salonId))return cleaningRuntime.finalizeReply(args);
  if(finalizeReply)return finalizeReply(args);
  return chatRepository.action(args.salonId,args.conversationId,'turn_finish',{session_id:args.sessionId,turn_id:args.turnId,body:args.body});
 }:finalizeReply;
 const chat=enabled&&transport&&booking?createMockChatAdapter({enabled:true,allowExternal:transport.mode==='external',repository:chatRepository,controlRepository:repository,transport,booking,finalizeReply:finish,recordDiagnostic}):undefined;
 const reconciler=createReconciler({repository,evidenceProvider:{lookup:input=>input.kind==='sms'?sms?.lookup(input):googleEvidence?.lookup(input)}});
 let running=false;
 const guardedChat=chat?{...chat,async resume(args){
  const current=await repository.action(args.salonId,args.conversationId,'get');
  if(sms?.isAllowed&&!sms.isAllowed(current.conversation.customer_number))throw Error('INBOX_TEST_RECIPIENT_REQUIRED');
  return chat.resume(args);
 }}:undefined;
 return {chatAdapter:guardedChat,reconciler,
  async tick(){
   if(!enabled||running)return {disabled:!enabled};running=true;
   try{
    const candidates=await repository.provider(null,null,'candidates',{salons:salonIds});
    for(const c of candidates){
     if(sms?.isAllowed&&!sms.isAllowed(c.customer))continue;
     // Receipts/leases reject duplicate work across processes. Never retry an
     // uncertain turn/send; tick only considers queued work and ready sessions.
     try{if(chat&&c.session_id&&c.message_id)await chat.reply({salonId:c.salon_id,conversationId:c.conversation_id,sessionId:c.session_id,messageId:c.message_id});}catch(e){reportOperationFailure(recordDiagnostic,'dispatch_ai',e,c.message_id);}
     if(sms&&c.operation&&(!sms.canSend||sms.canSend(c.customer)))try{await createExecutor(repository,sms).send(c.salon_id,c.conversation_id,c.operation);}catch(e){reportOperationFailure(recordDiagnostic,'dispatch_sms',e,c.operation);}
    }
    return {checked:candidates.length};
   }catch(e){reportOperationFailure(recordDiagnostic,'dispatch_candidates',e);throw e;}finally{running=false;}
  }
 };
}
module.exports={createControlledRuntime};
