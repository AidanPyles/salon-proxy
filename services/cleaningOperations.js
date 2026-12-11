const {fail}=require('./cleaningPricing');
function createCleaningOperations(db){
 async function action(s,action,payload={},actor=null){
  if(action.startsWith('change_')){if(!api.changes)throw fail('CLEANING_CHANGES_UNAVAILABLE',503);return api.changes.execute(s,actor,action,payload);}
  if(action==='review_job_details'){
   const result=await db.rpc('cleaning_job_details_action',{p_salon:s.salonId,p_action:'review',p_payload:payload,p_actor:actor});
   if(result.error)throw fail(/CLEANING_[A-Z_]+/.exec(result.error.message||'')?.[0]||'CLEANING_JOB_DETAILS_REQUIRED',409);
   return result.data;
  }
  const {data,error}=await db.rpc('cleaning_launch_action',{p_salon:s.salonId,p_conversation:s.conversationId||null,p_action:action,p_payload:payload,p_actor:actor});
  if(error)throw fail(/CLEANING_[A-Z_]+/.exec(error.message||'')?.[0]||'CLEANING_REVIEW_UNAVAILABLE',503);
  if(action==='list'){
   const result=await db.rpc('cleaning_staff_action',{p_salon:s.salonId,p_action:'list',p_payload:{conversation_id:s.conversationId||null},p_actor:actor});
   if(result.error)throw fail('CLEANING_STAFF_REVIEW_UNAVAILABLE',503);
   const changes=await db.rpc('cleaning_booking_change_action',{p_salon:s.salonId,p_action:'list',p_payload:{},p_actor:actor});
   if(changes.error)throw fail('CLEANING_CHANGE_UNAVAILABLE',503);
   const scoped=changes.data||{};for(const k of ['changes','change_candidates'])if(s.conversationId)scoped[k]=(scoped[k]||[]).filter(x=>x.conversation_id===s.conversationId);
   for(const item of data.items||[]){const revision=(scoped.changes||[]).find(c=>c.id===item.operation&&c.status==='completed');if(revision&&item.kind!=='cleaner_notification'){item.resolved_at=revision.completed_at;item.resolved_by=revision.completed_by;}}
   return {...data,staff_notifications:result.data,...scoped,change_capabilities:api.changes?.capabilities||{applyEnabled:false,presentationSendingEnabled:false}};
  }
  return data;
 }
 const api={action,record:(s,issue)=>action(s,'record',issue),
  context:s=>action(s,'context',{generation:s.generation}),
  savePlan:(s,plan)=>action(s,'plan_save',{generation:s.generation,plan}),
  getPlan:(s,turnId)=>action(s,'plan_get',{generation:s.generation,turn_id:turnId})};return api;
}
module.exports={createCleaningOperations};
