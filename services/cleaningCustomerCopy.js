// Customer display only. Scheduling and approval continue to use saved instants
// and immutable terms. Never use a displayed date as booking authorization.
const TIME_ZONE='America/Los_Angeles';
function appointmentLabel(start,timeZone=TIME_ZONE){
 return new Intl.DateTimeFormat('en-US',{timeZone,month:'short',day:'numeric',year:'numeric',hour:'numeric',minute:'2-digit'}).format(new Date(start)).replace(':00','');
}
function durationLabel(minutes){
 const hours=Math.floor(minutes/60),rest=minutes%60;
 return [hours?`${hours} ${hours===1?'hour':'hours'}`:'',rest?`${rest} min`:''].filter(Boolean).join(' ');
}
function moneyLabel(cents){return new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',minimumFractionDigits:cents%100?2:0}).format(cents/100);}
function paymentLabel(terms){
 const p=terms?.payment_terms;
 return p?.method==='manual_stripe_invoice'&&p.invoice_after==='confirmed_cleaning_completion'&&p.payment_due==='same_day'&&p.automatic_collection===false&&p.tracking==='stripe'
  ?" We'll send a Stripe invoice after your cleaning is confirmed complete. Payment is due that day."+(terms.tax_handling==='owner_managed_invoicing'?' Any applicable tax will be shown separately on your invoice.':''):'';
}
module.exports={TIME_ZONE,appointmentLabel,durationLabel,moneyLabel,paymentLabel};
