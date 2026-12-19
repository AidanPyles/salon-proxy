// Read-only explanations of a delivered quote. No scope mutation, quote
// issuance, approval, or visit-completion action is available here.
const {moneyLabel:money,paymentLabel}=require('./cleaningCustomerCopy');
const {QUESTION,quoteMessage}=require('./cleaningQuoteMessage');
const {fields,frequencies}=require('./cleaningRecurring');
const {evaluateVisit}=require('./cleaningBusinessRules');
const topics=['compare_services','service_scope','price_breakdown','recurring_rate','payment','validity','coverage','other',
 'supplies','products','eco_products','own_products','product_safety','pets','access','presence','insurance','availability','cancellation','exclusions','deep_scope','recurring_discounts'];
// The business specification confirms supplies. Published Terms sections 2-4
// address scope, preparation, access and change requests. Neither verifies
// specific products, unsupervised entry or insurance coverage.
const unverified={
 products:"I'll need to confirm the specific products with the owner. Please tell us about any product restrictions.",
 eco_products:"I'll need to check with the owner about eco-friendly options.",
 own_products:"I'll need to check whether we can use your own cleaner. Please let us know about any product restrictions.",
 product_safety:"I can't confirm product safety or ingredients. I'll flag that for the owner.",
 presence:"I'll need to check with the owner about being away or arranging entry. Please don't text access codes.",
 insurance:"I'll need the owner to confirm insurance or bonding details.",
 other:"I'll need to check that with the owner."
};
function questionTopics(result){
 return [...new Set([result?.topic,...(result?.additionalTopics||[])])].filter(t=>topics.includes(t));
}
function policyReply(result,policy,{skip=[],resume=''}={}){
 const answers=[],unknown=[];
 for(const topic of questionTopics(result)){
  if(skip.includes(topic))continue;
  const text=qualificationAnswer(topic,policy);
  if(!text||Object.hasOwn(unverified,topic))unknown.push(topic);
  else if(!answers.includes(text))answers.push(text);
 }
 if(unknown.length){
  // A product follow-up may be classified under both the specific request
  // and its broader topic. Keep the specific answer and one open issue.
  if(unknown.length>1&&unknown.every(t=>['products','eco_products','own_products','product_safety'].includes(t))){
   const specific=['product_safety','own_products','eco_products'].find(t=>unknown.includes(t));
   unknown.splice(0,unknown.length,specific);
  }
  answers.push(unknown.length===1?unverified[unknown[0]]||unverified.other:unverified.other);
 }
 let body=answers.join(' ');
 // Non-quote plans have no multipart outbox. Preserve the pending question
 // and flag the unanswered portion rather than truncate or exceed the limit.
 if(body&&require('./cleaningUsage').smsSegments(body+'\n'+resume)>3){
  body=unverified.other;
  unknown.push('other');
 }
 return {body,unknown};
}
async function flagUnknown(s,record,operations,reply){
 // The existing Inbox owner-work RPC deduplicates by session and issue.
 // A policy question is neither a failed quote nor an explicit handoff.
 if(reply.unknown.length){
  const issue=reply.unknown.length===1?reply.unknown[0]:'multiple';
  await operations.record(s,{kind:'owner_review',code:'CUSTOMER_REQUEST',
   operation:record.turn_id,issue:'policy_'+issue});
 }
 return reply.body;
}
// A model chooses a topic, never a policy, amount or customer-facing claim.
// Use the active policy before issue and the saved terms after issue.
function qualificationAnswer(topic,policy){
 if(!topic)return '';
 if(Object.hasOwn(unverified,topic))return unverified[topic];
 switch(topic){
  case 'supplies':return 'We bring cleaning supplies and equipment.';
  case 'access':return 'Please arrange access at the agreed time, provide entry instructions and have running water and electricity available. Please don\'t text access codes.';
  case 'availability':return "We aren't taking new appointments right now. We can't promise an opening or a date.";
  // Owner-approved launch policy. Terms section 4 supplies the contact
  // method, not the fee decision. Do not infer other fees or deadlines.
  case 'cancellation':return 'We don\'t charge a cancellation fee. To cancel or reschedule, email info@clearsundaycleaning.com as soon as possible. The owner needs to confirm the change.';
  case 'deep_scope':return 'Deep includes standard cleaning plus detailed baseboards, doors, frames and cabinet fronts, reachable switches, fixtures and fans, and extra scrubbing for kitchen and bathroom buildup.';
 }
 if(!policy)return '';
 switch(topic){
  case 'exclusions':
   return policy.rules?.exclusions?.length?"Appliance and cabinet interiors and windows aren't included unless listed in your quote. Extra work needs separate approval.":'';
  case 'pets':
   return policy.rules?.extraPetFeeCents===0?'Please secure pets before service. There\'s no automatic pet fee. Excessive pet hair needs review.':'';
  case 'service_scope':
   return 'Standard covers surface dusting, floors, bathrooms and kitchen surfaces. Deep adds detail work on baseboards, doors and cabinet fronts, plus extra scrubbing.';
  case 'payment':
   return policy.rules?.payments==='manual_stripe_invoice_after_completion'
    ?'We send a Stripe invoice after cleaning is confirmed complete. Payment is due that day.':'';
  case 'coverage':
   return policy.coverage?.boundariesConfirmed?'We serve homes with these California mailing cities: '+policy.coverage.cities.join(', ')+(policy.coverage.includeUnincorporated?' (including unincorporated addresses).':'.'):'';
  case 'validity':
   return policy.quoteValidityMinutes===10080?"Quotes are valid for seven days. They don't reserve an appointment.":'';
  case 'price_breakdown':
   return 'The flat price depends on the cleaning type, home size, extra bathrooms and selected extras. Bedrooms have no separate fee.';
  case 'recurring_discounts':
  case 'recurring_rate':{
   const rates=policy.discounts?.filter(d=>d.serviceCodes.includes('standard')&&d.startsAfterCompletedVisits===1&&!d.includeExtras);
   return rates?.length?'After the first completed visit, standard base and bathroom discounts are '+rates.map(d=>d.basisPoints/100+'% '+frequencies[d.code]).join(', ')+'. Deep cleans and extras stay full price. Each visit needs approval.':'';
  }
  default:return ''; // Price comparisons use the two calculated offers.
 }
}
// A first-visit comparison is information only. No quote ID, price agreement,
// change to recurring service, or booking authority is created by this result.
function compareFirstVisit(policy,input,context){
 const visit={...input};
 for(const field of [...fields,'deepDecisionMessage','compareServices'])delete visit[field];
 const standard=evaluateVisit(policy,{...visit,serviceCode:'standard'},context);
 const deep=evaluateVisit(policy,{...visit,serviceCode:'deep'},context);
 return {standard,deep};
}
function qualificationComparison(policy,input,context){
 if(context.operatingMode!=='waitlist'||!input.compareServices)throw require('./cleaningPricing').fail('CLEANING_COMPARISON_UNAVAILABLE',409);
 const {standard,deep}=compareFirstVisit(policy,input,context);
 for(const result of [standard,deep])if(result.status==='owner_review')return result;
 for(const result of [standard,deep])if(result.status!=='quoted')return result;
 const extras=standard.breakdown.extras.length?' including the same extras':'';
 const detail=input.condition==='supported_buildup'?' For the extra scrubbing you mentioned, I recommend deep cleaning.':'';
 return {status:'missing_information',missing_fields:['serviceCode'],
  clarification_question:'For the first visit'+extras+', standard cleaning is '+money(standard.amount_cents)+
   ' and deep cleaning is '+money(deep.amount_cents)+'. Both include dusting accessible surfaces. Deep adds detailed cleaning of baseboards, doors and cabinet fronts.'+
   detail+' Which would you like for your full quote?'};
}
function comparison(q,version){
 const t=q.terms;
 if(!version||version.id!==q.version_id||version.policy.schema!==2||!t.quote_only)return null;
 // Compare just the first visit. Keep the first-visit quantities, bathroom
 // allowance, coverage, and eligibility as they were when this quote was issued.
 const context={operatingMode:'waitlist',coverageVerified:true,
  completedVisits:t.discount_evidence?.completed_visits??t.recurring_plan?.ongoing.verified_completed_visits};
 const {standard,deep}=compareFirstVisit(version.policy,t.inputs,context);
 if(standard.status!=='quoted'||deep.status!=='quoted'||
    (t.inputs.serviceCode==='deep'?deep:standard).amount_cents!==t.amount_cents)return null;
 const diff=deep.amount_cents-standard.amount_cents;
 const extra=t.breakdown.extras.filter(e=>(e.quantity??1)>0);
 const ovens=extra.length===1&&extra[0].code==='inside_oven'?extra[0].quantity:0;
 const detail=ovens?' including '+ovens+' oven interior'+(ovens===1?'':'s')+' in both prices':extra.length?' with the same extras':'';
 return 'For the first visit, deep cleaning is '+money(deep.amount_cents)+' and standard is '+money(standard.amount_cents)+detail+'. '+
  (diff===0?'The prices are the same.':'Deep cleaning is '+money(Math.abs(diff))+(diff>0?' more.':' less.'))+
  ' It adds detail work on baseboards, doors and cabinet fronts, plus extra scrubbing for kitchen grease and bathroom buildup.'+
  ' Your original quote is unchanged.';
}
async function answerQuestion(s,q,record,interpretation,operations){
 const t=q.terms,o=t.recurring_plan?.ongoing;
 const topic=record.result.topic;
 let answer;
 // Older clients supplied a grounded question intent without a topic.
 // Explain the two services on a mixed plan without interpreting a decision.
 if(topic==='compare_services'||(!topic&&o&&o.service!==t.inputs.serviceCode)){
  answer=comparison(q,await interpretation.action(s,'question_policy',{quote_id:q.id}));
  if(!answer)answer="I can't verify a comparable price for the other service. Your original quote hasn't changed.";
 }else if(topic==='coverage'){
  answer=await interpretation.coverageAnswer(s);
 }else if(topic==='service_scope'){
  answer='Your '+t.inputs.serviceCode+' cleaning includes '+t.service_scope.join('.\n')+'.';
 }else if(topic==='recurring_rate'&&o){
  answer='Your first '+t.inputs.serviceCode+' cleaning is '+money(t.amount_cents)+'. After that, '+o.service+' cleaning '+frequencies[t.recurring_plan.frequency]+' is '+money(o.eligible_amount_cents)+
   (o.discount_bps&&!o.discount_eligible?' once the required visit history is verified. Until then it is '+money(o.amount_cents):'')+'.'+
   (record.result.additionalTopics?.includes('recurring_discounts')?'':' Extras are never discounted. Each visit needs separate approval.');
 }else if(topic==='validity')answer='This quote is valid for seven days from issue. No appointment is reserved.';
 else if(topic==='payment')answer=paymentLabel(t).trim();
 else if(topic==='price_breakdown')answer=quoteMessage(q);
 if(!answer||record.result.additionalTopics?.length){
  const version=await interpretation.action(s,'question_policy',{quote_id:q.id});
  const skip=answer?[topic]:[];
  const extra=policyReply({...record.result,topic:topic||'other'},version?.id===q.version_id?version.policy:null,{skip});
  const details=await flagUnknown(s,record,operations,extra);
  answer=[details,answer].filter(Boolean).join('\n');
 }
 return topic==='price_breakdown'?answer:answer+'\n'+QUESTION;
}
module.exports={topics,policyReply,flagUnknown,questionTopics,comparison,answerQuestion,qualificationComparison,qualificationAnswer};
