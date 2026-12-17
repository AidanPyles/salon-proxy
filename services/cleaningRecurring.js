// Separate work requested for this visit from an estimate for future visits.
// No booking, future charge, or visit history is created here.
const {counts,names,scopes}=require('./cleaningExtras');
const frequencies={weekly:'weekly',every_two_weeks:'every two weeks',every_four_weeks:'every four weeks'};
const offer="For the areas that need extra scrubbing, I'd recommend a deep clean for the first visit, then standard cleaning. Would you like to start that way?";
const singleOffer="For the areas that need extra scrubbing, I'd recommend a deep clean. Would you like to switch to deep cleaning for this visit?";
const recommendation=freq=>freq==='one_time'?singleOffer:offer;
const clarifyDeep="Would you like deep cleaning every visit, or just the first time with standard cleaning after that?";
const fields=['initialDeepRecommended','initialDeepDecision','ongoingServiceCode','ongoingExtras'];
const own=(obj,key)=>Object.hasOwn(obj,key);
const ask=(field,text)=>({status:'missing_information',missing_fields:[field],clarification_question:text});
const quantityKey=code=>code==='change_bed_linens'?'linenBedCount':counts[code];
function valid(field,value){
 if(field==='initialDeepRecommended')return typeof value==='boolean';
 if(field==='initialDeepDecision')return ['accepted','declined'].includes(value);
 if(field==='ongoingServiceCode')return ['standard','deep'].includes(value);
 if(field==='ongoingExtras')return !!value&&typeof value==='object'&&!Array.isArray(value)&&Object.entries(value).every(([code,n])=>own(names,code)&&(n===null||Number.isSafeInteger(n)&&n>=0&&n<=100));
 return false;
}
function qualify({patch,prior,question,proposal,message,issues,pending}){
 const freq=patch.frequencyCode??prior.frequencyCode;
 const recurring=own(frequencies,freq);
 const condition=own(patch,'condition')?patch.condition:prior.condition;
 if(!recurring){
  delete patch.ongoingServiceCode;delete patch.ongoingExtras;
  if(freq!=='one_time'||condition!=='supported_buildup'&&prior.condition!=='supported_buildup'){
   delete patch.initialDeepDecision;delete patch.initialDeepRecommended;
   if(prior.serviceCode==='standard'&&patch.serviceCode==='deep'&&own(patch,'condition'))delete patch.serviceCode;
   return;
  }
 }
 const selected=prior.serviceCode??patch.serviceCode;
 const offered=question===recommendation(prior.frequencyCode)&&freq===prior.frequencyCode&&condition===prior.condition&&(prior.initialDeepRecommended===true||prior.condition==='supported_buildup')&&prior.serviceCode==='standard'&&!prior.initialDeepDecision;
 // The answer to our follow-up selects later visits only.
 if(question===clarifyDeep&&prior.serviceCode==='deep'){
  if(!patch.ongoingServiceCode&&patch.serviceCode)patch.ongoingServiceCode=patch.serviceCode;
  delete patch.serviceCode;
 }
 if(prior.initialDeepRecommended&&!prior.initialDeepDecision)patch.initialDeepRecommended=true;
 // An interpretation cannot upgrade a standard request. Only a response to the
 // actual delivered, current offer can authorize that substitution.
 if(prior.serviceCode==='standard'&&patch.serviceCode==='deep'){
  delete patch.serviceCode;
  patch.initialDeepRecommended=true;
 }
 // Derive the recommendation from the classification. A routine answer
 // cannot manufacture an offer, and the model cannot waive an upgrade.
 if(selected==='standard'&&!prior.initialDeepDecision){
  if(condition==='supported_buildup')patch.initialDeepRecommended=true;
  else if(own(patch,'condition')){
   delete patch.initialDeepRecommended;
   if(prior.initialDeepRecommended)patch.initialDeepRecommended=false;
  }
 }
 const choice=patch.initialDeepDecision;
 if(choice){
  const clear=offered&&message.id&&proposal.conditional===false&&!issues.length&&!pending.length&&
   ['information','quote_accept','quote_decline'].includes(proposal.intent)&&
   !(choice==='accepted'&&proposal.intent==='quote_decline')&&!(choice==='declined'&&proposal.intent==='quote_accept')&&
   !['serviceCode','frequencyCode','ongoingServiceCode'].some(k=>own(patch,k)&&patch[k]!==prior[k]&&!(k==='ongoingServiceCode'&&patch[k]==='standard'));
  if(!clear){delete patch.initialDeepDecision;if(!offered&&selected==='standard'&&condition==='supported_buildup')patch.initialDeepRecommended=true;}
  else {
   patch.initialDeepRecommended=true;
   patch.deepDecisionMessage=message.id;
   patch.serviceCode=choice==='accepted'?'deep':'standard';
   if(recurring)patch.ongoingServiceCode=prior.ongoingServiceCode||'standard';
  }
 }
 if(prior.initialDeepDecision&&patch.serviceCode&&patch.serviceCode!==prior.serviceCode){
  patch.initialDeepDecision=null;patch.deepDecisionMessage=null;
  if(patch.serviceCode==='standard')patch.initialDeepRecommended=false;
 }
 if(own(patch,'ongoingExtras')&&patch.ongoingExtras){
  const quantities={...prior.ongoingExtras,...patch.ongoingExtras};
  for(const [code,n] of Object.entries(quantities))if(n===0)delete quantities[code];
  patch.ongoingExtras=quantities;
 }
}
function evaluate(policy,input,context,single){
 const {initialDeepRecommended,initialDeepDecision,deepDecisionMessage,ongoingServiceCode,ongoingExtras,...base}=input;
 const first=single(policy,base,context);
 if(first.status!=='quoted')return first;
 const frequency=base.frequencyCode;
 const question=recommendation(frequency);
 if(initialDeepDecision&&(!deepDecisionMessage||!valid('initialDeepDecision',initialDeepDecision)||
   (initialDeepDecision==='accepted')!==(base.serviceCode==='deep')))return ask('initialDeepDecision',question);
 if(base.serviceCode==='standard'&&(initialDeepRecommended||base.condition==='supported_buildup')&&!initialDeepDecision)return ask('initialDeepDecision',question);
 if(!own(frequencies,frequency))return {...first,inputs:{...structuredClone(input),...first.inputs}};
 // The settings calculator previews the operator's selected service.
 // Both customer flows pass operatingMode, including their qualification previews.
 const previewOnly=context.mode==='preview'&&!context.operatingMode;
 if(base.serviceCode==='deep'&&!ongoingServiceCode&&!previewOnly)return ask('ongoingServiceCode',clarifyDeep);
 const ongoing=ongoingServiceCode||base.serviceCode;
 if(!valid('ongoingServiceCode',ongoing))return ask('ongoingServiceCode',clarifyDeep);
 if(ongoingExtras===null||!valid('ongoingExtras',ongoingExtras??{}))return ask('ongoingExtras','Which extras would you like on later visits, and how many of each?');
 const later={...base,serviceCode:ongoing,extras:[],excludedExtras:[],unsupportedExtras:[]};
 for(const code of Object.keys(names))delete later[quantityKey(code)];
 for(const [code,n] of Object.entries(ongoingExtras??{})){
  if(!n)return ask('ongoingExtras',`How many ${code==='change_bed_linens'?'beds need fresh linens':names[code]+' would you like cleaned'} on each later visit?`);
  if(base.excludedExtras?.includes(code)||base.unsupportedExtras?.includes(code)||base[scopes[code]]===false)
   return ask('ongoingExtras',`We can't include ${names[code]} under those conditions. Would you like later visits without that extra?`);
  later.extras.push(code);later[quantityKey(code)]=n;
 }
 const next=single(policy,later,context);
 if(next.status!=='quoted')return next;
 const discount=policy.discounts.find(d=>d.code===frequency&&d.serviceCodes.includes(ongoing));
 const sum=(n)=>({service:n.inputs.serviceCode,amount_cents:n.amount_cents,minutes:n.required_duration_minutes,
  extras:n.breakdown.extras,base_cents:n.breakdown.base_cents,bathroom_cents:n.breakdown.bathroom_cents,discount_cents:n.breakdown.discount_cents});
 const total=next.breakdown.base_cents+next.breakdown.bathroom_cents;
 const eligible=discount?discountedCents(total,discount.basisPoints):total;
 const recurring_plan={frequency,first:sum(first),ongoing:{...sum(next),
  discount_bps:discount?.basisPoints??0,discount_eligible:next.discount_evidence.applied,
  required_completed_visits:discount?.startsAfterCompletedVisits??null,
  verified_completed_visits:next.discount_evidence.completed_visits,
  eligible_amount_cents:eligible+next.breakdown.extras.reduce((n,e)=>n+e.amount_cents,0)},
  deep_decision:initialDeepDecision??null,decision_message:deepDecisionMessage??null};
 return {...first,inputs:{...structuredClone(input),...first.inputs},recurring_plan};
}
function discountedCents(cents,bps){return Math.floor((cents*(10000-bps)+5000)/10000);}
module.exports={fields,valid,qualify,evaluate,offer,singleOffer,recommendation,clarifyDeep,frequencies,discountedCents};
