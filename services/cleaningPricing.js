// Deterministic money-in-cents / time-in-minutes rules. No provider or env imports.
const {createHash,randomUUID}=require('node:crypto');
const fail=(code,status=422)=>Object.assign(Error(code),{code,status});
const stable=x=>Array.isArray(x)?'['+x.map(stable).join(',')+']':x&&typeof x==='object'?'{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+stable(x[k])).join(',')+'}':JSON.stringify(x);
const hash=x=>createHash('sha256').update(stable(x)).digest('hex');
const int=(n,min=0,max=10000000)=>Number.isSafeInteger(n)&&n>=min&&n<=max;
const id=x=>typeof x==='string'&&/^[a-z][a-z0-9_]{0,49}$/.test(x);
function validatePolicy(p){
 if(!p||![1,2].includes(p.schema)||typeof p.synthetic!=='boolean'||p.currency!=='USD'||!Array.isArray(p.services)||!p.services.length||p.services.length>30||!Array.isArray(p.extras)||p.extras.length>30||!Array.isArray(p.discounts)||p.discounts.length>12)throw fail('CLEANING_INVALID_POLICY');
 for(const k of ['bufferBeforeMinutes','bufferAfterMinutes','minimumNoticeMinutes'])if(!int(p[k],0,10080))throw fail('CLEANING_INVALID_SCHEDULING');
 if(!int(p.roundMinutes,1,120)||!int(p.quoteValidityMinutes,5,10080))throw fail('CLEANING_INVALID_DURATION');
 for(const list of [p.services,p.extras,p.discounts]){if(new Set(list.map(v=>v.code)).size!==list.length)throw fail('CLEANING_DUPLICATE_CODE');for(const r of list)if(!id(r.code)||typeof r.name!=='string'||!r.name.trim()||r.name.length>80)throw fail('CLEANING_INVALID_CODE');}
 for(const s of p.services){if(!int(s.minimumCents)||!Array.isArray(s.tiers)||!s.tiers.length||s.tiers.length>30)throw fail('CLEANING_INVALID_TIERS');let last=0;
  for(const t of s.tiers){if(!int(t.fromSqFt,1,1000000)||!int(t.toSqFt,t.fromSqFt,1000000)||t.fromSqFt!==last+1||!int(t.priceCents)||!int(t.minutes,1,2880))throw fail('CLEANING_INVALID_TIERS');last=t.toSqFt;}
 }
 for(const e of p.extras)if(!int(e.priceCents)||!int(e.minutes,0,1440))throw fail('CLEANING_INVALID_EXTRA');
 for(const d of p.discounts){if(typeof d.includeExtras!=='boolean'||!['percentage','fixed'].includes(d.type||'percentage')||((d.type||'percentage')==='percentage'?!int(d.basisPoints,0,10000):!int(d.amountCents)))throw fail('CLEANING_INVALID_DISCOUNT');if(d.serviceCodes&&(!Array.isArray(d.serviceCodes)||d.serviceCodes.some(c=>!p.services.some(s=>s.code===c))))throw fail('CLEANING_INVALID_DISCOUNT');}
 if(p.schema===2)require('./cleaningBusinessRules').validateBusinessPolicy(p);
 return structuredClone(p);
}
function calculate(p,input,context={}){validatePolicy(p);
 if(p.schema===2){const r=require('./cleaningBusinessRules').evaluate(p,input,context);return r.status==='quoted'?{...r,input_hash:hash(input)}:r;}
 if(!input||Object.keys(input).some(k=>!['serviceCode','sizeSqFt','extras','frequencyCode','serviceAddress'].includes(k)))throw fail('CLEANING_INVALID_INPUT');
 if(input.serviceAddress!==undefined)require('./cleaningAddress').normalizeAddress(input.serviceAddress);
 const s=p.services.find(s=>s.code===input.serviceCode);if(!s)throw fail('CLEANING_SERVICE_REQUIRED');
 if(!int(input.sizeSqFt,1,1000000))return {status:'missing_information',missing_fields:['sizeSqFt']};
 if(!Array.isArray(input.extras)||input.extras.length>30||new Set(input.extras).size!==input.extras.length)throw fail('CLEANING_INVALID_EXTRAS');
 const tier=s.tiers.find(t=>input.sizeSqFt>=t.fromSqFt&&input.sizeSqFt<=t.toSqFt);if(!tier)return {status:'owner_review',reason:'unsupported_size'};
 const extras=input.extras.map(code=>{const e=p.extras.find(e=>e.code===code);if(!e)throw fail('CLEANING_UNKNOWN_EXTRA');return e;});
 const configuredDiscount=input.frequencyCode==='one_time'?null:p.discounts.find(d=>d.code===input.frequencyCode);if(input.frequencyCode!=='one_time'&&!configuredDiscount)throw fail('CLEANING_UNKNOWN_FREQUENCY');
 const discount=configuredDiscount&&(!configuredDiscount.serviceCodes||configuredDiscount.serviceCodes.includes(s.code))?configuredDiscount:null;
 const extraCents=extras.reduce((n,e)=>n+e.priceCents,0),eligible=tier.priceCents+(discount?.includeExtras?extraCents:0);
 const discountCents=discount?(discount.type==='fixed'?Math.min(eligible,discount.amountCents):Math.floor((eligible*discount.basisPoints+5000)/10000)):0;
 const subtotal=tier.priceCents+extraCents-discountCents,amount=Math.max(s.minimumCents,subtotal);
 const minutes=Math.ceil((tier.minutes+extras.reduce((n,e)=>n+e.minutes,0))/p.roundMinutes)*p.roundMinutes;
 if(!int(amount)||!int(minutes,1,2880))throw fail('CLEANING_QUOTE_LIMIT');
 return {status:'quoted',currency:'USD',test_only:p.synthetic,amount_cents:amount,required_duration_minutes:minutes,buffer_before_minutes:p.bufferBeforeMinutes,buffer_after_minutes:p.bufferAfterMinutes,minimum_notice_minutes:p.minimumNoticeMinutes,
  breakdown:{base_cents:tier.priceCents,extras:extras.map(e=>({code:e.code,amount_cents:e.priceCents,minutes:e.minutes})),discount_cents:discountCents,minimum_adjustment_cents:amount-subtotal},inputs:structuredClone(input),input_hash:hash(input)};
}
function createPricingRepository(db){return {async action(salon,action,payload={},actor=null){const {data,error}=await db.rpc('cleaning_pricing_action',{p_salon:salon,p_action:action,p_payload:payload,p_actor:actor});if(error)throw fail(/CLEANING_[A-Z_]+/.exec(error.message||'')?.[0]||'CLEANING_STORAGE_UNAVAILABLE',409);return data;}};}
function createPricingService({repository,allowProductionActivation=false,allowSynthetic=false,quoteContext}){
 return {async settings(salon,actor,action,b={}){
  if(action==='list')return repository.action(salon,'list',{},actor);
  if(action==='import_draft'){validatePolicy(b.policy);if(hash(b.policy)!==b.source_hash)throw fail('CLEANING_IMPORT_HASH_MISMATCH');return repository.action(salon,'import_draft',{policy:b.policy,source_hash:b.source_hash},actor);}
  if(action==='save'){validatePolicy(b.policy);return repository.action(salon,'save',{policy:b.policy},actor);}
  const v=await repository.action(salon,'version',{version_id:b.version_id},actor);validatePolicy(v.policy);
  if(action==='preview'){const visits=b.previewCompletedVisits??0;if(!int(visits,0,100000))throw fail('CLEANING_INVALID_PREVIEW');const result=calculate(v.policy,b.input,{mode:'preview',completedVisits:visits});return repository.action(salon,'preview',{version_id:v.id,input:b.input,result:{...result,preview_completed_visits:visits}},actor);}
  if(action==='review')return repository.action(salon,'review',{version_id:v.id},actor);
  if(action==='activate'){
   if(b.confirm!==true)throw fail('CLEANING_REVIEW_REQUIRED');
   if(v.policy.synthetic?!allowSynthetic:!allowProductionActivation)throw fail('CLEANING_ACTIVATION_DISABLED',503);
   if(v.policy.schema===2&&(!v.policy.scheduling.availabilityConfirmed||!v.policy.scheduling.startDate||!v.policy.scheduling.durationsReviewed||!v.policy.scheduling.breaksConfirmed||!v.policy.coverage.boundariesConfirmed||v.policy.tax.status==='owner_review'))throw fail('CLEANING_BUSINESS_REVIEW_REQUIRED',409);
   return repository.action(salon,'activate',{version_id:v.id,expected_active:b.expected_active??null},actor);
  }throw fail('CLEANING_INVALID_ACTION');
 },async compare(salon,{conversationId,input,version}){
  if(!version||version.policy.schema!==2||version.policy.synthetic&&!allowSynthetic)return {status:'owner_review',reason:'pricing_unconfigured'};
  validatePolicy(version.policy);
  const context=await quoteContext(salon,{conversationId,input,policy:version.policy});
  return require('./cleaningQuoteQuestions').qualificationComparison(version.policy,input,context);
 },async quote(salon,{conversationId,requestId,input,expectedScopeRevision}){
  const state=await repository.action(salon,'scope_get',{conversation_id:conversationId});
  if(hash(state.input)!==hash(input)||state.revision!==expectedScopeRevision)throw fail('CLEANING_STALE_SCOPE',409);
  if(input.compareServices)return this.compare(salon,{conversationId,input,version:await repository.action(salon,'active')});
  const prior=await repository.action(salon,'quote_lookup',{conversation_id:conversationId,request_id:requestId,input_hash:hash(input)});if(prior){if(Date.parse(prior.expires_at)<=Date.now())return {status:'quote_expired'};if(prior.scope_revision!==state.revision||!['issued','accepted'].includes(prior.status))return {status:'stale_quote'};return prior;}
  const v=await repository.action(salon,'active');if(!v||v.policy.synthetic&&!allowSynthetic)return {status:'pricing_unconfigured'};
  const context=v.policy.schema===2&&quoteContext?await quoteContext(salon,{conversationId,input,policy:v.policy}):{};
  // Public/customer fields can never assert completed visits, tax or coverage.
  const terms=calculate(v.policy,input,{completedVisits:context?.completedVisits,coverageVerified:context?.coverageVerified,operatingMode:context?.operatingMode});if(terms.status!=='quoted')return terms;
  return repository.action(salon,'issue',{conversation_id:conversationId,request_id:requestId,version_id:v.id,input_hash:hash(input),scope_revision:state.revision,terms});
 }};
}
module.exports={validatePolicy,calculate,hash,createPricingRepository,createPricingService,fail};
