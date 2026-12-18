const {test}=require('node:test');
const assert=require('node:assert/strict');
const {validateInterpretation,createInterpretation,qualificationPrompt,approvalDecision}=require('../services/cleaningInterpretation');
const {questions}=require('../services/cleaningBusinessRules');
const {qualificationComparison}=require('../services/cleaningQuoteQuestions');
const {smsSegments}=require('../services/cleaningUsage');
const dusty='I have a very dusty home- that is my main issue ';
const both=' Give me a quote for both';
const field=(field,value,evidence)=>({field,evidence,value_json:JSON.stringify(value),contextual:false,certainty:'clear'});
const proposal=(body,fields=[],intent='information')=>({message_text:body.trim(),fields,intent,intent_evidence:body.trim(),conditional:false,slot_id:''});
const dust=proposal(dusty,[field('condition','ordinary','very dusty home')]);
const compare={...proposal(both,[],'question'),question_topic:'compare_services',intent_evidence:'quote for both'};
const scope={frequencyCode:'one_time',wholeHome:true,extras:[],sizeRange:{min:1000,max:1499},bedroomRange:{min:1,max:2},bathroomTotal:2,serviceAddress:{postalCode:'92083'}};
const context={operatingMode:'waitlist',coverageVerified:true,completedVisits:0};
const policy={services:['standard','deep'].map((code,i)=>({code,tiers:[{fromSqFt:1000,toSqFt:1499,includedBathrooms:2,
 priceCents:[22500,35000][i],minutes:[150,270][i]}],bathroomAdjustment:{wholeCents:2500,halfCents:1500,wholeMinutes:30,halfMinutes:15}})),
 rules:{outOfScope:[],reviewRequests:[]},extras:[{code:'inside_oven',quantityField:'ovenCount',priceCents:4000,minutes:30}],
 scheduling:{},coverage:{cities:['Vista'],state:'CA'},roundMinutes:5,tax:{status:'owner_managed_invoicing'}};

test('outer spaces are harmless, changes to the actual message or supporting span still fail closed',()=>{
 assert.equal(validateInterpretation(dust,{body:dusty},{},questions.serviceCode).patch.condition,'ordinary');
 for(const body of ['I have a very dusty home',dusty.replace('very ','very  '),'not '+dusty,' ']){
  assert.deepEqual(validateInterpretation(dust,{body},{},questions.serviceCode).issues,['interpretation_required']);
 }
 const forged=proposal(dusty,[field('condition','ordinary','looks fine')]);
 assert.deepEqual(validateInterpretation(forged,{body:dusty},{},questions.serviceCode).issues,['ungrounded_field']);
});
test('both observed get_lead_context proposals persist through a missing city without authorizing a choice',async()=>{
 let input=structuredClone(scope),message,question=questions.serviceCode;
 const runtime=createInterpretation({
  operations:{context:async()=>({message,question})},
  pricingRepository:{action:async()=>({revision:1,input})},
  db:{rpc:async(name,{p_action,p_payload})=>{
   assert.equal(name,'cleaning_interpretation_action');
   if(p_action==='get')return {data:null};
   assert.equal(p_action,'save');input=p_payload.input;return {data:{result:p_payload.result,failures:0}};
  }}
 });
 async function ingest(body,p){
  message={body,id:'synthetic'};
  const record=await runtime.ingest({},p,false,['serviceCode']);
  assert.equal(approvalDecision(record,{kind:'quote'}).status,'not_verified');
  return record;
 }
 const record=await ingest(dusty,dust);
 question=qualificationPrompt({known_answers:input,missing_fields:['serviceCode'],clarification_question:question},record,question);
 assert.match(question,/dusting/);assert.equal(input.serviceCode,undefined);
 await ingest(both,compare);
 assert.equal(input.condition,'ordinary');assert.equal(input.compareServices,true);
 const missing=qualificationComparison(policy,input,context);
 assert.deepEqual(missing.missing_fields,['serviceAddress']);question=missing.clarification_question;
 await ingest('Vista',proposal('Vista',[field('addressCity','Vista','Vista')]));
 const result=qualificationComparison(policy,input,context);
 assert.match(result.clarification_question,/\$225.*\$350/);
 assert.equal(result.quote_id,undefined);assert.equal(input.serviceCode,undefined);
 assert.ok(smsSegments(result.clarification_question)<=3);
 question=result.clarification_question;
 await ingest('Standard please',proposal('Standard please',[field('serviceCode','standard','Standard')]));
 assert.equal(input.serviceCode,'standard');assert.equal(input.compareServices,undefined);
});
test('same scope and extras, no fictional coverage or unresolved buildup pricing',()=>{
 const input={...scope,compareServices:true,condition:'ordinary',serviceAddress:{city:'Vista',postalCode:'92083'},extras:['inside_oven'],ovenCount:2};
 const evaluate=patch=>qualificationComparison(policy,{...input,...patch},context);
 assert.match(evaluate({}).clarification_question,/\$305.*\$430/);
 assert.equal(evaluate({condition:'unclear_severity'}).clarification_question,questions.conditionSeverity);
 assert.equal(evaluate({condition:'unsupported_condition'}).status,'owner_review');
 assert.equal(evaluate({wholeHome:false}).status,'owner_review');
 assert.equal(qualificationComparison(policy,input,{...context,coverageVerified:false}).status,'owner_review');
 assert.throws(()=>qualificationComparison(policy,input,{...context,operatingMode:'booking'}));
});
