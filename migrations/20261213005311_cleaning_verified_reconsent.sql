-- Reuse signed inbound receipts and authenticated form consent. No tenant enabled.
begin;
set local lock_timeout='5s';
create table public.cleaning_reoptin_evidence(
 provider_sid text primary key, salon_id uuid not null references public.salons(id),
 conversation_id uuid not null references public.inbox_handling(conversation_id),
 generation bigint not null, run_id uuid, claimed_at timestamptz not null default clock_timestamp(),
 expires_at timestamptz not null, verified_at timestamptz, provider_at timestamptz,
 source text, failed boolean not null default false,
 consumed_intake uuid unique references public.cleaning_intake_handoffs(intake_id),
 consumed_at timestamptz, consent_version text
);
alter table public.cleaning_reoptin_evidence enable row level security;
revoke all on public.cleaning_reoptin_evidence from public,anon,authenticated,service_role;
create index cleaning_reoptin_conversation on public.cleaning_reoptin_evidence(salon_id,conversation_id,claimed_at desc);
create function public.cleaning_reoptin_action(p_salon uuid,p_action text,p_payload jsonb default '{}') returns jsonb
language plpgsql security definer set search_path='' as $$
declare b public.cleaning_production_bindings;h public.inbox_handling;m public.message_logs;
 e public.cleaning_reoptin_evidence;u public.cleaning_usage_policy;cb public.inbox_control_bindings;v_at timestamptz;r public.cleaning_intake_handoffs;chat_binding public.inbox_chat_bindings;
begin
 select * into b from public.cleaning_production_bindings where salon_id=p_salon for update;
 select * into cb from public.inbox_control_bindings where salon_id=p_salon;
 select * into u from public.cleaning_usage_policy where salon_id=p_salon;
 if not found or not u.enabled or u.approved_at is null or not b.intake_enabled or not cb.enabled
 or (u.mode='restricted_test' and (clock_timestamp()<u.starts_at or clock_timestamp()>=u.expires_at)) then return '{"claimed":false,"state":"closed"}';end if;
 select * into m from public.message_logs where salon_id=p_salon and twilio_message_sid=p_payload->>'sid' and direction='inbound';
 select * into h from public.inbox_handling where salon_id=p_salon and conversation_id=m.conversation_id for update;
 if h.conversation_id is null or m.from_number<>h.customer or m.to_number<>cb.sender
 or upper(btrim(m.body)) not in('START','UNSTOP') or m.created_at<clock_timestamp()-interval '15 minutes'
 or not exists(select 1 from public.inbox_inbound_receipts where conversation_id=h.conversation_id and provider_sid=m.twilio_message_sid and provider_account=cb.provider_account)
 or (u.mode='restricted_test' and (h.customer<>u.owner_recipient or m.created_at<u.starts_at or (u.conversation_id is not null and u.conversation_id<>h.conversation_id))) then return '{"claimed":false,"state":"closed"}';end if;
 select * into e from public.cleaning_reoptin_evidence where provider_sid=m.twilio_message_sid for update;
 if p_action='claim_evidence' then
  if found then return '{"claimed":false}';end if;
  insert into public.cleaning_reoptin_evidence(provider_sid,salon_id,conversation_id,generation,run_id,expires_at)
  values(m.twilio_message_sid,p_salon,h.conversation_id,h.generation,case when u.mode='restricted_test' then u.run_id end,
   least(clock_timestamp()+interval '15 minutes',case when u.mode='restricted_test' then u.expires_at else 'infinity'::timestamptz end));
  return '{"claimed":true,"kind":"start"}';
 end if;
 if e.provider_sid is null or e.salon_id<>p_salon or e.failed or e.generation<>h.generation or e.expires_at<=clock_timestamp()
 or (u.mode='restricted_test' and e.run_id is distinct from u.run_id) then return '{"state":"closed"}';end if;
 if p_action='verify_evidence' then
  v_at:=(p_payload->>'provider_at')::timestamptz;
  if e.verified_at is not null or v_at is null or v_at<m.created_at-interval '60 seconds' or v_at>clock_timestamp()+interval '5 seconds'
   or (u.mode='restricted_test' and v_at<u.starts_at)
   or p_payload->>'source' not in('twilio_signed_optouttype_and_get','twilio_standard_keyword_and_get') then raise exception 'CLEANING_REOPTIN_EVIDENCE_REQUIRED';end if;
  update public.cleaning_reoptin_evidence set verified_at=clock_timestamp(),provider_at=v_at,source=p_payload->>'source' where provider_sid=e.provider_sid;
  -- A form can finish while the acknowledged START's bounded GET is in flight.
  -- Re-evaluate that saved intake only; never replay an external operation.
  select * into r from public.cleaning_intake_handoffs where conversation_id=h.conversation_id and salon_id=p_salon and status='review' and eligible and created_at>=e.claimed_at order by created_at desc limit 1;
  if found then
   select * into chat_binding from public.inbox_chat_bindings where salon_id=p_salon;
   perform public.cleaning_connection_action(p_salon,'ingest',jsonb_build_object('intake_id',r.intake_id,'source_id',b.source_id,'tenant_id',chat_binding.tenant_id,'location_id',chat_binding.location_id,'lead',r.lead));
  end if;
 elsif p_action='close' then update public.cleaning_reoptin_evidence set failed=true where provider_sid=e.provider_sid;
 elsif p_action<>'get' then raise exception 'CLEANING_INVALID_ACTION';end if;
 return jsonb_build_object('state',case when p_action='close' then 'closed' else 'awaiting' end,'expires_at',e.expires_at);
