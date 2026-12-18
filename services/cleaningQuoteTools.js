// Retell-independent contracts; providers and authenticated session/evidence ports
// must be injected. Default has no live booking implementation.
const {createHash}=require('node:crypto');
const {hash,fail}=require('./cleaningPricing');
const {checkBookingSlot}=require('./cleaningBookingRules');
const terms=q=>({...q.terms,status:'quoted',quote_id:q.id,pricing_version:q.version_id,scope_revision:q.scope_revision,expires_at:q.expires_at});
function createPricingSessionAuthorizer(chatRepository){return async input=>{
 if(!input||typeof input.chat_id!=='string'||input.chat_id.length>200||typeof input.session_key!=='string'||! /^[a-f0-9]{64}$/.test(input.session_key)||['salon_id','tenantId','locationId','conversation_id','generation'].some(k=>Object.hasOwn(input,k)))throw fail('CLEANING_SESSION_REQUIRED',403);
 const c=await chatRepository.action(null,null,'tool_context',{chat_id:input.chat_id,capability_hash:createHash('sha256').update(input.session_key).digest('hex')});
 return {salonId:c.salon_id,conversationId:c.conversation_id,generation:c.generation,tenantId:c.tenantId,locationId:c.locationId};
};}
function createCleaningQuoteTools({repository,pricing,authorize,leadContext,evidence,availability,provider,bookingEnabled=false,authorizeControlledCalendarTest,authorizeProductionBooking,recordDiagnostic=()=>{},requireAddress=false,serviceArea,operations,jobNotifications,operatingMode=async()=>'booking'}){
 async function scope(input){const s=await authorize(input);if(!s?.salonId||!s.conversationId||!Number.isSafeInteger(s.generation))throw fail('CLEANING_SESSION_REQUIRED',403);return s;}
 const args=(s,extra)=>({conversation_id:s.conversationId,...extra});
 const action=(s,name,p)=>repository.action(s.salonId,name,args(s,p));
 async function current(s,id){const q=await action(s,'quote',{quote_id:id});const state=await action(s,'scope_get');if(!['issued','accepted','booked'].includes(q.status)||q.scope_revision!==state.revision||Date.parse(q.expires_at)<=Date.now())throw fail('CLEANING_STALE_QUOTE',409);return q;}
 async function execute(name,input){
  let s=await scope(input);
  if(name==='request_owner_review'){
   if(!operations)throw fail('CLEANING_REVIEW_UNAVAILABLE',503);
   const receipt=await operations.record(s,{kind:'owner_review',code:'CUSTOMER_REQUEST',issue:'owner_requested',operation:await evidence.quoteRequestId(s)});
   return {status:'requested',review_id:receipt.id};
  }
  if(name==='get_lead_context'){const lead=await leadContext(s),active=await repository.action(s.salonId,'active');let state;try{state=await action(s,'scope_get');}catch(e){if(e.code!=='CLEANING_SCOPE_REQUIRED')throw e;state=await action(s,'scope',{input:active?.policy?.schema===2?require('./cleaningBusinessRules').leadInputs(lead):lead.quoteInputs});}
   if(active?.policy?.schema===2){
    const result=state.input.compareServices?await pricing.compare(s.salonId,{conversationId:s.conversationId,input:state.input,version:active}):
     require('./cleaningBusinessRules').evaluate(active.policy,state.input,{mode:'preview',completedVisits:0,operatingMode:await operatingMode()});
    return {status:result.status==='owner_review'?'owner_review':'ready',reason:result.reason,scope_revision:state.revision,known_answers:{...lead.answers,...state.input},ranges:lead.ranges??{},missing_fields:result.missing_fields||[],clarification_question:result.clarification_question||''};
   }
   const missing=['serviceCode','sizeSqFt','extras','frequencyCode'].filter(k=>state.input[k]==null||state.input[k]==='');const labels={serviceCode:'Which cleaning service do you need?',sizeSqFt:'What\'s the home\'s exact square footage? I need a number rather than a range to price it accurately.',extras:'Would you like any extras? You can say none.',frequencyCode:'How often would you like cleaning?'};
   if(requireAddress&&!require('./cleaningAddress').addressStatus(state.input.serviceAddress).complete){missing.push('serviceAddress');labels.serviceAddress=require('./cleaningAddress').addressQuestion;}
   return {status:'ready',scope_revision:state.revision,known_answers:{...lead.answers,...state.input},ranges:lead.ranges??{},missing_fields:missing,clarification_question:labels[missing[0]]||''};
  }
  if(name==='update_cleaning_scope'){
   // The evidence adapter must return a trusted normalized PATCH from the current
   // persisted customer turn, not authorize model-supplied arbitrary changes.
   const changes=await evidence.scopeChanges(s,input.changes);if(hash(changes)!==hash(input.changes))throw fail('CLEANING_SCOPE_EVIDENCE_REQUIRED',403);
   const prior=await action(s,'scope_get');if(prior.revision!==input.scope_revision)throw fail('CLEANING_STALE_SCOPE');
   if(!changes||Object.keys(changes).some(k=>![...require('./cleaningExtras').fields,'serviceCode','sizeSqFt','sizeRange','bedrooms','bedroomRange','fullBathrooms','halfBathrooms','bathroomTotal','linenBedCount','cleanLinensProvided','condition','wholeHome','extras','frequencyCode','serviceAddress','refrigeratorWillBeEmpty','reviewFlags'].includes(k)))throw fail('CLEANING_INVALID_INPUT');
   if(changes.serviceAddress!==undefined)require('./cleaningAddress').normalizeAddress(changes.serviceAddress);
   const state=await action(s,'scope',{expected_revision:prior.revision,input:require('./cleaningCustomerAnswers').mergeScopeInput(prior.input,changes)});return {status:'updated',scope_revision:state.revision};
  }
  if(name==='calculate_cleaning_quote'){
   const state=await action(s,'scope_get');
   if(requireAddress&&await operatingMode()!=='waitlist'){
    const a=require('./cleaningAddress').addressStatus(state.input.serviceAddress);
    if(!a.complete)return {status:'missing_information',reason:'incomplete_service_address',missing_fields:['serviceAddress'],clarification_question:require('./cleaningAddress').addressQuestionFor(state.input.serviceAddress)};
    if(!serviceArea||await serviceArea(s,a.address)!==true)return {status:'owner_review',reason:'service_area_unconfirmed'};
   }
   const q=await pricing.quote(s.salonId,{conversationId:s.conversationId,requestId:await evidence.quoteRequestId(s),input:state.input,expectedScopeRevision:input.scope_revision});return q.id?terms(q):q;
  }
  const q=name==='book_cleaning'?await action(s,'quote',{quote_id:input.quote_id}):await current(s,input.quote_id);
  if(name==='check_cleaning_availability'){
   if(requireAddress&&!require('./cleaningAddress').addressStatus(q.terms.inputs?.serviceAddress).complete)return {status:'missing_information',missing_fields:['serviceAddress'],clarification_question:require('./cleaningAddress').addressQuestionFor(q.terms.inputs?.serviceAddress)};
   if(evidence.acceptQuote){const decision=await evidence.acceptQuote(s,q);if(decision.status!=='approved')return decision;}
   else{const message=await evidence.quoteAcceptance(s,q);if(!message)throw fail('CLEANING_CUSTOMER_EVIDENCE_REQUIRED',403);await action(s,'accept',{quote_id:q.id,message_id:message});}
   if(q.terms.pricing_schema===2&&(!q.terms.scheduling?.availabilityConfirmed||!q.terms.scheduling.startDate||!q.terms.scheduling.durationsReviewed||!q.terms.scheduling.breaksConfirmed))return {status:'owner_review',reason:'cleaner_review_required'};
   let list=await availability.list(s,{...q.terms,quote_id:q.id});if(!Array.isArray(list)||list.length>30)throw fail('CLEANING_INVALID_AVAILABILITY');
   if(q.terms.pricing_schema===2){if(typeof availability.constraints!=='function')return {status:'owner_review',reason:'scheduling_evidence_required'};
    const filtered=[];for(const slot of list){const constraints=await availability.constraints(s,{...q.terms,...slot});if(checkBookingSlot(q.terms,slot,constraints).allowed)filtered.push(slot);}list=filtered;}
   s=await scope(input);const saved=await action(s,'slots',{quote_id:q.id,slots:list});return {status:saved.slots.length?'available':'unavailable',quote_id:q.id,required_duration_minutes:q.terms.required_duration_minutes,slots:saved.slots.map(v=>({slot_id:v.id,start:v.start_at,end:v.end_at})),test_only:q.terms.test_only};
  }
  if(name==='record_cleaning_approval'){
   const slot=await action(s,'slot',{quote_id:q.id,slot_id:input.slot_id});let a;
   if(evidence.approveBooking){const decision=await evidence.approveBooking(s,q,slot);if(decision.status!=='approved')return {selected_slot_id:'',...decision};a=decision.approval;}
   else{const message=await evidence.finalApproval(s,q,slot);if(!message)throw fail('CLEANING_CUSTOMER_EVIDENCE_REQUIRED',403);a=await action(s,'approve',{quote_id:q.id,slot_id:slot.id,message_id:message});}return {status:'approved',approval_id:a.id,quote_id:q.id,slot_id:slot.id};
  }
  if(name==='book_cleaning'){
   if(requireAddress){const a=require('./cleaningAddress').normalizeAddress(q.terms.inputs?.serviceAddress);if(!serviceArea||await serviceArea(s,a)!==true)throw fail('CLEANING_SERVICE_AREA_UNCONFIRMED',409);}
   // No HTTP/env switch enables real providers. A local operator harness can
   // inject a narrowly scoped authorization for synthetic terms only; all normal
   // callers retain the default production block and the original mock behavior.
   if(!bookingEnabled||!provider)throw fail('CLEANING_PRODUCTION_BOOKING_BLOCKED',503);
   if(provider.mode!=='mock'&&!(provider.mode==='controlled_calendar_test'&&q.terms.test_only===true
     &&typeof authorizeControlledCalendarTest==='function'&&await authorizeControlledCalendarTest(s,q)===true)&&!(provider.mode==='production_google'&&q.terms.test_only===false&&typeof authorizeProductionBooking==='function'&&await authorizeProductionBooking(s,q)===true))throw fail('CLEANING_PRODUCTION_BOOKING_BLOCKED',503);
   const slot=await action(s,'slot',{quote_id:q.id,slot_id:input.slot_id});
   const operation=await evidence.bookingOperation(s,input.approval_id);if(!operation)throw fail('CLEANING_CUSTOMER_EVIDENCE_REQUIRED',403);
   // Existing confirmed receipt returns its saved terms, never today's settings.
   const lookup=await action(s,'booking_lookup',{quote_id:q.id,operation_id:operation});if(lookup)return lookup.status==='confirmed'?{...lookup.terms,status:'confirmed',appointment_id:lookup.provider_reference}: {status:'uncertain'};
   await current(s,input.quote_id);let capacityEvidence;
   if(q.terms.pricing_schema===2){const constraints=typeof availability.constraints==='function'?await availability.constraints(s,{...q.terms,start_at:slot.start_at,end_at:slot.end_at}):null;
    const check=checkBookingSlot(q.terms,slot,constraints);capacityEvidence=constraints&&{travelBeforeMinutes:constraints.travelBeforeMinutes,travelAfterMinutes:constraints.travelAfterMinutes};if(!check.allowed)return {status:'owner_review',reason:check.reason};}
   if(!await availability.recheck(s,{...q.terms,start_at:slot.start_at,end_at:slot.end_at}))return {status:'conflict'};
   s=await scope(input);const reservation=await action(s,'reserve',{quote_id:q.id,slot_id:slot.id,approval_id:input.approval_id,operation_id:operation,generation:s.generation,capacity_evidence:capacityEvidence});
   if(reservation.status!=='reserved'||!reservation.claimed)return {status:'uncertain'};
   let result;try{await scope(input);result=await provider.book(s,{...q.terms,start_at:slot.start_at,end_at:slot.end_at,operation_id:operation});if(!result?.id)throw Error();}
   catch(error){require('../messaging/operationDiagnostics').reportOperationFailure(recordDiagnostic,'booking_mutation',error,operation);await action(s,'finish',{quote_id:q.id,operation_id:operation,status:'uncertain'});
    if(operations&&error.code==='GOOGLE_RECONNECT_REQUIRED')await operations.record(s,{kind:'google_reconnect',code:'GOOGLE_RECONNECT_REQUIRED',operation});
    return {status:'uncertain'};}
   const saved=await action(s,'finish',{quote_id:q.id,operation_id:operation,status:'confirmed',provider_reference:result.id});
   if(jobNotifications)try{await jobNotifications.recordVerifiedChange({salonId:s.salonId,bookingId:saved.id});}catch{if(operations)try{await operations.record(s,{kind:'cleaner_notification',code:'TOOL_FAILED',operation:saved.id});}catch{recordDiagnostic({stage:'cleaner_notification_persistence',correlation_id:saved.id,code:'CLEANING_STAFF_STORAGE_UNAVAILABLE'});}}
   await scope(input);return {...saved.terms,status:'confirmed',appointment_id:saved.provider_reference,quote_id:q.id};
  }
  throw fail('CLEANING_UNKNOWN_TOOL',404);
 }
 return {async execute(name,input){
  try{
   const r=await execute(name,input);
   // A missing answer is a normal clarification. An explicit business exception
   // still wins even when there are other fields left to collect.
   if(operations&&['owner_review','pricing_unconfigured','uncertain','conflict','unavailable'].includes(r?.status)){
    const s=await scope(input),review=['owner_review','pricing_unconfigured'].includes(r.status);
    const qualification=review&&['get_lead_context','calculate_cleaning_quote'].includes(name);
    await operations.record(s,{
     kind:review?'owner_review':r.status==='uncertain'?'booking_uncertain':'booking_failed',
     code:review?'REVIEW_REQUIRED':r.status==='uncertain'?'OUTCOME_UNCERTAIN':'NO_AVAILABLE_SLOT',
     operation:qualification?await evidence.quoteRequestId(s):input.approval_id||input.quote_id||await evidence.quoteRequestId(s),
     ...(qualification?{issue:r.reason||r.status}:{})
    });
   }return r;
  }catch(error){
   // Never retain provider bodies, customer text or model-supplied reason strings.
   if(operations)try{const s=await scope(input);await operations.record(s,{kind:error.code==='GOOGLE_RECONNECT_REQUIRED'?'google_reconnect':'booking_failed',code:error.code==='GOOGLE_RECONNECT_REQUIRED'?'GOOGLE_RECONNECT_REQUIRED':'TOOL_FAILED',operation:input.approval_id||input.quote_id||await evidence.quoteRequestId(s)});}catch{/* Existing uncertain receipts remain authoritative. */}
   throw error;
  }
 }};
}
module.exports={createCleaningQuoteTools,createPricingSessionAuthorizer};
