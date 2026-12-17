// Read-only explanations of a delivered quote. No scope mutation, quote
// issuance, approval, or visit-completion action is available here.
const {moneyLabel:money,paymentLabel}=require('./cleaningCustomerCopy');
const {QUESTION,quoteMessage}=require('./cleaningQuoteMessage');
const {fields,frequencies}=require('./cleaningRecurring');
const {evaluateVisit}=require('./cleaningBusinessRules');
const topics=['compare_services','service_scope','price_breakdown','recurring_rate','payment','validity','other'];
function comparison(q,version){
 const t=q.terms;
 if(!version||version.id!==q.version_id||version.policy.schema!==2||!t.quote_only)return null;
 const i=structuredClone(t.inputs);
 // Compare just the first visit. Keep the first-visit quantities, bathroom
 // allowance, coverage, and eligibility as they were when this quote was issued.
 for(const field of [...fields,'deepDecisionMessage'])delete i[field];
 const context={operatingMode:'waitlist',coverageVerified:true,
  completedVisits:t.discount_evidence?.completed_visits??t.recurring_plan?.ongoing.verified_completed_visits};
 const visit=serviceCode=>evaluateVisit(version.policy,{...i,serviceCode},context);
 const standard=visit('standard'),deep=visit('deep');
 if(standard.status!=='quoted'||deep.status!=='quoted'||
    (i.serviceCode==='deep'?deep:standard).amount_cents!==t.amount_cents)return null;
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
 }else if(topic==='service_scope'){
  answer='Your '+t.inputs.serviceCode+' cleaning includes '+t.service_scope.join('.\n')+'.';
 }else if(topic==='recurring_rate'){
  answer=o?'Your '+o.service+' cleaning '+frequencies[t.recurring_plan.frequency]+' is '+money(o.eligible_amount_cents)+
   (o.discount_bps&&!o.discount_eligible?' once the required visit history is verified. Until then it is '+money(o.amount_cents):'')+'. Extras are never discounted. Each visit needs separate approval.':'This quote is for one visit only.';
 }else if(topic==='validity')answer='This quote is valid for seven days from issue. No appointment is reserved.';
 else if(topic==='payment')answer=paymentLabel(t).trim();
 else if(topic==='price_breakdown')return quoteMessage(q);
 if(!answer)answer="I can explain the cleaning, compare prices or go over payment. Please tell me which part you mean. Your quote hasn't changed.";
 return answer+'\n'+QUESTION;
}
module.exports={topics,comparison,answerQuestion};
