// Uses the existing authenticated Retell turn, immutable quote and delivered
// presentation evidence. Model assertions never enroll a customer.
const {fail}=require('./cleaningPricing');
const {waitlistIntent,quoteInterestIntent}=require('./cleaningWaitlist');
const {renderPresentation}=require('./cleaningApprovalEvidence');
const INTEREST_QUESTION='Would you be interested in booking at this price when appointments return?';
const OFFER='Would you like to join our waitlist and receive texts from ClearSunday Cleaning when appointments become available?';
function renderWaitlistQuote(...args){
 const body=renderPresentation(...args);
 return body.replace(/Do you accept this quote\?$/,INTEREST_QUESTION);
}
function createWaitlistAi({repository,approval,operations,interpretation}){
 const call=(s,action,p={})=>repository.action(s.salonId,action,{conversation_id:s.conversationId,generation:s.generation,...p});
 return {
  async respond(s,q){
   const c=await call(s,'ai_context',{quote_id:q.id});
   const message=c.message;
   if(!message)throw fail('CLEANING_MESSAGE_EVIDENCE_REQUIRED',403);
   let outcome,body;
   if(c.entry.stage==='waitlist_offer'||c.entry.stage==='enrolled'){
    const record=interpretation?await interpretation.read(s):null;
    const semantic=record?.message_id===message.id&&!record.escalated&&!record.result.changed&&!record.result.pending.length&&!record.result.issues.length&&!record.result.conditional?record.result.intent:null;
    const intent=interpretation?(semantic==='waitlist_accept'?'interested':semantic==='waitlist_decline'?'declined':'clarify'):waitlistIntent(message.body);
    outcome=intent==='interested'?'interested':intent==='declined'?'declined':'clarify';
    body=outcome==='interested'?"You're on our waitlist! No appointment is booked, and we can't promise when an opening will be available.":outcome==='declined'?"No problem — you aren't on the waitlist.":"Just to check: would you like to join our waitlist and receive texts from ClearSunday Cleaning when appointments become available? You can say yes or no.";
   }else{
    const decision=await approval.acceptQuote(s,q);
    const record=interpretation?await interpretation.read(s):null;
    const intent=interpretation?(record?.message_id===message.id&&record.result.intent==='quote_decline'?'declined':'clarify'):quoteInterestIntent(message.body);
    if(decision.status==='approved'){
     outcome='price_interested';body="Thanks! "+OFFER;
    }else if(intent==='declined'){
     outcome='price_declined';body="Thanks for letting us know. You haven't been added to the waitlist.";
    }else return {...decision,clarification_question:INTEREST_QUESTION};
   }
   await call(s,'ai_response',{quote_id:q.id,message_id:message.id,message_body:message.body,expected_stage:c.entry.stage,outcome});
   return {status:'waitlist',quote_id:q.id,outcome,clarification_question:body};
  },
  finish:(s,p)=>call(s,'ai_finish',p),
 };
}
module.exports={createWaitlistAi,renderWaitlistQuote,INTEREST_QUESTION,OFFER};
