// Pure scheduling filter. Evidence comes from the server's calendar/roster port,
// never customer or Retell inputs. Missing evidence fails closed.
function localParts(value,timeZone){const d=new Date(value);if(!Number.isFinite(d.getTime()))return null;const p=Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',weekday:'short',hourCycle:'h23'}).formatToParts(d).map(x=>[x.type,x.value]));return {date:`${p.year}-${p.month}-${p.day}`,day:['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].indexOf(p.weekday),minute:Number(p.hour)*60+Number(p.minute)};}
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
 if(!a||!b||end-start!==terms.required_duration_minutes*60000)return reject('duration_mismatch');
 const notice=effectiveNoticeMinutes(terms,evidence.currentMinimumNoticeMinutes??0);
 if(!Number.isFinite(notice)||start<now+notice*60000)return reject('minimum_notice');
 if(start>now+s.maximumHorizonDays*86400000)return reject('booking_horizon');
 if(a.date<s.startDate||a.date!==b.date||!s.workingDays.includes(a.day)||a.minute<s.startMinute||b.minute>s.endMinute)return reject('working_hours');
 if(s.breaks.some(x=>x.day===a.day&&a.minute<x.endMinute&&b.minute>x.startMinute))return reject('required_break');
 for(const job of evidence.jobs)if(!localParts(job.start_at,s.timeZone)||!Number.isFinite(Date.parse(job.end_at))||Date.parse(job.end_at)<=Date.parse(job.start_at))return reject('scheduling_evidence_required');
 if(evidence.jobs.filter(x=>localParts(x.start_at,s.timeZone).date===a.date).length>=s.maximumJobsPerDay)return reject('daily_job_limit');
 const before=Math.max(s.minimumGapMinutes,evidence.travelBeforeMinutes,terms.buffer_before_minutes),after=Math.max(s.minimumGapMinutes,evidence.travelAfterMinutes,terms.buffer_after_minutes);
 if(evidence.jobs.some(j=>start<Date.parse(j.end_at)+before*60000&&end+after*60000>Date.parse(j.start_at)))return reject('travel_or_job_conflict');
 // Travel cannot consume breaks or extend beyond working hours when adjacent
 // jobs exist. The port supplies required route time, not guessed distances.
 const earlier=evidence.jobs.some(j=>localParts(j.start_at,s.timeZone).date===a.date&&Date.parse(j.end_at)<=start),later=evidence.jobs.some(j=>localParts(j.start_at,s.timeZone).date===a.date&&Date.parse(j.start_at)>=end);
 const workStart=a.minute-(earlier?evidence.travelBeforeMinutes:0),workEnd=b.minute+(later?evidence.travelAfterMinutes:0);
 if(workStart<s.startMinute||workEnd>s.endMinute||s.breaks.some(x=>x.day===a.day&&workStart<x.endMinute&&workEnd>x.startMinute))return reject('travel_or_break_conflict');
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
module.exports={effectiveNoticeMinutes,checkBookingSlot,localParts,resolveLosAngelesTime};
