const {test}=require('node:test');
const assert=require('node:assert/strict');
const {validateInterpretation,clarification}=require('../services/cleaningInterpretation');
const {questions,evaluate}=require('../services/cleaningBusinessRules');
const {offer}=require('../services/cleaningRecurring');
const base={serviceCode:'standard',frequencyCode:'every_two_weeks'};
function interpret(body,field,value,prior=base,question=questions.condition){
 const item={field,value_json:JSON.stringify(value),certainty:value==='unclear_severity'?'ambiguous':'clear',contextual:true,evidence:body};
 return validateInterpretation({message_text:body,fields:[item],intent:'information',conditional:false},{body,id:'inbound'},prior,question);
}
test('supported scrubbing produces a recommendation, only a separate reply to the offer may upgrade',()=>{
 const msg='theres build up grease around the stove and stubborn soap build up across most of the shower. both need extra scrubbing';
 const scope={...base,...interpret(msg,'condition','supported_buildup').patch};
 assert.equal(scope.initialDeepRecommended,true);
 assert.equal(scope.serviceCode,'standard');
 assert.equal(interpret('Yes','initialDeepDecision','accepted',scope,'How many ovens?').patch.serviceCode,undefined);
 const upgraded=interpret('Yes','initialDeepDecision','accepted',scope,offer).patch;
 assert.equal(upgraded.serviceCode,'deep');assert.equal(upgraded.ongoingServiceCode,'standard');
});
test('routine, unclear and unsupported descriptions stay distinct',()=>{
 assert.equal(interpret('Only a few crumbs','condition','ordinary').patch.initialDeepRecommended,undefined);
 const unclear=interpret('Not sure what will take it off the bathtub','condition','unclear_severity');
 assert.equal(clarification(unclear,['condition']),questions.conditionSeverity);
 for(const condition of ['unsupported_condition','substantial_buildup','unusual_conditions']){
  assert.equal(evaluate({},{...base,condition}).reason,'condition_requires_review');
 }
});
