// Metadata only: never retain bodies, messages, URLs, credentials or arbitrary errors.
const {AsyncLocalStorage}=require('node:async_hooks');
const {randomUUID}=require('node:crypto');
const classes=new Set(['AbortError','TimeoutError','APIConnectionTimeoutError','APIConnectionError','APIError','BadRequestError','AuthenticationError','PermissionDeniedError','NotFoundError','UnprocessableEntityError','RateLimitError','InternalServerError','SyntaxError','TypeError','Error','LocalEvidencePersistenceError','LocalResponseValidationError']);
const localStages=new Set(['input_persistence','completion_persistence','usage_persistence','tools_persistence','journal_intent','journal_receipt','journal_outcome','response_validation']);
function localRetellFailure(stage){if(!localStages.has(stage))throw Error('INVALID_DIAGNOSTIC_STAGE');return Object.assign(new Error('LOCAL_RETELL_STEP_FAILED'),{name:stage==='response_validation'?'LocalResponseValidationError':'LocalEvidencePersistenceError',failureStage:stage});}
const codes=new Set(['ETIMEDOUT','ECONNRESET','ECONNREFUSED','ENOTFOUND','EAI_AGAIN','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_SOCKET']);
function providerRequestId(headers){
 for(const key of ['x-request-id','request-id']){const v=typeof headers?.get==='function'?headers.get(key):headers?.[key];if(typeof v==='string'&&/^[A-Za-z0-9_.:-]{1,128}$/.test(v))return v;}
 return null;
}
function sanitizedProviderError(e){
 const candidate=[e?.constructor?.name,e?.name].find(n=>classes.has(n)&&n!=='Error');
 const errorClass=candidate??'Error',status=Number.isInteger(e?.status)&&e.status>=100&&e.status<=599?e.status:null;
 const kind=errorClass==='LocalEvidencePersistenceError'?'local_persistence':errorClass==='LocalResponseValidationError'?'response_validation':['AbortError','TimeoutError','APIConnectionTimeoutError'].includes(errorClass)?'timeout':errorClass==='APIConnectionError'?'transport':errorClass==='SyntaxError'?'response_parse':status?'provider_http_error':'provider_or_local_error';
 return {status,kind,errorClass,requestId:providerRequestId(e?.headers),causeCode:codes.has(e?.cause?.code)?e.cause.code:codes.has(e?.code)?e.code:null,...(localStages.has(e?.failureStage)?{failureStage:e.failureStage}:{})};
}
function createRetellDiagnostics({record,fetchImpl=globalThis.fetch,now=Date.now}){
 const context=new AsyncLocalStorage();let loggingFailed=false;
 const emit=value=>{try{record(value);}catch{loggingFailed=true;/* Logging failure must not turn an accepted request into another send. */}};
 const stamp=()=>new Date(now()).toISOString();
 async function fetch(input,init){
  const ctx=context.getStore(),started=now();
  // Unwrapped metadata reads still receive an independent local correlation ID.
  const base={operation:ctx?.operation??'metadata',localRequestId:ctx?.id??randomUUID()};
  emit({...base,phase:'http_start',at:stamp()});
  try{const response=await fetchImpl(input,init);if(ctx)ctx.httpStatus=response.status;
   emit({...base,phase:'http_response',at:stamp(),durationMs:now()-started,status:response.status,requestId:providerRequestId(response.headers)});return response;
  }catch(e){emit({...base,phase:'transport_failure',at:stamp(),durationMs:now()-started,...sanitizedProviderError(e)});throw e;}
 }
 async function run(operation,fn){
  if(!['create','complete','retrieve','end'].includes(operation))throw Error('DIAGNOSTIC_OPERATION_INVALID');
  const ctx={id:randomUUID(),operation,httpStatus:null};return context.run(ctx,async()=>{
   const started=now(),base={operation,localRequestId:ctx.id};emit({...base,phase:'sdk_start',at:stamp()});
   try{const result=await fn();emit({...base,phase:'sdk_result',at:stamp(),durationMs:now()-started,httpStatus:ctx.httpStatus});return result;}
   catch(e){emit({...base,phase:'sdk_failure',at:stamp(),durationMs:now()-started,httpStatus:ctx.httpStatus,...sanitizedProviderError(e)});throw e;}
  });
 }
 return {fetch,run,get loggingFailed(){return loggingFailed;}};
}

module.exports={localRetellFailure,sanitizedProviderError,createRetellDiagnostics};
