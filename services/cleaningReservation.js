// Pure scheduling only. Vendored identically in sales/src/services/cleaning/reservationPlan.cjs.
// Saved quote rules determine elapsed time; no price, payroll or paid/unpaid classification.
const bad=reason=>({allowed:false,reason});
function localParts(value,timeZone){const d=new Date(value);if(!Number.isFinite(d.getTime()))return null;const p=Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',weekday:'short',hourCycle:'h23'}).formatToParts(d).map(x=>[x.type,x.value]));return {date:`${p.year}-${p.month}-${p.day}`,day:['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].indexOf(p.weekday),minute:Number(p.hour)*60+Number(p.minute)+(d.getUTCSeconds()+d.getUTCMilliseconds()/1000)/60};}
function validBreakRules(s){
 const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
 if(!s||!Array.isArray(s.breaks)||s.breaks.length>70)return false;
 if(s.mealPolicy!==undefined){const m=s.mealPolicy;if(!m||m.mode!=='between_jobs_with_in_job_fallback'||m.minutes!==30||m.latestStartAfterMinutes!==300||m.waiver!==false||s.breaks.length!==0||s.shortRestBreaks!=='included_in_cleaning_duration'||!integer(s.travelBaselineMinutes,0,240))return false;}
 for(const b of s.breaks){
  if(!b||Object.keys(b).some(k=>!['day','startMinute','endMinute','kind','mode'].includes(k))||!integer(b.day,0,6)||!integer(b.startMinute,s.startMinute,s.endMinute-1)||!integer(b.endMinute,b.startMinute+1,s.endMinute))return false;
  // Old saved break windows retain their blocking behavior. New rules are explicit.
  if((b.kind!==undefined||b.mode!==undefined)&&(!['meal','rest','other'].includes(b.kind)||!['pause','block'].includes(b.mode)))return false;
 }
 const sorted=[...s.breaks].sort((a,b)=>a.day-b.day||a.startMinute-b.startMinute);
 return sorted.every((b,n)=>n===0||b.day!==sorted[n-1].day||b.startMinute>=sorted[n-1].endMinute);
}
function reservationPlan(terms,startValue){
 const start=Date.parse(startValue),cleaning=terms?.required_duration_minutes;
 if(!Number.isFinite(start)||!Number.isSafeInteger(cleaning)||cleaning<=0||cleaning>2880)return bad('duration_mismatch');
 let end=start+cleaning*60000;const pauses=[];
 if(terms.pricing_schema===2){
  const s=terms.scheduling;
  if(s?.timeZone!=='America/Los_Angeles'||!validBreakRules(s))return bad('invalid_break_rules');
  const a=localParts(start,s.timeZone);
  // Long single-house work protects a meal by the fifth-hour boundary. On
  // two-house days, mealGapPlan below reserves the earlier between-job meal.
  if(s.mealPolicy&&cleaning>s.mealPolicy.latestStartAfterMinutes){const x=start+s.mealPolicy.latestStartAfterMinutes*60000,y=x+s.mealPolicy.minutes*60000;end+=s.mealPolicy.minutes*60000;pauses.push({kind:'meal',start_at:new Date(x).toISOString(),end_at:new Date(y).toISOString(),minutes:s.mealPolicy.minutes});}
  // A local date has one offset during the configured daytime working window.
  // Resolve each wall-time independently and reject ambiguous/nonexistent times.
  const wall=minute=>{const utc=Date.parse(a.date+'T00:00:00Z')+minute*60000;const matches=[7,8].map(h=>utc+h*3600000).filter(n=>{const p=localParts(n,s.timeZone);return p.date===a.date&&p.minute===minute;});return matches.length===1?matches[0]:NaN;};
  for(const rule of s.breaks.filter(x=>x.day===a.day).sort((x,y)=>x.startMinute-y.startMinute)){
   const x=wall(rule.startMinute),y=wall(rule.endMinute);
   if(!Number.isFinite(x)||!Number.isFinite(y))return bad('invalid_break_rules');
   if(start<y&&end>x){
    if(rule.mode!=='pause'||start>=x)return bad('required_break');
    const minutes=(y-x)/60000;end+=minutes*60000;
    pauses.push({kind:rule.kind,start_at:new Date(x).toISOString(),end_at:new Date(y).toISOString(),minutes});
   }
  }
 }
 return {allowed:true,start_at:new Date(start).toISOString(),end_at:new Date(end).toISOString(),cleaning_minutes:cleaning,break_minutes:pauses.reduce((n,b)=>n+b.minutes,0),elapsed_minutes:(end-start)/60000,breaks:pauses};
}
function mealGapPlan(s,first,second,travel){
 if(!s.mealPolicy)return {allowed:true,meal_minutes:0};
 if(!validBreakRules(s)||!Number.isSafeInteger(travel)||travel<0)return bad('scheduling_evidence_required');
 const a=Date.parse(first.start_at),b=Date.parse(first.end_at),c=Date.parse(second.start_at),d=Date.parse(second.end_at);
 if(![a,b,c,d].every(Number.isFinite)||b<=a||d<=c||c<b)return bad('travel_or_job_conflict');
 const route=Math.max(s.travelBaselineMinutes,travel),deadline=a+s.mealPolicy.latestStartAfterMinutes*60000;
 // Count elapsed day time conservatively, including gaps/travel, never assume
 // a gap was a meal or that driving provides relief from duties.
 if(d<=deadline)return {allowed:c-b>=route*60000,meal_minutes:0};
 const prior=first.terms&&reservationPlan(first.terms,first.start_at);
 const hadMeal=prior?.allowed&&Date.parse(prior.end_at)===b&&prior.breaks.some(x=>x.kind==='meal'&&x.minutes>=s.mealPolicy.minutes&&Date.parse(x.start_at)<=deadline);
 if(hadMeal)return {allowed:c-b>=route*60000,meal_minutes:0};
 if(b>deadline)return bad('meal_timing_review_required');
 if(c-b<(route+s.mealPolicy.minutes)*60000)return bad('meal_and_travel_gap');
 // Never silently shorten a previously offered/confirmed long second job by
 // deleting its saved internal pause. Such a change needs owner revision.
 const next=second.terms&&reservationPlan(second.terms,second.start_at);
 if(next?.break_minutes)return bad('meal_plan_revision_required');
 return {allowed:true,meal_minutes:s.mealPolicy.minutes,meal_start_at:first.end_at,meal_end_at:new Date(b+s.mealPolicy.minutes*60000).toISOString(),travel_minutes:route,travel_start_at:new Date(b+s.mealPolicy.minutes*60000).toISOString(),travel_end_at:new Date(b+(s.mealPolicy.minutes+route)*60000).toISOString()};
}
function travelFitsGap(s,startValue,endValue,minutes){
 const a=localParts(Date.parse(startValue),s.timeZone),b=localParts(Date.parse(endValue),s.timeZone);
 if(!a||!b||a.date!==b.date||!Number.isSafeInteger(minutes)||minutes<0)return false;
 let cursor=Math.max(a.minute,s.startMinute);const end=Math.min(b.minute,s.endMinute);
 if(minutes===0)return end>=cursor;
 // One uninterrupted travel interval must fit outside all protected windows.
 // Do not count a meal/rest break as travel or silently split a drive in two.
 for(const rule of s.breaks.filter(x=>x.day===a.day).sort((x,y)=>x.startMinute-y.startMinute)){
  if(rule.endMinute<=cursor||rule.startMinute>=end)continue;
  if(rule.startMinute-cursor>=minutes)return true;
  cursor=Math.max(cursor,rule.endMinute);
 }
 return end-cursor>=minutes;
}
module.exports={reservationPlan,validBreakRules,localParts,travelFitsGap,mealGapPlan};
