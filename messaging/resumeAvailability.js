// Read-only eligibility; the action still rechecks durable authorization/leases.
function resumeAvailability(current,{configured=true,reason=null,deadline=null}={}) {
 const state=current?.state;
 const code=!state?'status_unavailable':state.suppressed?'opted_out':!state.consent_verified?'consent_required':
  reason||(!configured?'runtime_unavailable':state.mode==='ai'?'already_ai':state.mode!=='human'?'takeover_pending':
   state.lease_operation||current.outbox?.some(o=>['queued','sending','uncertain'].includes(o.status))?'pending_action':null);
 return {allowed:!code,code,deadline};
}
module.exports={resumeAvailability};
