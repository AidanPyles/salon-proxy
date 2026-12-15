// Approved quantity/scope contracts. Natural language is interpreted by Retell;
// this module validates candidates and calculates only saved business rules.
const counts={inside_oven:'ovenCount',inside_refrigerator:'refrigeratorCount',interior_cabinets:'cabinetCount',interior_drawers:'drawerCount',windows:'windowCount'};
const scopes={inside_refrigerator:'refrigeratorWillBeEmpty',interior_cabinets:'cabinetScopeConfirmed',interior_drawers:'drawerScopeConfirmed',windows:'windowScopeConfirmed',change_bed_linens:'cleanLinensProvided'};
const names={inside_oven:'oven interiors',inside_refrigerator:'refrigerator interiors',interior_cabinets:'cabinet compartments',interior_drawers:'drawers',windows:'interior window openings',change_bed_linens:'linen changes'};
const fields=[...Object.values(counts),'cabinetScopeConfirmed','drawerScopeConfirmed','windowScopeConfirmed','excludedExtras','unsupportedExtras'];
const questions={ovenCount:'How many ovens would you like cleaned?',refrigeratorCount:'How many refrigerators would you like cleaned?',cabinetCount:'How many cabinet compartments need cleaning? Two doors opening into one cavity count as one.',drawerCount:'How many drawers need cleaning?',cabinetCounts:'How many cabinet compartments and drawers need cleaning? Two doors into one cavity count as one compartment; zero is fine for either.',windowCount:'How many interior window openings need cleaning?',cabinetScopeConfirmed:'Will the compartments be empty, each no larger than 36 inches wide, 36 high and 24 deep, with at most two shelves? No shelf removal is included.',drawerScopeConfirmed:'Will the drawers be empty and no larger than 36 inches wide, 24 deep and 8 high? We clean them in place.',windowScopeConfirmed:'Are the windows reachable from the floor, with at most two undivided panes and 12 sq ft of glass per opening? This covers inside glass and a light sill wipe, not screens, blinds, deep tracks or restoration.'};
const exclusionQuestion=(codes,input={})=>codes.length===1&&codes[0]==='inside_refrigerator'&&input.refrigeratorWillBeEmpty===false?'The refrigerator needs to be empty for interior cleaning. Would you like me to leave that extra off and quote the rest of your cleaning?':`We can't automatically quote ${codes.map(c=>names[c]||c.replaceAll('_',' ')).join(', ')} for that scope. Would you like a quote for the supported cleaning without ${codes.map(c=>names[c]||c.replaceAll('_',' ')).join(', ')}?`;
function details(p,i,{requirementsInQuote=false}={}){
 const selected=i.extras||[],excluded=i.excludedExtras||[];
 const unavailable=selected.filter(code=>!p.extras.some(e=>e.code===code)||p.rules.reviewRequests.includes(code)||p.rules.outOfScope.includes(code)||i.unsupportedExtras?.includes(code)||scopes[code]&&i[scopes[code]]===false);
 const pending=unavailable.filter(c=>!excluded.includes(c));
 if(pending.length)return {missing_fields:['excludedExtras'],clarification_question:exclusionQuestion(pending,i),unsupported_extras:pending};
 const extras=selected.filter(c=>!excluded.includes(c)).map(c=>p.extras.find(e=>e.code===c));
 const missing=[];
 if(extras.some(e=>e.code==='change_bed_linens')&&i.linenBedCount==null)missing.push('linenBedCount');
 for(const e of extras){
  const field=e.quantityField;
  if(field){const n=i[field];if(n==null)missing.push(field);else if(!Number.isSafeInteger(n)||n<(['cabinetCount','drawerCount'].includes(field)?0:1)||n>100)throw Object.assign(Error('CLEANING_INVALID_EXTRA_QUANTITY'),{code:'CLEANING_INVALID_EXTRA_QUANTITY',status:422});}
  // An omitted preparation answer is a quoted requirement, never a fabricated
  // confirmation. Explicit false/unsupported evidence still requires exclusion
  // agreement above; explicit uncertainty remains a clarification.
  const scope=scopes[e.code];if(scope&&i[scope]!==true&&(!requirementsInQuote||i[scope]===null)&&!(field&&i[field]===0))missing.push(scope);
 }
 if(extras.some(e=>e.code==='change_bed_linens')&&i.linenBedCount!=null&&(!Number.isSafeInteger(i.linenBedCount)||i.linenBedCount<1||i.linenBedCount>100))throw Object.assign(Error('CLEANING_INVALID_BED_COUNT'),{code:'CLEANING_INVALID_BED_COUNT',status:422});
 if(missing.length){const quantityFields=missing.filter(f=>Object.values(counts).includes(f)||f==='linenBedCount');const combined=quantityFields.length>2?`For your extras, how many ${quantityFields.map(f=>({ovenCount:'ovens',refrigeratorCount:'refrigerators',linenBedCount:'beds needing linen changes',cabinetCount:'cabinet compartments',drawerCount:'drawers',windowCount:'window openings'}[f])).join(', ')}? Two cabinet doors into one cavity count as one compartment.`:null;const first=missing[0];return {missing_fields:missing,clarification_question:combined||(first==='cabinetCount'&&missing.includes('drawerCount')?questions.cabinetCounts:questions[first])};}
 const lines=extras.map(e=>{const quantity=e.quantityField?i[e.quantityField]:1;return {code:e.code,quantity,amount_cents:e.priceCents*quantity,minutes:e.minutes*quantity+(e.code==='change_bed_linens'?e.minutesPerBed*i.linenBedCount:0),...(e.scope?{scope:e.scope}:{}),...(e.code==='change_bed_linens'?{bed_count:i.linenBedCount,price_basis:'per_visit'}:{price_basis:e.quantityField?'per_unit':'per_visit'})};});
 return {extras,lines};
}
module.exports={counts,scopes,names,fields,questions,exclusionQuestion,details};
