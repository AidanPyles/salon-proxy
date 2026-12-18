const {createTwilioAdapter}=require('../messaging/providerAdapters');
const {leadInputs}=require('./cleaningBusinessRules');
const {names}=require('./cleaningExtras');
const {frequencies}=require('./cleaningRecurring');
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const sid=/^(SM|MM)[a-f0-9]{32}$/i;
const clean=v=>typeof v==='string'?v.replace(/\s+/g,' ').trim():'';
function measure(n,range,unit){
 const format=x=>x.toLocaleString('en-US');
 if(Number.isFinite(n))return format(n)+' '+unit+(n===1||unit==='sq ft'?'':'s');
 if(!Number.isFinite(range?.min))return '';
 return format(range.min)+(Number.isFinite(range.max)?'-'+format(range.max):'+')+' '+unit+(unit==='sq ft'?'':'s');
}
function formatAlert(salon,item){
 if(!uuid.test(salon)||!uuid.test(item.conversation)||!item.phone)throw Error('MISSING_SOURCE');
 const link='\nOpen conversation: https://inbox.pylesautomation.com/inbox?business='+salon+'&conversation='+item.conversation;
 const phone=item.phone.replace(/^\+1(\d{3})(\d{3})(\d{4})$/,'($1) $2-$3');
 let body;
 if(item.kind==='lead'&&item.lead?.phone===item.phone){
  const lead=item.lead,a=lead.answers||{},h=leadInputs(lead),address=h.serviceAddress||{};
  const details=[clean(address.city||a.city),clean(address.postalCode||a.postalCode),
   measure(h.bedrooms,h.bedroomRange,'bed'),
   measure(h.bathroomTotal,null,'bath')||[measure(h.fullBathrooms,null,'full bath'),measure(h.halfBathrooms,null,'half bath')].filter(Boolean).join(', ')||clean(a.bathroomsRaw),
   measure(h.sizeSqFt,h.sizeRange,'sq ft'),
   ({standard:'Standard',deep:'Deep'})[h.serviceCode]||clean(a.serviceCodeRaw),
   h.frequencyCode==='one_time'?'One-time':frequencies[h.frequencyCode]||clean(a.frequencyCodeRaw),
   h.extras?.map(x=>names[x]||x).join(', ')||(!h.extras?clean(a.extrasRaw):'')].filter(Boolean);
  body='New ClearSunday quote request: '+[clean(lead.name),phone].filter(Boolean).join(', ')+'.';
  if(details.length)body+='\n'+details.join(' / ');
 }else if(item.kind==='inbound'&&item.message?.trim()){
  body='ClearSunday message from '+phone+':\n'+item.message;
 }else throw Error('MISSING_SOURCE');
 // One provider message. Keep the original in Inbox for exceptionally long texts.
 const tail='... [full text in Inbox]';
 if(body.length+link.length>1600)body=body.slice(0,1600-link.length-tail.length).replace(/[\uD800-\uDBFF]$/,'')+tail;
 return body+link;
}
function createOwnerAlerts({db,client,salon,account,sender,publicBaseUrl,recordDiagnostic=()=>{}}){
 const action=async(name,payload)=>{
  const r=await db.rpc('cleaning_owner_alert_action',{p_salon:salon,p_action:name,p_payload:payload});
  if(r.error)throw Error('ALERT_STORAGE');
  return r.data;
 };
 const log=(code,id)=>recordDiagnostic({stage:'cleaning_owner_alert',code,correlationId:id});
 const finish=async(id,status,provider,code)=>{
  if(status==='failed'||status==='uncertain')log(code,id);
  await action('finish',{id,status,sid:provider,code});
 };
 async function dispatch(item){
  if(item.skipped){log('DESTINATION_DISABLED',item.id);return;}
  let body;
  try{body=formatAlert(salon,item);}catch{return finish(item.id,'failed',null,'MISSING_SOURCE');}
  const adapter=createTwilioAdapter({client,enabled:true,allowedRecipients:[item.to],maxSends:1,
   publicBaseUrl,statusPath:'/cleaning-owner-status'});
  let response;
  try{
   response=await adapter.send({salon,conversation:item.conversation,operation:item.id,from:item.from,to:item.to,body});
  }catch(e){
   const rejected=e.status>=400&&e.status<500&&e.status!==408;
   return finish(item.id,rejected?'failed':'uncertain',null,Number.isInteger(e.code)?'TWILIO_'+e.code:rejected?'REJECTED':'TRANSPORT');
  }
  if(!sid.test(response?.sid))return finish(item.id,'uncertain',null,'MISSING_SID');
  const failed=['failed','undelivered','canceled'].includes(response.status);
  await finish(item.id,failed?'failed':response.status==='delivered'?'delivered':'accepted',response.sid,failed?'TWILIO_FAILED':null);
 }
 let running=false;
 async function tick(){
  if(running)return;
  running=true;
  let id;
  try{
   for(let i=0;i<10;i++){
    const item=await action('claim',{account,sender});
    if(!item)break;
    id=item.id;
    await dispatch(item);
   }
  }catch{log('ALERT_STORAGE_OR_DISPATCH',id);}
  finally{running=false;}
 }
 // Mounted only behind the canonical Twilio signature and account check.
 async function callback(req,res){
  const {inbox_operation:id,inbox_salon:tenant}=req.query;
  const {MessageSid:provider,MessageStatus:status,ErrorCode:code}=req.body;
  if(tenant!==salon||!uuid.test(id)||!sid.test(provider)||req.body.From!==sender)return res.sendStatus(400);
  try{
   if(status==='delivered')await finish(id,'delivered',provider,null);
   if(['failed','undelivered','canceled'].includes(status))
    await finish(id,'failed',provider,/^\d{1,8}$/.test(code)?'TWILIO_'+code:'TWILIO_FAILED');
   return res.sendStatus(204);
  }catch{log('ALERT_CALLBACK_UNRESOLVED',id);return res.sendStatus(503);}
 }
 return {tick,callback};
}
module.exports={formatAlert,createOwnerAlerts};
