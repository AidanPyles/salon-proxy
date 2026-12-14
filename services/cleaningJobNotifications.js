// Durable staff SMS intents; no SDK/env access and no automatic worker at import.
const {hash,fail}=require('./cleaningPricing');
const {formatAddress}=require('./cleaningAddress');
const {appointmentLabel,durationLabel}=require('./cleaningCustomerCopy');
function createStaffRepository(db){return {async action(salon,action,payload={},actor=null){const {data,error}=await db.rpc('cleaning_staff_action',{p_salon:salon,p_action:action,p_payload:payload,p_actor:actor});if(error)throw fail(/CLEANING_[A-Z_]+/.exec(error.message||'')?.[0]||'CLEANING_STAFF_STORAGE_UNAVAILABLE');return data;}};}
const clean=(s,max)=>{if(typeof s!=='string'||!s.trim()||s.length>max||/[\x00-\x1f]/.test(s))throw fail('CLEANING_JOB_DETAILS_REQUIRED');return s.trim();};
function notificationBody(kind,job){
 const i=job.terms?.inputs,a=i?.serviceAddress;
 if(!['confirmed','cancelled','rescheduled','changed'].includes(kind)||!['standard','deep'].includes(i?.serviceCode)||!a||!job.terms.required_duration_minutes)throw fail('CLEANING_JOB_DETAILS_REQUIRED');
 const size=i.sizeSqFt||i.sizeRange&&`${i.sizeRange.min}-${i.sizeRange.max}`;if(!size)throw fail('CLEANING_JOB_DETAILS_REQUIRED');
 const count=n=>Number.isSafeInteger(n)&&n>=0&&n<=100;
 if(!(count(i.bedrooms)||i.bedroomRange&&count(i.bedroomRange.min)&&(i.bedroomRange.max===null||count(i.bedroomRange.max)&&i.bedroomRange.max>=i.bedroomRange.min))||!(count(i.fullBathrooms)&&count(i.halfBathrooms)||count(i.bathroomTotal*2)))throw fail('CLEANING_JOB_DETAILS_REQUIRED');
 if(job.terms.breakdown?.extras?.some(e=>e.code==='change_bed_linens')&&(!count(i.linenBedCount)||i.linenBedCount<1||i.cleanLinensProvided!==true))throw fail('CLEANING_JOB_DETAILS_REQUIRED');
 const label={confirmed:'Cleaning job confirmed',cancelled:'Cleaning job cancelled',rescheduled:'Cleaning job rescheduled',changed:'Cleaning job updated'}[kind];
 const extras=(job.terms.breakdown?.extras||[]).map(e=>(e.quantity!=null?`${e.quantity} `:'')+({inside_oven:'inside oven',inside_refrigerator:'inside emptied refrigerator',change_bed_linens:`change linens on ${i.linenBedCount} beds (customer linens; no laundry)`}[e.code]||clean(e.code,60))).join(', ')||'none';
 // Free-form instructions can contain an unlabeled door/gate code. Do not rely
 // on a regex to keep secrets out of lock-screen SMS previews.
 const body=`ClearSunday Cleaning: ${label}. ${clean(job.firstName,60)}. ${appointmentLabel(job.start_at)}. ${formatAddress(a)}. ${i.serviceCode==='deep'?'Deep':'Standard'}; ${size} sq ft; ${i.bedrooms??`${i.bedroomRange?.min}${i.bedroomRange?.max===null?'+':'-'+i.bedroomRange?.max}`} bedrooms; ${i.fullBathrooms!=null&&i.halfBathrooms!=null?`${i.fullBathrooms} full / ${i.halfBathrooms} half`:`${i.bathroomTotal} total`} baths. Estimated ${durationLabel(job.terms.required_duration_minutes)}. Extras: ${extras}. Access/pets: ${job.instructions?'see private calendar job details':'not supplied'}. Informational update; no acceptance needed.`;
 if(body.length>1600)throw fail('CLEANING_JOB_MESSAGE_TOO_LONG');return body;
}
function createJobNotifications({repository,loadJob,verifyCalendar,transport,enabled=false,recordDiagnostic=()=>{}}){
 return {async preparePending(salonId){const pending=await repository.action(salonId,'pending');const outcomes=[];for(const item of pending){try{outcomes.push(await this.recordVerifiedChange({salonId,bookingId:item.booking_id}));}catch{outcomes.push({bookingId:item.booking_id,status:'owner_review'});}}return outcomes;},async recordVerifiedChange({salonId,bookingId,kind='confirmed'}){
  // Both ports are server-owned. Never accept a model/browser's event, recipient,
  // booking terms, verified boolean or assignment as evidence.
  const job=await loadJob(salonId,bookingId);
  if(!job||job.salon_id!==salonId||job.id!==bookingId||job.status!==(kind==='cancelled'?'cancelled':'confirmed')||!job.provider_reference)throw fail('CLEANING_VERIFIED_BOOKING_REQUIRED');
  const e=await verifyCalendar(job,kind);
  if(!e||e.verified!==true||e.event_id!==job.provider_reference||e.operation_id!==job.operation_id||e.salon_id!==salonId||!e.calendar_id||!e.updated_at||!Number.isFinite(Date.parse(e.updated_at))||e.status!==(kind==='cancelled'?'cancelled':'confirmed'))throw fail('CLEANING_CALENDAR_EVIDENCE_REQUIRED');
  // The verifier returns the persisted current job snapshot only after matching
  // event private operation/tenant fields, calendar ID, time and duration.
  if(kind!=='cancelled'&&(Date.parse(e.start_at)!==Date.parse(job.start_at)||Date.parse(e.end_at)!==Date.parse(job.end_at)))throw fail('CLEANING_CALENDAR_EVIDENCE_REQUIRED');
  const contentHash=hash({firstName:job.firstName,terms:job.terms,start:job.start_at,end:job.end_at,instructions:job.instructions||''});
  const body=notificationBody(kind,job),revision=hash({kind,body,contentHash,event:job.provider_reference,providerUpdatedAt:e.updated_at});
  return repository.action(salonId,'enqueue',{booking_id:bookingId,kind,revision,body,evidence:{content_hash:contentHash,verified:true,event_id:e.event_id,calendar_id:e.calendar_id,operation_id:e.operation_id,updated_at:e.updated_at}});
 },async dispatchOne(salonId,id){
  if(!enabled||!transport)throw fail('CLEANING_STAFF_DISPATCH_DISABLED',503);
  const n=await repository.action(salonId,'claim',{id});if(!n.claimed)return n;
  // A crash after claim leaves 'sending' for owner evidence review, never reclaim.
  try{const result=await transport.send({salon:salonId,conversation:n.booking_id,operation:n.id,to:n.recipient,body:n.body});
   if(!/^SM[a-f0-9]{32}$/i.test(result?.sid||''))throw fail('CLEANING_PROVIDER_UNCERTAIN');
   return await repository.action(salonId,'receipt',{id,sid:result.sid,status:'accepted'});
  }catch(error){require('../messaging/operationDiagnostics').reportOperationFailure(recordDiagnostic,'sms_send',error,id);
   try{await repository.action(salonId,'receipt',{id,status:'uncertain'});}catch{/* claimed intent is durable and visible even on storage failure */}
   return {status:'uncertain'};
  }
 },async callback({salonId,id,sid,status}){return repository.action(salonId,'receipt',{id,sid,status:({queued:'accepted',accepted:'accepted',sending:'accepted',sent:'sent',delivered:'delivered',failed:'failed',undelivered:'undelivered'})[status]||status});}};
}
function createJobLoader({repository,loadCustomerJobContext}){return async(salonId,bookingId)=>{
 const b=await repository.action(salonId,'job',{booking_id:bookingId});
 if(!loadCustomerJobContext)throw fail('CLEANING_JOB_CONTEXT_REQUIRED');
 const context=await loadCustomerJobContext({salonId,conversationId:b.conversation_id,bookingId});
 if(context?.salonId!==salonId||context?.conversationId!==b.conversation_id)throw fail('CLEANING_JOB_CONTEXT_REQUIRED');
 return {...b,firstName:context.firstName,instructions:context.instructions};
};}
function createStaffProviderVerifier({client,accountSid,sender,enabled=false}){return async(n,callback)=>{
 if(!enabled||callback.AccountSid!==accountSid||!/^SM[a-f0-9]{32}$/i.test(callback.MessageSid||'')||n.provider_sid&&n.provider_sid!==callback.MessageSid)return false;
 // No retry. Lookup failure leaves the intent unresolved for the owner.
 const m=await client.messages(callback.MessageSid).fetch();
 return m.sid===callback.MessageSid&&m.accountSid===accountSid&&m.to===n.recipient&&m.from===sender&&m.body===n.body&&Number.isFinite(Date.parse(n.attempted_at))&&Number.isFinite(new Date(m.dateCreated).getTime())&&new Date(m.dateCreated).getTime()>=Date.parse(n.attempted_at)-5000&&new Date(m.dateCreated).getTime()<=Date.parse(n.attempted_at)+120000;
};}
function createStaffCalendarVerifier({getCalendar,getBinding}){return async(job,kind)=>{
 const binding=await getBinding(job);if(!binding?.tenantId||!binding.locationId||!binding.calendarId)throw fail('CLEANING_CALENDAR_BINDING_REQUIRED');
 const calendar=await getCalendar(binding);const e=(await calendar.events.get({calendarId:binding.calendarId,eventId:job.provider_reference},{retry:false})).data,p=e?.extendedProperties?.private;
 if(e?.id!==job.provider_reference||p?.inbox_operation!==job.operation_id||p?.inbox_conversation!==job.conversation_id||p?.tenant_id!==binding.tenantId||p?.location_id!==binding.locationId||e.status!==(kind==='cancelled'?'cancelled':'confirmed'))return null;
 return {verified:true,event_id:e.id,operation_id:job.operation_id,salon_id:job.salon_id,calendar_id:binding.calendarId,updated_at:e.updated,status:e.status,start_at:e.start?.dateTime,end_at:e.end?.dateTime};
};}
module.exports={createStaffRepository,createJobNotifications,notificationBody,createStaffProviderVerifier,createJobLoader,createStaffCalendarVerifier};
