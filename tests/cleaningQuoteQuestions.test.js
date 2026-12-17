const {test}=require('node:test');
const assert=require('node:assert/strict');
const {renderWaitlistQuote}=require('../services/cleaningWaitlistAi');
const {reportOperationFailure}=require('../messaging/operationDiagnostics');
const {answerQuestion}=require('../services/cleaningQuoteQuestions');

test('quote-only follow-up never formats a street address or changes the offer',()=>{
 const q={terms:{inputs:{serviceAddress:{city:'Escondido',state:'CA',postalCode:'92025'}},quote_only:true}};
 const prompt='Your current quote is unchanged. Does this scope and price work for you?';
 assert.equal(renderWaitlistQuote(q,[],'quote',true,prompt),prompt);
 assert.equal(renderWaitlistQuote(q,[],'quote',true),'Does this scope and price work for you?');
});
test('report application failures without leaking message or customer data',()=>{
 const entries=[];
 reportOperationFailure(e=>entries.push(e),'reply_finalize',{code:'CLEANING_ADDRESS_REQUIRED',status:422,message:'private'});
 assert.equal(entries[0].code,'CLEANING_ADDRESS_REQUIRED');assert.equal(entries[0].statusSource,'application');
 assert.ok(!JSON.stringify(entries).includes('private'));
});
test('only a read-only lookup of the issued policy can price a comparison',async()=>{
 const q={id:'quote',version_id:'issued',terms:{quote_only:true,inputs:{serviceCode:'deep'}}};
 const requests=[];
 const reply=await answerQuestion({},q,{result:{topic:'compare_services'}},{action:async(s,name,args)=>{
  requests.push([name,args]);return {id:'different'};
 }});
 assert.deepEqual(requests,[['question_policy',{quote_id:'quote'}]]);
 assert.match(reply,/can't verify/);assert.doesNotMatch(reply,/\$/);
});
