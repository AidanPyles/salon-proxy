// Deterministic patches grounded in a persisted inbound message. Bare answers
// require the exact latest delivered question; model assertions are not evidence.
const {questions}=require('./cleaningBusinessRules');
const {parseAddressReply,addressQuestionFor}=require('./cleaningAddress');
function parseCustomerAnswers(body,question=''){
 if(typeof body!=='string')return null;
 const text=body.trim(),simple=text.toLowerCase().replace(/[.!]$/,'');
 const address=parseAddressReply(text);if(address)return {serviceAddress:address};
 const knownZip=typeof question==='string'?question.match(/^I have ZIP (\d{5})\./)?.[1]:null;
 if(knownZip&&question===addressQuestionFor({postalCode:knownZip})){const a=parseAddressReply(text+' '+knownZip);if(a)return {serviceAddress:a};}
 const size=text.match(/^(-?\d[\d,]*)\s*(?:sq\s*ft|square feet)[.!]?$/i);
 if(size){const n=Number(size[1].replaceAll(',',''));return {sizeSqFt:Number.isSafeInteger(n)&&n>0&&n<=1000000?n:null};}
 if(question===questions.conditionAndScope){
  if(/^(?:no(?: buildup)?|normal(?: condition)?|ordinary(?: condition)?)[,; ]+(?:yes|whole (?:home|interior)|entire (?:home|interior))[.!]?$/i.test(text))return {condition:'ordinary',wholeHome:true};
  if(/(?:heavy|severe|substantial) buildup/i.test(text))return {condition:'substantial_buildup'};
  if(/partial|only part/i.test(text))return {wholeHome:false};
 }
 if(question===questions.linenDetails){const m=simple.match(/^(\d+) beds?[,; ]+(?:yes|clean linens (?:provided|supplied)|i will provide clean linens)$/);if(m)return {linenBedCount:Number(m[1]),cleanLinensProvided:true};}
 const field=Object.keys(questions).find(k=>questions[k]===question);
 const both=simple.match(/^(\d+) full(?: bathrooms?)?(?:,? and|,) (\d+) half(?: bathrooms?)?$/);
 if(both&&Number(both[1])<=100&&Number(both[2])<=100)return {fullBathrooms:Number(both[1]),halfBathrooms:Number(both[2])};
 const labelled=simple.match(/^(\d+) (full bathrooms?|half bathrooms?|bedrooms?)$/);
 if(labelled&&Number(labelled[1])<=100)return {[labelled[2].startsWith('full')?'fullBathrooms':labelled[2].startsWith('half')?'halfBathrooms':'bedrooms']:Number(labelled[1])};
 if(['fullBathrooms','halfBathrooms','bedrooms','linenBedCount'].includes(field)&&/^\d{1,3}$/.test(simple)&&Number(simple)<=100)return {[field]:Number(simple)};
 if(field==='condition'||field==='conditionDetail'){
  if(['none','no buildup','ordinary','normal','ordinary condition','no substantial buildup or unusual conditions'].includes(simple))return {condition:'ordinary'};
  if(['substantial buildup','heavy buildup','severe buildup'].includes(simple))return {condition:'substantial_buildup'};
  // The compatibility parser cannot infer severity from a yes/no or vague reply.
  if(/\b(mold|hoarding|hazardous waste|pest contamination)\b/i.test(simple))return {condition:'unusual_conditions'};
  return {condition:null};
 }
 if(['wholeHome','refrigeratorWillBeEmpty','cleanLinensProvided'].includes(field)){
  if(['yes','yes it will','yes, the whole home'].includes(simple))return {[field]:true};
  if(['no','no it will not','only part of the home'].includes(simple))return {[field]:false};
 }
 if(field==='serviceCode'&&['standard','standard cleaning','deep','deep cleaning'].includes(simple))return {serviceCode:simple.startsWith('standard')?'standard':'deep'};
 if(field==='frequencyCode'){const code={'one time':'one_time','one-time':'one_time',weekly:'weekly','every two weeks':'every_two_weeks','every four weeks':'every_four_weeks'}[simple];if(code)return {frequencyCode:code};}
 if(field==='extras'){const extras={none:[],'no':[],'oven':['inside_oven'],'inside oven':['inside_oven'],'refrigerator':['inside_refrigerator'],'inside refrigerator':['inside_refrigerator'],'change bed linens':['change_bed_linens'],'bed linens':['change_bed_linens'],'both':['inside_oven','inside_refrigerator']}[simple];if(extras)return {extras};return {reviewFlags:['unrecognized_extra_request']};}
 if(field==='sizeSqFt'){const m=simple.match(/^(\d[\d,]*)\s*[-–]\s*(\d[\d,]*)(?:\s*(?:sq ft|square feet))?$/);if(m){const min=Number(m[1].replaceAll(',','')),max=Number(m[2].replaceAll(',',''));if(min>0&&max>=min&&max<=1000000)return {sizeSqFt:null,sizeRange:{min,max}};}}
 if(/^(?:address:|\d+[A-Za-z-]*\s+[^,]+,)/i.test(text))return {serviceAddress:null};
 return null;
}
function mergeScopeInput(prior,patch){const result={...prior,...patch};if(prior.excludedExtras&&!Object.hasOwn(patch,'excludedExtras')){
 const affected=new Set();const scopeExtra={cabinetScopeConfirmed:'interior_cabinets',drawerScopeConfirmed:'interior_drawers',windowScopeConfirmed:'windows',refrigeratorWillBeEmpty:'inside_refrigerator',cleanLinensProvided:'change_bed_linens'};
 for(const [field,code] of Object.entries(scopeExtra))if(Object.hasOwn(patch,field)&&patch[field]!==prior[field])affected.add(code);
 for(const field of ['extras','unsupportedExtras'])if(Array.isArray(patch[field]))for(const code of [...(prior[field]||[]),...patch[field]])if((prior[field]||[]).includes(code)!==patch[field].includes(code))affected.add(code);
 result.excludedExtras=prior.excludedExtras.filter(code=>!affected.has(code));
 }if(Object.hasOwn(patch,'sizeSqFt')&&!Object.hasOwn(patch,'sizeRange'))delete result.sizeRange;if(Object.hasOwn(patch,'sizeRange')&&!Object.hasOwn(patch,'sizeSqFt'))delete result.sizeSqFt;if(Object.hasOwn(patch,'fullBathrooms')||Object.hasOwn(patch,'halfBathrooms'))delete result.bathroomTotal;else if(Object.hasOwn(patch,'bathroomTotal')){delete result.fullBathrooms;delete result.halfBathrooms;}if(Object.hasOwn(patch,'bedrooms'))delete result.bedroomRange;else if(Object.hasOwn(patch,'bedroomRange'))delete result.bedrooms;return result;}
module.exports={parseCustomerAnswers,mergeScopeInput};
