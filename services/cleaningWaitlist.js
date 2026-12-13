const {fail}=require('./cleaningPricing');
function waitlistIntent(body){
 const s=String(body||'').normalize('NFKC').toLowerCase().replace(/[’]/g,"'").trim();
 if(!s||s.length>500)return 'unclear';
 if(/^(stop|stopall|unsubscribe|cancel|end|quit|revoke|optout)[.!\s]*$/.test(s))return 'stop';
 if(/^(start|unstop|help)[.!\s]*$/.test(s))return 'control';
 if(/[?]|\b(if|maybe|perhaps|unless|but|when|how|what|which|why)\b/.test(s))return 'unclear';
 if(/\b(no|nope|nah|not interested|don't|do not|remove me|not now|no thanks|no thank you)\b/.test(s))return 'declined';
 const clean=s.replace(/[,.!]/g,' ').replace(/\s+/g,' ').trim();
 if(/^(yes|yeah|yep|yup|sure|absolutely|ok|okay|please do|sounds good|that sounds good|i'd love (that|to)|i would love (that|to)|i'm interested|i am interested)( please| thanks| thank you)?$/.test(clean)||/^(yes )?(please )?(add|put) me (on|to) (the|your) waitlist( please| thanks| thank you)?$/.test(clean)||/^(yes )?(please )?(let me know|reach out|contact me|text me)( please| thanks| thank you)?$/.test(clean))return 'interested';
 return 'unclear';
}
function firstName(lead){const n=String(lead?.firstName||lead?.name||'').trim().split(/\s+/)[0];return /^[\p{L}\p{M}'-]{1,30}$/u.test(n)?n:null;}
function waitlistCopy(kind,lead){
 if(kind==='initial')return `Hi${firstName(lead)?' '+firstName(lead):''}! This is ClearSunday Cleaning. Appointments are temporarily unavailable.`;
 if(kind==='interested')return "You're on our waitlist. Thanks! We can't promise an opening, and no appointment is booked. Our team will review any future outreach.";
 if(kind==='declined')return "No problem - you aren't on the waitlist. No appointment has been booked.";
 return 'Would you like to join the ClearSunday Cleaning waitlist? You can say yes or no. We have no appointments available right now.';
}
// Quote interest is neither contractual acceptance nor permission to book.
function quoteInterestIntent(body){
 const s=String(body||'').trim().toLowerCase().replace(/[.!]+$/,'');
 if(/^(accept|i accept|i'd book at that price|i would book at that price|that price works( for me)?|yes,? that works)$/.test(s))return 'interested';
 if(/^(too expensive|that's too expensive|that is too expensive|that's too much|out of my budget|that's over my budget)$/.test(s))return 'declined';
 return waitlistIntent(body);
}
function createWaitlistRepository(db){return {async action(salon,action,payload={},actor=null){const r=await db.rpc('cleaning_waitlist_action',{p_salon:salon,p_action:action,p_payload:payload,p_actor:actor});if(r.error)throw fail(/CLEANING_[A-Z_]+/.exec(r.error.message||'')?.[0]||'CLEANING_WAITLIST_UNAVAILABLE');return r.data;}};}
module.exports={waitlistIntent,waitlistCopy,quoteInterestIntent,createWaitlistRepository};
