// Structured customer evidence only. No geocoding, inferred unit or guessed form IDs.
const fail=code=>Object.assign(Error(code),{code,status:422});
const clean=(v,max)=>typeof v==='string'&&v.trim().length<=max&&!/[\x00-\x1f\x7f]/.test(v)?v.trim().replace(/\s+/g,' '):null;
const fields=['line1','unit','city','state','postalCode'];
function addressStatus(value){
 const a=value&&typeof value==='object'&&!Array.isArray(value)?value:{};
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
function coverageStatus(value,coverage){
 let result;try{result=addressStatus(value);}catch{return {eligible:false,reason:'conflicting_service_address'};}
 if(!result.complete)return {eligible:false,reason:'incomplete_service_address',missing:result.missing};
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
const addressQuestion='What\'s the cleaning address? Please use this format, including a unit or no unit: 123 Example St, no unit, Vista, CA 92084.';
function addressQuestionFor(value){return /^\d{5}$/.test(value?.postalCode||'')?`I have ZIP ${value.postalCode}. What's the street address, unit (or no unit), city and state? For example: 123 Example St, no unit, Vista, CA.`:addressQuestion;}
module.exports={addressStatus,normalizeAddress,formatAddress,parseAddressReply,addressQuestion,addressQuestionFor,coverageStatus};
