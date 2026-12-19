// Permanent composition. Every provider mutation remains independently disabled.
const express=require('express');
const {createHash,timingSafeEqual,randomBytes,randomUUID}=require('node:crypto');
const {createPricingRepository,fail}=require('./cleaningPricing');
const {createRepository}=require('../messaging/controlledMessaging');
const {createChatRepository}=require('../messaging/retellChatMockAdapter');
const {createTwilioAdapter,createRetellTransport}=require('../messaging/providerAdapters');
const staff=require('./cleaningJobNotifications');
const {checkBookingSlot,effectiveNoticeMinutes,buildCleaningSlots}=require('./cleaningBookingRules');
function auth(key){return(req,res,next)=>{const value=req.get('x-cleaning-connection-key');if(!key||key.length<43||!value||!timingSafeEqual(createHash('sha256').update(key).digest(),createHash('sha256').update(value).digest()))return res.status(401).json({error:'CLEANING_CONNECTION_UNAUTHORIZED'});next();};}
async function syncConfirmedJobDetails({salon,jobs,sync,record,diagnostic}){
 for(const job of jobs){try{await sync({booking_id:job.booking_id});}catch(e){
  const uncertain=!e.code||/UNCERTAIN|UNAVAILABLE/.test(e.code);
  await record({salonId:salon,conversationId:job.conversation_id},{kind:uncertain?'booking_uncertain':'owner_review',code:uncertain?'OUTCOME_UNCERTAIN':'REVIEW_REQUIRED',operation:job.booking_id});
  diagnostic({stage:'calendar_job_details',code:/^(CLEANING|GOOGLE)_[A-Z_]+$/.test(e.code)?e.code:'CLEANING_CALENDAR_SYNC_UNCERTAIN',correlationId:job.booking_id});
 }}
}
function createCleaningConnections({supabase,twilioClient,env=process.env,fetcher=fetch,recordDiagnostic=()=>{}}){
 const salon=env.CLEANING_SALON_ID,key=env.CLEANING_CONNECTION_KEY;
 const runtimeEnabled=env.INBOX_PROVIDER_RUNTIME_ENABLED==='true'&&env.CLEANING_CUSTOMER_ENABLED==='true';
 const waitlistEnabled=env.CLEANING_WAITLIST_RUNTIME_ENABLED==='true';
 const sendsEnabled=(runtimeEnabled||waitlistEnabled)&&env.CLEANING_CUSTOMER_SMS_ENABLED==='true';
 const bookingEnabled=runtimeEnabled&&env.CLEANING_BOOKING_ENABLED==='true';
 const staffEnabled=env.CLEANING_STAFF_DISPATCH_ENABLED==='true';
 const action=async(name,payload={})=>{if(!salon)throw fail('CLEANING_BINDING_REQUIRED');const {data,error}=await supabase.rpc('cleaning_connection_action',{p_salon:salon,p_action:name,p_payload:payload});if(error)throw fail(/CLEANING_[A-Z_]+/.exec(error.message||'')?.[0]||'CLEANING_CONNECTION_UNAVAILABLE');return data;};
 const detailsAction=async(name,payload={})=>{const {data,error}=await supabase.rpc('cleaning_job_details_action',{p_salon:salon,p_action:name,p_payload:payload});if(error)throw fail(/CLEANING_[A-Z_]+/.exec(error.message||'')?.[0]||'CLEANING_JOB_DETAILS_REQUIRED');return data;};
 const scope=s=>{if(s.salonId!==salon)throw fail('CLEANING_SCOPE_MISMATCH',403);};
 const backend=async(name,payload={})=>{const u=new URL('/api/v1/cleaning-connections/'+name,env.CLEANING_BACKEND_ORIGIN);if(u.protocol!=='https:'||!key)throw fail('CLEANING_CONNECTION_REQUIRED');
  const r=await fetcher(u,{method:'POST',headers:{'Content-Type':'application/json','x-cleaning-connection-key':key},body:JSON.stringify(payload),signal:AbortSignal.timeout(20000)});
  const result=await r.json();if(!r.ok)throw fail(/^(CLEANING|GOOGLE)_[A-Z_]+$/.test(result.error?.code)?result.error.code:'CLEANING_BACKEND_UNAVAILABLE',r.status);return result;};
 const usage=require('./cleaningUsage').createCleaningUsage(supabase);
 const waitlistRepository=require('./cleaningWaitlist').createWaitlistRepository(supabase);

 const isWaitlist=async()=>{const state=await waitlistRepository.action(salon,'status');if(!['booking','waitlist'].includes(state?.mode))throw fail('CLEANING_MODE_UNVERIFIED',503);return state.mode==='waitlist';};
 const requireBookingMode=async()=>{if(await isWaitlist())throw fail('CLEANING_WAITLIST_ONLY',409);};
 const repository=createRepository(supabase),pricing=createPricingRepository(supabase),chatRepository=createChatRepository(supabase);
 const leadContext=async s=>{scope(s);return (await action('lead',{conversation_id:s.conversationId})).lead;};
 const serviceArea=async(s,address,options={})=>{scope(s);const active=await pricing.action(salon,'active');return require('./cleaningAddress').coverageStatus(address,active?.policy?.coverage,options).eligible;};
 async function constraints(s,t){scope(s);const evidence=await action('jobs');if(!evidence.complete)return {...evidence,busy:[]};
  const start=new Date(Date.parse(t.start_at)-86400000).toISOString(),end=new Date(Date.parse(t.end_at)+86400000).toISOString();return {...evidence,...await backend('calendar/busy',{start,end})};}
 const availability={constraints,async list(s,t){scope(s);if(!t.scheduling?.availabilityConfirmed)return [];
  const jobs=await action('jobs'),notice=effectiveNoticeMinutes(t,jobs.currentMinimumNoticeMinutes??0);if(!Number.isFinite(notice))return [];
  const start=Math.ceil((Date.now()+notice*60000)/1800000)*1800000,end=Date.now()+t.scheduling.maximumHorizonDays*86400000;
  const evidence={...jobs,...await backend('calendar/busy',{start:new Date(start).toISOString(),end:new Date(end).toISOString()})};
  return buildCleaningSlots(t,evidence);
 },async recheck(s,t){return checkBookingSlot(t,t,await constraints(s,t)).allowed;}};
 const provider={mode:'production_google',async book(s,t){scope(s);if(!bookingEnabled)throw fail('CLEANING_BOOKING_DISABLED');return usage.run(s,'booking',t.operation_id,undefined,claim=>backend('calendar/book',{operation_id:t.operation_id,authorized_until:claim.expires_at,...(claim.mode==='restricted_test'?{expected_calendar_id:claim.calendar_id}:{})}));}};
 const staffRepository=staff.createStaffRepository(supabase);
 const staffNotifications=staff.createJobNotifications({repository:staffRepository,enabled:staffEnabled,recordDiagnostic,
  loadJob:staff.createJobLoader({repository:staffRepository,loadCustomerJobContext:async s=>{scope(s);await action('assign',{booking_id:s.bookingId});const details=await detailsAction('get',{booking_id:s.bookingId});return {salonId:salon,conversationId:s.conversationId,firstName:details.firstName,instructions:details.instructions};}}),
  verifyCalendar:async(job)=>backend('calendar/evidence',{booking_id:job.id}),
  transport:{async send(p){if(!staffEnabled||p.salon!==salon)throw fail('CLEANING_STAFF_DISPATCH_DISABLED');const job=await action('booking',{booking_id:p.conversation});return usage.run({salonId:salon,conversationId:job.conversation_id},'staff_sms',p.operation,p.body,()=>createTwilioAdapter({client:twilioClient,enabled:true,allowedRecipients:[p.to],maxSends:1,publicBaseUrl:env.PUBLIC_BASE_URL,statusPath:'/cleaning-staff-status',recordDiagnostic}).send({...p,from:env.CLEANING_SENDER}));}}
 });
  const customerRuntime=require('./cleaningCustomerRuntime').createCleaningCustomerRuntime({supabase,enabled:runtimeEnabled,bookingEnabled,leadContext,serviceArea,availability,provider,jobNotifications:staffNotifications,recordDiagnostic,waitlistRepository,languageInterpretation:true,operatingMode:async()=>await isWaitlist()?'waitlist':'booking',
  authorizeProductionBooking:async s=>{scope(s);const b=await action('status');return bookingEnabled&&b.automation_enabled&&b.consent_reviewed;}});
 const changes=require('./cleaningBookingChanges').createBookingChanges({db:supabase,serviceArea,enabled:bookingEnabled,sendingEnabled:sendsEnabled,notifications:staffNotifications,diagnostic:recordDiagnostic,
  availability:async(s,r)=>{scope(s);const e=await action('jobs');return {...e,jobs:e.jobs.filter(j=>j.id!==r.booking_id),...await backend('calendar/change-availability',{change_id:r.id})};},
  calendar:{apply:async p=>{if((await usage.profile(salon)).mode!=='daily')throw fail('CLEANING_CHANGES_DISABLED');return backend('calendar/change',p);},reconcile:p=>backend('calendar/change-evidence',p)}});
 customerRuntime.operations.changes=changes;
 const executeCleaning=customerRuntime.execute;
 customerRuntime.execute=async(...args)=>{if(await isWaitlist()&&!waitlistEnabled)throw fail('CLEANING_TOOLS_DISABLED',503);return executeCleaning(...args);};
 const sms={isAllowed:to=>sendsEnabled&&/^\+[1-9]\d{7,14}$/.test(to),canSend:to=>sendsEnabled&&/^\+[1-9]\d{7,14}$/.test(to),
  async send(p){if(!sendsEnabled||p.salon!==salon)throw fail('CLEANING_SMS_DISABLED');const c=await repository.provider(p.salon,p.conversation,'context',{operation:p.operation});
   if(c.customer!==p.to||c.sender!==p.from||c.provider_account!==env.TWILIO_ACCOUNT_SID)throw fail('CLEANING_SMS_SCOPE');
   return usage.run({salonId:salon,conversationId:p.conversation},'customer_sms',p.operation,p.body,()=>createTwilioAdapter({client:twilioClient,enabled:true,allowedRecipients:[p.to],maxSends:1,publicBaseUrl:env.PUBLIC_BASE_URL,recordDiagnostic}).send(p));},
  lookup:createTwilioAdapter({client:twilioClient,repository,lookupEnabled:env.INBOX_PROVIDER_EVIDENCE_ENABLED==='true'}).lookup};
 const reconcileReview=require('./cleaningReviewSession').createReviewReconciler({supabase,salon,apiKey:env.RETELL_API_KEY,fetcher,recordDiagnostic});
 const rawTransport=createRetellTransport({apiKey:env.RETELL_API_KEY,fetcher,recordDiagnostic,timeoutMs:90000,enabled:runtimeEnabled,maxRequests:Number.MAX_SAFE_INTEGER});
 const transport={mode:'external',createChat:async(body,s)=>{if(await isWaitlist()&&!waitlistEnabled)throw fail('CLEANING_TOOLS_DISABLED');return usage.run(s,'chat',s?.operation,undefined,()=>rawTransport.createChat(body));},createChatCompletion:async(body,s)=>{if(await isWaitlist()&&!waitlistEnabled)throw fail('CLEANING_TOOLS_DISABLED');return usage.run(s,'completion',s?.operation,undefined,()=>rawTransport.createChatCompletion(body));}};
 const runtime=require('../messaging/controlledRuntime').createControlledRuntime({enabled:runtimeEnabled,repository,supabase,salonIds:salon?[salon]:[],transport,sms,booking:customerRuntime.booking,cleaningRuntime:customerRuntime,cleaningSalonIds:salon?[salon]:[],recordDiagnostic,
  googleEvidence:{async lookup(i){if(i.salon!==salon||i.kind!=='booking')return null;const e=await backend('calendar/evidence',{operation_id:i.operation});return e?.verified&&e.status==='confirmed'?{...i,verified:true,salon_id:salon,conversation_id:i.conversation,kind:'booking',outcome:'confirmed',provider_id:e.event_id}:null;}}});
 const router=express.Router();router.use(auth(key));
 router.use('/change',async(req,res,next)=>{try{await requireBookingMode();next();}catch{res.status(409).json({error:'CLEANING_WAITLIST_ONLY'});}});
 const wrap=fn=>async(req,res)=>{const correlationId=randomUUID();try{res.json(await fn(req.body||{}));}catch(e){recordDiagnostic({stage:'cleaning_connection',code:e.code||'CLEANING_CONNECTION_FAILED',correlationId});res.status(e.status||503).json({error:e.code||'CLEANING_CONNECTION_FAILED',correlationId});}};
 router.post('/status-mode',wrap(()=>waitlistRepository.action(salon,'status')));
 router.post('/readiness',wrap(async()=>{
  const {data,error}=await supabase.rpc('cleaning_waitlist_readiness',{p_salon:salon});
  if(error||!data)throw fail('CLEANING_READINESS_UNAVAILABLE');
  const {policy,providerAccount,sender,...safe}=data;
  if(policy)require('./cleaningPricing').validatePolicy(policy);
  return {...safe,inboxRevision:process.env.RENDER_GIT_COMMIT||null,publishedFormContractHash:require('node:crypto').createHash('sha256').update(JSON.stringify(require('../config/clearsunday-published-form.json'))).digest('hex'),pricingHash:policy?require('./cleaningPricing').hash(policy):null,
   providerAccountMatches:providerAccount===env.TWILIO_ACCOUNT_SID,senderConfigured:sender===env.CLEANING_SENDER,
   publicOriginMatches:env.PUBLIC_BASE_URL==='https://salon-proxy.onrender.com',
   runtimeEnabled,waitlistEnabled,sendsEnabled,bookingEnabled,staffEnabled,
   retellConfigured:!!env.RETELL_API_KEY,backend:await backend('readiness')};
 }));
 router.post('/status',wrap(async()=>({...await action('status'),runtimeEnabled,sendsEnabled,bookingEnabled,staffEnabled,usage:await usage.profile(salon),retellConfigured:!!env.RETELL_API_KEY,backend:await backend('status')})));
 router.post('/intake',wrap(async p=>{if(Object.keys(p).some(k=>k!=='intake_id')||!/^[-a-f0-9]{36}$/i.test(p.intake_id||''))throw fail('CLEANING_INVALID_REQUEST',400);
  const b=await action('status');if(!b.intake_enabled)throw fail('CLEANING_INTAKE_DISABLED',503);
  const {binding,receipt}=await backend('intake',p);if(receipt.kind!=='normalized_intake'||!receipt.data?.lead||receipt.intakeId!==p.intake_id)throw fail('CLEANING_INTAKE_EVIDENCE_REQUIRED');
  const lead=receipt.data.lead,ev=lead.nativeConsentEvidence;
  // A delayed delivery or restart can precede the periodic reconciliation.
  // This check cannot authorize intake. The regular ingest and claim still do that.
  if(runtimeEnabled&&waitlistEnabled&&b.automation_enabled&&b.operating_mode==='waitlist'&&
     binding?.source_id===b.sourceId&&binding.tenant_id===b.tenantId&&binding.location_id===b.locationId&&
     ev?.sourceFunnelId===b.funnelId&&ev.rawChoice===true&&ev.matchesReviewedConfiguration===true&&
     lead.qualified===true&&lead.submissionId&&lead.submissionId===ev.submissionId){
   await reconcileReview(lead.phone);
  }
  return action('ingest',{...binding,intake_id:p.intake_id,lead});}));
 router.post('/booking',wrap(async p=>{const job=await action('booking',{operation_id:p.operation_id,booking_id:p.booking_id});return {...job,job_details:await detailsAction('get',{booking_id:job.id})};}));
 router.post('/change',wrap(async p=>{if(Object.keys(p).some(k=>!['id','authorize_write'].includes(k)))throw fail('CLEANING_INVALID_REQUEST');return changes.repository.action(salon,p.authorize_write===true?'authorize_write':'get',{id:p.id});}));
 let lastDetailsSync=0;
 let running=false;
 async function tick(){if(running||!runtimeEnabled&&!staffEnabled&&!waitlistEnabled)return {disabled:true};running=true;try{
  const waitlistMode=await isWaitlist();if(waitlistMode&&!waitlistEnabled)return {disabled:true};
  if(runtimeEnabled){for(const pending of await action('pending')){
   const receipt=await action('claim',{intake_id:pending.intake_id});if(!receipt.claimed)continue;
   let prepared;try{
    if(waitlistMode&&(receipt.reconsent_verified||receipt.returning_request))await pricing.action(salon,'scope',{conversation_id:receipt.conversation_id,input:require('./cleaningBusinessRules').leadInputs(receipt.lead)});
    const capability=randomBytes(32).toString('hex');prepared=await chatRepository.action(salon,receipt.conversation_id,'prepare',{generation:receipt.generation,capability_hash:createHash('sha256').update(capability).digest('hex'),booking_context:{status:'none'}});
    if(!prepared.claimed)throw fail('CLEANING_SESSION_ALREADY_ATTEMPTED');
    const state=await repository.action(salon,receipt.conversation_id,'get');if(state.state.mode!=='ai'||state.state.suppressed||!state.state.consent_verified||state.state.generation!==receipt.generation)throw fail('CLEANING_SESSION_INELIGIBLE');
    const created=await transport.createChat({agent_id:prepared.agent_id,agent_version:prepared.agent_version,metadata:{inbox_session_id:prepared.session_id},retell_llm_dynamic_variables:{coordinator_context:JSON.stringify({version:1,lead:{answers:receipt.lead.answers,ranges:receipt.lead.ranges},history:[],booking:{status:'none'}}),coordinator_operating_mode:waitlistMode?'waitlist':'booking',coordinator_session_key:capability,coordinator_generation:String(receipt.generation),coordinator_handling:state.state.mode,coordinator_suppressed:String(state.state.suppressed||!state.state.consent_verified)}},{salonId:salon,conversationId:receipt.conversation_id,operation:prepared.session_id});
    if(created.chat_type!=='api_chat'||created.agent_id!==prepared.agent_id||typeof created.chat_id!=='string')throw fail('CLEANING_INVALID_CHAT');
    const ready=await chatRepository.action(salon,receipt.conversation_id,'ready',{session_id:prepared.session_id,chat_id:created.chat_id});if(!ready.ready)throw fail('CLEANING_SESSION_INELIGIBLE');
    const result=await runtime.chatAdapter.initialForm({salonId:salon,conversationId:receipt.conversation_id,sessionId:prepared.session_id,context:{intake_id:receipt.intake_id,answers:receipt.lead.answers,ranges:receipt.lead.ranges}});
    if(result.status==='uncertain'||result.discarded)throw fail('CLEANING_HANDOFF_UNCERTAIN');await action('finish',{intake_id:receipt.intake_id,status:'completed'});
   }catch(e){if(prepared?.claimed)await chatRepository.action(salon,receipt.conversation_id,'fail',{session_id:prepared.session_id});await action('finish',{intake_id:receipt.intake_id,status:'uncertain'});recordDiagnostic({stage:'cleaning_handoff',code:e.code||'CLEANING_HANDOFF_UNCERTAIN',correlationId:receipt.intake_id});}
  }await runtime.tick();if(waitlistMode)await reconcileReview();}
  if(!waitlistMode&&bookingEnabled&&(await usage.profile(salon)).mode==='daily'&&Date.now()-lastDetailsSync>=300000){lastDetailsSync=Date.now();await syncConfirmedJobDetails({salon,jobs:await detailsAction('confirmed'),sync:p=>backend('calendar/sync-details',p),record:customerRuntime.operations.record,diagnostic:recordDiagnostic});}
  if(!waitlistMode&&staffEnabled){await staffNotifications.preparePending(salon);for(const id of await action('staff_queue'))await staffNotifications.dispatchOne(salon,id);}
 }finally{running=false;}}
 return {router,runtime,customerRuntime,staffRepository,staffNotifications,waitlistRepository,tick,enabled:runtimeEnabled||staffEnabled||waitlistEnabled,
  staffVerifier:staff.createStaffProviderVerifier({client:twilioClient,accountSid:env.TWILIO_ACCOUNT_SID,sender:env.CLEANING_SENDER,enabled:env.INBOX_PROVIDER_EVIDENCE_ENABLED==='true'}),
  toolsEnabled:runtimeEnabled,staffSalonIds:salon?[salon]:[],salon};
}
module.exports={createCleaningConnections,auth,syncConfirmedJobDetails};
