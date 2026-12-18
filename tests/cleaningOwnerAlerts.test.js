const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {readFileSync,readdirSync}=require('node:fs');
const {execFileSync}=require('node:child_process');
const {formatAlert,createOwnerAlerts}=require('../services/cleaningOwnerAlerts');
const salon='b38eb4a0-3362-405c-9970-4340b2c9febb',conversation=randomUUID();
const phone='+17605550123',sender='+17605550101',account='AC'+'1'.repeat(32),owner='+15555554108';
const lead={name:'Jane',phone,submissionId:randomUUID(),qualified:true,
 nativeConsentEvidence:{sourceFunnelId:'test',rawChoice:true,matchesReviewedConfiguration:true,disclosureVersion:'test',configurationFingerprint:'a'.repeat(64)},
 answers:{city:'Escondido',bedrooms:3,bathrooms:2,sizeSqFt:1400}};
const item={kind:'lead',phone,conversation,lead,id:randomUUID(),from:sender,to:owner};
const config={salon,sender,account,publicBaseUrl:'https://test.invalid'};
test('quotes include available answers, preserve ranges and omit absent details',()=>{
 const formatted=formatAlert(salon,item);
 assert.match(formatted,/Jane, \(760\) 555-0123.*\nEscondido \/ 3 beds \/ 2 baths \/ 1,400 sq ft/);
 assert.ok(formatted.endsWith('/inbox?business='+salon+'&conversation='+conversation));
 const sparse=formatAlert(salon,{...item,lead:{phone,ranges:{sizeSqFt:{min:1000,max:1499}}}});
 assert.match(sparse,/1,000-1,499 sq ft/);assert.doesNotMatch(sparse,/undefined|null|bed|bath|Jane/);
 assert.throws(()=>formatAlert(salon,{...item,phone:owner}));
});
test('long inbound preserves the conversation link and stays within a single provider request',()=>{
 const body=formatAlert(salon,{...item,kind:'inbound',message:'a'.repeat(1600)});
 assert.ok(body.length<=1600&&body.endsWith(conversation));assert.match(body,/full text in Inbox/);
});
test('ambiguous provider outcomes are recorded without retry or logging customer data',async()=>{
 const logs=[],outcomes=[];let calls=0,claimed=false;
 const db={rpc:async(name,p)=>{assert.equal(name,'cleaning_owner_alert_action');
  if(p.p_action==='finish'){outcomes.push(p.p_payload);return {data:true};}
  if(claimed)return {data:null};claimed=true;return {data:item};}};
 const w=createOwnerAlerts({...config,db,client:{messages:{create:async()=>{calls++;throw Error(lead.name+phone);}}},recordDiagnostic:e=>logs.push(e)});
 await Promise.all([w.tick(),w.tick()]);await w.tick();
 assert.equal(calls,1);assert.equal(outcomes[0].status,'uncertain');assert.ok(logs.length);
 assert.ok(!JSON.stringify(logs).includes(phone)&&!JSON.stringify(logs).includes(lead.name));
});
test('native PostgreSQL intake and inbound hooks, independent delivery and no backfill',{skip:!process.env.INBOX_SCHEMA_FIXTURE},async t=>{
 const name='owner-alerts-'+randomUUID();
 const docker=(args,input)=>execFileSync('docker',args,{input,encoding:'utf8',timeout:30000,windowsHide:true}).trim();
 docker(['run','-d','--pull=never','--network','none','--name',name,'-e','POSTGRES_HOST_AUTH_METHOD=trust','postgres:17']);
 t.after(()=>docker(['rm','--force','--volumes',name]));
 for(let i=0;i<50;i++){try{docker(['exec',name,'pg_isready','-h','127.0.0.1','-U','postgres']);break;}catch{await new Promise(r=>setTimeout(r,200));}}
 const sql=text=>docker(['exec','-i',name,'psql','-XqAt','-v','ON_ERROR_STOP=1','-U','postgres'],'set client_min_messages=warning;\n'+text);
 const str=x=>"'"+JSON.stringify(x).replaceAll("'","''")+"'::jsonb";
 const files=readdirSync('migrations').filter(x=>x.endsWith('.sql')&&!x.includes('owner_delivery_reconsent')).sort();
 const migration=files.find(x=>x.endsWith('cleaning_owner_alerts.sql'));
 sql(readFileSync(process.env.INBOX_SCHEMA_FIXTURE,'utf8')+'\n'+files.filter(x=>x<migration).map(x=>readFileSync('migrations/'+x,'utf8')).join('\n'));
 sql(`insert into salons(id,business_name,owner_phone,twilio_number,active,owner_sms_alerts_enabled) values('${salon}','Test','${owner}','${sender}',true,true);
 insert into inbox_control_bindings values('${salon}',true,'${account}','${sender}');
 insert into inbox_chat_bindings(salon_id,enabled,tenant_id,location_id,agent_id,agent_version) values('${salon}',true,'${salon}','${conversation}','local',0);
 insert into cleaning_production_bindings(salon_id,source_id,funnel_id,intake_enabled,automation_enabled,consent_reviewed,consent_version,consent_fingerprint,operating_mode) values('${salon}','${conversation}','test',true,true,true,'test',repeat('a',64),'waitlist');`);
 const intake=(id,l)=>JSON.parse(sql(`select cleaning_connection_action('${salon}','ingest',${str({tenant_id:salon,location_id:conversation,source_id:conversation,intake_id:id,lead:l})});`));
 const inbound=(sid,body,customer=phone)=>JSON.parse(sql(`select inbox_control_action('${salon}',null,'inbound',${str({account,sid,customer,body,media:[]})});`));
 inbound('SM'+'a'.repeat(32),'historical','+17605550102');
 sql('begin;\n'+readFileSync('migrations/'+migration,'utf8')+'\ncommit;');
 assert.equal(sql('select count(*) from cleaning_owner_alerts'),'0');
 const id=randomUUID();
 assert.equal(intake(id,lead).duplicate,false);
 assert.equal(intake(id,lead).duplicate,true);
 const thread=sql(`select conversation_id from cleaning_intake_handoffs where intake_id='${id}'`);
 // Simulate the post-claim handling mode without creating a paid chat.
 assert.equal(sql(`update inbox_handling set mode='ai' where conversation_id='${thread}' and consent_verified returning mode`),'ai');
 const mid='SM'+'b'.repeat(32);
 inbound(mid,'Hello');assert.equal(inbound(mid,'Hello').duplicate,true);
 sql(`update inbox_handling set mode='human' where conversation_id='${thread}'`);
 inbound('SM'+'c'.repeat(32),'Hello');
 const db={rpc:async(name,p)=>{assert.equal(name,'cleaning_owner_alert_action');
  const data=sql(`set role service_role;select cleaning_owner_alert_action('${salon}','${p.p_action}',${str(p.p_payload)});`);
  return {data:data?JSON.parse(data):null};}};
 const sent=[],logs=[];
 const w=createOwnerAlerts({...config,db,client:{messages:{create:async m=>{
  sent.push(m);if(sent.length===1)throw Object.assign(Error('rejected'),{status:400,code:21610});
  return {sid:'SM'+String(sent.length).repeat(32)};
 }}},recordDiagnostic:e=>logs.push(e)});
 await w.tick();await w.tick();
 assert.equal(sent.length,3,JSON.stringify(logs));
 assert.ok(sent.every(x=>x.to===owner&&x.from===sender&&x.body.endsWith(thread)));
 assert.equal(sent[1].body,sent[2].body);
 assert.equal(sql("select count(*) from cleaning_owner_alerts where status='failed' and error_code='TWILIO_21610'"),'1');
 assert.equal(sql("select count(*) from cleaning_usage_attempts"),'0');
 assert.equal(sql("select count(*) from cleaning_intake_handoffs where status='pending'"),'1');
 const callback={query:Object.fromEntries(new URL(sent[1].statusCallback).searchParams),body:{From:sender,MessageSid:'SM'+'2'.repeat(32),MessageStatus:'delivered'}};
 const res={sendStatus:n=>n};
 assert.equal(await w.callback(callback,res),204);callback.body.MessageStatus='undelivered';
 assert.equal(await w.callback(callback,res),204);
 assert.equal(sql("select count(*) from cleaning_owner_alerts where status='delivered'"),'1');
 sql("alter table cleaning_owner_alerts add constraint simulate_failure check (false) not valid;");
 inbound('SM'+'d'.repeat(32),'STOP');
 assert.equal(sql(`select suppressed from inbox_handling where conversation_id='${thread}'`),'t');
 assert.equal(sql("select count(*) from message_logs where body='STOP'"),'1');
});
