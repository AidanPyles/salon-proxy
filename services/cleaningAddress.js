// Structured customer evidence plus the approved ClearSunday state default.
// No geocoding, inferred unit or guessed form IDs.
const fail=code=>Object.assign(Error(code),{code,status:422});
const clean=(v,max)=>typeof v==='string'&&v.trim().length<=max&&!/[\x00-\x1f\x7f]/.test(v)?v.trim().replace(/\s+/g,' '):null;
const fields=['line1','unit','city','state','postalCode'];
function defaultServiceState(value){
 if(!value||typeof value!=='object'||Array.isArray(value))return value;
 // Only a missing state, never an explicit conflicting or malformed state.
 // Exact supported mailing cities; this is a business default, not geocoding.
 const city=clean(value.city,80)?.toLowerCase();
 if((value.state===undefined||value.state===null||value.state==='')&&['san marcos','escondido','vista'].includes(city))return {...value,state:'CA'};
 return value;
}
function addressStatus(value){
 const a=defaultServiceState(value&&typeof value==='object'&&!Array.isArray(value)?value:{});
 if(Object.keys(a).some(k=>!fields.includes(k)))throw fail('CLEANING_ADDRESS_INVALID');
 const result={line1:clean(a.line1,160),unit:a.unit===null?null:clean(a.unit,40),city:clean(a.city,80),state:clean(a.state,2)?.toUpperCase()??null,postalCode:clean(a.postalCode,10)};
 const missing=[];
 if(!result.line1||!/^\d+[A-Za-z-]*\s+\S/.test(result.line1)||/\bp\.?\s*o\.?\s*box\b/i.test(result.line1))missing.push('line1');
 // null explicitly means no unit. Missing is never silently interpreted as none.
 if(a.unit===undefined||a.unit!==null&&!result.unit)missing.push('unit');
 // Addresses appear in customer/staff SMS. Entry credentials belong only in
 // reviewed private instructions, never in an address or unit label.
 for(const k of ['line1','unit','city'])if(/\b(?:code|password|passcode|pin|combination)\b/i.test(result[k]||'')&&!missing.includes(k))missing.push(k);
 if(!result.city)missing.push('city');
 if(!/^[A-Z]{2}$/.test(result.state||''))missing.push('state');
 if(!/^\d{5}(?:-\d{4})?$/.test(result.postalCode||''))missing.push('postalCode');
 return {address:result,missing,complete:missing.length===0};
}
function normalizeAddress(value){const r=addressStatus(value);if(!r.complete)throw fail('CLEANING_ADDRESS_REQUIRED');return r.address;}
// Eligibility under the owner's supplied mailing-city rule, not geocoding or
// municipal-boundary verification. Travel/capacity are separate booking checks.
function coverageStatus(value,coverage,{quoteOnly=false}={}){
 let result;try{result=addressStatus(value);}catch{return {eligible:false,reason:'conflicting_service_address'};}
 const missing=quoteOnly?result.missing.filter(k=>['city','state','postalCode'].includes(k)):result.missing;
 if(missing.length)return {eligible:false,reason:'incomplete_service_address',missing};
 if(!coverage?.boundariesConfirmed)return {eligible:false,reason:'service_area_unconfirmed'};
 if(coverage.method!==undefined&&(coverage.method!=='mailing_city_state'||coverage.includeUnincorporated!==true||coverage.municipalBoundaryVerification!==false))return {eligible:false,reason:'service_area_unconfirmed'};
 const a=result.address;
 if(a.state!==coverage.state||!coverage.cities?.some(c=>typeof c==='string'&&c.trim().toLowerCase()===a.city.toLowerCase()))return {eligible:false,reason:'outside_service_cities'};
 return {eligible:true,method:'supplied_mailing_city_state',geocoded:false};
}
function formatAddress(value){const a=normalizeAddress(value);return `${a.line1}${a.unit?', '+a.unit:''}, ${a.city}, ${a.state} ${a.postalCode}`;}
function parseAddressReply(body){
 // Explicit, whole-message response to the missing-address prompt. Partial or
 // conversational/conditional replies require clarification, not model invention.
 const m=typeof body==='string'&&body.trim().match(/^(?:address:\s*)?(\d+[A-Za-z-]* [^,;\n]{2,150}),\s*(none|no unit|(?:unit|apt|suite|#)\s*[\w -]{1,30}),\s*([A-Za-z .'-]{2,80}),\s*([A-Za-z]{2})\s+(\d{5}(?:-\d{4})?)\.?$/i);
 if(!m)return null;
 try{return normalizeAddress({line1:m[1],unit:/^(none|no unit)$/i.test(m[2])?null:m[2],city:m[3],state:m[4],postalCode:m[5]});}catch{return null;}
}
const addressQuestion="What's the full cleaning address, including the unit if there is one? Please let me know if there's no unit.";
function addressQuestionFor(value){const a=addressStatus(value);if(a.missing.length===1&&a.missing[0]==='unit')return 'Is there a unit or apartment number, or is there no unit?';const labels={line1:'street address',unit:'unit (or confirm there is no unit)',city:'mailing city',state:'state',postalCode:'ZIP code'};return a.missing.length?"What's the "+a.missing.map(k=>labels[k]).join(', ')+"?":addressQuestion;}
function coverageQuestionFor(value){const a=addressStatus(value),labels={city:'city',state:'state',postalCode:'ZIP code'};const missing=a.missing.filter(k=>labels[k]);
 // Ask city first when it can supply the approved CA default. Explicit state
 // conflicts still pass through the existing coverage validation unchanged.
 if(missing.includes('city'))return 'What city is the home in?';
 if(missing.length===1&&missing[0]==='postalCode')return "What's the home's ZIP code?";
 return missing.length?"What's the "+missing.map(k=>labels[k]).join(' and ')+" for the home?":'Could you clarify the city, state and ZIP for the home?';}
module.exports={defaultServiceState,addressStatus,normalizeAddress,formatAddress,parseAddressReply,addressQuestion,addressQuestionFor,coverageStatus,coverageQuestionFor};
