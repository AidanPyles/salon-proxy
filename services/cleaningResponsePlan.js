// Backend-owned plans are persisted against the current turn before outbox finish.
// Shared by the customer runtime and the tested phone launcher.
function responsePlan(name,r,input,prior={},label=x=>x){
 if(r.status==='waitlist')return {body:label(r.clarification_question),waitlist:r.outcome!=='policy_answer'};
 if(name==='request_owner_review'&&r.review_id)return {body:label('Our team has your request. Your appointment isn\'t confirmed yet.')};
 if(r.status==='confirmed'&&r.appointment_id)return {body:label('Booking confirmed.')};
 if(['uncertain','conflict','unavailable','owner_review','pricing_unconfigured','missing_information'].includes(r.status)){
  const body=r.clarification_question||({uncertain:'Your appointment isn\'t confirmed. Our team needs to check whether the booking went through. Please don\'t submit another booking request.',conflict:'That time was just taken; your appointment isn\'t confirmed. Would you like to see other times?',unavailable:'I couldn\'t find an available time; your appointment isn\'t confirmed. Would you like help from our team?',owner_review:'Your appointment isn\'t confirmed. Our team needs to review your request.',pricing_unconfigured:'Your appointment isn\'t confirmed. Our team needs to review your quote.'}[r.status]||'I need a little more detail before I can give you a quote.');
  // A change request does not invalidate an existing confirmed appointment.
  // Missing-information questions are still ordinary conversation, not failures.
  const needsNotice=['uncertain','conflict','unavailable','owner_review','pricing_unconfigured'].includes(r.status)&&r.reason!=='existing_booking_change'&&!/appointment (?:isn't|is not) confirmed/i.test(body);
  return {body:label(needsNotice?"Your appointment isn't confirmed. "+body:body)};
 }
 if(name==='get_lead_context'&&r.missing_fields?.length)return {body:label(r.clarification_question)};
 if(name==='calculate_cleaning_quote'&&r.status==='quoted')return {kind:'quote',quoteId:r.quote_id,slotIds:[]};
 if(name==='check_cleaning_availability'&&r.status==='available')return {kind:'booking',quoteId:r.quote_id,slotIds:r.slots.map(s=>s.slot_id)};
 if(r.status==='not_verified'){
  if(['rejected','changed_details'].includes(r.reason))return {body:label(r.clarification_question)};
  const slotIds=name==='check_cleaning_availability'?[]:prior.slotIds||[];
  if(r.reason==='confirmation_required'&&!slotIds.includes(r.selected_slot_id))throw Error('CLEANING_SLOT_REQUIRED');
  return {kind:name==='check_cleaning_availability'?'quote':'booking',quoteId:input.quote_id,slotIds:r.reason==='confirmation_required'?[r.selected_slot_id]:slotIds,clarification:true,clarificationQuestion:r.clarification_question};
 }
 if(name==='record_cleaning_approval'&&r.status==='approved')return {body:label('Thanks! I\'m checking that time before confirming your booking.')};
 return prior;
}
module.exports={responsePlan};
