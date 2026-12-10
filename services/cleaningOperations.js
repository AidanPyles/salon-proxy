const {fail}=require('./cleaningPricing');
function createCleaningOperations(db){
 async function action(s,action,payload={},actor=null){
  const {data,error}=await db.rpc('cleaning_launch_action',{p_salon:s.salonId,p_conversation:s.conversationId||null,p_action:action,p_payload:payload,p_actor:actor});
  if(error)throw fail(/CLEANING_[A-Z_]+/.exec(error.message||'')?.[0]||'CLEANING_REVIEW_UNAVAILABLE',503);
  if(action==='list'){
   const result=await db.rpc('cleaning_staff_action',{p_salon:s.salonId,p_action:'list',p_payload:{conversation_id:s.conversationId||null},p_actor:actor});
   if(result.error)throw fail('CLEANING_STAFF_REVIEW_UNAVAILABLE',503);
   return {...data,staff_notifications:result.data};
  }
  return data;
 }
 return {action,record:(s,issue)=>action(s,'record',issue),
  context:s=>action(s,'context',{generation:s.generation}),
  savePlan:(s,plan)=>action(s,'plan_save',{generation:s.generation,plan}),
  getPlan:(s,turnId)=>action(s,'plan_get',{generation:s.generation,turn_id:turnId})};
}
module.exports={createCleaningOperations};
