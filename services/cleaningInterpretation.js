// Retell supplies semantic candidates, never prices, consent or authorization.
// Evidence must be a verbatim span of the current authenticated inbound message.
const {fail,hash}=require('./cleaningPricing');
const {mergeScopeInput}=require('./cleaningCustomerAnswers');
const {questions}=require('./cleaningBusinessRules');
const extraRules=require('./cleaningExtras');
const ADDRESS_FIELDS={addressLine1:'line1',addressUnit:'unit',addressCity:'city',addressState:'state',addressPostalCode:'postalCode'};
const recurring=require('./cleaningRecurring');
const FIELDS=[...recurring.fields,...Object.keys(ADDRESS_FIELDS),...extraRules.fields,'serviceCode','sizeSqFt','sizeRange','bedrooms','bedroomRange','fullBathrooms','halfBathrooms','bathroomTotal','linenBedCount','cleanLinensProvided','condition','wholeHome','extras','frequencyCode','serviceAddress','refrigeratorWillBeEmpty','reviewFlags'];
const CONDITIONS=['ordinary','supported_buildup','unclear_severity','unsupported_condition'];
const FIELD_USES=['fact','correction','hypothetical'];
const {topics}=require('./cleaningQuoteQuestions');
const INTENTS=['information','quote_accept','quote_decline','slot_select','booking_approve','waitlist_accept','waitlist_decline','question','unclear','owner_review','change_booking','revoke_consent'];
const integer=(v,min=0,max=100)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
// SMS providers retain surrounding whitespace that the model may omit. Never
// rewrite the stored inbound text, inner whitespace, punctuation or evidence.
const sameMessage=(proposal,message)=>typeof proposal?.message_text==='string'&&
 typeof message?.body==='string'&&!!message.body.trim()&&proposal.message_text.trim()===message.body.trim();
