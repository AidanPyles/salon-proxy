// No SDKs, configuration reads or side effects at construction. The normal server
// explicitly mounts this CLOSED. Ports must be bound/reviewed before activation.
const {createPricingRepository,createPricingService,hash,fail}=require('./cleaningPricing');
const {createChatRepository,createMockChatAdapter}=require('../messaging/retellChatMockAdapter');
const {createRepository}=require('../messaging/controlledMessaging');
const {createPricingSessionAuthorizer,createCleaningQuoteTools}=require('./cleaningQuoteTools');
const {createCustomerApprovalEvidence,createApprovalEvidenceRepository,renderPresentation}=require('./cleaningApprovalEvidence');
const {createCleaningOperations}=require('./cleaningOperations');
const {policyReply,flagUnknown}=require('./cleaningQuoteQuestions');
const {responsePlan}=require('./cleaningResponsePlan');
const {appointmentLabel,durationLabel,moneyLabel,paymentLabel}=require('./cleaningCustomerCopy');
const {formatAddress}=require('./cleaningAddress');
function createCleaningCustomerRuntime({supabase,enabled=false,leadContext,serviceArea,availability,provider,allowSynthetic=false,jobNotifications,bookingEnabled=false,authorizeProductionBooking,recordDiagnostic=()=>{},waitlistRepository,operatingMode=async()=>'booking',languageInterpretation=false}){
 const repository=createPricingRepository(supabase),chat=createChatRepository(supabase),operations=createCleaningOperations(supabase);
 const pricing=createPricingService({repository,allowSynthetic,quoteContext:async(salonId,{conversationId,input})=>({operatingMode:await operatingMode(),coverageVerified:typeof serviceArea==='function'&&await serviceArea({salonId,conversationId},input.serviceAddress,{quoteOnly:await operatingMode()==='waitlist'})===true,completedVisits:(await operations.action({salonId,conversationId},'visit_count')).completed_visits})}),authorize=createPricingSessionAuthorizer(chat);
 const interpretation=languageInterpretation?require('./cleaningInterpretation').createInterpretation({db:supabase,operations,pricingRepository:repository}):null;
 const approval=createCustomerApprovalEvidence({repository:createApprovalEvidenceRepository(supabase),pricingRepository:repository,interpret:interpretation?async(s,c)=>{
  const record=await interpretation.read(s);if(record?.message_id!==c.message.id)throw fail('CLEANING_STALE_EVIDENCE',409);
  return require('./cleaningInterpretation').approvalDecision(record,c.presentation);
 }:undefined,render:async(...args)=>(await operatingMode())==='waitlist'?require('./cleaningWaitlistAi').renderWaitlistQuote(...args):renderPresentation(...args)});
 const waitlist=waitlistRepository&&require('./cleaningWaitlistAi').createWaitlistAi({repository:waitlistRepository,approval,operations,interpretation});
 const gate=()=>{if(!enabled)throw fail('CLEANING_TOOLS_DISABLED',503);};
 const ctx=s=>operations.context(s);
 const parseChanges=require('./cleaningCustomerAnswers').parseCustomerAnswers;
 const evidence={...approval,
  async quoteRequestId(s){const context=await ctx(s);return context.turn_id;},
  async scopeChanges(s,changes){if(interpretation)throw fail('CLEANING_USE_INTERPRETATION',409);const c=await ctx(s),parsed=parseChanges(c.message?.body,c.question);
   if(!parsed||hash(changes)!==hash(parsed))throw fail('CLEANING_SCOPE_EVIDENCE_REQUIRED',403);return parsed;}
 };
 const services=createCleaningQuoteTools({repository,pricing,authorize,leadContext:async s=>{
  if(typeof leadContext!=='function')throw fail('CLEANING_LEAD_BINDING_REQUIRED',503);return leadContext(s);
 },evidence,availability,provider,bookingEnabled:enabled&&(provider?.mode==='mock'||bookingEnabled),authorizeProductionBooking,requireAddress:true,operatingMode,serviceArea,operations,jobNotifications,recordDiagnostic});
 async function collectAddress(s){const c=await ctx(s),changes=parseChanges(c.message?.body,c.question);if(!changes)return;
  const prior=await repository.action(s.salonId,'scope_get',{conversation_id:s.conversationId});
  if(Object.entries(changes).some(([k,v])=>hash(prior.input[k]??null)!==hash(v)))await repository.action(s.salonId,'scope',{conversation_id:s.conversationId,expected_revision:prior.revision,input:require('./cleaningCustomerAnswers').mergeScopeInput(prior.input,changes)});
 }
 return {operations,async execute(name,input){gate();const s=await authorize(input);await ctx(s);
  let interpreted;
  if(interpretation&&['get_lead_context','check_cleaning_availability','record_cleaning_approval','update_cleaning_scope'].includes(name)){
   // Initialize saved form facts before applying semantic patches. The initial
   // form event is not a customer SMS and cannot authorize any action.
   const before=await services.execute('get_lead_context',input);
   await operations.action(s,'begin_visit',{generation:s.generation});
   try{
    const inWaitlist=await operatingMode()==='waitlist';
    const pending=input.interpretation?.intent==='question'&&waitlistRepository&&inWaitlist
     ?await waitlistRepository.action(s.salonId,'ai_state',{conversation_id:s.conversationId,generation:s.generation}):null;
    const qualifying=name==='get_lead_context'&&inWaitlist;
    interpreted=await interpretation.ingest(s,input.interpretation,pending?.stage==='quote_interest'&&pending.quote_interest==='pending',
     qualifying?before.missing_fields:null);
   }catch(error){
    if(error.code!=='CLEANING_BOOKING_SCOPE_LOCKED')throw error;
    const c=await ctx(s),review=await operations.record(s,{kind:'owner_review',code:'CUSTOMER_REQUEST',operation:c.message?.id||c.turn_id});
    const r={status:'owner_review',review_id:review.id,reason:'existing_booking_change',clarification_question:'Our team has your change request. Your current booking stays unchanged until we confirm the update.'};await operations.savePlan(s,{body:r.clarification_question});return r;
   }
   if(interpreted?.result.intent==='revoke_consent')throw fail('CLEANING_HANDLING_BLOCKED',403);
   if(interpreted?.escalated){const r={status:'owner_review',reason:'interpretation_review',clarification_question:"Our team needs to help clarify your request. No appointment is confirmed; we'll keep your details for review."};await operations.savePlan(s,{body:r.clarification_question});return r;}
   if(interpreted&&(interpreted.result.changed||interpreted.result.pending.length)&&name!=='get_lead_context'){
    const r=await services.execute('get_lead_context',input);r.clarification_question=require('./cleaningInterpretation').clarification(interpreted.result,r.missing_fields,r.known_answers,await operatingMode())||r.clarification_question;
    await operations.savePlan(s,r.missing_fields.length?{body:r.clarification_question}:{body:'Your details have changed. I need to prepare a new quote before you approve it.'});
    return {...r,status:'scope_updated'};
   }
  }
  // Resolve the actual customer message, not an LLM assertion or transcript.
  if(name==='get_lead_context'){
   if(!interpretation)await services.execute(name,input);
   const current=await ctx(s);
   if(current.owner_change_requested){const result={status:'owner_review',reason:'existing_booking_change',missing_fields:[],clarification_question:'Our team has your change request. Your current booking stays unchanged until we confirm the update.'};await operations.savePlan(s,{body:result.clarification_question});return result;}
   // The durable RPC interprets only this authorized turn's actual inbound text.
   if(!interpretation)await operations.action(s,'begin_visit',{generation:s.generation});
   try{if(!interpretation)await collectAddress(s);}catch(error){
    if(error.code!=='CLEANING_BOOKING_SCOPE_LOCKED')throw error;
    const context=await ctx(s),review=await operations.record(s,{kind:'owner_review',code:'REVIEW_REQUIRED',operation:context.turn_id});
    const result={status:'owner_review',review_id:review.id,reason:'existing_booking_change',missing_fields:[],clarification_question:'Your current booking is unchanged. Our team has your change request.'};
    await operations.savePlan(s,{body:result.clarification_question});return result;
   }
  }
  if(interpretation&&name==='calculate_cleaning_quote'){
   const record=await interpretation.read(s);
   interpreted=record;
   if(record?.result.pending.length||record?.result.issues.length){const known=(await repository.action(s.salonId,'scope_get',{conversation_id:s.conversationId})).input;const r={status:'missing_information',missing_fields:record.result.pending,clarification_question:require('./cleaningInterpretation').clarification(record.result,record.result.pending,known,await operatingMode())||'Could you clarify that last detail before I calculate the price?'};await operations.savePlan(s,{body:r.clarification_question});return r;}
  }
  let result;try{
   const mode=await operatingMode();
   if(mode==='waitlist'&&['book_cleaning','record_cleaning_approval'].includes(name))throw fail('CLEANING_WAITLIST_ONLY',409);
   if(mode==='waitlist'&&name==='check_cleaning_availability'){
    if(!waitlist)throw fail('CLEANING_WAITLIST_UNAVAILABLE');
    const q=await repository.action(s.salonId,'quote',{conversation_id:s.conversationId,quote_id:input.quote_id});
    result=await waitlist.respond(s,q);
   }else
   if(name==='book_cleaning'){
    // Reuse the same durable mutation lease/tool receipt as the phone launcher.
    // Per-call closure carries only the already-authenticated input; no new chat
    // is created, and takeover/STOP serialize with externally accepted work.
    const guard=createMockChatAdapter({enabled:true,repository:chat,controlRepository:createRepository(supabase),transport:{mode:'mock'},recordDiagnostic,
     booking:{mode:'mock',authorize:async()=>{await evidence.bookingOperation(s,input.approval_id);return {allowed:true};},book:async()=>services.execute(name,input)}});
    result=await guard.book(input);
   }else result=await services.execute(name,input);
  }catch(error){
   if(error.code!=='GOOGLE_RECONNECT_REQUIRED')throw error;
   result={status:'owner_review',reason:'google_reconnect_required',clarification_question:'I can\'t check the calendar right now. Our team needs to help; your appointment isn\'t confirmed yet.'};
  }
  if(!interpretation&&name==='get_lead_context'&&result.missing_fields?.[0]==='condition'){
   const {questions}=require('./cleaningBusinessRules');
   const last=(await ctx(s)).question;
   if(last===questions.condition||last===questions.conditionDetail)result.clarification_question=questions.conditionDetail;
  }
  if(interpretation&&name==='get_lead_context'&&interpreted){
   // During comparison the pricing engine supplies the service-choice prompt
   // after any missing inputs. A stale pending service field must not replace it.
   const pending=result.known_answers?.compareServices?interpreted.result.pending.filter(k=>k!=='serviceCode'):interpreted.result.pending;
   result.missing_fields=[...new Set([...(result.missing_fields||[]),...pending])];
   if(interpreted.result.issues.length&&!result.missing_fields.length)result.missing_fields=['interpretation'];
   result.clarification_question=require('./cleaningInterpretation').clarification({...interpreted.result,pending},result.missing_fields,result.known_answers,await operatingMode())||result.clarification_question||'Could you clarify that last detail before I calculate the price?';
  }
  result.operating_mode=await operatingMode();
  if(result.status==='uncertain')await operations.record(s,{kind:'booking_uncertain',code:'OUTCOME_UNCERTAIN',operation:input.approval_id||input.quote_id});
  const context=await ctx(s);
  let explanation;
  if(result.operating_mode==='waitlist'&&interpretation){
   const topic=interpreted?.result.topic;
   if(name==='get_lead_context'&&result.status==='ready'&&result.missing_fields.length){
    const policy=topic?(await repository.action(s.salonId,'active'))?.policy:null;
    const reply=policyReply(interpreted?.result,policy,{skip:['compare_services'],resume:result.clarification_question});
    await flagUnknown(s,interpreted,operations,reply);
    result.clarification_question=require('./cleaningInterpretation').qualificationPrompt(result,interpreted,context.question,policy,reply);
   }
   if(name==='calculate_cleaning_quote'&&result.status==='quoted'&&topic){
    // The quote itself already includes price, recurrence, invoice and validity.
    const version=await repository.action(s.salonId,'active');
    if(version?.id===result.pricing_version)explanation=await flagUnknown(s,interpreted,operations,
     policyReply(interpreted.result,version.policy,{skip:['compare_services','price_breakdown','recurring_rate','payment','validity']}));
   }
  }
  let prior=await operations.getPlan(s,context.turn_id)||{};
  if(name==='record_cleaning_approval'&&result.status==='not_verified'){
   const p=await createApprovalEvidenceRepository(supabase).action(s,'read',{quote_id:input.quote_id});prior={slotIds:p.presentation.slots.map(v=>v.id)};
  }
  let plan=responsePlan(name,result,input,prior);
  if(plan.kind==='quote'&&explanation)plan.explanation=explanation;
  if(result.status==='confirmed'&&result.appointment_id){const q=await repository.action(s.salonId,'quote',{conversation_id:s.conversationId,quote_id:input.quote_id}),slot=await repository.action(s.salonId,'slot',{conversation_id:s.conversationId,quote_id:q.id,slot_id:input.slot_id});
   plan={body:`${q.terms.test_only?'TEST ONLY. ':''}Your cleaning is booked for ${appointmentLabel(slot.start_at)} at ${formatAddress(q.terms.inputs.serviceAddress)}. ${moneyLabel(q.terms.amount_cents)}${q.terms.flat_rate?' for the agreed scope':` for ${durationLabel(q.terms.required_duration_minutes)}`}.${paymentLabel(q.terms)} We look forward to helping!`};
  }
  if(Object.keys(plan).length){const state=await repository.action(s.salonId,'scope_get',{conversation_id:s.conversationId});await operations.savePlan(s,{...plan,scope_revision:state.revision});}
  return result;
 },async finalizeReply({salonId,conversationId,sessionId,turnId}){gate();
  const current=await chat.action(salonId,conversationId,'mapping');
  // Read the session generation server-side; never accept it from a tool body.
  const {data,error}=await supabase.rpc('cleaning_launch_generation',{p_salon:salonId,p_conversation:conversationId,p_session:sessionId});
  if(error||!Number.isSafeInteger(data))throw fail('CLEANING_SESSION_REQUIRED',403);
  const s={salonId,conversationId,generation:data,...current},plan=await operations.getPlan(s,turnId);
  if(!plan)throw fail('CLEANING_RESPONSE_REQUIRED',409);
  if(plan.kind)return approval.present(s,{...plan,operationId:turnId});
  if(typeof plan.body!=='string'||!plan.body.trim()||plan.body.length>1600)throw fail('CLEANING_RESPONSE_REQUIRED',409);
  if(plan.waitlist)return waitlist.finish(s,{session_id:sessionId,turn_id:turnId,body:plan.body});
  return chat.action(salonId,conversationId,'turn_finish',{session_id:sessionId,turn_id:turnId,body:plan.body});
 },booking:{mode:'mock',readState:async()=>({status:'pending'}),authorize:async()=>({allowed:false}),book:async()=>{throw fail('CLEANING_PRODUCTION_BOOKING_BLOCKED',503);}},
 status:{enabled,productionBooking:enabled&&bookingEnabled,customerConsent:'review_required'}};
}
module.exports={createCleaningCustomerRuntime};
