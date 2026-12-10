// Version 2 owner rules. Preview context is explicitly synthetic; production
// coverage and completed visits must come from trusted server ports, never tools.
const fail=code=>Object.assign(Error(code),{code,status:422});
const int=(v,min=0,max=1000000)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const review=reason=>({status:'owner_review',reason});
const questions={serviceCode:'Would you like standard or deep cleaning?',sizeSqFt:'Which size range covers the entire interior being cleaned?',bedrooms:'How many bedrooms are being cleaned?',fullBathrooms:'How many full bathrooms are there?',halfBathrooms:'How many half bathrooms are there?',condition:'Is there any substantial buildup or unusual condition we should know about?',wholeHome:'Does this cover the entire interior of the home?',extras:'Would you like the inside of an oven or an emptied refrigerator cleaned?',frequencyCode:'Would you like one-time, weekly, every two weeks, or every four weeks cleaning?',refrigeratorWillBeEmpty:'Will the refrigerator be emptied before the cleaning?',serviceAddress:require('./cleaningAddress').addressQuestion};
function missing(fields){return {status:'missing_information',missing_fields:fields,clarification_question:questions[fields[0]]};}
function leadInputs(lead){
 const input={...lead.quoteInputs},answers=lead.answers||{};
 for(const key of ['serviceCode','sizeSqFt','bedrooms','fullBathrooms','halfBathrooms','condition','wholeHome','extras','frequencyCode','serviceAddress','refrigeratorWillBeEmpty','reviewFlags'])if(input[key]==null&&answers[key]!=null)input[key]=structuredClone(answers[key]);
 if(input.sizeSqFt==null&&lead.ranges?.sizeSqFt)input.sizeRange={min:lead.ranges.sizeSqFt.min,max:lead.ranges.sizeSqFt.max};
 if(input.bedrooms==null&&lead.ranges?.bedrooms)input.bedroomRange={min:lead.ranges.bedrooms.min,max:lead.ranges.bedrooms.max};
 // A total such as 3.5 does not prove the number of full versus half bathrooms.
 return input;
}
function validateBusinessPolicy(p){
 for(const s of p.services){if(!Array.isArray(s.scope)||!s.scope.length||s.scope.some(x=>typeof x!=='string'||x.length>300))throw fail('CLEANING_INVALID_SCOPE_RULES');
  if(s.minimumCents!==0)throw fail('CLEANING_NO_ADDITIONAL_MINIMUM');
  if(!s.bathroomAdjustment||Object.entries(s.bathroomAdjustment).some(([k,v])=>!['wholeCents','halfCents','wholeMinutes','halfMinutes'].includes(k)||!int(v))||['wholeCents','halfCents','wholeMinutes','halfMinutes'].some(k=>!int(s.bathroomAdjustment[k])))throw fail('CLEANING_INVALID_BATHROOM_RULES');
  for(const t of s.tiers)if(!int(t.includedBathrooms,0,100))throw fail('CLEANING_INVALID_BATHROOM_RULES');
 }
 for(const d of p.discounts)if(d.type!=='percentage'||d.includeExtras!==false||!int(d.startsAfterCompletedVisits,1,100)||!Array.isArray(d.serviceCodes)||d.serviceCodes.some(c=>c!=='standard'))throw fail('CLEANING_INVALID_DISCOUNT');
 const s=p.scheduling;
 if(!s||s.timeZone!=='America/Los_Angeles'||!Array.isArray(s.workingDays)||!s.workingDays.length||new Set(s.workingDays).size!==s.workingDays.length||s.workingDays.some(d=>!int(d,0,6))||!int(s.startMinute,0,1439)||!int(s.endMinute,s.startMinute+1,1440)||!int(s.maximumHorizonDays,1,365)||!int(s.minimumGapMinutes,0,1440)||!int(s.maximumJobsPerDay,1,10)||s.travelRequiresEvidence!==true)throw fail('CLEANING_INVALID_SCHEDULING');
 for(const k of ['availabilityConfirmed','durationsReviewed','breaksConfirmed'])if(typeof s[k]!=='boolean')throw fail('CLEANING_INVALID_SCHEDULING');
 if(s.startDate!==null&&(!/^\d{4}-\d{2}-\d{2}$/.test(s.startDate)||new Date(s.startDate+'T12:00Z').toISOString().slice(0,10)!==s.startDate))throw fail('CLEANING_INVALID_SCHEDULING');
 if(!Array.isArray(s.breaks)||s.breaks.some(b=>!int(b.day,0,6)||!int(b.startMinute,s.startMinute,s.endMinute-1)||!int(b.endMinute,b.startMinute+1,s.endMinute)))throw fail('CLEANING_INVALID_SCHEDULING');
 if(!p.coverage||!Array.isArray(p.coverage.cities)||!p.coverage.cities.length||p.coverage.cities.some(c=>typeof c!=='string'||!c.trim())||p.coverage.state!=='CA'||typeof p.coverage.boundariesConfirmed!=='boolean')throw fail('CLEANING_INVALID_COVERAGE');
 if(!p.tax||!['owner_review','not_required'].includes(p.tax.status)||p.tax.rate!==null)throw fail('CLEANING_TAX_REVIEW_REQUIRED');
 if(!p.rules||p.rules.bedroomSurchargeCents!==0||p.rules.extraPetFeeCents!==0||p.rules.otherSurcharges!==false||p.rules.partialHome!=='owner_review'||p.rules.futureRecurringBookingAuthorized!==false||p.rules.cancellationRescheduling!=='owner_review'||!Array.isArray(p.rules.reviewRequests)||!Array.isArray(p.rules.outOfScope))throw fail('CLEANING_INVALID_SCOPE_RULES');
 if(!['unfinished','manual_stripe_invoice_after_completion'].includes(p.rules.payments)||p.rules.cleanerNotifications!=='unfinished'||!Array.isArray(p.rules.exclusions)||typeof p.rules.priceTerms!=='string')throw fail('CLEANING_INVALID_SCOPE_RULES');
}
function evaluate(p,i,context={}){
 const allowed=['serviceCode','sizeSqFt','sizeRange','bedrooms','bedroomRange','fullBathrooms','halfBathrooms','condition','wholeHome','extras','frequencyCode','serviceAddress','refrigeratorWillBeEmpty','reviewFlags'];
 if(!i||Object.keys(i).some(k=>!allowed.includes(k)))throw fail('CLEANING_INVALID_INPUT');
 if(i.reviewFlags!==undefined&&(!Array.isArray(i.reviewFlags)||i.reviewFlags.some(x=>typeof x!=='string')))throw fail('CLEANING_INVALID_INPUT');
 if(i.reviewFlags?.length)return review('condition_or_request_requires_review');
 if(i.wholeHome===false)return review('partial_home');
 if(i.condition!=null&&i.condition!=='ordinary')return review('condition_requires_review');
 const service=p.services.find(s=>s.code===i.serviceCode);if(i.serviceCode&&(!service||p.rules.outOfScope.includes(i.serviceCode)))return review('unsupported_service');
 const absent=[];if(!service)absent.push('serviceCode');
 let range;if(i.sizeSqFt!=null){if(!int(i.sizeSqFt,1))throw fail('CLEANING_INVALID_SIZE');range={min:i.sizeSqFt,max:i.sizeSqFt};}
 if(i.sizeRange!=null){const r=i.sizeRange;if(!int(r.min,1)||!int(r.max,r.min))throw fail('CLEANING_INVALID_SIZE');if(range&&(range.min<r.min||range.max>r.max))throw fail('CLEANING_CONFLICTING_SIZE');if(!range)range={min:r.min,max:r.max};}
 if(!range)absent.push('sizeSqFt');
 let tier;if(range&&service){tier=service.tiers.find(t=>range.min>=t.fromSqFt&&range.max<=t.toSqFt);if(!tier){if(range.min>service.tiers.at(-1).toSqFt)return review('unsupported_size');return missing(['sizeSqFt']);}}
 for(const k of ['bedrooms','fullBathrooms','halfBathrooms']){if(i[k]==null)absent.push(k);else if(!int(i[k],0,100))throw fail('CLEANING_INVALID_ROOM_COUNT');}
 if(i.condition==null)absent.push('condition');if(i.wholeHome==null)absent.push('wholeHome');else if(typeof i.wholeHome!=='boolean')throw fail('CLEANING_INVALID_INPUT');
 if(i.extras==null)absent.push('extras');else if(!Array.isArray(i.extras)||new Set(i.extras).size!==i.extras.length||i.extras.length>30)throw fail('CLEANING_INVALID_EXTRAS');
 if(!i.frequencyCode)absent.push('frequencyCode');
 const a=require('./cleaningAddress').addressStatus(i.serviceAddress);if(!a.complete)absent.push('serviceAddress');
 if(absent.length)return missing(absent);
 const extras=i.extras.map(code=>p.extras.find(e=>e.code===code));if(extras.some(e=>!e)||i.extras.some(code=>p.rules.reviewRequests.includes(code)||p.rules.outOfScope.includes(code)))return review('unsupported_extra');
 if(extras.some(e=>e.requiresEmptyRefrigerator)&&i.refrigeratorWillBeEmpty!==true)return missing(['refrigeratorWillBeEmpty']);
 if(!p.coverage.cities.some(c=>c.toLowerCase()===a.address.city.toLowerCase())||a.address.state!==p.coverage.state)return review('outside_service_cities');
 if(context.mode!=='preview'&&context.coverageVerified!==true)return review('service_area_unconfirmed');
 if(context.mode!=='preview'&&p.tax.status!=='not_required')return review('tax_configuration_required');
 const frequency=i.frequencyCode==='one_time'?null:p.discounts.find(d=>d.code===i.frequencyCode);if(i.frequencyCode!=='one_time'&&!frequency)return review('unsupported_frequency');
 const eligible=frequency?.serviceCodes.includes(service.code);
 if(eligible&&!int(context.completedVisits))return review('completed_visit_evidence_required');
 const discount=eligible&&context.completedVisits>=frequency.startsAfterCompletedVisits?frequency:null;
 const excessUnits=Math.max(0,i.fullBathrooms*2+i.halfBathrooms-tier.includedBathrooms*2),whole=Math.floor(excessUnits/2),half=excessUnits%2;
 const bathroomCents=whole*service.bathroomAdjustment.wholeCents+half*service.bathroomAdjustment.halfCents;
 const bathroomMinutes=whole*service.bathroomAdjustment.wholeMinutes+half*service.bathroomAdjustment.halfMinutes;
 const extraCents=extras.reduce((n,e)=>n+e.priceCents,0),base=tier.priceCents+bathroomCents;
 // Round the discounted total (not the discount) to the nearest cent.
 const discounted=discount?Math.floor((base*(10000-discount.basisPoints)+5000)/10000):base;
 const amount=discounted+extraCents,minutes=Math.ceil((tier.minutes+bathroomMinutes+extras.reduce((n,e)=>n+e.minutes,0))/p.roundMinutes)*p.roundMinutes;
 if(!int(amount)||!int(minutes,1,2880))throw fail('CLEANING_QUOTE_LIMIT');
 return {status:'quoted',currency:'USD',test_only:p.synthetic,amount_cents:amount,required_duration_minutes:minutes,duration_provisional:!p.scheduling.durationsReviewed,flat_rate:true,
  buffer_before_minutes:p.bufferBeforeMinutes,buffer_after_minutes:p.bufferAfterMinutes,minimum_notice_minutes:p.minimumNoticeMinutes,scheduling:structuredClone(p.scheduling),tax_review_required:p.tax.status!=='not_required',
  service_name:service.name,service_scope:service.scope,exclusions:p.rules.exclusions,price_terms:p.rules.priceTerms,pricing_schema:2,size_range:range,
  payment_terms:p.rules.payments==='manual_stripe_invoice_after_completion'?{method:'manual_stripe_invoice',invoice_after:'confirmed_cleaning_completion',payment_due:'same_day',automatic_collection:false,tracking:'stripe'}:null,
  discount_evidence:{completed_visits:eligible?context.completedVisits:null,applied:!!discount,frequency:i.frequencyCode},
  breakdown:{base_cents:tier.priceCents,included_bathrooms:tier.includedBathrooms,excess_bathrooms:excessUnits/2,bathroom_cents:bathroomCents,bathroom_minutes:bathroomMinutes,extras:extras.map(e=>({code:e.code,amount_cents:e.priceCents,minutes:e.minutes})),discount_cents:base-discounted,minimum_adjustment_cents:0},inputs:structuredClone(i)};
}
module.exports={validateBusinessPolicy,evaluate,questions,leadInputs};
