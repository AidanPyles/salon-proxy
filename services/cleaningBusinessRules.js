// Version 2 owner rules. Preview context is explicitly synthetic; production
// coverage and completed visits must come from trusted server ports, never tools.
const fail=code=>Object.assign(Error(code),{code,status:422});
const int=(v,min=0,max=1000000)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const review=reason=>({status:'owner_review',reason});
const extraRules=require('./cleaningExtras');
const questions={...extraRules.questions,serviceCode:'Would you like standard or deep cleaning?',sizeSqFt:'Which size range covers the entire interior being cleaned?',bedrooms:'How many bedrooms are being cleaned?',fullBathrooms:'How many full bathrooms are there?',halfBathrooms:'How many half bathrooms are there?',condition:"Is this mostly routine cleaning, or are there areas that need extra scrubbing? For example, thick grease on the stove or soap buildup that's difficult to remove.",conditionSeverity:"For the areas you mentioned, is it household buildup that needs a good scrub, or are there hardened layers that need specialized removal?",conditionDetail:"Which areas need extra scrubbing? Is it a few spots or most of the surface?",wholeHome:'Does this cover the entire interior of the home?',extras:'Would you like any appliance, cabinet, drawer, window or linen extras?',frequencyCode:'Would you like one-time, weekly, every two weeks, or every four weeks cleaning?',bathroomCounts:'How many full and half bathrooms are there?',linenBedCount:'How many beds need clean linens?',cleanLinensProvided:'Will you provide clean linens? No washing, drying or folding is included.',conditionAndScope:'Is there substantial buildup, and are we cleaning the whole interior?',linenDetails:'How many beds need changing, and will you provide clean linens? No laundry is included.',refrigeratorWillBeEmpty:'Will the refrigerator be emptied before the cleaning?',serviceAddress:require('./cleaningAddress').addressQuestion};
function missing(fields,input){return {status:'missing_information',missing_fields:fields,clarification_question:fields.includes('fullBathrooms')&&fields.includes('halfBathrooms')?questions.bathroomCounts:fields.includes('linenBedCount')&&fields.includes('cleanLinensProvided')?questions.linenDetails:fields[0]==='serviceAddress'?require('./cleaningAddress').addressQuestionFor(input?.serviceAddress):questions[fields[0]]};}
function leadInputs(lead){
 const input={...lead.quoteInputs},answers=lead.answers||{};
 for(const key of [...extraRules.fields,'serviceCode','sizeSqFt','bedrooms','fullBathrooms','halfBathrooms','bathroomTotal','linenBedCount','cleanLinensProvided','condition','wholeHome','extras','frequencyCode','serviceAddress','refrigeratorWillBeEmpty','reviewFlags'])if(input[key]==null&&answers[key]!=null)input[key]=structuredClone(answers[key]);
 // Existing durable native receipts predate the normalized extras field.
 // Native multi-selects can be arrays or semicolon-joined labels. Match entire
 // published labels first: the linen label itself contains a semicolon.
 if(input.extras==null&&lead.mappingVersion==='clearsunday-native-v1'){
  const choices={...require('../config/clearsunday-published-form.json').extraValues,'Change bed linens':['change_bed_linens']};
  if(typeof answers.extrasRaw==='string'){
   let selected=[answers.extrasRaw];
   if(answers.extrasRaw.startsWith('[')){try{selected=JSON.parse(answers.extrasRaw);}catch{selected=null;}}
   else if(!Object.hasOwn(choices,answers.extrasRaw)){
    selected=[];let remaining=answers.extrasRaw;
    const labels=Object.keys(choices).sort((a,b)=>b.length-a.length);
    while(remaining){
     const label=labels.find(x=>remaining===x||remaining.startsWith(x+'; '));
     if(!label){selected=null;break;}
     selected.push(label);remaining=remaining.slice(label.length);
     if(remaining){remaining=remaining.slice(2);if(!remaining){selected=null;break;}}
    }
   }
   if(Array.isArray(selected)&&selected.length&&selected.every(x=>typeof x==='string'&&Object.hasOwn(choices,x))&&!(selected.length>1&&selected.some(x=>['No extras needed.','No extras needed'].includes(x))))input.extras=[...new Set(selected.flatMap(x=>choices[x]))];
   else if(answers.extrasRaw)input.reviewFlags=[...(input.reviewFlags||[]),'unrecognized_or_conflicting_form_extras'];
  }
 }
 const addressAnswers=Object.fromEntries([['city',answers.city],['state',answers.state],['postalCode',answers.postalCode]].filter(([,v])=>typeof v==='string'&&v.trim()));
 if(Object.keys(addressAnswers).length)input.serviceAddress={...addressAnswers,...input.serviceAddress};
 if(input.sizeSqFt==null&&lead.ranges?.sizeSqFt)input.sizeRange={min:lead.ranges.sizeSqFt.min,max:lead.ranges.sizeSqFt.max};
 if(input.bedrooms==null&&lead.ranges?.bedrooms)input.bedroomRange={min:lead.ranges.bedrooms.min,max:lead.ranges.bedrooms.max};
 // Preserve total bathroom units; pricing/time depend on excess units, not an invented breakdown.
 if(input.bathroomTotal==null&&answers.bathrooms!=null)input.bathroomTotal=answers.bathrooms;
 if(input.wholeHome==null)input.wholeHome=true; // Owner-approved default; explicit partial-home requests still review.
 if(input.serviceAddress)input.serviceAddress=require('./cleaningAddress').defaultServiceState(input.serviceAddress);
 return input;
}
function validateBusinessPolicy(p){
 for(const s of p.services){if(!Array.isArray(s.scope)||!s.scope.length||s.scope.some(x=>typeof x!=='string'||x.length>300))throw fail('CLEANING_INVALID_SCOPE_RULES');
  if(s.minimumCents!==0)throw fail('CLEANING_NO_ADDITIONAL_MINIMUM');
  if(!s.bathroomAdjustment||Object.entries(s.bathroomAdjustment).some(([k,v])=>!['wholeCents','halfCents','wholeMinutes','halfMinutes'].includes(k)||!int(v))||['wholeCents','halfCents','wholeMinutes','halfMinutes'].some(k=>!int(s.bathroomAdjustment[k])))throw fail('CLEANING_INVALID_BATHROOM_RULES');
  for(const t of s.tiers)if(!int(t.includedBathrooms,0,100))throw fail('CLEANING_INVALID_BATHROOM_RULES');
 }
 for(const e of p.extras){if(e.quantityField!==undefined&&(extraRules.counts[e.code]!==e.quantityField||e.priceBasis!=='per_unit'))throw fail('CLEANING_INVALID_EXTRA');}
 for(const e of p.extras)if(e.code==='change_bed_linens'&&(!int(e.minutesPerBed,1,120)||e.minutes!==0||e.requiresCustomerLinens!==true||e.priceBasis!=='per_visit'))throw fail('CLEANING_INVALID_LINEN_EXTRA');
 for(const d of p.discounts)if(d.type!=='percentage'||d.includeExtras!==false||!int(d.startsAfterCompletedVisits,1,100)||!Array.isArray(d.serviceCodes)||d.serviceCodes.some(c=>c!=='standard'))throw fail('CLEANING_INVALID_DISCOUNT');
 const s=p.scheduling;
 if(!s||s.timeZone!=='America/Los_Angeles'||!Array.isArray(s.workingDays)||!s.workingDays.length||new Set(s.workingDays).size!==s.workingDays.length||s.workingDays.some(d=>!int(d,0,6))||!int(s.startMinute,0,1439)||!int(s.endMinute,s.startMinute+1,1440)||!int(s.maximumHorizonDays,1,365)||!int(s.minimumGapMinutes,0,1440)||!int(s.maximumJobsPerDay,1,10)||s.travelRequiresEvidence!==true)throw fail('CLEANING_INVALID_SCHEDULING');
 for(const k of ['availabilityConfirmed','durationsReviewed','breaksConfirmed'])if(typeof s[k]!=='boolean')throw fail('CLEANING_INVALID_SCHEDULING');
 if(s.startDate!==null&&(!/^\d{4}-\d{2}-\d{2}$/.test(s.startDate)||new Date(s.startDate+'T12:00Z').toISOString().slice(0,10)!==s.startDate))throw fail('CLEANING_INVALID_SCHEDULING');
 if(!require('./cleaningReservation').validBreakRules(s))throw fail('CLEANING_INVALID_SCHEDULING');
 if(!p.coverage||!Array.isArray(p.coverage.cities)||!p.coverage.cities.length||p.coverage.cities.some(c=>typeof c!=='string'||!c.trim())||p.coverage.state!=='CA'||typeof p.coverage.boundariesConfirmed!=='boolean')throw fail('CLEANING_INVALID_COVERAGE');
 if(p.coverage.method!==undefined&&(p.coverage.method!=='mailing_city_state'||p.coverage.includeUnincorporated!==true||p.coverage.municipalBoundaryVerification!==false))throw fail('CLEANING_INVALID_COVERAGE');
 if(!p.tax||!['owner_review','not_required','owner_managed_invoicing'].includes(p.tax.status)||p.tax.rate!==null)throw fail('CLEANING_TAX_REVIEW_REQUIRED');
 if(!p.rules||p.rules.bedroomSurchargeCents!==0||p.rules.extraPetFeeCents!==0||p.rules.otherSurcharges!==false||p.rules.partialHome!=='owner_review'||p.rules.futureRecurringBookingAuthorized!==false||p.rules.cancellationRescheduling!=='owner_review'||!Array.isArray(p.rules.reviewRequests)||!Array.isArray(p.rules.outOfScope))throw fail('CLEANING_INVALID_SCOPE_RULES');
 if(!['unfinished','manual_stripe_invoice_after_completion'].includes(p.rules.payments)||p.rules.cleanerNotifications!=='unfinished'||!Array.isArray(p.rules.exclusions)||typeof p.rules.priceTerms!=='string')throw fail('CLEANING_INVALID_SCOPE_RULES');
 if(p.tax.status==='owner_managed_invoicing'&&p.rules?.payments!=='manual_stripe_invoice_after_completion')throw fail('CLEANING_MANUAL_INVOICE_REQUIRED');
 // Pending decisions are stored with the draft, never included in sellable extras.
 if(p.rules.pendingExtras!==undefined){
  if(!Array.isArray(p.rules.pendingExtras)||p.rules.pendingExtras.some(e=>!e||typeof e.code!=='string'||e.automaticQuotingEnabled!==false||e.priceCents!==null||!int(e.minutesPerBed,1,1440)||typeof e.durationConfirmed!=='boolean'||typeof e.scope!=='string'||!p.rules.reviewRequests.includes(e.code)||p.extras.some(x=>x.code===e.code)))throw fail('CLEANING_PENDING_EXTRA_NOT_APPROVED');
 }
}
const recurring=require('./cleaningRecurring');
function evaluate(p,i,context={}){
 if(!i||typeof i!=='object'||Array.isArray(i))throw fail('CLEANING_INVALID_INPUT');
 return recurring.evaluate(p,i,context,evaluateVisit);
}
function evaluateVisit(p,i,context){
 const allowed=[...extraRules.fields,'serviceCode','sizeSqFt','sizeRange','bedrooms','bedroomRange','fullBathrooms','halfBathrooms','bathroomTotal','linenBedCount','cleanLinensProvided','condition','wholeHome','extras','frequencyCode','serviceAddress','refrigeratorWillBeEmpty','reviewFlags'];
 if(!i||Object.keys(i).some(k=>!allowed.includes(k)))throw fail('CLEANING_INVALID_INPUT');
 if(i.reviewFlags!==undefined&&(!Array.isArray(i.reviewFlags)||i.reviewFlags.some(x=>typeof x!=='string')))throw fail('CLEANING_INVALID_INPUT');
 if(i.reviewFlags?.length)return review('condition_or_request_requires_review');
 if(i.wholeHome===false)return review('partial_home');
 if(i.condition==='unclear_severity')return {status:'missing_information',missing_fields:['condition'],clarification_question:questions.conditionSeverity};
 // Only routine cleaning and in-scope scrubbing are eligible. Unknown and
 // historical substantial_buildup classifications still fail closed.
 if(i.condition!=null&&!['ordinary','supported_buildup'].includes(i.condition))return review('condition_requires_review');
 const service=p.services.find(s=>s.code===i.serviceCode);if(i.serviceCode&&(!service||p.rules.outOfScope.includes(i.serviceCode)))return review('unsupported_service');
 const absent=[];if(!service)absent.push('serviceCode');
 let range;if(i.sizeSqFt!=null){if(!int(i.sizeSqFt,1))throw fail('CLEANING_INVALID_SIZE');range={min:i.sizeSqFt,max:i.sizeSqFt};}
 if(i.sizeRange!=null){const r=i.sizeRange;if(!int(r.min,1)||r.max!==null&&!int(r.max,r.min))throw fail('CLEANING_INVALID_SIZE');if(range&&(range.min<r.min||range.max>r.max))throw fail('CLEANING_CONFLICTING_SIZE');if(!range)range={min:r.min,max:r.max};}
 if(!range)absent.push('sizeSqFt');
 let tier;if(range&&service){tier=service.tiers.find(t=>range.max!==null&&range.min>=t.fromSqFt&&range.max<=t.toSqFt);if(!tier){if(range.min>service.tiers.at(-1).toSqFt)return review('unsupported_size');return missing(['sizeSqFt']);}}
 if(i.bedrooms==null){if(!i.bedroomRange)absent.push('bedrooms');else if(!int(i.bedroomRange.min,0,100)||i.bedroomRange.max!==null&&!int(i.bedroomRange.max,i.bedroomRange.min,100))throw fail('CLEANING_INVALID_ROOM_COUNT');}else if(!int(i.bedrooms,0,100))throw fail('CLEANING_INVALID_ROOM_COUNT');
 const split=i.fullBathrooms!=null&&i.halfBathrooms!=null;
 for(const k of ['fullBathrooms','halfBathrooms'])if(i[k]!=null&&!int(i[k],0,100))throw fail('CLEANING_INVALID_ROOM_COUNT');
 if(i.bathroomTotal!=null&&(!Number.isFinite(i.bathroomTotal)||!int(i.bathroomTotal*2,0,200)))throw fail('CLEANING_INVALID_ROOM_COUNT');
 if(split&&i.bathroomTotal!=null&&i.bathroomTotal!==i.fullBathrooms+i.halfBathrooms/2)throw fail('CLEANING_CONFLICTING_BATHROOM_COUNT');
 const totalBaths=split?i.fullBathrooms+i.halfBathrooms/2:i.bathroomTotal;
 if(totalBaths==null){if(i.fullBathrooms==null)absent.push('fullBathrooms');if(i.halfBathrooms==null)absent.push('halfBathrooms');}
 if(i.condition==null)absent.push('condition');if(i.wholeHome!=null&&typeof i.wholeHome!=='boolean')throw fail('CLEANING_INVALID_INPUT');
 if(i.extras==null)absent.push('extras');else if(!Array.isArray(i.extras)||new Set(i.extras).size!==i.extras.length||i.extras.length>30)throw fail('CLEANING_INVALID_EXTRAS');
 if(!i.frequencyCode)absent.push('frequencyCode');
 const quoteOnly=context.operatingMode==='waitlist';
 const a=require('./cleaningAddress').addressStatus(i.serviceAddress);if((quoteOnly?a.missing.some(k=>['city','state','postalCode'].includes(k)):!a.complete))absent.push('serviceAddress');
 if(i.unsupportedExtras!==undefined&&(!Array.isArray(i.unsupportedExtras)||i.unsupportedExtras.some(c=>!i.extras?.includes(c))||new Set(i.unsupportedExtras).size!==i.unsupportedExtras.length))throw fail('CLEANING_INVALID_EXTRAS');
 if(i.excludedExtras!==undefined&&(!Array.isArray(i.excludedExtras)||i.excludedExtras.some(c=>!i.extras?.includes(c))||new Set(i.excludedExtras).size!==i.excludedExtras.length))throw fail('CLEANING_INVALID_EXCLUSIONS');
 for(const f of ['cabinetScopeConfirmed','drawerScopeConfirmed','windowScopeConfirmed','refrigeratorWillBeEmpty','cleanLinensProvided'])if(i[f]!=null&&typeof i[f]!=='boolean')throw fail('CLEANING_INVALID_INPUT');
 if(absent.length){const r=missing(absent,i);if(quoteOnly&&absent[0]==='serviceAddress')r.clarification_question=require('./cleaningAddress').coverageQuestionFor(i.serviceAddress);return r;}
 const detail=extraRules.details(p,i,{requirementsInQuote:quoteOnly});if(detail.missing_fields)return {...missing(detail.missing_fields,i),...detail,status:'missing_information',clarification_question:detail.clarification_question||missing(detail.missing_fields,i).clarification_question};
 const {extras,lines}=detail;
 if(!p.coverage.cities.some(c=>c.toLowerCase()===a.address.city.toLowerCase())||a.address.state!==p.coverage.state)return review('outside_service_cities');
 if(context.mode!=='preview'&&context.coverageVerified!==true)return review('service_area_unconfirmed');
 if(context.mode!=='preview'&&p.tax.status==='owner_review')return review('tax_configuration_required');
 const frequency=i.frequencyCode==='one_time'?null:p.discounts.find(d=>d.code===i.frequencyCode);if(i.frequencyCode!=='one_time'&&!frequency)return review('unsupported_frequency');
 const eligible=frequency?.serviceCodes.includes(service.code);
 if(eligible&&!int(context.completedVisits))return review('completed_visit_evidence_required');
 const discount=eligible&&context.completedVisits>=frequency.startsAfterCompletedVisits?frequency:null;
 const excessUnits=Math.max(0,totalBaths*2-tier.includedBathrooms*2),whole=Math.floor(excessUnits/2),half=excessUnits%2;
 const bathroomCents=whole*service.bathroomAdjustment.wholeCents+half*service.bathroomAdjustment.halfCents;
 const bathroomMinutes=whole*service.bathroomAdjustment.wholeMinutes+half*service.bathroomAdjustment.halfMinutes;
 const extraCents=lines.reduce((n,e)=>n+e.amount_cents,0),base=tier.priceCents+bathroomCents;
 // Round the discounted total (not the discount) to the nearest cent.
 const discounted=discount?recurring.discountedCents(base,discount.basisPoints):base;
 const amount=discounted+extraCents,minutes=Math.ceil((tier.minutes+bathroomMinutes+lines.reduce((n,e)=>n+e.minutes,0))/p.roundMinutes)*p.roundMinutes;
 if(!int(amount)||!int(minutes,1,2880))throw fail('CLEANING_QUOTE_LIMIT');
 return {status:'quoted',currency:'USD',test_only:p.synthetic,amount_cents:amount,required_duration_minutes:minutes,duration_provisional:!p.scheduling.durationsReviewed,flat_rate:true,
  buffer_before_minutes:p.bufferBeforeMinutes,buffer_after_minutes:p.bufferAfterMinutes,minimum_notice_minutes:p.minimumNoticeMinutes,scheduling:structuredClone(p.scheduling),tax_review_required:p.tax.status==='owner_review',
  ...(p.tax.status==='owner_managed_invoicing'?{tax_handling:'owner_managed_invoicing',amount_basis:'service_price'}:{}),
  service_name:service.name,service_scope:service.scope,exclusions:p.rules.exclusions,price_terms:p.rules.priceTerms,pricing_schema:2,size_range:range,
  payment_terms:p.rules.payments==='manual_stripe_invoice_after_completion'?{method:'manual_stripe_invoice',invoice_after:'confirmed_cleaning_completion',payment_due:'same_day',automatic_collection:false,tracking:'stripe'}:null,
  discount_evidence:{completed_visits:eligible?context.completedVisits:null,applied:!!discount,frequency:i.frequencyCode},
  // Keep the exact authorized scope snapshot: the database compares it at issue.
  // Purchased extras belong in the breakdown; excluded requests remain in inputs.
  ...(quoteOnly?{quote_only:true,booking_address_required:true,preparation_basis:'requirements_in_quote'}:{}),
  breakdown:{base_cents:tier.priceCents,included_bathrooms:tier.includedBathrooms,excess_bathrooms:excessUnits/2,bathroom_cents:bathroomCents,bathroom_minutes:bathroomMinutes,extras:lines,discount_cents:base-discounted,minimum_adjustment_cents:0},inputs:quoteOnly?structuredClone(i):{...structuredClone(i),serviceAddress:a.address}};
}
module.exports={validateBusinessPolicy,evaluate,evaluateVisit,questions,leadInputs};
