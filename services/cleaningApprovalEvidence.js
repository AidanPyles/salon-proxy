// Conservative English evidence adapter. No LLM/provider calls, no env loading.
const {fail}=require('./cleaningPricing');
const normalize=s=>typeof s==='string'?s.toLowerCase().trim().replace(/[.!]+$/,'').replace(/\s+/g,' '):'';
const snapshot=q=>({id:q.id,version_id:q.version_id,scope_revision:q.scope_revision,terms:q.terms,expires_at:q.expires_at});
const slotSnapshot=s=>({id:s.id,start_at:s.start_at,end_at:s.end_at});
const {appointmentLabel,durationLabel,moneyLabel,paymentLabel}=require('./cleaningCustomerCopy');
function slotLabel(slot,month='long'){return new Intl.DateTimeFormat('en-US',{timeZone:'America/Los_Angeles',year:'numeric',month,day:'numeric',hour:'numeric',minute:'2-digit',timeZoneName:'short'}).format(new Date(slot.start_at));}
// Prompt semantics come from the exact persisted outbound body, never a model
// variable or the table's broad `booking` kind. Legacy selection-only wording
// remains selection-only. Unknown wording fails closed.
const QUESTIONS={quote:'Do you accept this quote?',book:'Which slot may I book?',confirm:'Shall I book this appointment?',prefer:'Which time do you prefer?'};
function presentationIntent(p){
 const body=typeof p.body==='string'?p.body.trim():'';
 const ends=items=>items.some(s=>body===s||body.endsWith(' '+s)||body.endsWith('\n'+s));
 if(p.kind==='quote'&&ends([QUESTIONS.quote,'Does this scope and price work for you?','Would you like to proceed at this price?','Would you be interested in booking at this price when appointments return?','Accept?','Please confirm you accept this quote unchanged, or describe the change needed.']))return 'quote';
 if(p.kind==='booking'&&ends([QUESTIONS.book,'Which option do you approve for booking?',QUESTIONS.confirm,'Please choose one slot to book.']))return 'authorize';
 if(p.kind==='booking'&&ends([QUESTIONS.prefer,'Which slot?','Please choose one.']))return 'preference';
 return 'unknown';
}
function approvalQuestion(kind,slots,clarification=false,clarificationQuestion,promptIntent){
 if(kind==='quote')return clarificationQuestion||QUESTIONS.quote;
 if(promptIntent==='preference')return QUESTIONS.prefer;
 return clarificationQuestion||(slots.length===1?QUESTIONS.confirm:QUESTIONS.book);
}
function renderPresentation(q,slots,kind,clarification=false,clarificationQuestion,promptIntent){
 const t=q.terms;if(t.currency!=='USD'||!Number.isSafeInteger(t.amount_cents)||!Number.isSafeInteger(t.required_duration_minutes))throw fail('CLEANING_INVALID_TERMS');
 const i=t.inputs,readable=s=>s.replaceAll('_',' ');
 const frequency=['one_time','once'].includes(i.frequencyCode)?'one-time':readable(i.frequencyCode);
 const size=i.sizeSqFt!=null?i.sizeSqFt.toLocaleString('en-US'):t.size_range?`${t.size_range.min.toLocaleString('en-US')}-${t.size_range.max.toLocaleString('en-US')}`:'';
 const scope=`${frequency} ${t.pricing_schema===2?'whole-home ':''}${t.service_name||readable(i.serviceCode)} for ${size} sq ft`;
 const included=i.extras.filter(code=>!i.excludedExtras?.includes(code)&&(t.breakdown?.extras?.find(e=>e.code===code)?.quantity??1)>0);
 const extras=included.length?` Includes ${included.map(code=>code==='change_bed_linens'?`linen changes for ${i.linenBedCount} beds (${moneyLabel(t.breakdown.extras.find(e=>e.code===code).amount_cents)} total; customer supplies clean linens; no laundry)`:`${t.breakdown?.extras?.find(e=>e.code===code)?.quantity??1} ${require('./cleaningExtras').names[code]||readable(code)}`).join(', ')}.`:' No extras included.';
 const excluded=i.excludedExtras?.length?` Not included: ${i.excludedExtras.map(c=>require('./cleaningExtras').names[c]||readable(c)).join(', ')}.`:'';
 const address=i.serviceAddress?` Address: ${require('./cleaningAddress').formatAddress(i.serviceAddress)}.`:'';
 const prefix=t.test_only?'TEST ONLY. ':'';
 const bathroom=t.pricing_schema===2?` Includes ${i.fullBathrooms!=null&&i.halfBathrooms!=null?`${i.fullBathrooms} full and ${i.halfBathrooms} half`:`${i.bathroomTotal} total`} bathrooms.`:'';
 // Quantity-rich quotes stay within the existing SMS allowance without dropping extras.
 const quantified=t.breakdown?.extras?.some(e=>e.price_basis==='per_unit');
 if(kind==='quote'&&!clarification&&quantified){
  const labels={inside_oven:'oven(s)',inside_refrigerator:'emptied fridge(s)',interior_cabinets:'cabinet compartments',interior_drawers:'drawers',windows:'interior windows'};
  const items=t.breakdown.extras.filter(e=>(e.quantity??1)>0).map(e=>e.code==='change_bed_linens'?`linens for ${e.bed_count} beds (${moneyLabel(e.amount_cents)}/visit; your clean linens, no laundry)`:`${e.quantity??1} ${labels[e.code]||readable(e.code)}`).join(', ');
  const baths=i.bathroomTotal??(i.fullBathrooms+i.halfBathrooms/2);
  const pay=t.payment_terms?.method==='manual_stripe_invoice'?' Stripe invoice after completed cleaning, due that day; any applicable tax shown separately.':'';
  return `${prefix}Your ${frequency} whole-home ${i.serviceCode} clean (${size} sq ft, ${baths} baths) is ${moneyLabel(t.amount_cents)}.${items?` Includes ${items}.`:' No extras included.'}${excluded}${address}${pay} ${approvalQuestion(kind,slots,clarification,clarificationQuestion,promptIntent)}`;
 }
 const heading=kind==='quote'?`${prefix}Your ${scope} is ${moneyLabel(t.amount_cents)}${t.flat_rate?' for the agreed scope':` for ${durationLabel(t.required_duration_minutes)}`}.${bathroom}${extras}${excluded}${address}`:
  `${prefix}Available times: ${slots.map((s,n)=>{const plan=require('./cleaningReservation').reservationPlan(t,s.start_at);const tail=plan.allowed&&plan.break_minutes?`–${new Intl.DateTimeFormat('en-US',{timeZone:'America/Los_Angeles',hour:'numeric',minute:'2-digit'}).format(new Date(s.end_at))} (includes protected breaks)`:'';return `${n+1}) ${appointmentLabel(s.start_at)}${tail}`;}).join('; ')}.`;
 // The full immutable quote snapshot is still stored for every presentation.
 // Do not repeat accepted terms on each slot clarification.
 if(clarification&&kind==='quote')return prefix+approvalQuestion(kind,slots,clarification,clarificationQuestion,promptIntent);
 if(clarification&&slots.length===1&&clarificationQuestion?.startsWith('You chose '))return prefix+clarificationQuestion;
 return heading+(kind==='quote'?paymentLabel(t):'')+' '+approvalQuestion(kind,slots,clarification,clarificationQuestion,promptIntent);
}
const clarify=(reason,question=QUESTIONS.book)=>({status:'not_verified',reason,clarification_question:question});
function interpretApproval(body,presentation){
 let text=normalize(body);if(!text||text.length>600)return clarify('unrecognized');
 const intent=presentationIntent(presentation);
 if(intent==='unknown')return clarify('wrong_question',presentation.kind==='quote'?QUESTIONS.quote:QUESTIONS.book);
 if(/\b(no|not|never|cancel|decline|stop|unsubscribe)\b|don['’]?t|do not/.test(text))return clarify('rejected','I won\'t book anything. Would you like help from our team?');
 if(text.includes('?')||/^(?:can|could|would|is|are|does|do|what|when|how|why)\b/.test(text))return clarify('question',intent==='quote'?'Just to confirm: '+QUESTIONS.quote:'I haven\'t booked anything yet. '+QUESTIONS.book);
 const generic=/^(yes,?(?: please)?|yes,? (?:please )?(?:go ahead|book it)|please (?:do|go ahead)|go ahead|that works(?: for me)?|sounds good|ok(?:ay)?|sure|(?:i )?accept|i (?:approve|agree)|(?:please )?(?:book|confirm|reserve) (?:it|that|this)(?: appointment)?)$/;
 if(intent==='quote'){
  // Only reached after the evidence RPC verifies the latest delivered quote,
  // its unchanged snapshot and the subsequent authenticated customer message.
  // These short replies accept terms; they never select or approve a slot.
  if(generic.test(text)||/^(?:i )?accept(?: (?:the |this )?(?:current )?quote)?$/.test(text)||/^(?:i )?approve (?:the |this )?quote$/.test(text))return {status:'approved'};
  return clarify('quote_unclear','Just to confirm: '+QUESTIONS.quote);
 }
 const slots=presentation.slots;
 const selected=slot=>({status:'not_verified',reason:'confirmation_required',selected_slot_id:slot.id,
  clarification_question:`You chose ${appointmentLabel(slot.start_at)}. ${QUESTIONS.confirm}`});
 const decide=(slot,preference=false)=>intent==='preference'||preference?selected(slot):{status:'approved',slot_id:slot.id};
 if(generic.test(text))return slots.length===1?decide(slots[0]):clarify('multiple_slots','There\'s more than one time available. '+QUESTIONS.book);
 // Consume an optional explicit price/duration restatement. Unconsumed text is
 // never ignored; a correction, condition, negation or extra scope fails closed.
 const terms=presentation.quote_snapshot.terms;
 const rest=text.match(/ for (?:the )?(?:quoted )?\$([0-9]+(?:\.[0-9]{1,2})?) (?:and |for )([0-9]+)(?:-minute duration| minutes)$/);
 if(rest){if(Math.round(Number(rest[1])*100)!==terms.amount_cents||Number(rest[2])!==terms.required_duration_minutes)return clarify('changed_details',"That differs from your quote, so I haven't booked anything. What would you like to change?");text=text.slice(0,rest.index);}
 // Preference/change language never grants booking authorization, even after
 // an authorization prompt. Match the ENTIRE remainder; conditions and changed
 // scope/price are not discarded as irrelevant prose.
 const preferencePrefix=/^(?:actually[, ]+|instead[, ]+|change to |(?:i )?prefer |i(?:'|’)d (?:prefer|like|rather have) )/;
 const preference=preferencePrefix.test(text)||text.endsWith(' instead');
 if(preference)text=text.replace(preferencePrefix,'').replace(/ instead$/,'');
 text=text.replace(/^(?:yes|ok|okay)[, ]+/, '');
 const selection=text.match(/^(?:yes,? )?(?:please )?(?:book|reserve|confirm|i approve|i accept) (.+)$/)?.[1]
  ??text.match(/^(.+) (?:works for me|please)$/)?.[1]??text;
 const words=['first','second','third','fourth','fifth','sixth','seventh','eighth','ninth','tenth'];
 const matches=slots.filter((s,n)=>{
  const choices=[`option ${n+1}`,`slot ${n+1}`,`${n+1}`,words[n],`the ${words[n]} one`,`the ${words[n]} option`,`the ${words[n]} slot`,`${words[n]} one`,`${words[n]} option`,`${words[n]} slot`];
  for(const month of ['long','short']){
   const label=normalize(slotLabel(s,month)),noYear=label.replace(/,? \d{4}/,'');
   // Accept both historical timezone-labelled offers and the current local copy.
   for(const x of [label,noYear,label.replace(/ (pst|pdt)$/,''),noYear.replace(/ (pst|pdt)$/,'')])for(const y of [x,x.replace(' at ',' ')])choices.push(y,y.replace(/:00/g,'').replace(/ (am|pm)/g,'$1'));
  }
  // Time-only choice is permitted only if it uniquely resolves among presented slots.
  const time=normalize(new Intl.DateTimeFormat('en-US',{timeZone:'America/Los_Angeles',hour:'numeric',minute:'2-digit'}).format(new Date(s.start_at)));
  choices.push(time,time.replace(/:00/g,'').replace(/ (am|pm)/g,'$1'));
  const comparable=x=>normalize(x).replaceAll(',','').replace(/:00\b/g,'').replace(/ (am|pm)\b/g,'$1');
  return choices.some(x=>comparable(x)===comparable(selection));
 });
 return matches.length===1?decide(matches[0],preference):clarify(matches.length?'multiple_slots':'unrecognized_slot',QUESTIONS.book);
}
function createApprovalEvidenceRepository(db){return {async action(s,action,payload={}){
 const {data,error}=await db.rpc('cleaning_customer_evidence_action',{p_salon:s.salonId,p_conversation:s.conversationId,p_generation:s.generation,p_action:action,p_payload:payload});
 if(error)throw fail(/CLEANING_[A-Z_]+/.exec(error.message||'')?.[0]||'CLEANING_EVIDENCE_UNAVAILABLE',409);return data;
}};}
function createCustomerApprovalEvidence({repository,pricingRepository,render=renderPresentation,interpret}){
 async function inspect(s,q,kind){
  const context=await repository.action(s,'read',{quote_id:q.id});
  if(context.presentation.kind!==kind)return {decision:clarify('wrong_question',kind==='quote'?QUESTIONS.quote:QUESTIONS.book)};
  return {...context,decision:interpret?await interpret(s,context):interpretApproval(context.message.body,context.presentation)};
 }
 async function commit(s,q,kind,slot){
  const c=await inspect(s,q,kind);if(c.decision.status!=='approved')return c.decision;
  if(slot&&c.decision.slot_id!==slot.id)return clarify('slot_mismatch','No booking is approved yet. '+QUESTIONS.book);
  const result=await repository.action(s,kind==='quote'?'accept':'approve',{quote_id:q.id,slot_id:slot?.id,presentation_id:c.presentation.id,message_id:c.message.id,message_body:c.message.body});
  return {status:'approved',message_id:c.message.id,approval:result};
 }
 return {
  async present(s,{quoteId,slotIds=[],kind,operationId,clarification=false,clarificationQuestion,promptIntent,explanation}){
   if(typeof operationId!=='string'||!['quote','booking'].includes(kind)||!Array.isArray(slotIds)||new Set(slotIds).size!==slotIds.length||slotIds.length>10)throw fail('CLEANING_INVALID_PRESENTATION');
   const args={conversation_id:s.conversationId,quote_id:quoteId};const q=await pricingRepository.action(s.salonId,'quote',args);
   const slots=await Promise.all(slotIds.map(slot_id=>pricingRepository.action(s.salonId,'slot',{...args,slot_id})));
   const rendered=await render(q,slots,kind,clarification,clarificationQuestion,promptIntent);
   const body=kind==='quote'&&q.terms.quote_only===true&&!clarification&&explanation?explanation+'\n'+rendered:rendered;
   const parts=kind==='quote'&&q.terms.quote_only===true?require('./cleaningQuoteMessage').splitQuoteMessage(body):[body];
   const p=await repository.action(s,'present',{quote_id:q.id,quote_snapshot:snapshot(q),slots:slots.map(slotSnapshot),kind,operation:operationId,body,...(parts.length>1?{parts}:{})});
   return {presentation_id:p.id,operation:operationId,body}; // Already queued through controlled outbox. Do NOT send a second LLM paraphrase.
  },
  acceptQuote:(s,q)=>commit(s,q,'quote'),
  approveBooking:(s,q,slot)=>commit(s,q,'booking',slot),
  async bookingOperation(s,approvalId){return (await repository.action(s,'operation',{approval_id:approvalId})).operation_id;},
 };
}
module.exports={createApprovalEvidenceRepository,createCustomerApprovalEvidence,interpretApproval,renderPresentation,presentationIntent,approvalQuestion};
