const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const test=require('node:test'),assert=require('node:assert/strict');
function harness(active){
 const routes=new Map(),sends=[],writes=[];
 const salon={id:'synthetic-salon',active,twilio_number:'+15555550100',owner_phone:'+15555550101'};
 const app={use(){},post(p,fn){routes.set(p,fn)},get(){},listen(){}};
 const express=()=>app;express.json=express.urlencoded=()=>()=>{};
 const noop=new Proxy(function(){return noop},{get:()=>noop});
 const supabase={from(table){const data=table==='salons'?salon:table==='conversations'?{id:'synthetic-conversation'}:{id:'synthetic-message'};
  const q={select(){return q},eq(){return q},insert(v){writes.push({table,v});return q},update(v){writes.push({table,v});return q},single:async()=>({data,error:null}),then(resolve){resolve({data,error:null})}};return q}};
 const twilio=()=>({messages:{create:async input=>{sends.push(input);return {sid:'SM_SYNTHETIC',status:'queued'}}}});
 const context={require(name){if(name==='express')return express;if(name==='twilio')return twilio;if(name==='@supabase/supabase-js')return {createClient:()=>supabase};if(name==='dotenv')return{config(){}};if(name==='cors')return()=>()=>{};if(name==='./services/cleaningConnections')return {createCleaningConnections:()=>({enabled:false,runtime:{},customerRuntime:{},staffSalonIds:[],toolsEnabled:false})};if(name.startsWith('./'))return noop;throw Error(name)},process:{env:{SUPABASE_URL:'https://synthetic.supabase.co'}},URL,console:{log(){},error(){}},setInterval(){throw Error('Runtime must remain disabled')},Date,Math,Buffer};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../server.js'),'utf8'),context);
 return {routes,sends,writes,context,salon};
}
function response(){return {statusCode:200,status(n){this.statusCode=n;return this},json(v){this.body=v;return this},send(v){this.body=v;return this},type(){return this}}}
for(const route of ['/dashboard-send-message','/dashboard-start-conversation','/sms-webhook','/voice-webhook','/call-status'])test(`inactive tenant cannot send via ${route}`,async()=>{
 const h=harness(false),res=response();await h.routes.get(route)({body:{salon_id:h.salon.id,customer_number:'+15555550102',message:'Synthetic',From:'+15555550102',To:h.salon.twilio_number,Body:'Hello',DialCallStatus:'no-answer'},query:{from:'+15555550102',to:h.salon.twilio_number}},res);
 assert.equal(h.sends.length,0);assert.equal(h.writes.length,0);assert.equal(res.statusCode,route.startsWith('/dashboard')?404:200);
});
test('automated helper rejects inactive tenant before database/provider work',async()=>{const h=harness(false);const result=await h.context.sendAndLogAutomatedMessage({salon:h.salon,customerNumber:'+15555550102',message:'Synthetic'});assert.equal(result.sent,false);assert.equal(h.sends.length,0);assert.equal(h.writes.length,0)});
for(const active of [true,undefined])test(`legacy active=${active} manual delivery behavior retained with mocked provider`,async()=>{const h=harness(active),res=response();await h.routes.get('/dashboard-send-message')({body:{salon_id:h.salon.id,customer_number:'+15555550102',message:'Synthetic'}},res);assert.equal(res.body.success,true);assert.equal(h.sends.length,1);assert.equal(h.writes.length,2)});