const severityAck="Thanks for pointing that out. "+questions.conditionSeverity;
const severityRetry="Would regular scrubbing take care of it, or does it need specialized removal?";
const detailRetry="What needs extra attention, and how widespread is it?";
const guideIntro="Standard covers dusting, floors, bathrooms and kitchen surfaces. Deep adds detail work on baseboards, doors and cabinet fronts, plus extra scrubbing.";
const guideCondition="Is it mostly routine cleaning, or are there areas that need extra scrubbing?";
const guideChoice="Would you like a quote for standard, deep or both?";
const resumeCondition="When you're ready, tell me a bit about the home's condition.";
const conditionPrompts=[resumeCondition,guideCondition,questions.condition,questions.conditionDetail,questions.conditionSeverity,severityAck,severityRetry,detailRetry];
function valid(field,v){
 if(ADDRESS_FIELDS[field])return field==='addressUnit'&&v===null||typeof v==='string'&&v.trim().length>0&&v.length<=160;
 if(v===null)return true; // Explicit uncertainty invalidates an obsolete answer.
 if(['bedrooms','fullBathrooms','halfBathrooms'].includes(field))return integer(v);
 if(Object.values(extraRules.counts).includes(field))return integer(v,['cabinetCount','drawerCount'].includes(field)?0:1);
 if(['cabinetScopeConfirmed','drawerScopeConfirmed','windowScopeConfirmed'].includes(field))return typeof v==='boolean';
 if(field==='linenBedCount')return integer(v,1);
 if(field==='sizeSqFt')return integer(v,1,1000000);
 if(field==='bathroomTotal')return typeof v==='number'&&v>=0&&v<=100&&Number.isInteger(v*2);
 if(['wholeHome','cleanLinensProvided','refrigeratorWillBeEmpty'].includes(field))return typeof v==='boolean';
 if(recurring.fields.includes(field))return recurring.valid(field,v);
 if(field==='condition')return CONDITIONS.includes(v)||['substantial_buildup','unusual_conditions'].includes(v);
 if(field==='serviceCode')return ['standard','deep'].includes(v);
 if(field==='frequencyCode')return ['one_time','weekly','every_two_weeks','every_four_weeks'].includes(v);
 if(['extras','reviewFlags','excludedExtras','unsupportedExtras'].includes(field))return Array.isArray(v)&&v.length<=20&&v.every(x=>typeof x==='string'&&x.length>0&&x.length<=100)&&new Set(v).size===v.length;
 if(['sizeRange','bedroomRange'].includes(field))return v&&Object.keys(v).every(k=>['min','max'].includes(k))&&integer(v.min,field==='sizeRange'?1:0,1000000)&&(v.max===null||integer(v.max,v.min,1000000));
 if(field==='serviceAddress')return v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).every(k=>['line1','unit','city','state','postalCode'].includes(k))&&Object.entries(v).every(([k,x])=>k==='unit'&&x===null||typeof x==='string'&&x.trim().length>0&&x.length<=160);
 return false;
}
function validateInterpretation(proposal,message,prior,question){
 const issues=[],patch={},pending=[];
 const askingCondition=conditionPrompts.includes(question);
 // Neither alternative can be chosen by a bare yes/no. Do not let a
 // confident model guess turn that reply into a hazard, consent or approval.
 if(askingCondition&&/^(yes|no)[.!?]*$/i.test(message.body.trim())){
  return {patch:{condition:prior.condition==='unclear_severity'?'unclear_severity':null},pending:['condition'],intent:'unclear',issues:[],changed:prior.condition!=null,slot_id:null,conditional:true};
 }
 if(!sameMessage(proposal,message)||!Array.isArray(proposal.fields)||proposal.fields.length>40||!INTENTS.includes(proposal.intent))return {patch,pending:[],intent:'unclear',issues:['interpretation_required'],slot_id:null};
 const mixedAddress=proposal.fields.some(x=>x?.field==='serviceAddress')&&proposal.fields.some(x=>ADDRESS_FIELDS[x?.field]);
 const seen=new Set();
 for(const item of proposal.fields){
  const field=item?.field;
  if(mixedAddress&&(field==='serviceAddress'||ADDRESS_FIELDS[field])){if(!issues.includes('mixed_address_candidates'))issues.push('mixed_address_candidates');continue;}
  if(!FIELDS.includes(field)||seen.has(field)){issues.push('invalid_or_duplicate_field');continue;}seen.add(field);
  if(item.use!==undefined&&!FIELD_USES.includes(item.use)){issues.push('invalid_field_use');continue;}
  if(item.use==='hypothetical')continue;
  if(typeof item.evidence!=='string'||!item.evidence.trim()||!message.body.includes(item.evidence)){issues.push('ungrounded_field');continue;}
  if(item.contextual===true&&!question){issues.push('undelivered_context');continue;}
  if(!['clear','ambiguous'].includes(item.certainty)){issues.push('invalid_certainty');continue;}
  let value;try{value=JSON.parse(item.value_json);}catch{issues.push('invalid_value');patch[field]=null;pending.push(field);continue;}
  if(ADDRESS_FIELDS[field]){
   const key=ADDRESS_FIELDS[field];const address={...(patch.serviceAddress??prior.serviceAddress??{})};
   if(item.certainty==='ambiguous'||!valid(field,value)){delete address[key];pending.push('serviceAddress');if(item.certainty!=='ambiguous')issues.push('invalid_value');}
   else address[key]=value;
   patch.serviceAddress=require('./cleaningAddress').defaultServiceState(address);continue;
  }
  // Keep a described area distinct from a bare yes or an unanswered question.
  // The authenticated turn retains the original text. Never echo free text in SMS.
  if(field==='condition'&&(value==='unclear_severity'||(item.certainty==='ambiguous'&&prior.condition==='unclear_severity'))){
   patch.condition='unclear_severity';pending.push(field);continue;
  }
  if(item.certainty==='ambiguous'){patch[field]=null;pending.push(field);continue;}
  if(!valid(field,value)){issues.push('invalid_value');patch[field]=null;pending.push(field);continue;}
  patch[field]=field==='serviceAddress'&&value!==null?require('./cleaningAddress').defaultServiceState({...prior.serviceAddress,...value}):value;
 }
 // Removing requested extras requires an explicit response to the exact delivered exclusion offer.
 const excluded=patch.excludedExtras;
 if(excluded){const newly=excluded.filter(c=>!prior.excludedExtras?.includes(c));if(newly.length&&question!==extraRules.exclusionQuestion(newly,prior)){delete patch.excludedExtras;issues.push('exclusion_agreement_required');}}
 if(patch.extras&&prior.extras?.some(c=>!patch.extras.includes(c))){delete patch.extras;issues.push('requested_extra_cannot_disappear');}
 let intent=proposal.intent;
 if(!['information','unclear'].includes(intent)&&(typeof proposal.intent_evidence!=='string'||!proposal.intent_evidence.trim()||!message.body.includes(proposal.intent_evidence))){issues.push('ungrounded_intent');intent='unclear';}
 // Preserve other answers when the customer has not clarified the condition.
 if(askingCondition&&(prior.condition==null||prior.condition==='unclear_severity')&&patch.condition==null&&
    ['information','unclear'].includes(intent)&&!pending.includes('condition'))pending.push('condition');
 recurring.qualify({patch,prior,question,proposal,message,issues,pending});
 // Scope corrections and unresolved facts cannot simultaneously authorize terms.
 const changed=Object.keys(patch).some(k=>hash(prior[k]??null)!==hash(patch[k]));
 if(changed||pending.length||issues.length||proposal.conditional===true)if(['quote_accept','booking_approve','waitlist_accept'].includes(intent))intent='unclear';
 return {patch,pending,intent,issues,changed,slot_id:typeof proposal.slot_id==='string'&&proposal.slot_id?proposal.slot_id:null,conditional:proposal.conditional!==false};
}
function clarification(result,missing,known={},mode='booking'){
 const field=result.pending?.find(k=>missing.includes(k));
 if(field==='serviceAddress')return require('./cleaningAddress')[mode==='waitlist'?'coverageQuestionFor':'addressQuestionFor'](known.serviceAddress);
 if(field==='condition')return (result.patch?.condition??known.condition)==='unclear_severity'?questions.conditionSeverity:questions.conditionDetail;
 if(field==='initialDeepDecision')return recurring.recommendation(known.frequencyCode);
 if(field==='ongoingServiceCode')return recurring.clarifyDeep;
 if(field==='ongoingExtras')return 'Which extras should repeat, and how many of each on later visits?';
 if(field)return questions[field]||'Could you clarify that detail so I can quote it accurately?';
 return null;
}
// Only format prompts for qualification. The actual delivered question remains
// the evidence for decisions, including upgrades and removing an extra.
function nextPrompt(context,record,last){
 const {known_answers:known,missing_fields:missing,clarification_question:prompt}=context;
 const {result:r,failures}=record;
 const condition=r.patch.condition;
 if(!failures&&!known.serviceCode&&missing.includes('condition')&&condition==='unclear_severity')
  return severityAck;
 if(!failures&&!known.serviceCode&&!known.compareServices&&missing[0]==='serviceCode'&&condition&&!r.topic){
  const advice=condition==='ordinary'
   ?"Thanks for letting me know. Both cleanings include dusting accessible surfaces. Deep cleaning adds detail work on baseboards, doors and cabinet fronts."
   :"Thanks for letting me know. I'd suggest deep cleaning for the extra scrubbing.";
  return advice+" Would you like standard, deep or prices for both?";
 }
 if(known.compareServices&&r.topic==='compare_services'&&missing[0]!=='serviceCode'&&!failures&&
    !missing.includes('condition')&&!missing.includes('excludedExtras'))
  return "I can price both for you. "+prompt;
 if(r.topic&&prompt===questions.serviceCode)
  return "Would you like a price for standard cleaning, deep cleaning or both?";
 if(!failures||!last)return prompt;
 if(missing[0]==='condition'&&prompt===last)
  return known.condition==='unclear_severity'?severityRetry:detailRetry;
 if(missing[0]==='serviceCode'&&known.compareServices&&!r.topic)
  return failures===1?"I haven't selected either option. Which should I use for your quote, standard or deep?":
   "I still need the cleaning type for the quote. You can reply with just 'standard' or 'deep'.";
 if(missing[0]==='serviceCode'&&prompt===questions.serviceCode&&!r.topic)
  return failures===1?"Standard includes routine dusting. Deep adds detail work on baseboards, doors and cabinet fronts. Which would you like to price, or should I compare both?":
   "I can price standard, deep or both. Which would you like to see?";
 if(missing[0]==='serviceAddress'&&prompt==='What city is the home in?')
  return failures===1?"Which city should I use to check our service area?":"Could you send just the mailing city for the home?";
 // Do not change the text of exact approval or exclusion prompts.
 if(prompt===last&&prompt!==recurring.recommendation(known.frequencyCode)&&prompt!==recurring.clarifyDeep&&
    !missing.includes('excludedExtras')&&!missing.includes('condition'))
  return "I'm missing one detail. "+prompt;
 return prompt;
}
function qualificationPrompt(context,record,last,policy,reply){
 const known=context.known_answers,missing=context.missing_fields;
 const r=record?.result;
 const answer=reply?.body??require('./cleaningQuoteQuestions').qualificationAnswer(r?.topic,policy);
 let prompt=record?nextPrompt(context,record,last):context.clarification_question;
 // The native form retains this choice separately from the nullable priced
 // service. It never becomes a line item or an authorization to select one.
 const guided=known.serviceCodeRaw==='Help me choose'&&!known.serviceCode&&!r?.issues.length;
 if(guided&&known.compareServices&&r?.patch.condition==='ordinary'&&
    ['serviceCode','serviceAddress'].includes(missing[0])){
  // Preserve the engine's comparison (or the missing coverage question)
  // when both prices and the condition arrive together.
  prompt="I'd suggest standard cleaning for everyday dust and dirt. "+prompt;
 }else if(guided&&!known.compareServices&&missing[0]==='serviceCode'){
  if(!record){
   prompt=guideIntro+'\n'+(known.condition?guidedRecommendation(known.condition):guideCondition);
  }else if(!known.condition){
   prompt=r.topic?guideCondition:questions.conditionDetail;
   if(prompt===last)prompt=detailRetry;
  }else if(r.patch.condition||!record.failures){
   prompt=guidedRecommendation(known.condition);
  }
 }
 if(!answer)return prompt;
 if(missing[0]==='condition'&&!known.condition&&!r.pending.length){
  const previous=last?.split('\n').at(-1);
  if(previous===resumeCondition)return answer;
  prompt=previous===guideCondition?resumeCondition:guideCondition;
 }
 // Keep the actual authorization prompt intact as the final line. A topic
 // never supplies a price, choice, reply body or permission to proceed.
 return answer+'\n'+prompt;
}

