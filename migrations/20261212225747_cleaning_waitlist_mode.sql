-- Preparation only: no tenant/messaging activation, pricing or schedule changes.
begin;
set local lock_timeout='5s';
alter table public.cleaning_production_bindings add column operating_mode text not null default 'booking' check(operating_mode in('booking','waitlist')),
 add column mode_revision bigint not null default 0,
 add column waitlist_pricing_version uuid,
 add foreign key(salon_id,waitlist_pricing_version) references public.cleaning_policy_versions(salon_id,id);
create table public.cleaning_waitlist_entries(
 conversation_id uuid primary key references public.inbox_handling(conversation_id),
 salon_id uuid not null references public.cleaning_production_bindings(salon_id),
 intake_id uuid not null unique references public.cleaning_intake_handoffs(intake_id),
 status text not null default 'not_offered' check(status in('not_offered','invited','interested','declined','suppressed','review')),
 stage text not null default 'collecting' check(stage in('collecting','quote_interest','waitlist_offer','enrolled','declined','review')),
 quote_interest text not null default 'not_asked' check(quote_interest in('not_asked','pending','interested','declined')),
 quote_id uuid references public.cleaning_quotes(id),quote_response_message uuid references public.message_logs(id),
 step_revision integer not null default 0,last_operation uuid,question text,
 generation bigint not null,mode_revision bigint not null,initial_operation uuid not null unique,
 response_message_id uuid references public.message_logs(id),clarifications integer not null default 0,
 created_at timestamptz not null default clock_timestamp(),updated_at timestamptz not null default clock_timestamp()
);
create table public.cleaning_waitlist_events(
 id uuid primary key default gen_random_uuid(),salon_id uuid not null references public.salons(id),
 conversation_id uuid references public.inbox_handling(conversation_id),
 message_id uuid unique references public.message_logs(id),operation uuid unique,
 outcome text not null,quote_id uuid references public.cleaning_quotes(id),actor uuid references auth.users(id),created_at timestamptz not null default clock_timestamp()
);
alter table public.cleaning_waitlist_entries enable row level security;
alter table public.cleaning_waitlist_events enable row level security;
revoke all on public.cleaning_waitlist_entries,public.cleaning_waitlist_events from public,anon,authenticated,service_role;
create index cleaning_waitlist_status on public.cleaning_waitlist_entries(salon_id,status,created_at);
create function public.cleaning_waitlist_action(p_salon uuid,p_action text,p_payload jsonb default '{}',p_actor uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare b public.cleaning_production_bindings;h public.inbox_handling;r public.cleaning_intake_handoffs;
 w public.cleaning_waitlist_entries;m public.message_logs;
 op uuid;log_id uuid;answer text:=p_payload->>'outcome';reply text:=p_payload->>'reply';changed boolean;result jsonb;
 qs public.cleaning_quote_scopes;q public.cleaning_quotes;v public.cleaning_policy_versions;ev jsonb;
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
  return jsonb_build_object('mode',b.operating_mode,'revision',b.mode_revision,'pricing_version',b.waitlist_pricing_version,'pricing_options',coalesce((select jsonb_agg(jsonb_build_object('id',id,'created_at',created_at)) from public.cleaning_policy_versions where salon_id=p_salon and reviewed_at is not null and policy->'synthetic'='false'::jsonb and policy->>'schema'='2'),'[]'),'messaging_enabled',b.automation_enabled,'items',coalesce((select jsonb_agg(to_jsonb(x)) from(select wq.*,c.customer_number,split_part(coalesce(rq.lead->>'firstName',rq.lead->>'name'),' ',1) first_name,rq.lead->>'email' email,hq.suppressed,hq.mode handling,o.status invitation_delivery,qq.terms->'amount_cents' amount_cents,qq.version_id pricing_version,qq.expires_at quote_expires_at,(select jsonb_agg(jsonb_build_object('outcome',ee.outcome,'quote_id',ee.quote_id,'message_id',ee.message_id,'created_at',ee.created_at) order by ee.created_at) from public.cleaning_waitlist_events ee where ee.conversation_id=c.id and ee.message_id is not null) response_history from public.cleaning_waitlist_entries wq join public.conversations c on c.id=wq.conversation_id join public.inbox_handling hq on hq.conversation_id=c.id join public.cleaning_intake_handoffs rq on rq.intake_id=wq.intake_id left join public.inbox_outbox o on o.operation=wq.last_operation and o.conversation_id=c.id left join public.cleaning_quotes qq on qq.id=wq.quote_id where wq.salon_id=p_salon order by wq.created_at desc limit 500)x),'[]'));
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
  if w.stage not in('waitlist_offer','enrolled') then raise exception 'CLEANING_RESPONSE_CONTEXT_REQUIRED';end if;
 else raise exception 'CLEANING_INVALID_ACTION';end if;
 insert into public.cleaning_waitlist_events(salon_id,conversation_id,message_id,outcome,quote_id) values(p_salon,h.conversation_id,m.id,answer,q.id);
 update public.cleaning_waitlist_entries set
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

-- Defense in depth: old sessions cannot offer appointments, reserve or queue stale AI text.
alter function public.cleaning_connection_action(uuid,text,jsonb) rename to cleaning_connection_before_waitlist;
revoke all on function public.cleaning_connection_before_waitlist(uuid,text,jsonb) from public,anon,authenticated,service_role;
create function public.cleaning_connection_action(p_salon uuid,p_action text,p_payload jsonb default '{}') returns jsonb language plpgsql security definer set search_path='' as $$
declare mode text;result jsonb;
begin
 select operating_mode into mode from public.cleaning_production_bindings where salon_id=p_salon;
 if mode='waitlist' and p_action in('jobs','assign','staff_queue') then raise exception 'CLEANING_WAITLIST_ONLY';end if;
 result:=public.cleaning_connection_before_waitlist(p_salon,p_action,p_payload);
 if mode='waitlist' and p_action='claim' and result->>'claimed'='true' then
  insert into public.cleaning_waitlist_entries(conversation_id,salon_id,intake_id,generation,mode_revision,initial_operation)
  select (result->>'conversation_id')::uuid,p_salon,(result->>'intake_id')::uuid,(result->>'generation')::bigint,mode_revision,gen_random_uuid() from public.cleaning_production_bindings where salon_id=p_salon;
 end if;
 if p_action='status' then result:=result||jsonb_build_object('operating_mode',mode);end if;
 if mode='waitlist' and p_action='booking' then result:=result||'{"write_authorized":false}';end if;
 return result;
end $$;
revoke all on function public.cleaning_connection_action(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.cleaning_connection_action(uuid,text,jsonb) to service_role;
alter function public.inbox_control_action(uuid,uuid,text,jsonb) rename to inbox_control_before_waitlist;
revoke all on function public.inbox_control_before_waitlist(uuid,uuid,text,jsonb) from public,anon,authenticated,service_role;
create function public.inbox_control_action(p_salon uuid,p_conversation uuid,p_action text,p_payload jsonb default '{}') returns jsonb language plpgsql security definer set search_path='' as $$
declare mode text;result jsonb;
begin
 -- Serialize lease claims with mode changes; a mode switch must see an accepted
 -- in-flight lease rather than slipping between its check and the claim.
 select operating_mode into mode from public.cleaning_production_bindings where salon_id=p_salon for update;
 if mode='waitlist' then
  if p_action='claim' and p_payload->>'kind'='mutation' then raise exception 'INBOX_WAITLIST_ONLY';end if;
  if p_action='claim' and p_payload->>'kind'='send' and exists(select 1 from public.inbox_outbox where conversation_id=p_conversation and operation=(p_payload->>'operation')::uuid and actor<>'owner') and not exists(
   select 1 from public.cleaning_production_bindings b join public.cleaning_waitlist_entries w on w.salon_id=b.salon_id join public.cleaning_intake_handoffs r on r.intake_id=w.intake_id
   where b.salon_id=p_salon and b.automation_enabled and b.consent_reviewed and b.consent_version like 'clearsunday-waitlist-%' and w.conversation_id=p_conversation and w.mode_revision=b.mode_revision and r.eligible
    and r.lead->'qualified'='true'::jsonb and r.lead->'nativeConsentEvidence'->'rawChoice'='true'::jsonb and r.lead->'nativeConsentEvidence'->'matchesReviewedConfiguration'='true'::jsonb
    and r.lead->'nativeConsentEvidence'->>'disclosureVersion'=b.consent_version and r.lead->'nativeConsentEvidence'->>'configurationFingerprint'=b.consent_fingerprint
  ) then return '{"claimed":false}';end if;
 end if;
 result:=public.inbox_control_before_waitlist(p_salon,p_conversation,p_action,p_payload);
 if p_action='get' then result:=result||jsonb_build_object('operating_mode',mode);end if;
 if p_action='inbound' then
  update public.cleaning_waitlist_entries w set status='suppressed',updated_at=clock_timestamp() from public.inbox_handling h where w.conversation_id=h.conversation_id and w.salon_id=p_salon and (h.suppressed or not h.consent_verified) and w.status<>'suppressed';
 end if;
 return result;
end $$;
revoke all on function public.inbox_control_action(uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.inbox_control_action(uuid,uuid,text,jsonb) to service_role;
alter function public.cleaning_pricing_action(uuid,text,jsonb,uuid) rename to cleaning_pricing_before_waitlist;
revoke all on function public.cleaning_pricing_before_waitlist(uuid,text,jsonb,uuid) from public,anon,authenticated,service_role;
create function public.cleaning_pricing_action(p_salon uuid,p_action text,p_payload jsonb default '{}',p_actor uuid default null) returns jsonb language plpgsql security definer set search_path='' as $$
declare binding public.cleaning_production_bindings;v public.cleaning_policy_versions;s public.cleaning_quote_scopes;q public.cleaning_quotes;c uuid;result jsonb;
begin
 select * into binding from public.cleaning_production_bindings where salon_id=p_salon for update;
 if binding.operating_mode='waitlist' then
  if p_action in('slots','approve','reserve') then raise exception 'CLEANING_WAITLIST_ONLY';end if;
  if p_action in('active','issue') then
   select * into v from public.cleaning_policy_versions where salon_id=p_salon and id=binding.waitlist_pricing_version and reviewed_at is not null and policy->'synthetic'='false'::jsonb;
   if p_action='active' then return case when found then to_jsonb(v) else null end;end if;
   if v.id is null or v.id is distinct from (p_payload->>'version_id')::uuid then raise exception 'CLEANING_STALE_POLICY';end if;
   perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cleaning:'||p_salon::text,0));
   c:=(p_payload->>'conversation_id')::uuid;
   select * into s from public.cleaning_quote_scopes where conversation_id=c and salon_id=p_salon for update;
   if not found or s.revision is distinct from (p_payload->>'scope_revision')::integer or s.input is distinct from p_payload->'terms'->'inputs' then raise exception 'CLEANING_STALE_SCOPE';end if;
   if not exists(select 1 from public.cleaning_waitlist_entries where conversation_id=c and salon_id=p_salon and mode_revision=binding.mode_revision) then raise exception 'CLEANING_WAITLIST_CONTEXT_REQUIRED';end if;
   insert into public.cleaning_quotes(salon_id,conversation_id,version_id,request_id,input_hash,scope_revision,terms,expires_at)
    values(p_salon,c,v.id,(p_payload->>'request_id')::uuid,p_payload->>'input_hash',s.revision,p_payload->'terms',clock_timestamp()+make_interval(mins=>(v.policy->>'quoteValidityMinutes')::integer)) on conflict(salon_id,request_id) do nothing returning * into q;
   if not found then select * into q from public.cleaning_quotes where salon_id=p_salon and request_id=(p_payload->>'request_id')::uuid;if q.conversation_id<>c or q.input_hash<>p_payload->>'input_hash' then raise exception 'CLEANING_IDEMPOTENCY_CONFLICT';end if;end if;
   update public.cleaning_waitlist_entries set quote_id=q.id,quote_interest='pending',stage='quote_interest',status='not_offered',quote_response_message=null,response_message_id=null where conversation_id=c and quote_id is distinct from q.id;
   return to_jsonb(q);
  end if;
 end if;
 return public.cleaning_pricing_before_waitlist(p_salon,p_action,p_payload,p_actor);
end $$;
revoke all on function public.cleaning_pricing_action(uuid,text,jsonb,uuid) from public,anon,authenticated;
grant execute on function public.cleaning_pricing_action(uuid,text,jsonb,uuid) to service_role;

-- Restricted waitlist runs do not need a fictional chat/calendar/staff recipient.
do $$declare c record;begin
 for c in select conname from pg_constraint where conrelid='public.cleaning_usage_policy'::regclass and contype='c' and pg_get_constraintdef(oid) like '%restricted_test%' loop execute format('alter table public.cleaning_usage_policy drop constraint %I',c.conname);end loop;
end $$;
alter table public.cleaning_usage_policy add constraint cleaning_usage_mode_check check(mode in('daily','restricted_test'));
alter table public.cleaning_usage_policy add constraint cleaning_usage_restricted_check check(mode<>'restricted_test' or
 (expires_at-starts_at<=interval '20 minutes' and owner_recipient ~ '^\+[1-9][0-9]{7,14}$' and owner_recipient is not null and max_chats<=1 and max_completions<=10 and max_customer_sms<=10 and max_staff_sms<=1 and max_total_sms<=11 and allowance_cents<=100 and
 ((max_staff_sms=0 and calendar_id is null) or (staff_recipient is not null and staff_recipient ~ '^\+[1-9][0-9]{7,14}$' and calendar_id is not null and length(calendar_id)>5))));
alter function public.cleaning_usage_action(uuid,uuid,text,jsonb,uuid) rename to cleaning_usage_before_waitlist;
revoke all on function public.cleaning_usage_before_waitlist(uuid,uuid,text,jsonb,uuid) from public,anon,authenticated,service_role;
create function public.cleaning_usage_action(p_salon uuid,p_conversation uuid,p_action text,p_payload jsonb default '{}',p_actor uuid default null) returns jsonb language plpgsql security definer set search_path='' as $$
begin
 if p_action='reserve' and exists(select 1 from public.cleaning_production_bindings where salon_id=p_salon and operating_mode='waitlist') then
  if p_payload->>'kind' not in('chat','completion','customer_sms') then raise exception 'CLEANING_WAITLIST_ONLY';end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cleaning_usage:'||p_salon::text,0));
  update public.cleaning_usage_policy cfg set conversation_id=p_conversation where cfg.salon_id=p_salon and cfg.mode='restricted_test' and cfg.conversation_id is null and cfg.enabled and cfg.approved_at is not null and cfg.starts_at<=clock_timestamp() and cfg.expires_at>clock_timestamp() and cfg.max_staff_sms=0 and exists(select 1 from public.conversations c join public.cleaning_waitlist_entries w on w.conversation_id=c.id where c.id=p_conversation and c.salon_id=p_salon and c.customer_number=cfg.owner_recipient);
 end if;
 return public.cleaning_usage_before_waitlist(p_salon,p_conversation,p_action,p_payload,p_actor);
end $$;
revoke all on function public.cleaning_usage_action(uuid,uuid,text,jsonb,uuid) from public,anon,authenticated;
grant execute on function public.cleaning_usage_action(uuid,uuid,text,jsonb,uuid) to service_role;
alter function public.cleaning_staff_action(uuid,text,jsonb,uuid) rename to cleaning_staff_before_waitlist;
revoke all on function public.cleaning_staff_before_waitlist(uuid,text,jsonb,uuid) from public,anon,authenticated,service_role;
create function public.cleaning_staff_action(p_salon uuid,p_action text,p_payload jsonb default '{}',p_actor uuid default null) returns jsonb language plpgsql security definer set search_path='' as $$
begin
 -- Same binding lock as mode changes: an already-started send cannot be recalled.
 perform 1 from public.cleaning_production_bindings where salon_id=p_salon for update;
 if p_action in('enqueue','claim') and exists(select 1 from public.cleaning_production_bindings where salon_id=p_salon and operating_mode='waitlist') then raise exception 'CLEANING_WAITLIST_ONLY';end if;
 return public.cleaning_staff_before_waitlist(p_salon,p_action,p_payload,p_actor);
end $$;
revoke all on function public.cleaning_staff_action(uuid,text,jsonb,uuid) from public,anon,authenticated;
grant execute on function public.cleaning_staff_action(uuid,text,jsonb,uuid) to service_role;
alter function public.cleaning_booking_change_action(uuid,text,jsonb,uuid) rename to cleaning_booking_change_before_waitlist;
revoke all on function public.cleaning_booking_change_before_waitlist(uuid,text,jsonb,uuid) from public,anon,authenticated,service_role;
create function public.cleaning_booking_change_action(p_salon uuid,p_action text,p_payload jsonb default '{}',p_actor uuid default null) returns jsonb language plpgsql security definer set search_path='' as $$
begin
 perform 1 from public.cleaning_production_bindings where salon_id=p_salon for update;
 if p_action in('claim','authorize_write') and exists(select 1 from public.cleaning_production_bindings where salon_id=p_salon and operating_mode='waitlist') then raise exception 'CLEANING_WAITLIST_ONLY';end if;
 return public.cleaning_booking_change_before_waitlist(p_salon,p_action,p_payload,p_actor);
end $$;
revoke all on function public.cleaning_booking_change_action(uuid,text,jsonb,uuid) from public,anon,authenticated;
grant execute on function public.cleaning_booking_change_action(uuid,text,jsonb,uuid) to service_role;
commit;
