// Backend amounts only. No model paraphrase, address or inferred preparation consent.
const {moneyLabel}=require('./cleaningCustomerCopy');
const {smsSegments}=require('./cleaningUsage');
const QUESTION='Does this scope and price work for you?';
function quoteMessage(q){
 const t=q.terms,i=t.inputs,b=t.breakdown;
 if(t.currency!=='USD'||!Number.isSafeInteger(t.amount_cents)||!b)throw Error('CLEANING_INVALID_TERMS');
 const n=v=>Number(v).toLocaleString('en-US');
 const size=i.sizeSqFt!=null?n(i.sizeSqFt):`${n(t.size_range.min)}-${n(t.size_range.max)}`;
 const frequency={one_time:'one-time',weekly:'weekly',every_two_weeks:'every-two-weeks',every_four_weeks:'every-four-weeks'}[i.frequencyCode];
 const baths=i.bathroomTotal??(i.fullBathrooms+i.halfBathrooms/2);
 const plan=t.recurring_plan;
 const lines=[`${t.test_only?'TEST ONLY. ':''}${plan?'First visit':('Your '+frequency)} whole-home cleaning: ${size} sq ft, ${baths} bathrooms.`,`${i.serviceCode==='deep'?'Deep':'Standard'} cleaning: ${moneyLabel(b.base_cents)}`];
 if(b.bathroom_cents)lines.push(`Extra bathrooms (${b.excess_bathrooms}): ${moneyLabel(b.bathroom_cents)}`);
 if(b.discount_cents)lines.push(`Recurring cleaning discount: -${moneyLabel(b.discount_cents)}`);
 const labels={inside_oven:['oven interior','oven interiors'],inside_refrigerator:['refrigerator interior','refrigerator interiors'],interior_cabinets:['cabinet compartment','cabinet compartments'],interior_drawers:['drawer','drawers'],windows:['interior window opening','interior window openings']};
 const extras=b.extras.filter(e=>(e.quantity??1)>0);
 for(const e of extras)lines.push(e.code==='change_bed_linens'?`Fresh linens (${e.bed_count} ${e.bed_count===1?'bed':'beds'}): ${moneyLabel(e.amount_cents)} total per visit`:`${e.quantity??1} ${labels[e.code]?.[(e.quantity??1)===1?0:1]||e.code.replaceAll('_',' ')}: ${moneyLabel(e.amount_cents)}`);
 if(i.excludedExtras?.length)lines.push('Not included: '+i.excludedExtras.map(c=>require('./cleaningExtras').names[c]||c.replaceAll('_',' ')).join(', ')+'.');
 lines.push(`${plan?'First visit total':'Total'}: ${moneyLabel(t.amount_cents)}.`);
 const repeated=plan?.ongoing.extras??[];
 if(plan){
  const o=plan.ongoing,service=o.service==='deep'?'Deep':'Standard';
  const cadence=require('./cleaningRecurring').frequencies[plan.frequency];
  lines.push(`Then ${cadence}: ${service} cleaning, ${moneyLabel(o.eligible_amount_cents)} per visit.`);
  if(o.discount_bps)lines.push(o.discount_eligible?
   `Includes ${o.discount_bps/100}% off cleaning based on verified visit history.`:
   `This rate includes ${o.discount_bps/100}% off cleaning once ${o.required_completed_visits===1?'the first visit is':o.required_completed_visits+' visits are'} verified complete. Until then: ${moneyLabel(o.amount_cents)}.`);
  if(repeated.length){
   lines.push('Included each time at full price: '+repeated.map(e=>e.code==='change_bed_linens'?`fresh linens (${e.bed_count} beds), ${moneyLabel(e.amount_cents)} total`:`${e.quantity} ${labels[e.code][e.quantity===1?0:1]}, ${moneyLabel(e.amount_cents)}`).join(', ')+'.');
  }else if(extras.length)lines.push('Extras are for the first visit only.');
  lines.push('Each visit needs separate approval.');
 }
 const codes=new Set([...extras,...repeated].map(e=>e.code));
 const empty=[['inside_refrigerator','fridge'],['interior_cabinets','cabinets'],['interior_drawers','drawers']].filter(([c])=>codes.has(c)).map(([,label])=>label);
 const prep=[];
 if(empty.length)prep.push(`Please empty the ${empty.join(', ')} before cleaning.`);
 if(codes.has('inside_oven'))prep.push('Ovens must be off and cool.');
 if(codes.has('change_bed_linens'))prep.push('Supply clean linens; no washing, drying or folding.');
 if(codes.has('windows'))prep.push('Windows: inside glass and a light sill wipe, reachable from the floor.');
 if(prep.length)lines.push(prep.join(' '));
 if(t.payment_terms?.method==='manual_stripe_invoice')lines.push('Stripe invoice after cleaning is confirmed complete, due that day. Any applicable tax shown separately.');
 lines.push('Quote valid 7 days; no appointment reserved.',QUESTION);
 return lines.join('\n');
}
function splitQuoteMessage(body,maxSegments=3){
 // Every part can safely receive the existing initial-message disclosure. The
 // dispatcher alone decides which one needs it, under its persisted lease.
 const fits=s=>smsSegments('ClearSunday Cleaning: '+s+' Reply STOP to opt out.')<=maxSegments;
 // A single message needs no multipart label or its reserved character budget.
 if(fits(body))return [body];
 const parts=[];let part='';
 for(const line of body.split('\n')){
  if(!fits('Quote (9/9)\n'+line))throw Error('CLEANING_QUOTE_PART_TOO_LONG');
  const next=part?part+'\n'+line:line;
  if(part&&!fits('Quote (9/9)\n'+next)){parts.push(part);part=line;}else part=next;
 }
 if(part)parts.push(part);
 if(!parts.length||parts.length>8)throw Error('CLEANING_QUOTE_PART_LIMIT');
 return parts.length===1?[body]:parts.map((p,i)=>`Quote (${i+1}/${parts.length})\n${p}`);
}
module.exports={quoteMessage,splitQuoteMessage,QUESTION};
