const {test}=require('node:test');
const assert=require('node:assert/strict');
const {endedEvidence,createReviewReconciler}=require('../services/cleaningReviewSession');
const session={session_id:'session',chat_id:'chat_example',agent_id:'agent',agent_version:'0',
 generation:3,revision:7,intake_id:'intake',created_at:new Date(Date.now()-10000).toISOString()};
const ended={chat_type:'api_chat',chat_status:'ended',chat_id:'chat_example',agent_id:'agent',agent_version:0,
 metadata:{inbox_session_id:'session'},end_timestamp:Date.now()-1000};
test('require positive, exact session evidence, including agent version zero',()=>{
 assert.deepEqual(endedEvidence(session,{...ended,transcript:'private'}),{...session,provider_status:'ended',ended_at:new Date(ended.end_timestamp).toISOString()});
 for(const change of [{chat_type:'web_chat'},{chat_status:'ongoing'},{chat_status:'error'},{chat_id:'chat_previous'},
  {agent_id:'elsewhere'},{agent_version:1},{agent_version:null},{metadata:null},{metadata:{inbox_session_id:'previous'}},
  {end_timestamp:undefined},{end_timestamp:Date.now()+100000},{end_timestamp:1}]){
   assert.equal(endedEvidence(session,{...ended,...change}),null);
 }
 assert.equal(endedEvidence({...session,created_at:null},ended),null);
});
test('failed reads, missing evidence and ongoing sessions cannot trigger a confirmation or provider write',async()=>{
 for(const response of [null,{ok:false,status:429},{ok:true,json:async()=>{throw Error('private');}},
  {ok:true,json:async()=>({...ended,chat_status:'ongoing'})},{ok:true,json:async()=>({...ended,chat_id:'chat_foreign'})}]){
  const calls=[],events=[],reads=[];
  const run=createReviewReconciler({salon:'test',apiKey:'private',supabase:{rpc:async(name,{p_action})=>{
   calls.push(p_action);return {data:[session]};
  }},fetcher:async(url,opts)=>{reads.push([url,opts.method]);if(!response)throw Error('private');return response;},recordDiagnostic:e=>events.push(e)});
  await run('+15555550101');
  assert.deepEqual(calls,['lookup']);assert.deepEqual(reads,[['https://api.retellai.com/get-chat/chat_example','GET']]);
  assert.doesNotMatch(JSON.stringify(events),/private|1555555|chat_example/);
 }
});
test('a delayed end is verified on authenticated intake after an earlier ongoing read',async()=>{
 let calls=[],reads=0;
 const run=createReviewReconciler({salon:'test',apiKey:'mock',supabase:{rpc:async(name,{p_action,p_payload})=>{
  calls.push(p_action);
  if(p_action==='confirm'){assert.equal(p_payload.session_id,session.session_id);return {data:{closed:true}};}
  return {data:[session]};
 }},fetcher:async()=>({ok:true,json:async()=>++reads===1?{chat_status:'ongoing'}:ended}),recordDiagnostic:assert.fail});
 await run();await run();await run('+15555550101');
 assert.deepEqual(calls,['recent','lookup','confirm']);
});