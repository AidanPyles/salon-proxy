const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {execFileSync}=require('node:child_process');
const {readFileSync}=require('node:fs');

test('thread ordering before range, refresh, empty and legacy threads, message types and RLS',
 {skip:!process.env.INBOX_SCHEMA_FIXTURE},async t=>{
 const name='inbox-order-'+randomUUID();
 const docker=(args,input)=>execFileSync('docker',args,{input,encoding:'utf8',timeout:30000,windowsHide:true}).trim();
 docker(['run','-d','--pull=never','--network','none','--name',name,'-e','POSTGRES_HOST_AUTH_METHOD=trust','postgres:17']);
 t.after(()=>docker(['rm','--force','--volumes',name]));
 for(let i=0;i<50;i++){try{docker(['exec',name,'pg_isready','-h','127.0.0.1','-U','postgres']);break;}catch{await new Promise(r=>setTimeout(r,200));}}
 const sql=text=>docker(['exec','-i',name,'psql','-XqAt','-v','ON_ERROR_STOP=1','-U','postgres'],'set client_min_messages=warning;\n'+text);
 const salon=randomUUID(),other=randomUUID(),user=randomUUID();
 const fixture=readFileSync(process.env.INBOX_SCHEMA_FIXTURE,'utf8');
 const migration=readFileSync('migrations/20261218211543_inbox_message_order.sql','utf8');
 sql(fixture+'\nbegin;\n'+migration+'\ncommit;');
 sql(`insert into auth.users values('${user}');
 insert into salons(id,business_name,owner_phone,twilio_number) values
 ('${salon}','Test','+15555550101','+15555550102'),('${other}','Other','+15555550103','+15555550104');
 insert into salon_users(user_id,salon_id) values('${user}','${salon}');
 insert into conversations(salon_id,customer_number,thread_code,created_at,last_activity_at)
 select '${salon}', '+1555555'||lpad(n::text,4,'0'),lpad(n::text,5,'0'),
 '2026-01-01'::timestamptz+interval '1 minute'*n,now()-interval '1 minute'*n from generate_series(1,415)n;
 insert into conversations(salon_id,customer_number,thread_code) values('${other}','+15555550001','00999');`);
 const asUser=`set role authenticated; set request.jwt.claim.sub='${user}';`;
 const page=(offset=0)=>sql(asUser+'select thread_code from inbox_conversation_list order by thread_at desc nulls last,id desc limit 3 offset '+offset).split('\n');
 assert.equal(sql(asUser+'select count(*) from inbox_conversation_list'),'415');
 assert.deepEqual(page(),['00415','00414','00413']);
 const insert=(id,dir,body,sec,legacy=false)=>sql(`insert into message_logs(salon_id,conversation_id,direction,from_number,to_number,body,created_at)
 select salon_id,${legacy?'null':'id'},'${dir}',${dir==='inbound'?"customer_number,'+15555550102'":"'+15555550102',customer_number"},'${body}','2026-01-02'::timestamptz+interval '1 second'*${sec}
 from conversations where thread_code='${id}';`);
 insert('00001','inbound','question',1);
 insert('00002','outbound','AI',2);
 insert('00003','outbound','manual',3);
 assert.deepEqual(page(),['00003','00002','00001']);
 assert.deepEqual(page(200),['00218','00217','00216']);
 sql("update conversations set last_activity_at=now(),unread_count=0 where thread_code='00001'; update message_logs set send_status='delivered' where body='AI';");
 insert('00002','inbound','late',1);
 insert('00999','outbound','different business',5,true);
 assert.deepEqual(page(),['00003','00002','00001']);
 assert.equal(sql(asUser+"select latest_body from inbox_conversation_list where thread_code='00002'"),'AI');
 insert('00001','inbound','next',4);
 assert.deepEqual(page(),['00001','00003','00002']);
 insert('00004','outbound','legacy',6,true);
 assert.deepEqual(page(),['00004','00001','00003']);
});
