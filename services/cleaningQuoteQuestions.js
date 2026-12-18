// Read-only explanations of a delivered quote. No scope mutation, quote
// issuance, approval, or visit-completion action is available here.
const {moneyLabel:money,paymentLabel}=require('./cleaningCustomerCopy');
const {QUESTION,quoteMessage}=require('./cleaningQuoteMessage');
const {fields,frequencies}=require('./cleaningRecurring');
const {evaluateVisit}=require('./cleaningBusinessRules');
const topics=['compare_services','service_scope','price_breakdown','recurring_rate','payment','validity','coverage','other'];
// A model chooses a topic, never a policy, amount or customer-facing claim.
// Use the active policy before issue and the saved terms after issue.
function qualificationAnswer(topic,policy){
 if(!topic||!policy)return '';
 switch(topic){
  case 'service_scope':
   return 'Standard covers surface dusting, floors, bathrooms and kitchen surfaces. Deep adds detail work on baseboards, doors and cabinet fronts, plus extra scrubbing.';
  case 'payment':
   return policy.rules?.payments==='manual_stripe_invoice_after_completion'
    ?'We send a Stripe invoice after cleaning is confirmed complete. Payment is due that day.':'';
  case 'coverage':
   return policy.coverage?.boundariesConfirmed?'We serve homes with these California mailing cities: '+policy.coverage.cities.join(', ')+'.':'';
  case 'validity':
   return policy.quoteValidityMinutes===10080?"Quotes are valid for seven days. They don't reserve an appointment.":'';
  case 'price_breakdown':
   return 'The flat price depends on the cleaning type, home size, extra bathrooms and selected extras. Bedrooms have no separate fee.';
  case 'recurring_rate':{
   const rates=policy.discounts?.filter(d=>d.serviceCodes.includes('standard')&&d.startsAfterCompletedVisits===1&&!d.includeExtras);
   return rates?.length?'After the first completed visit, standard cleaning discounts are '+rates.map(d=>d.basisPoints/100+'% '+frequencies[d.code]).join(', ')+'. Extras stay full price.':'';
  }
  case 'other':return "I'm not sure which detail you mean. I can explain the services, prices or payment.";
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
async function answerQuestion(s,q,record,interpretation){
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
 }else if(topic==='recurring_rate'){
  answer=o?'Your first '+t.inputs.serviceCode+' cleaning is '+money(t.amount_cents)+'. After that, '+o.service+' cleaning '+frequencies[t.recurring_plan.frequency]+' is '+money(o.eligible_amount_cents)+
   (o.discount_bps&&!o.discount_eligible?' once the required visit history is verified. Until then it is '+money(o.amount_cents):'')+'. Extras are never discounted. Each visit needs separate approval.':'This quote is for one visit only.';
 }else if(topic==='validity')answer='This quote is valid for seven days from issue. No appointment is reserved.';
 else if(topic==='payment')answer=paymentLabel(t).trim();
 else if(topic==='price_breakdown')return quoteMessage(q);
 if(!answer)answer="I can explain the cleaning, compare prices or go over payment. Please tell me which part you mean. Your quote hasn't changed.";
 return answer+'\n'+QUESTION;
}
module.exports={topics,comparison,answerQuestion,qualificationComparison,qualificationAnswer};
