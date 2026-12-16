-- No backfill. A new, authenticated request by an already consenting customer
-- is distinct from the signed START path that restores revoked consent.
begin;
set local lock_timeout='5s';
alter table public.cleaning_intake_handoffs add column returning_revision bigint;
alter table public.cleaning_quote_scopes add column request_floor integer not null default 1;
do $guard$
begin
 if (select md5(replace(prosrc,chr(13),'')) from pg_proc where oid='public.cleaning_connection_before_restricted_readiness(uuid,text,jsonb)'::regprocedure)
    is distinct from 'f98ea6067137371aeeeeb1a3090c8b7c' then raise exception 'CLEANING_INTAKE_PREREQUISITE';end if;
end $guard$;

create or replace function public.cleaning_connection_before_restricted_readiness(p_salon uuid,p_action text,p_payload jsonb default '{}') returns jsonb
language plpgsql security definer set search_path='' as $$
declare b public.cleaning_production_bindings;h public.inbox_handling;r public.cleaning_intake_handoffs;
 e public.cleaning_reoptin_evidence;u public.cleaning_usage_policy;result jsonb;completed timestamptz;
 w public.cleaning_waitlist_entries; returning_lead boolean; retain_enrollment boolean; submission text;
begin
 select * into b from public.cleaning_production_bindings where salon_id=p_salon for update;
 -- A form saved for review during an active chat cannot change its answers.
 if p_action='lead' and b.operating_mode='waitlist' then
  select i.* into r from public.cleaning_waitlist_entries a join public.cleaning_intake_handoffs i using(salon_id,conversation_id,intake_id)
   where a.salon_id=p_salon and a.conversation_id=(p_payload->>'conversation_id')::uuid;
  if found then return jsonb_build_object('lead',r.lead,'intake_id',r.intake_id);end if;
 end if;
 if p_action='claim' then
  select * into r from public.cleaning_intake_handoffs where salon_id=p_salon and intake_id=(p_payload->>'intake_id')::uuid for update;
  returning_lead:=r.returning_revision is not null;
  select * into e from public.cleaning_reoptin_evidence where salon_id=p_salon and consumed_intake=r.intake_id;
  if found or returning_lead then
   select * into h from public.inbox_handling where conversation_id=r.conversation_id and salon_id=p_salon for update;
   select * into u from public.cleaning_usage_policy where salon_id=p_salon;
   if r.status<>'pending' or not r.eligible or not b.automation_enabled or not b.consent_reviewed
    or not exists(select 1 from public.inbox_control_bindings ib join public.inbox_chat_bindings cb using(salon_id) join public.salons s on s.id=ib.salon_id where ib.salon_id=p_salon and ib.enabled and cb.enabled and s.active)
    or not coalesce(u.enabled,false) or u.approved_at is null then return '{"claimed":false}';end if;
   if returning_lead then
    if u.mode<>'daily' or b.operating_mode<>'waitlist' or h.suppressed or not h.consent_verified or h.mode<>'ai'
     or h.generation<>r.initial_generation or h.revision<>r.returning_revision or h.lease is not null
     or r.lead->'nativeConsentEvidence'->>'disclosureVersion' is distinct from b.consent_version
     or r.lead->'nativeConsentEvidence'->>'configurationFingerprint' is distinct from b.consent_fingerprint
     or exists(select 1 from public.inbox_chat_turns where conversation_id=h.conversation_id and status in ('running','uncertain'))
     or exists(select 1 from public.inbox_outbox where conversation_id=h.conversation_id and (status in('queued','sending','uncertain','accepted','sent') or delivery_conflict)) then
     update public.cleaning_intake_handoffs set status='review' where intake_id=r.intake_id;
     perform public.cleaning_launch_action(p_salon,h.conversation_id,'record',jsonb_build_object('kind','owner_review','code','REVIEW_REQUIRED','operation',r.intake_id));
     return '{"claimed":false}';
    end if;
    update public.inbox_chat_sessions set status='obsolete' where conversation_id=h.conversation_id and status='ready';
   elsif e.expires_at<=clock_timestamp() or e.failed or h.suppressed or not h.consent_verified or h.mode<>'human'
    or h.generation<>r.initial_generation or h.lease is not null
    or (u.mode='restricted_test' and (u.run_id is distinct from e.run_id or clock_timestamp()<u.starts_at or clock_timestamp()>=u.expires_at or h.customer<>u.owner_recipient)) then return '{"claimed":false}';end if;
   update public.inbox_handling set mode='ai',generation=generation+1 where conversation_id=h.conversation_id returning * into h;
   update public.cleaning_intake_handoffs set status='claimed' where intake_id=r.intake_id;
   if b.operating_mode='waitlist' then
    -- Keep the immutable quotes and their acceptance evidence in the prior request.
    update public.cleaning_quote_scopes set request_floor=revision+1,revision=revision+1
     where salon_id=p_salon and conversation_id=h.conversation_id;
    select * into w from public.cleaning_waitlist_entries where conversation_id=h.conversation_id;
    retain_enrollment:=w.status='interested' and w.update_consent_evidence is not null;
    insert into public.cleaning_waitlist_events(salon_id,conversation_id,outcome,operation) values(p_salon,h.conversation_id,
     case when returning_lead then 'returning_quote_request' else 'verified_reconsent_new_request' end,r.intake_id);
    insert into public.cleaning_waitlist_entries(conversation_id,salon_id,intake_id,generation,mode_revision,initial_operation)
    values(h.conversation_id,p_salon,r.intake_id,h.generation,b.mode_revision,gen_random_uuid())
    on conflict(conversation_id) do update set intake_id=excluded.intake_id,generation=excluded.generation,mode_revision=excluded.mode_revision,initial_operation=excluded.initial_operation,
     status=case when retain_enrollment then 'interested' else 'not_offered' end,stage='collecting',quote_interest='not_asked',quote_id=null,quote_response_message=null,step_revision=0,last_operation=null,question=null,
     response_message_id=case when retain_enrollment then w.response_message_id end,
     update_consent_evidence=case when retain_enrollment then w.update_consent_evidence end,clarifications=0,updated_at=clock_timestamp();
   end if;
   return jsonb_build_object('claimed',true,'conversation_id',h.conversation_id,'generation',h.generation,'lead',r.lead,'intake_id',r.intake_id,'reconsent_verified',not returning_lead,'returning_request',returning_lead);
  end if;
 end if;
 result:=public.cleaning_connection_before_reconsent(p_salon,p_action,p_payload);
 if p_action<>'ingest' or result->>'status'<>'review' then return result;end if;
 select * into r from public.cleaning_intake_handoffs where intake_id=(p_payload->>'intake_id')::uuid and salon_id=p_salon for update;
 select * into h from public.inbox_handling where conversation_id=r.conversation_id and salon_id=p_salon for update;
 -- Eligibility was computed from source, binding, reviewed disclosure and explicit opt-in.
 if not r.eligible or h.lease is not null or h.mode='taking_over' then return result;end if;
 begin completed:=(r.lead->'nativeConsentEvidence'->>'completedAt')::timestamptz;exception when others then return result;end;
 if completed is null or completed>clock_timestamp()+interval '5 seconds' then return result;end if;
 select * into u from public.cleaning_usage_policy where salon_id=p_salon;
 if not u.enabled or u.approved_at is null or (u.mode='restricted_test' and (h.customer<>u.owner_recipient or clock_timestamp()<u.starts_at or clock_timestamp()>=u.expires_at)) then return result;end if;
 select * into e from public.cleaning_reoptin_evidence where salon_id=p_salon and conversation_id=h.conversation_id and generation=h.generation
  and verified_at is not null and not failed and consumed_intake is null and expires_at>clock_timestamp() and provider_at<completed and claimed_at<completed
  and (u.mode<>'restricted_test' or run_id=u.run_id) order by claimed_at desc limit 1 for update;
 returning_lead:=not found;
 -- A redundant START on an already authorized, AI-handled thread must not
 -- bypass active-session or duplicate checks in normal customer mode.
 if u.mode='daily' and b.operating_mode='waitlist' and h.mode='ai' and h.consent_verified and not h.suppressed then
  returning_lead:=true;
 end if;
 if returning_lead then
  if u.mode<>'daily' or b.operating_mode<>'waitlist' or not b.automation_enabled or result->>'duplicate' is distinct from 'false'
   or h.mode<>'ai' or h.suppressed or not h.consent_verified or completed<u.approved_at then return result;end if;
  submission:=nullif(btrim(r.lead->>'submissionId'),'');
  if submission is null or submission is distinct from (r.lead#>>'{nativeConsentEvidence,submissionId}')
   or exists(select 1 from public.cleaning_intake_handoffs i where i.salon_id=p_salon and i.intake_id<>r.intake_id
     and (i.lead->>'submissionId'=submission or (i.conversation_id=h.conversation_id and
      (i.created_at>=completed or i.status in ('pending','claimed','uncertain')))))
   or exists(select 1 from public.inbox_chat_turns where conversation_id=h.conversation_id and status in ('running','uncertain'))
   or exists(select 1 from public.inbox_chat_tools where conversation_id=h.conversation_id and status in ('running','uncertain'))
   or exists(select 1 from public.inbox_outbox where conversation_id=h.conversation_id and status in ('accepted','sent')) then return result;end if;
  select * into w from public.cleaning_waitlist_entries where conversation_id=h.conversation_id and salon_id=p_salon for update;
  -- A ready chat may remain attached after enrollment or a decline. Only a
  -- completed decision or an expired quote ends an existing quote flow.
  if found then
   if w.updated_at>=completed or (w.stage not in ('enrolled','declined') and not
     (w.stage in ('quote_interest','waitlist_offer') and exists(select 1 from public.cleaning_quotes q
      where q.id=w.quote_id and q.conversation_id=h.conversation_id and q.expires_at<=completed))) then return result;end if;
  elsif exists(select 1 from public.inbox_chat_sessions where conversation_id=h.conversation_id and status='ready') then return result;
  end if;
 end if;
 if coalesce((select action from public.inbox_control_receipts where conversation_id=h.conversation_id and action in('takeover','manual','resume') order by created_at desc,operation desc limit 1) in('takeover','manual'),false)
 or exists(select 1 from public.inbox_outbox where conversation_id=h.conversation_id and (status in('queued','sending','uncertain') or delivery_conflict))
 or exists(select 1 from public.inbox_chat_sessions where conversation_id=h.conversation_id and status in('creating','uncertain'))
 or exists(select 1 from public.cleaning_booking_terms where conversation_id=h.conversation_id and status in('reserved','uncertain')) then return result;end if;
 if returning_lead then
  -- Do not change consent, spend a START receipt or retire a session until claim.
  update public.cleaning_intake_handoffs set status='pending',returning_revision=h.revision where intake_id=r.intake_id;
  return jsonb_build_object('intake_id',r.intake_id,'status','pending','duplicate',false,'returning_request',true);
 end if;
 update public.inbox_chat_sessions set status='obsolete' where conversation_id=h.conversation_id and status='ready';
 update public.inbox_handling set suppressed=false,consent_verified=true,mode='human',generation=generation+1 where conversation_id=h.conversation_id returning * into h;
 update public.cleaning_reoptin_evidence set consumed_intake=r.intake_id,consumed_at=clock_timestamp(),consent_version=b.consent_version where provider_sid=e.provider_sid;
 update public.cleaning_intake_handoffs set status='pending',initial_generation=h.generation where intake_id=r.intake_id;
 return jsonb_build_object('intake_id',r.intake_id,'status','pending','duplicate',false,'reconsent_verified',true);
end $$;
revoke all on function public.cleaning_connection_before_restricted_readiness(uuid,text,jsonb) from public,anon,authenticated,service_role;

-- Preserve old quote decisions and consent while the single membership row
-- follows a new quote. No synthetic enrollment or invitation is recorded.
do $patch$
declare def text;
 old_scope text:=$a$update public.cleaning_quotes set status='superseded' where salon_id=p_salon and conversation_id=c and status in('issued','accepted');$a$;
 old_issue text:=$a$status='not_offered',quote_response_message=null,response_message_id=null$a$;
begin
 def:=pg_get_functiondef('public.cleaning_pricing_before_capacity(uuid,text,jsonb,uuid)'::regprocedure);
 if position(old_scope in def)=0 then raise exception 'CLEANING_SCOPE_PREREQUISITE';end if;
 execute replace(def,old_scope,replace(old_scope,'and status in','and scope_revision>=s.request_floor and status in'));
 def:=pg_get_functiondef('public.cleaning_pricing_action(uuid,text,jsonb,uuid)'::regprocedure);
 if position(old_issue in def)=0 then raise exception 'CLEANING_ISSUE_PREREQUISITE';end if;
 execute replace(def,old_issue,$a$status=case when status='interested' then status else 'not_offered' end,quote_response_message=null,response_message_id=case when status='interested' then response_message_id end$a$);
 def:=pg_get_functiondef('public.cleaning_waitlist_action(uuid,text,jsonb,uuid)'::regprocedure);
 if position('stage=case answer' in def)=0 or position('status=case answer' in def)=0 then raise exception 'CLEANING_MEMBERSHIP_PREREQUISITE';end if;
 def:=replace(def,'stage=case answer',$a$stage=case when w.status='interested' and answer in ('price_interested','price_declined') then 'enrolled' else case answer$a$);
 def:=replace(def,'else stage end,','else stage end end,');
 def:=replace(def,'status=case answer',$a$status=case when w.status='interested' and answer in ('price_interested','price_declined') then 'interested' else case answer$a$);
 execute replace(def,'else status end,','else status end end,');
end $patch$;
commit;