end $$;
revoke all on function public.cleaning_reoptin_action(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.cleaning_reoptin_action(uuid,text,jsonb) to service_role;

alter function public.cleaning_connection_action(uuid,text,jsonb) rename to cleaning_connection_before_reconsent;
revoke all on function public.cleaning_connection_before_reconsent(uuid,text,jsonb) from public,anon,authenticated,service_role;
create function public.cleaning_connection_action(p_salon uuid,p_action text,p_payload jsonb default '{}') returns jsonb
language plpgsql security definer set search_path='' as $$
declare b public.cleaning_production_bindings;h public.inbox_handling;r public.cleaning_intake_handoffs;
 e public.cleaning_reoptin_evidence;u public.cleaning_usage_policy;result jsonb;completed timestamptz;
begin
 select * into b from public.cleaning_production_bindings where salon_id=p_salon for update;
 if p_action='claim' then
  select * into e from public.cleaning_reoptin_evidence where salon_id=p_salon and consumed_intake=(p_payload->>'intake_id')::uuid;
  if found then
   select * into r from public.cleaning_intake_handoffs where intake_id=e.consumed_intake and salon_id=p_salon for update;
   select * into h from public.inbox_handling where conversation_id=r.conversation_id and salon_id=p_salon for update;
   select * into u from public.cleaning_usage_policy where salon_id=p_salon;
   if r.status<>'pending' or not r.eligible or not b.automation_enabled or not b.consent_reviewed
    or not exists(select 1 from public.inbox_control_bindings ib join public.inbox_chat_bindings cb using(salon_id) join public.salons s on s.id=ib.salon_id where ib.salon_id=p_salon and ib.enabled and cb.enabled and s.active)
    or e.expires_at<=clock_timestamp() or e.failed or h.suppressed or not h.consent_verified or h.mode<>'human' or h.generation<>r.initial_generation or h.lease is not null
    or not u.enabled or u.approved_at is null or (u.mode='restricted_test' and (u.run_id is distinct from e.run_id or clock_timestamp()<u.starts_at or clock_timestamp()>=u.expires_at or h.customer<>u.owner_recipient)) then return '{"claimed":false}';end if;
   update public.inbox_handling set mode='ai',generation=generation+1 where conversation_id=h.conversation_id returning * into h;
   update public.cleaning_intake_handoffs set status='claimed' where intake_id=r.intake_id;
   if b.operating_mode='waitlist' then
    insert into public.cleaning_waitlist_events(salon_id,conversation_id,outcome) values(p_salon,h.conversation_id,'verified_reconsent_new_request');
    insert into public.cleaning_waitlist_entries(conversation_id,salon_id,intake_id,generation,mode_revision,initial_operation)
    values(h.conversation_id,p_salon,r.intake_id,h.generation,b.mode_revision,gen_random_uuid())
    on conflict(conversation_id) do update set intake_id=excluded.intake_id,generation=excluded.generation,mode_revision=excluded.mode_revision,initial_operation=excluded.initial_operation,
     status='not_offered',stage='collecting',quote_interest='not_asked',quote_id=null,quote_response_message=null,step_revision=0,last_operation=null,question=null,response_message_id=null,clarifications=0,updated_at=clock_timestamp();
   end if;
   return jsonb_build_object('claimed',true,'conversation_id',h.conversation_id,'generation',h.generation,'lead',r.lead,'intake_id',r.intake_id,'reconsent_verified',true);
  end if;
 end if;
 result:=public.cleaning_connection_before_reconsent(p_salon,p_action,p_payload);
 if p_action<>'ingest' or result->>'status'<>'review' then return result;end if;
 select * into r from public.cleaning_intake_handoffs where intake_id=(p_payload->>'intake_id')::uuid and salon_id=p_salon for update;
 select * into h from public.inbox_handling where conversation_id=r.conversation_id and salon_id=p_salon for update;
 -- Existing intake independently verifies authenticated source, exact reviewed wording,
 -- explicit true, tenant/location and qualification. Never convert missing consent.
 if not r.eligible or h.lease is not null or h.mode='taking_over' then return result;end if;
 begin completed:=(r.lead->'nativeConsentEvidence'->>'completedAt')::timestamptz;exception when others then return result;end;
 if completed is null or completed>clock_timestamp()+interval '5 seconds' then return result;end if;
 select * into u from public.cleaning_usage_policy where salon_id=p_salon;
 if not u.enabled or u.approved_at is null or (u.mode='restricted_test' and (h.customer<>u.owner_recipient or clock_timestamp()<u.starts_at or clock_timestamp()>=u.expires_at)) then return result;end if;
 select * into e from public.cleaning_reoptin_evidence where salon_id=p_salon and conversation_id=h.conversation_id and generation=h.generation
  and verified_at is not null and not failed and consumed_intake is null and expires_at>clock_timestamp() and provider_at<completed and claimed_at<completed
  and (u.mode<>'restricted_test' or run_id=u.run_id) order by claimed_at desc limit 1 for update;
 if not found then return result;end if;
 -- Human takeover needs its own explicit Resume; re-consent never overrides it.
 if coalesce((select action from public.inbox_control_receipts where conversation_id=h.conversation_id and action in('takeover','manual','resume') order by created_at desc,operation desc limit 1) in('takeover','manual'),false)
 or exists(select 1 from public.inbox_outbox where conversation_id=h.conversation_id and (status in('queued','sending','uncertain') or delivery_conflict))
 or exists(select 1 from public.inbox_chat_sessions where conversation_id=h.conversation_id and status in('creating','uncertain'))
 or exists(select 1 from public.cleaning_booking_terms where conversation_id=h.conversation_id and status in('reserved','uncertain')) then return result;end if;
 update public.inbox_chat_sessions set status='obsolete' where conversation_id=h.conversation_id and status='ready';
 update public.inbox_handling set suppressed=false,consent_verified=true,mode='human',generation=generation+1 where conversation_id=h.conversation_id returning * into h;
 update public.cleaning_reoptin_evidence set consumed_intake=r.intake_id,consumed_at=clock_timestamp(),consent_version=b.consent_version where provider_sid=e.provider_sid;
 update public.cleaning_intake_handoffs set status='pending',initial_generation=h.generation where intake_id=r.intake_id;
 return jsonb_build_object('intake_id',r.intake_id,'status','pending','duplicate',false,'reconsent_verified',true);
end $$;
revoke all on function public.cleaning_connection_action(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.cleaning_connection_action(uuid,text,jsonb) to service_role;
-- START is consent evidence, not a prompt for the fresh AI session. Historical
-- inbound messages must not spend a completion after a new form handoff either.
alter function public.inbox_provider(uuid,uuid,text,jsonb) rename to inbox_provider_before_reconsent;
revoke all on function public.inbox_provider_before_reconsent(uuid,uuid,text,jsonb) from public,anon,authenticated,service_role;
create function public.inbox_provider(p_salon uuid,p_conversation uuid,p_action text,p_payload jsonb default '{}') returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb;
begin
 result:=public.inbox_provider_before_reconsent(p_salon,p_conversation,p_action,p_payload);
 if p_action='candidates' then
  select coalesce(jsonb_agg(case when exists(select 1 from public.cleaning_production_bindings b join public.inbox_chat_sessions s on s.id=(x->>'session_id')::uuid join public.message_logs m on m.id=(x->>'message_id')::uuid where b.salon_id=(x->>'salon_id')::uuid and (m.created_at<s.created_at or upper(btrim(m.body)) in('START','UNSTOP','HELP'))) then x||'{"message_id":null}'::jsonb else x end),'[]') into result from jsonb_array_elements(result) x;
 end if;
 return result;
end $$;
revoke all on function public.inbox_provider(uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.inbox_provider(uuid,uuid,text,jsonb) to service_role;
alter function public.inbox_chat_action(uuid,uuid,text,jsonb) rename to inbox_chat_before_reconsent;
revoke all on function public.inbox_chat_before_reconsent(uuid,uuid,text,jsonb) from public,anon,authenticated,service_role;
create function public.inbox_chat_action(p_salon uuid,p_conversation uuid,p_action text,p_payload jsonb default '{}') returns jsonb language plpgsql security definer set search_path='' as $$
begin
 if p_action='turn_begin' and exists(select 1 from public.cleaning_production_bindings b join public.inbox_chat_sessions s on s.conversation_id=p_conversation join public.message_logs m on m.conversation_id=s.conversation_id where b.salon_id=p_salon and s.id=(p_payload->>'session_id')::uuid and m.id=(p_payload->>'message_id')::uuid and (m.created_at<s.created_at or upper(btrim(m.body)) in('START','UNSTOP','HELP'))) then return '{"claimed":false}';end if;
 return public.inbox_chat_before_reconsent(p_salon,p_conversation,p_action,p_payload);
end $$;
revoke all on function public.inbox_chat_action(uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.inbox_chat_action(uuid,uuid,text,jsonb) to service_role;
commit;
