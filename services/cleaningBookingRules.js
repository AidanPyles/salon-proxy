// Pure scheduling filter. Evidence comes from the server's calendar/roster port,
// never customer or Retell inputs. Missing evidence fails closed.
const {localParts,reservationPlan,travelFitsGap,mealGapPlan}=require('./cleaningReservation');
function effectiveNoticeMinutes(terms,current=0){
 if(!Number.isSafeInteger(terms.minimum_notice_minutes)||terms.minimum_notice_minutes<0||!Number.isSafeInteger(current)||current<0)return NaN;
 return Math.max(terms.minimum_notice_minutes,current);
}
function checkBookingSlot(terms,slot,evidence,now=Date.now()){
 if(terms.pricing_schema!==2)return {allowed:true};
 const s=terms.scheduling,reject=reason=>({allowed:false,reason});
 if(!s?.availabilityConfirmed||!s.startDate||!s.durationsReviewed||!s.breaksConfirmed)return reject('cleaner_review_required');
 if(!evidence||evidence.complete!==true||!Array.isArray(evidence.jobs)||!Array.isArray(evidence.busy)||!Number.isSafeInteger(evidence.travelBeforeMinutes)||evidence.travelBeforeMinutes<0||!Number.isSafeInteger(evidence.travelAfterMinutes)||evidence.travelAfterMinutes<0)return reject('scheduling_evidence_required');
 const start=Date.parse(slot.start_at),end=Date.parse(slot.end_at),a=localParts(start,s.timeZone),b=localParts(end,s.timeZone);
 const plan=reservationPlan(terms,slot.start_at);if(!plan.allowed)return plan;
 if(!a||!b||end!==Date.parse(plan.end_at))return reject('duration_mismatch');
 const notice=effectiveNoticeMinutes(terms,evidence.currentMinimumNoticeMinutes??0);
 if(!Number.isFinite(notice)||start<now+notice*60000)return reject('minimum_notice');
 if(start>now+s.maximumHorizonDays*86400000)return reject('booking_horizon');
 if(a.date<s.startDate||a.date!==b.date||!s.workingDays.includes(a.day)||a.minute<s.startMinute||b.minute>s.endMinute)return reject('working_hours');
 for(const job of evidence.jobs)if(!localParts(job.start_at,s.timeZone)||!Number.isFinite(Date.parse(job.end_at))||Date.parse(job.end_at)<=Date.parse(job.start_at))return reject('scheduling_evidence_required');
 if(evidence.jobs.filter(x=>localParts(x.start_at,s.timeZone).date===a.date).length>=s.maximumJobsPerDay)return reject('daily_job_limit');
 const travelBefore=Math.max(s.travelBaselineMinutes||0,evidence.travelBeforeMinutes),travelAfter=Math.max(s.travelBaselineMinutes||0,evidence.travelAfterMinutes);
 const before=Math.max(s.minimumGapMinutes,travelBefore,terms.buffer_before_minutes),after=Math.max(s.minimumGapMinutes,travelAfter,terms.buffer_after_minutes);
 if(evidence.jobs.some(j=>start<Date.parse(j.end_at)+before*60000&&end+after*60000>Date.parse(j.start_at)))return reject('travel_or_job_conflict');
 // Travel cannot consume breaks or extend beyond working hours when adjacent
 // jobs exist. The port supplies required route time, not guessed distances.
 const dayJobs=evidence.jobs.filter(j=>localParts(j.start_at,s.timeZone).date===a.date);
 const earlier=dayJobs.filter(j=>Date.parse(j.end_at)<=start).sort((x,y)=>Date.parse(y.end_at)-Date.parse(x.end_at))[0],later=dayJobs.filter(j=>Date.parse(j.start_at)>=end).sort((x,y)=>Date.parse(x.start_at)-Date.parse(y.start_at))[0];
 if(earlier&&!travelFitsGap(s,earlier.end_at,slot.start_at,travelBefore)||later&&!travelFitsGap(s,slot.end_at,later.start_at,travelAfter))return reject('travel_or_break_conflict');
 for(const [first,second,travel] of [[earlier,{...slot,terms},travelBefore],[{...slot,terms},later,travelAfter]])if(first&&second){const gap=mealGapPlan(s,first,second,Math.max(travel,first.travel_after||0,second.travel_before||0));if(!gap.allowed)return reject(gap.reason||'travel_or_break_conflict');if(gap.meal_minutes&&evidence.busy.some(b=>Date.parse(b.start_at)<Date.parse(gap.travel_end_at)&&Date.parse(b.end_at)>Date.parse(gap.meal_start_at)))return reject('meal_or_travel_calendar_conflict');}
 for(const busy of evidence.busy){const x=Date.parse(busy.start_at),y=Date.parse(busy.end_at);if(!Number.isFinite(x)||!Number.isFinite(y)||y<=x)return reject('scheduling_evidence_required');if(start<y&&end>x)return reject('calendar_conflict');}
 return {allowed:true};
}
function resolveLosAngelesTime(value){
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value))throw Object.assign(Error('CLEANING_INVALID_SLOT'),{code:'CLEANING_INVALID_SLOT'});
 const base=Date.parse(value+'Z'),wantedDate=value.slice(0,10),wantedMinute=Number(value.slice(11,13))*60+Number(value.slice(14,16));
 const matches=[7,8].map(h=>base+h*3600000).filter(n=>{const p=localParts(n,'America/Los_Angeles');return p?.date===wantedDate&&p.minute===wantedMinute;});
 if(matches.length!==1)throw Object.assign(Error('CLEANING_AMBIGUOUS_LOCAL_TIME'),{code:'CLEANING_AMBIGUOUS_LOCAL_TIME'});
 return new Date(matches[0]).toISOString();
}
function buildCleaningSlots(terms,evidence,now=Date.now()){
 const notice=effectiveNoticeMinutes(terms,evidence.currentMinimumNoticeMinutes??0);if(!Number.isFinite(notice))return [];
 const first=Math.ceil((now+notice*60000)/1800000)*1800000,last=now+terms.scheduling.maximumHorizonDays*86400000,slots=[];
 for(let n=first;n<last&&slots.length<10;n+=1800000){const plan=reservationPlan(terms,new Date(n).toISOString());if(!plan.allowed)continue;const slot={start_at:plan.start_at,end_at:plan.end_at};if(checkBookingSlot(terms,slot,evidence,now).allowed)slots.push(slot);}
 return slots;
}
module.exports={effectiveNoticeMinutes,checkBookingSlot,localParts,resolveLosAngelesTime,buildCleaningSlots};
