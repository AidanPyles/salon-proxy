// Uses the existing authenticated Retell turn, immutable quote and delivered
// presentation evidence. Model assertions never enroll a customer.
const {fail}=require('./cleaningPricing');
const {waitlistIntent,quoteInterestIntent}=require('./cleaningWaitlist');
const {renderPresentation}=require('./cleaningApprovalEvidence');
const INTEREST_QUESTION=require('./cleaningQuoteMessage').QUESTION;
const OFFER='We’re not accepting new appointments at the moment. Would you like to join our waitlist? We’ll text you when an opening becomes available.';
function renderWaitlistQuote(...args){
 // A clarification still refers to the immutable delivered quote. Never
 // format a booking address or fall back to a scheduling prompt here.
 if(args[2]==='quote')return args[3]?(args[4]||INTEREST_QUESTION):require('./cleaningQuoteMessage').quoteMessage(args[0]);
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
    if(record?.message_id===message.id&&record.result.intent==='question'&&!record.escalated&&!record.result.changed&&
       !record.result.issues.length&&!record.result.pending.length){
     // Leave last_operation pointing to the original delivered invitation.
     // This informational turn cannot replace it as evidence of consent.
     const {policyReply,flagUnknown}=require('./cleaningQuoteQuestions');
     const reply=policyReply(record.result,await interpretation.activePolicy(s),{resume:'Would you like to join our waitlist for opening texts?'});
     const text=await flagUnknown(s,record,operations,reply);
     return {status:'waitlist',quote_id:q.id,outcome:'policy_answer',clarification_question:text+
      (c.entry.stage==='waitlist_offer'?'\nWould you like to join our waitlist for opening texts?':'')};
    }
    const intent=interpretation?(semantic==='waitlist_accept'?'interested':semantic==='waitlist_decline'?'declined':'clarify'):waitlistIntent(message.body);
    outcome=intent==='interested'?'interested':intent==='declined'?'declined':'clarify';
    body=outcome==='interested'?"You're on our waitlist! No appointment is booked, and we can't promise when an opening will be available.":outcome==='declined'?"No problem — you aren't on the waitlist.":OFFER;
   }else{
    const decision=await approval.acceptQuote(s,q);
    const record=interpretation?await interpretation.read(s):null;
    if(record?.message_id===message.id&&record.result.intent==='question'&&decision.status==='not_verified'&&
       c.entry.stage==='quote_interest'&&c.entry.quote_interest==='pending'&&!record.escalated&&!record.result.changed&&
       !record.result.pending.length&&!record.result.issues.length){
     const answer=await require('./cleaningQuoteQuestions').answerQuestion(s,q,record,interpretation,operations);
     return {status:'not_verified',reason:'quote_question',clarification_question:answer};
    }
    const intent=interpretation?(record?.message_id===message.id&&record.result.intent==='quote_decline'?'declined':'clarify'):quoteInterestIntent(message.body);
    const enrolled=c.entry.status==='interested'&&c.entry.update_consent_evidence!=null;
    if(decision.status==='approved'){
     outcome='price_interested';body=enrolled?"Thanks! You're already on our waitlist. No appointment is booked.":OFFER;
    }else if(intent==='declined'){
     outcome='price_declined';body=enrolled?"Thanks for letting us know. You're still on our waitlist.":"Thanks for letting us know. You haven't been added to the waitlist.";
    }else return {...decision,clarification_question:INTEREST_QUESTION};
   }
   await call(s,'ai_response',{quote_id:q.id,message_id:message.id,message_body:message.body,expected_stage:c.entry.stage,outcome});
   return {status:'waitlist',quote_id:q.id,outcome,clarification_question:body};
  },
  finish:(s,p)=>call(s,'ai_finish',p),
 };
}
module.exports={createWaitlistAi,renderWaitlistQuote,INTEREST_QUESTION,OFFER};
