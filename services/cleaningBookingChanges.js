// Owner-only orchestration. No provider calls at import; default mutations off.
const {calculate,hash,fail,createPricingRepository}=require('./cleaningPricing');
const {interpretApproval}=require('./cleaningApprovalEvidence');
const {appointmentLabel,moneyLabel,durationLabel}=require('./cleaningCustomerCopy');
const {formatAddress}=require('./cleaningAddress');
const {checkBookingSlot,resolveLosAngelesTime}=require('./cleaningBookingRules');
const {reservationPlan}=require('./cleaningReservation');
function createChangeRepository(db){return {async action(salon,action,payload={},actor=null){const r=await db.rpc('cleaning_booking_change_action',{p_salon:salon,p_action:action,p_payload:payload,p_actor:actor});if(r.error)throw fail(/(?:CLEANING|INBOX)_[A-Z_]+/.exec(r.error.message||'')?.[0]||'CLEANING_CHANGE_UNAVAILABLE',409);return r.data;}};}
function proposalText(change){
 const j=change.proposed,t=j.terms,i=t.inputs;
 if(change.kind==='cancel')return `ClearSunday Cleaning: Please confirm cancellation of your ${appointmentLabel(j.start_at)} cleaning. No cancellation fee will be charged. Do you approve this cancellation?`;
 const area=i.sizeSqFt??`${i.sizeRange.min}–${i.sizeRange.max}`;
 const plan=reservationPlan(t,j.start_at),pause=plan.allowed&&plan.break_minutes?` Reservation ends ${new Intl.DateTimeFormat('en-US',{timeZone:'America/Los_Angeles',hour:'numeric',minute:'2-digit'}).format(new Date(j.end_at))}, including ${plan.break_minutes} minutes of protected breaks.`:'';
 return `ClearSunday Cleaning: Proposed ${change.kind==='reschedule'?'appointment change':'updated cleaning'}: ${appointmentLabel(j.start_at)}, ${durationLabel(t.required_duration_minutes)} cleaning, ${moneyLabel(t.amount_cents)}.${pause} ${i.serviceCode==='deep'?'Deep':'Standard'}; ${i.frequencyCode.replaceAll('_',' ')}; ${area} sq ft; ${i.bedrooms} bedrooms; ${i.fullBathrooms} full/${i.halfBathrooms} half bathrooms. ${formatAddress(i.serviceAddress)}. Extras: ${i.extras.map(x=>x.replaceAll('_',' ')).join(', ')||'none'}. Your current booking stays unchanged until we verify the update. Do you approve these exact changes?`;
}
function createBookingChanges({db,repository=createChangeRepository(db),pricing=createPricingRepository(db),serviceArea,availability,calendar,notifications,enabled=false,sendingEnabled=false,diagnostic=()=>{}}){
 const action=(s,a,p,actor)=>repository.action(s.salonId,a,p,actor);
 async function finish(s,r,actor){
  const receipt=await calendar.reconcile({change_id:r.id});
  if(!receipt?.verified)throw fail('CLEANING_CHANGE_UNCERTAIN');
  const saved=await action(s,'finish',{id:r.id,evidence:receipt},actor);
  try{await notifications.recordVerifiedChange({salonId:s.salonId,bookingId:r.booking_id,kind:({cancel:'cancelled',reschedule:'rescheduled',scope:'changed'})[r.kind]});await action(s,'notified',{id:r.id});}catch(e){diagnostic({stage:'booking_change_notification',code:'CLEANING_STAFF_REVIEW_REQUIRED',correlationId:r.id});}
  return saved;
 }
 return {repository,capabilities:{applyEnabled:enabled,presentationSendingEnabled:sendingEnabled},async execute(s,actor,name,p={}){
  if(name==='change_context')return action(s,'context',{booking_id:p.booking_id},actor);
  if(name==='change_prepare'){
   const c=await action(s,'context',{booking_id:p.booking_id},actor),b=c.booking;
   if(!['cancel','reschedule','scope'].includes(p.kind))throw fail('CLEANING_INVALID_CHANGE');
   let terms=b.terms,versionId=null,validMinutes=10080;
   if(p.kind==='scope'){
    const v=await pricing.action(s.salonId,'active');if(!v)throw fail('CLEANING_PRICING_REQUIRED');
    const coverageVerified=await serviceArea(s,p.input?.serviceAddress);
    terms=calculate(v.policy,p.input,{completedVisits:c.completed_visits,coverageVerified});
    if(terms.status!=='quoted')throw fail('CLEANING_CHANGE_REVIEW_REQUIRED');
    versionId=v.id;validMinutes=v.policy.quoteValidityMinutes;
   }
   if(p.start_at&&p.start_local)throw fail('CLEANING_INVALID_SLOT');
   const start=p.kind==='cancel'?b.start_at:p.start_local?resolveLosAngelesTime(p.start_local):p.start_at;
   if(!Number.isFinite(Date.parse(start)))throw fail('CLEANING_INVALID_SLOT');
   const plan=p.kind==='cancel'?{allowed:true,end_at:b.end_at}:reservationPlan(terms,new Date(start).toISOString());
   if(!plan.allowed)throw fail('CLEANING_CHANGE_AVAILABILITY_REQUIRED');
   const proposed={...b,terms,start_at:new Date(start).toISOString(),end_at:plan.end_at,job_details:c.job_details};
   const body=proposalText({kind:p.kind,proposed});if(body.length>1500)throw fail('CLEANING_CHANGE_MESSAGE_TOO_LONG');
   return action(s,'prepare',{id:p.id,booking_id:b.id,kind:p.kind,expected_revision:p.expected_revision,proposed,version_id:versionId,valid_minutes:validMinutes,body},actor);
  }
  if(name==='change_present'){if(!sendingEnabled)throw fail('CLEANING_SMS_DISABLED');return action(s,'present',{id:p.id},actor);}
  if(name==='change_abandon')return action(s,'abandon',{id:p.id},actor);
  if(name==='change_approve'){
   const e=await action(s,'evidence',{id:p.id,message_id:p.message_id},actor);
   const approved=e.change.kind==='cancel'?/^(?:please )?cancel (?:my|the|this) (?:cleaning|appointment|booking)[.!]?$/i.test(e.message.body.trim()):interpretApproval(e.message.body,{kind:'quote',body:'Do you accept this quote?'}).status==='approved';
   if(!approved)throw fail('CLEANING_CHANGE_CLARIFICATION_REQUIRED');
   if(p.confirmed!==true)throw fail('CLEANING_OWNER_REVIEW_REQUIRED');
   return action(s,'approve',{id:p.id,message_id:p.message_id,confirmed:true},actor);
  }
  if(!['change_apply','change_reconcile'].includes(name))throw fail('CLEANING_INVALID_ACTION');
  if(!enabled)throw fail('CLEANING_BOOKING_DISABLED');
  const r=await action(s,'get',{id:p.id},actor);
  if(name==='change_reconcile'||['applying','uncertain','completed'].includes(r.status))return finish(s,r,actor); // READ provider only
  if(r.kind!=='cancel'){
   const evidence=await availability(s,r);
   const check=checkBookingSlot(r.proposed.terms,r.proposed,evidence);
   if(!check.allowed)throw fail('CLEANING_CHANGE_AVAILABILITY_REQUIRED');
  }
  const claim=await action(s,'claim',{id:r.id},actor);if(!claim.claimed)return finish(s,claim,actor);
  try{await calendar.apply({change_id:r.id});return await finish(s,r,actor);}
  catch(e){await action(s,'uncertain',{id:r.id});diagnostic({stage:'booking_change',code:/^(CLEANING|GOOGLE)_[A-Z_]+$/.test(e.code||'')?e.code:'CLEANING_CHANGE_UNCERTAIN',correlationId:r.id});throw fail('CLEANING_CHANGE_UNCERTAIN');}
 }};
}
module.exports={createBookingChanges,createChangeRepository,proposalText};
