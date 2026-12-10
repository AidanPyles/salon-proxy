const test=require('node:test'),assert=require('node:assert/strict');
const {paymentLabel}=require('../services/cleaningCustomerCopy');
const {renderPresentation,interpretApproval}=require('../services/cleaningApprovalEvidence');
const terms={currency:'USD',amount_cents:18000,required_duration_minutes:120,flat_rate:true,inputs:{frequencyCode:'one_time',serviceCode:'standard',sizeSqFt:900,extras:[]},payment_terms:{method:'manual_stripe_invoice',invoice_after:'confirmed_cleaning_completion',payment_due:'same_day',automatic_collection:false,tracking:'stripe'}};
test('manual payment text describes future invoicing after completion, never collection at booking',()=>{
 assert.equal(paymentLabel(terms)," We'll send a Stripe invoice after your cleaning is confirmed complete. Payment is due that day.");
 assert.equal(paymentLabel({...terms,payment_terms:null}),'');assert.equal(paymentLabel({...terms,payment_terms:{...terms.payment_terms,automatic_collection:true}}),'');
});
test('payment disclosure preserves canonical quote acceptance and stays out of slot follow-ups',()=>{
 const quote={terms},body=renderPresentation(quote,[],'quote'),p={kind:'quote',body,quote_snapshot:quote,slots:[]};
 assert.ok(body.endsWith('Do you accept this quote?'));
 for(const reply of ['accept','I accept','yes','sounds good'])assert.deepEqual(interpretApproval(reply,p),{status:'approved'});
 assert.doesNotMatch(renderPresentation(quote,[{id:'one',start_at:'2027-01-04T17:00:00Z'}],'booking'),/Stripe/);
 assert.equal(interpretApproval('yes but charge me now',p).status,'not_verified');
});
