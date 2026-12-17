// Code-owned metadata only. Never log error.message, payloads, URLs or SQL.
const {randomUUID}=require('node:crypto');
const stages=new Set(['session_prepare','retell_create','session_persistence','retell_completion','completion_validation','reply_finalize','reply_persistence','booking_authorize','booking_mutation','booking_persistence','dispatch_candidates','dispatch_ai','dispatch_sms','tool_execution','journey_setup','intake_handoff','booking_start','booking_tick','calendar_verify','calendar_availability','calendar_get','calendar_insert','calendar_delete','sms_send']);
const codes=new Set(['CUSTOMER_BACKEND_RESPONSE_REQUIRED','CUSTOMER_TOOL_ARGUMENTS','CUSTOMER_SIGNATURE_REQUIRED','CUSTOMER_SESSION_REQUIRED','JOURNEY_CUSTOMER_EVIDENCE_REQUIRED','INBOX_CHAT_INVALID_RESPONSE','INBOX_CHAT_REPLY_LIMIT','INBOX_CHAT_UNAUTHORIZED','INBOX_CHAT_STORAGE_UNAVAILABLE','SMS_DISPATCH_DISABLED','TEST_BUSY_UNVERIFIED','TEST_READ_LIMIT','TEST_CALENDAR_MISMATCH','TEST_BUSY_READ_LIMIT_OR_SCOPE','TEST_EVENT_NOT_VERIFIED','FORM_HANDOFF_UNCERTAIN_NO_RETRY','CHAT_UNCERTAIN_NO_RETRY']);
const uuid=v=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v);
for(const stage of ['customer_evidence','input_persistence','completion_persistence'])stages.add(stage);
codes.add('GOOGLE_RECONNECT_REQUIRED');
for(const code of ['CLEANING_ADDRESS_REQUIRED','CLEANING_ADDRESS_INVALID','CLEANING_STALE_QUOTE','CLEANING_QUOTE_PART_TOO_LONG','CLEANING_QUOTE_PART_LIMIT','CLEANING_INVALID_PRESENTATION','CLEANING_DELIVERY_EVIDENCE_REQUIRED','CLEANING_INVALID_TERMS'])codes.add(code);
function reportOperationFailure(record,stage,error,correlationId){
 if(!stages.has(stage))return;
 const status=error?.response?.status??error?.status;
 const code=codes.has(error?.code)?error.code:codes.has(error?.message)?error.message:'UNCLASSIFIED_FAILURE';
 const event={phase:'operation_failure',stage,correlationId:uuid(correlationId)?correlationId:randomUUID(),at:new Date().toISOString(),httpStatus:Number.isInteger(status)&&status>=100&&status<=599?status:null,code};
 // SDK status and application rejection status are not interchangeable evidence.
 event.statusSource=event.httpStatus===null?'unavailable':code.startsWith('INBOX_')||code.startsWith('CUSTOMER_')||code.startsWith('CLEANING_')?'application':'provider_or_wrapper';
 try{record(event);}catch{/* Evidence failure never grants permission to retry. */}
 return event;
}
module.exports={reportOperationFailure};