function guidedRecommendation(condition){
 if(condition==='ordinary')return "I'd suggest standard cleaning. It covers everyday dusting and dirt, so you may not need the extra detail work. "+guideChoice;
 if(condition==='supported_buildup')return "I'd suggest deep cleaning. It includes extra scrubbing for kitchen grease and bathroom buildup. "+guideChoice;
 return questions.conditionSeverity;
}

// A single turn can ask a question AND correct details. Older agents did not
// distinguish actual requests from hypothetical alternatives. Never let those
// alternatives mutate a delivered quote or select a service by implication.
function turnFacts(proposal,message,{awaitingQuote,qualifying,choosing}){
 if(!sameMessage(proposal,message)||!Array.isArray(proposal.fields)||proposal.fields.length>40)return proposal;
 const question=proposal.intent==='question';
 const compare=question&&proposal.question_topic==='compare_services';
 const choosingByAffirmation=choosing&&/^(yes|no)[.!?]*$/i.test(message.body.trim());
 const fields=proposal.fields.filter(item=>{
  if(!item)return true; // validator will report the malformed field
  const real=item.use==='fact'||item.use==='correction';
  if(item.use==='hypothetical')return false;
  if(item.use!==undefined&&!real)return true; // fail validation, never treat as real
  if(question&&['initialDeepDecision','initialDeepRecommended','excludedExtras'].includes(item.field))return false;
  if(['serviceCode','ongoingServiceCode'].includes(item.field)){
   if(compare||choosingByAffirmation||question&&!real)return false;
   if(choosing&&(proposal.conditional!==false||!['question','information'].includes(proposal.intent)))return false;
  }
  if(question&&!real&&(awaitingQuote||qualifying)&&[...recurring.fields,'frequencyCode','extras','linenBedCount',...Object.values(extraRules.counts)].includes(item.field))return false;
  return true;
 });
 return {...proposal,fields};
}
function createInterpretation({db,operations,pricingRepository}){
 const action=async(s,name,p={})=>{const {data,error}=await db.rpc('cleaning_interpretation_action',{p_salon:s.salonId,p_conversation:s.conversationId,p_generation:s.generation,p_action:name,p_payload:p});if(error)throw fail(/CLEANING_[A-Z_]+/.exec(error.message||'')?.[0]||'CLEANING_INTERPRETATION_UNAVAILABLE',409);return data;};
 return {action,async activePolicy(s){return (await pricingRepository.action(s.salonId,'active'))?.policy;},async coverageAnswer(s){
  const version=await pricingRepository.action(s.salonId,'active');
  return require('./cleaningQuoteQuestions').qualificationAnswer('coverage',version?.policy);
 },async ingest(s,proposal,awaitingQuote=false,qualification=null){
  const c=await operations.context(s);if(!c.message)return null;
  const existing=await action(s,'get');if(existing)return existing;
  const state=await pricingRepository.action(s.salonId,'scope_get',{conversation_id:s.conversationId});
  // The original individual SMS rows remain the only evidence for decisions.
  // A burst may supply facts or ask questions, never grant a combined consent.
  const message=c.ordered_text?{...c.message,body:c.ordered_text}:c.message;
  const candidate=turnFacts(proposal,message,{awaitingQuote,qualifying:qualification!=null,
   choosing:state.input.compareServices||qualification?.[0]==='serviceCode'});
  // Only a server-generated, successfully delivered current plan supplies
  // context. The first line may explain a policy; the last asks the question.
  const prompt=qualification!=null?c.question?.split('\n').at(-1):c.question;
  const result=validateInterpretation(candidate,message,state.input,prompt);
  if(c.ordered_text){
   if(!sameMessage(candidate,message))throw fail('CLEANING_ORDERED_INPUT_MISMATCH',409);
   if(['quote_accept','quote_decline','waitlist_accept','waitlist_decline','booking_approve','slot_select'].includes(result.intent))result.intent='unclear';
   if(result.patch.initialDeepDecision||result.patch.excludedExtras)throw fail('CLEANING_SEPARATE_DECISION_REQUIRED',409);
  }
  if(result.intent==='question'){
   // Legacy quote-comparison records can have no topic. Preserve their
   // existing read-only explanation, never a change or approval.
   if(topics.includes(proposal.question_topic))result.topic=proposal.question_topic;
   else if(!awaitingQuote)result.topic='other';
   if(Array.isArray(proposal.additional_topics)){
    const more=[...new Set(proposal.additional_topics.filter(t=>topics.includes(t)&&t!==result.topic))];
    if(more.length)result.additionalTopics=more.slice(0,2);
   }
  }
  const compare=qualification!=null&&!awaitingQuote&&result.topic==='compare_services';
  // Rephrasing the same unanswered field must not reset the durable retry limit.
  const answeredTopic=result.topic&&result.topic!=='other'&&!result.issues.length?result.topic:null;
  // A grounded policy question is its own turn, not another failed
  // attempt to answer the same missing field. Keep unresolved loops bounded.
  result.question_hash=hash(answeredTopic&&!result.pending.length&&answeredTopic!=='compare_services'
   ?['answer',c.message.id]:qualification?.length?['qualification',qualification[0],answeredTopic]:c.question||'');
  const input=['change_booking','owner_review'].includes(result.intent)?state.input:mergeScopeInput(state.input,result.patch);
  if(compare)input.compareServices=true;
  const selected=result.patch.serviceCode||result.patch.initialDeepRecommended&&candidate?.fields?.some(f=>
   f?.field==='serviceCode'&&f.certainty==='clear'&&f.value_json==='"deep"');
  if(state.input.compareServices&&selected&&input!==state.input&&!result.issues.length)delete input.compareServices;
  return action(s,'save',{message_id:c.message.id,scope_revision:state.revision,input,result});
 },async read(s){return action(s,'get');}};
}
function approvalDecision(record,presentation){
 const r=record?.result;
 const unclear=(reason,question)=>({status:'not_verified',reason,clarification_question:question});
 if(!r||record.escalated)return unclear('interpretation_required','Our team needs to help with this request. Your appointment is not confirmed.');
 if(r.changed||r.pending?.length||r.issues?.length||r.conditional)return unclear('changed_details','I need to clarify the updated details before you approve a quote.');
 if(r.intent==='quote_decline'||r.intent==='owner_review'||r.intent==='change_booking')return unclear('rejected',"Nothing new is booked. Our team can review your request.");
 if(presentation.kind==='quote')return r.intent==='quote_accept'?{status:'approved'}:unclear('quote_unclear','Would you like to go ahead at this price, or is there something you want to clarify?');
 const slot=presentation.slots.find(x=>x.id===r.slot_id);
 if(!slot)return unclear('slot_unclear','Which of the offered times would you like?');
 if(r.intent==='booking_approve'&&require('./cleaningApprovalEvidence').presentationIntent(presentation)==='authorize')return {status:'approved',slot_id:slot.id};
 if(['slot_select','booking_approve'].includes(r.intent))return {status:'not_verified',reason:'confirmation_required',selected_slot_id:slot.id,clarification_question:`You chose ${require('./cleaningCustomerCopy').appointmentLabel(slot.start_at)}. Shall I book this appointment?`};
 return unclear('booking_unclear','Would you like me to book one of these times?');
}
const schema={type:'object',additionalProperties:false,properties:{
 message_text:{type:'string',description:'Exact latest inbound customer message, never the agent prompt or earlier message. Empty for initial BACKEND_FORM_EVENT.'},
 fields:{type:'array',items:{type:'object',additionalProperties:false,properties:{field:{type:'string',enum:FIELDS},value_json:{type:'string',description:'JSON encoded normalized value. For condition, use '+CONDITIONS.join(', ')+'. For unknown facts use null. Never invent missing facts.'},evidence:{type:'string',description:'Exact contiguous supporting span in message_text, including qualifications/negations.'},certainty:{type:'string',enum:['clear','ambiguous']},contextual:{type:'boolean',description:'True when this answer depends on a preceding question, such as yes; only use the latest delivered question.'}},required:['field','value_json','evidence','certainty','contextual']}},
 additional_topics:{type:'array',items:{type:'string',enum:topics},description:'Only for compound questions. Up to two other distinct topics also asked in this message.'},
 question_topic:{type:'string',enum:topics,description:'At ANY stage, use question intent and classify the question, including indirect requests. compare_services requests both prices; service_scope asks about included work. Also supply independently stated facts and corrections. Never infer a switch or decision from a question.'},
 intent:{type:'string',enum:INTENTS},intent_evidence:{type:'string',description:'Exact supporting span in current message. Interpret in the latest delivered question context, including negation, conditions and corrections.'},
 conditional:{type:'boolean',description:'True when acceptance depends on a new condition, unresolved fact or different terms.'},slot_id:{type:'string',description:'One actual backend offered slot ID resolved unambiguously from current options; empty when unclear or not applicable.'}},required:['message_text','fields','intent','intent_evidence','conditional','slot_id']};
schema.properties.fields.items.properties.use={type:'string',enum:FIELD_USES,description:'A real answer or request, a correction to a saved fact, or an alternative only being considered. Supply even when intent is question.'};
module.exports={CONDITIONS,FIELDS,INTENTS,valid,validateInterpretation,clarification,qualificationPrompt,createInterpretation,approvalDecision,schema};
