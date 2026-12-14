-- Separate requested availability-text consent; no activation or historical backfill.
begin;
set local lock_timeout='5s';
alter table public.cleaning_waitlist_entries add column update_consent_evidence jsonb;
alter table public.cleaning_waitlist_events add column update_consent_evidence jsonb;
create or replace function public.cleaning_waitlist_action(p_salon uuid,p_action text,p_payload jsonb default '{}',p_actor uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare b public.cleaning_production_bindings;h public.inbox_handling;r public.cleaning_intake_handoffs;
 w public.cleaning_waitlist_entries;m public.message_logs;
 op uuid;log_id uuid;answer text:=p_payload->>'outcome';reply text:=p_payload->>'reply';changed boolean;result jsonb;
 qs public.cleaning_quote_scopes;q public.cleaning_quotes;v public.cleaning_policy_versions;ev jsonb; invitation public.inbox_outbox; consent jsonb;
begin
 select * into b from public.cleaning_production_bindings where salon_id=p_salon for update;
 if not found then raise exception 'CLEANING_BINDING_REQUIRED';end if;
 if p_action in('list','configure') then
  if p_actor is null or not exists(select 1 from public.admin_users where user_id=p_actor) or not exists(select 1 from public.salon_users where user_id=p_actor and salon_id=p_salon) then raise exception 'CLEANING_ADMIN_REQUIRED';end if;
  if p_action='configure' then
   if p_payload->>'mode' not in('booking','waitlist') or (p_payload->>'expected_revision')::bigint is distinct from b.mode_revision then raise exception 'CLEANING_MODE_CONFLICT';end if;
   if p_payload ? 'pricing_version' and nullif(p_payload->>'pricing_version','') is not null and not exists(select 1 from public.cleaning_policy_versions where salon_id=p_salon and id=(p_payload->>'pricing_version')::uuid and reviewed_at is not null and policy->'synthetic'='false'::jsonb and policy->>'schema'='2') then raise exception 'CLEANING_REVIEWED_PRICING_REQUIRED';end if;
   if p_payload->>'mode'<>b.operating_mode or p_payload ? 'pricing_version' and nullif(p_payload->>'pricing_version','')::uuid is distinct from b.waitlist_pricing_version then
    if exists(select 1 from public.inbox_handling where salon_id=p_salon and lease is not null) or exists(select 1 from public.cleaning_job_notifications where salon_id=p_salon and status='sending') or exists(select 1 from public.cleaning_booking_changes where salon_id=p_salon and status='applying') then raise exception 'CLEANING_MODE_OPERATION_UNRESOLVED';end if;
    -- Pause all automated generations in either direction. Never auto-resume old leads.
    update public.inbox_handling set generation=generation+1,mode='human' where salon_id=p_salon;
    update public.inbox_outbox o set status='canceled' from public.inbox_handling hh where o.conversation_id=hh.conversation_id and hh.salon_id=p_salon and o.actor in('ai','followup') and o.status='queued';
    update public.message_logs ml set send_status='canceled' from public.inbox_outbox o where o.message_log_id=ml.id and ml.salon_id=p_salon and o.status='canceled';
    update public.cleaning_intake_handoffs set status='review' where salon_id=p_salon and status='pending';
    update public.cleaning_production_bindings set operating_mode=p_payload->>'mode',mode_revision=mode_revision+1,automation_enabled=false,waitlist_pricing_version=case when p_payload ? 'pricing_version' then nullif(p_payload->>'pricing_version','')::uuid else waitlist_pricing_version end where salon_id=p_salon returning * into b;
    insert into public.cleaning_waitlist_events(salon_id,outcome,actor) values(p_salon,'mode_'||b.operating_mode,p_actor);
   end if;
  end if;
  return jsonb_build_object('mode',b.operating_mode,'revision',b.mode_revision,'pricing_version',b.waitlist_pricing_version,'pricing_options',coalesce((select jsonb_agg(jsonb_build_object('id',id,'created_at',created_at)) from public.cleaning_policy_versions where salon_id=p_salon and reviewed_at is not null and policy->'synthetic'='false'::jsonb and policy->>'schema'='2'),'[]'),'messaging_enabled',b.automation_enabled,'items',coalesce((select jsonb_agg(to_jsonb(x)) from(select wq.*,c.customer_number,split_part(coalesce(rq.lead->>'firstName',rq.lead->>'name'),' ',1) first_name,rq.lead->>'email' email,hq.suppressed,hq.mode handling,o.status invitation_delivery,qq.terms->'amount_cents' amount_cents,qq.version_id pricing_version,qq.expires_at quote_expires_at,(select jsonb_agg(jsonb_build_object('outcome',ee.outcome,'quote_id',ee.quote_id,'message_id',ee.message_id,'created_at',ee.created_at,'update_consent_evidence',ee.update_consent_evidence) order by ee.created_at) from public.cleaning_waitlist_events ee where ee.conversation_id=c.id and ee.message_id is not null) response_history from public.cleaning_waitlist_entries wq join public.conversations c on c.id=wq.conversation_id join public.inbox_handling hq on hq.conversation_id=c.id join public.cleaning_intake_handoffs rq on rq.intake_id=wq.intake_id left join public.inbox_outbox o on o.operation=wq.last_operation and o.conversation_id=c.id left join public.cleaning_quotes qq on qq.id=wq.quote_id where wq.salon_id=p_salon order by wq.created_at desc limit 500)x),'[]'));
 end if;
 if p_actor is not null then raise exception 'CLEANING_SCOPE_REQUIRED';end if;
 if p_action='status' then return jsonb_build_object('mode',b.operating_mode,'revision',b.mode_revision);end if;
 if b.operating_mode<>'waitlist' then return case when p_action='work' then '[]'::jsonb else '{"discarded":true}'::jsonb end;end if;
 if p_action not in('ai_state','ai_context','ai_response','ai_finish') then raise exception 'CLEANING_INVALID_ACTION';end if;
 if not b.automation_enabled or not b.consent_reviewed or coalesce(b.consent_version,'') not like 'clearsunday-waitlist-%' then raise exception 'CLEANING_WAITLIST_DISABLED';end if;
 select * into h from public.inbox_handling where conversation_id=(p_payload->>'conversation_id')::uuid and salon_id=p_salon for update;
 if not found or h.mode<>'ai' or h.suppressed or not h.consent_verified or h.generation is distinct from (p_payload->>'generation')::bigint then raise exception 'CLEANING_HANDLING_BLOCKED';end if;
 select * into w from public.cleaning_waitlist_entries where conversation_id=h.conversation_id for update;
 if not found or w.mode_revision<>b.mode_revision then raise exception 'CLEANING_WAITLIST_CONTEXT_REQUIRED';end if;
 select * into r from public.cleaning_intake_handoffs where intake_id=w.intake_id and salon_id=p_salon;
 ev:=r.lead->'nativeConsentEvidence';
 if not coalesce(r.eligible and r.lead->'qualified'='true'::jsonb and ev->'rawChoice'='true'::jsonb and ev->'matchesReviewedConfiguration'='true'::jsonb and ev->>'disclosureVersion'=b.consent_version and ev->>'configurationFingerprint'=b.consent_fingerprint,false) then raise exception 'CLEANING_CONSENT_REQUIRED';end if;
 if p_action='ai_state' then return to_jsonb(w);end if;
 if p_action='ai_finish' then
  result:=public.inbox_chat_action(p_salon,h.conversation_id,'turn_finish',p_payload);
  if not coalesce((result->>'discarded')::boolean,false) and exists(select 1 from public.inbox_outbox where conversation_id=h.conversation_id and operation=(p_payload->>'turn_id')::uuid) then
   update public.cleaning_waitlist_entries set last_operation=(p_payload->>'turn_id')::uuid where conversation_id=h.conversation_id;
  end if;return result;
 end if;
 result:=public.cleaning_launch_action(p_salon,h.conversation_id,'context',jsonb_build_object('generation',h.generation));
 select * into m from public.message_logs where id=(result->'message'->>'id')::uuid and conversation_id=h.conversation_id and salon_id=p_salon and direction='inbound';
 if not found or not exists(select 1 from public.inbox_inbound_receipts ir join public.inbox_control_bindings ib on ib.salon_id=p_salon where ir.conversation_id=h.conversation_id and ir.provider_sid=m.twilio_message_sid and ir.provider_account=ib.provider_account) then raise exception 'CLEANING_MESSAGE_EVIDENCE_REQUIRED';end if;
 if exists(select 1 from public.message_logs where conversation_id=h.conversation_id and direction='inbound' and (created_at,id)>(m.created_at,m.id)) then raise exception 'CLEANING_STALE_MESSAGE';end if;
 select * into q from public.cleaning_quotes where id=(p_payload->>'quote_id')::uuid and salon_id=p_salon and conversation_id=h.conversation_id;
 select * into qs from public.cleaning_quote_scopes where salon_id=p_salon and conversation_id=h.conversation_id;
 if q.id is null or q.id is distinct from w.quote_id or q.status not in('issued','accepted') or q.expires_at<=clock_timestamp() or q.scope_revision<>qs.revision then raise exception 'CLEANING_STALE_QUOTE';end if;
 if w.stage in('waitlist_offer','enrolled') and not exists(select 1 from public.inbox_outbox o join public.message_logs ml on ml.id=o.message_log_id where o.conversation_id=h.conversation_id and o.operation=w.last_operation and o.status='delivered' and not o.delivery_conflict and ml.created_at<m.created_at) then raise exception 'CLEANING_DELIVERY_EVIDENCE_REQUIRED';end if;
 if p_action='ai_context' then return jsonb_build_object('entry',to_jsonb(w),'message',jsonb_build_object('id',m.id,'body',m.body));end if;
 if m.id is distinct from (p_payload->>'message_id')::uuid or m.body is distinct from p_payload->>'message_body' then raise exception 'CLEANING_MESSAGE_EVIDENCE_REQUIRED';end if;
 if exists(select 1 from public.cleaning_waitlist_events where message_id=m.id) then return '{"duplicate":true}';end if;
 if w.stage is distinct from p_payload->>'expected_stage' then raise exception 'CLEANING_WAITLIST_CONTEXT_REQUIRED';end if;
 if answer in('price_interested','price_declined') then
  if w.stage<>'quote_interest' then raise exception 'CLEANING_RESPONSE_CONTEXT_REQUIRED';end if;
  -- Same delivered, immutable quote evidence as ordinary quote acceptance.
  perform public.cleaning_customer_evidence_action(p_salon,h.conversation_id,h.generation,'read',jsonb_build_object('quote_id',q.id));
  if answer='price_interested' and (q.status<>'accepted' or q.acceptance_message is distinct from m.id) then raise exception 'CLEANING_CUSTOMER_EVIDENCE_REQUIRED';end if;
 elsif answer in('interested','declined','clarify') then
  if answer='interested' then
   -- Enrollment/update permission is distinct from initial quote consent and price interest.
   select * into invitation from public.inbox_outbox where conversation_id=h.conversation_id and operation=w.last_operation and status='delivered' and not delivery_conflict;
   if w.quote_interest<>'interested' or w.quote_response_message is null or w.quote_response_message=m.id or invitation.id is null or
    position('would you like to join our waitlist and receive texts from clearsunday cleaning when appointments become available?' in lower(invitation.body))=0 then raise exception 'CLEANING_WAITLIST_UPDATE_CONSENT_REQUIRED';end if;
   if not exists(select 1 from public.cleaning_turn_interpretations i where i.message_id=m.id and i.conversation_id=h.conversation_id and i.salon_id=p_salon and i.generation=h.generation and not i.escalated
    and i.result->>'intent'='waitlist_accept' and i.result->'conditional'='false'::jsonb and i.result->'changed'='false'::jsonb and i.result->'pending'='[]'::jsonb and i.result->'issues'='[]'::jsonb) then raise exception 'CLEANING_WAITLIST_UPDATE_CONSENT_REQUIRED';end if;
   consent:=jsonb_build_object('version','clearsunday-waitlist-updates-2026-12-14-v1','purpose','waitlist_availability_texts','source','separate_inbound_sms','message_id',m.id,'received_at',m.created_at,'invitation_operation',invitation.operation,'invitation_body',invitation.body,'quote_id',q.id,'automatic_outreach_enabled',false);
  end if;
  if w.stage not in('waitlist_offer','enrolled') then raise exception 'CLEANING_RESPONSE_CONTEXT_REQUIRED';end if;
 else raise exception 'CLEANING_INVALID_ACTION';end if;
 insert into public.cleaning_waitlist_events(salon_id,conversation_id,message_id,outcome,quote_id,update_consent_evidence) values(p_salon,h.conversation_id,m.id,answer,q.id,consent);
 update public.cleaning_waitlist_entries set
  update_consent_evidence=case when answer='interested' then consent else update_consent_evidence end,
  stage=case answer when 'price_interested' then 'waitlist_offer' when 'price_declined' then 'declined' when 'interested' then 'enrolled' when 'declined' then 'declined' else stage end,
  quote_interest=case answer when 'price_interested' then 'interested' when 'price_declined' then 'declined' else quote_interest end,
  status=case answer when 'price_interested' then 'invited' when 'interested' then 'interested' when 'declined' then 'declined' else status end,
  quote_response_message=case when answer in('price_interested','price_declined') then m.id else quote_response_message end,
  response_message_id=case when answer in('interested','declined') then m.id else response_message_id end,
  updated_at=clock_timestamp() where conversation_id=h.conversation_id;
 return jsonb_build_object('recorded',true,'outcome',answer);
end $$;
revoke all on function public.cleaning_waitlist_action(uuid,text,jsonb,uuid) from public,anon,authenticated;
grant execute on function public.cleaning_waitlist_action(uuid,text,jsonb,uuid) to service_role;


commit;
