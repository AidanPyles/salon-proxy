begin;
set local lock_timeout='5s';
create table public.cleaning_production_bindings(
 salon_id uuid primary key references public.salons(id),source_id uuid not null unique,funnel_id text not null,
 intake_enabled boolean not null default false,automation_enabled boolean not null default false,
 consent_version text,consent_fingerprint text,consent_reviewed boolean not null default false,
 staff_id text,travel_minutes integer check(travel_minutes between 0 and 240),
 travel_reviewed boolean not null default false,
 check(not consent_reviewed or (nullif(consent_version,'') is not null and consent_fingerprint ~ '^[a-f0-9]{64}$'))
);
create table public.cleaning_intake_handoffs(
 intake_id uuid primary key,salon_id uuid not null references public.cleaning_production_bindings(salon_id),
 conversation_id uuid not null references public.inbox_handling(conversation_id),
 lead jsonb not null check(jsonb_typeof(lead)='object' and octet_length(lead::text)<=32768),
 status text not null check(status in('pending','review','claimed','completed','uncertain')),
 eligible boolean not null,initial_generation bigint not null,
 created_at timestamptz not null default clock_timestamp()
);
alter table public.cleaning_production_bindings enable row level security;
alter table public.cleaning_intake_handoffs enable row level security;
revoke all on public.cleaning_production_bindings,public.cleaning_intake_handoffs from public,anon,authenticated,service_role;
create index cleaning_handoffs_pending on public.cleaning_intake_handoffs(salon_id,created_at) where status='pending';
create function public.cleaning_connection_action(p_salon uuid,p_action text,p_payload jsonb default '{}') returns jsonb
language plpgsql security definer set search_path='' as $$
declare b public.cleaning_production_bindings%rowtype;cb public.inbox_chat_bindings%rowtype;h public.inbox_handling%rowtype;
 r public.cleaning_intake_handoffs%rowtype;c public.conversations%rowtype;j public.cleaning_booking_terms%rowtype;
 lead jsonb;ev jsonb;eligible boolean;is_new boolean:=false;v uuid;result jsonb;
begin
 select * into b from public.cleaning_production_bindings where salon_id=p_salon for update;
 if not found then raise exception 'CLEANING_BINDING_REQUIRED';end if;
 select * into cb from public.inbox_chat_bindings where salon_id=p_salon;
 if not found then raise exception 'CLEANING_BINDING_REQUIRED';end if;
 if p_action='status' then return jsonb_build_object('intake_enabled',b.intake_enabled,'automation_enabled',b.automation_enabled,'consent_reviewed',b.consent_reviewed,'staff_configured',b.staff_id is not null,'travel_reviewed',b.travel_reviewed,'tenantId',cb.tenant_id,'locationId',cb.location_id,'sourceId',b.source_id,'funnelId',b.funnel_id);end if;
 if p_action='ingest' then
  if not b.intake_enabled or not exists(select 1 from public.salons where id=p_salon and active is true) then raise exception 'CLEANING_INTAKE_DISABLED';end if;
  if p_payload->>'source_id' is distinct from b.source_id::text or p_payload->>'tenant_id' is distinct from cb.tenant_id::text or p_payload->>'location_id' is distinct from cb.location_id::text then raise exception 'CLEANING_SCOPE_MISMATCH';end if;
  lead:=p_payload->'lead';ev:=lead->'nativeConsentEvidence';
  if jsonb_typeof(lead) is distinct from 'object' or coalesce(lead->>'phone','') !~ '^\+[1-9][0-9]{7,14}$' or ev->>'sourceFunnelId' is distinct from b.funnel_id then raise exception 'CLEANING_INVALID_LEAD';end if;
  select * into r from public.cleaning_intake_handoffs where intake_id=(p_payload->>'intake_id')::uuid;
  if found then
   if r.salon_id<>p_salon or r.lead<>lead then raise exception 'CLEANING_HANDOFF_CONFLICT';end if;
   return jsonb_build_object('intake_id',r.intake_id,'status',r.status,'duplicate',true);
  end if;
  eligible:=coalesce(b.consent_reviewed and lead->'qualified'='true'::jsonb and ev->'rawChoice'='true'::jsonb and ev->'matchesReviewedConfiguration'='true'::jsonb and ev->>'disclosureVersion'=b.consent_version and ev->>'configurationFingerprint'=b.consent_fingerprint,false);
  select * into h from public.inbox_handling where salon_id=p_salon and customer=lead->>'phone' for update;
  if not found then
   select * into c from public.conversations where salon_id=p_salon and customer_number=lead->>'phone' order by created_at desc,id limit 1;
   if not found then insert into public.conversations(salon_id,customer_number,thread_code,status) values(p_salon,lead->>'phone','CS'||replace(gen_random_uuid()::text,'-',''),'open') returning * into c;is_new:=true;end if;
   insert into public.inbox_handling(conversation_id,salon_id,customer,mode,consent_verified) values(c.id,p_salon,lead->>'phone','human',eligible and is_new) returning * into h;
  end if;
  -- An explicit unchecked consent revokes this business's automated permission.
  -- Missing/ambiguous consent never creates permission and never clears STOP.
  if ev->'rawChoice'='false'::jsonb then
   update public.inbox_handling set suppressed=true,consent_verified=false,mode=case when lease is null then 'human' else 'taking_over' end,generation=generation+1 where conversation_id=h.conversation_id returning * into h;
   update public.inbox_outbox set status='canceled' where conversation_id=h.conversation_id and actor in('ai','followup') and status='queued';
  end if;
  -- Never clear suppression/revoked consent or resume an existing human conversation.
  insert into public.cleaning_intake_handoffs values((p_payload->>'intake_id')::uuid,p_salon,h.conversation_id,lead,
    case when is_new and eligible then 'pending' else 'review' end,eligible,h.generation,clock_timestamp()) returning * into r;
  if r.status='review' then perform public.cleaning_launch_action(p_salon,h.conversation_id,'record',jsonb_build_object('kind','owner_review','code','REVIEW_REQUIRED','operation',r.intake_id));end if;
  return jsonb_build_object('intake_id',r.intake_id,'status',r.status,'duplicate',false);
 end if;
 if p_action='pending' then return coalesce((select jsonb_agg(jsonb_build_object('intake_id',intake_id,'conversation_id',conversation_id)) from public.cleaning_intake_handoffs where salon_id=p_salon and status='pending'),'[]');end if;
 if p_action in('lead','jobs','booking','staff_queue','assign') then
  if p_action='staff_queue' then return coalesce((select jsonb_agg(id) from public.cleaning_job_notifications where salon_id=p_salon and status='queued'),'[]');end if;
  if p_action='jobs' then return jsonb_build_object('jobs',coalesce((select jsonb_agg(jsonb_build_object('start_at',start_at,'end_at',end_at)) from public.cleaning_booking_terms where salon_id=p_salon),'[]'),'travelBeforeMinutes',b.travel_minutes,'travelAfterMinutes',b.travel_minutes,'complete',b.travel_reviewed and b.travel_minutes is not null);end if;
  if p_action='lead' then
   select * into r from public.cleaning_intake_handoffs where salon_id=p_salon and conversation_id=(p_payload->>'conversation_id')::uuid order by created_at desc,intake_id desc limit 1;
   if not found then raise exception 'CLEANING_LEAD_REQUIRED';end if;return jsonb_build_object('lead',r.lead,'intake_id',r.intake_id);
  end if;
  select * into j from public.cleaning_booking_terms where salon_id=p_salon and (id=nullif(p_payload->>'booking_id','')::uuid or operation_id=nullif(p_payload->>'operation_id','')::uuid);
  if not found then raise exception 'CLEANING_BOOKING_REQUIRED';end if;
  if p_action='assign' then
   if b.staff_id is null or j.status<>'confirmed' or not exists(select 1 from public.cleaning_staff_recipients where salon_id=p_salon and staff_id=b.staff_id and verified_at is not null) then raise exception 'CLEANING_STAFF_REQUIRED';end if;
   insert into public.cleaning_job_assignments values(j.id,p_salon,b.staff_id) on conflict(booking_id) do nothing;return jsonb_build_object('assigned',true);
  end if;
  select * into h from public.inbox_handling where conversation_id=j.conversation_id and salon_id=p_salon;
  return to_jsonb(j)||jsonb_build_object('tenantId',cb.tenant_id,'locationId',cb.location_id,'write_authorized',b.automation_enabled and cb.enabled and h.mode='ai' and not h.suppressed and h.consent_verified and h.lease_kind='mutation' and h.lease_status='active' and j.status='reserved');
 end if;
 select * into r from public.cleaning_intake_handoffs where intake_id=(p_payload->>'intake_id')::uuid and salon_id=p_salon for update;
 if not found then raise exception 'CLEANING_INTAKE_REQUIRED';end if;
 if p_action='claim' then
  select * into h from public.inbox_handling where conversation_id=r.conversation_id and salon_id=p_salon for update;
  if r.status<>'pending' or not r.eligible or not b.automation_enabled or not b.consent_reviewed or not cb.enabled or not exists(select 1 from public.inbox_control_bindings ib join public.salons s on s.id=ib.salon_id where ib.salon_id=p_salon and ib.enabled and s.active is true) then return '{"claimed":false}';end if;
  if h.suppressed or not h.consent_verified or h.mode<>'human' or h.generation<>r.initial_generation or h.revision<>0 or h.lease is not null then
   update public.cleaning_intake_handoffs set status='review' where intake_id=r.intake_id;return '{"claimed":false}';end if;
  update public.inbox_handling set mode='ai',generation=generation+1 where conversation_id=h.conversation_id returning * into h;
  update public.cleaning_intake_handoffs set status='claimed' where intake_id=r.intake_id;
  return jsonb_build_object('claimed',true,'conversation_id',h.conversation_id,'generation',h.generation,'lead',r.lead,'intake_id',r.intake_id);
 end if;
 if p_action='finish' then
  if r.status<>'claimed' or p_payload->>'status' not in('completed','uncertain') then raise exception 'CLEANING_HANDOFF_STATE';end if;
  update public.cleaning_intake_handoffs set status=p_payload->>'status' where intake_id=r.intake_id;
  if p_payload->>'status'='uncertain' then perform public.cleaning_launch_action(p_salon,r.conversation_id,'record',jsonb_build_object('kind','owner_review','code','OUTCOME_UNCERTAIN','operation',r.intake_id));end if;
  return jsonb_build_object('status',p_payload->>'status');
 end if;
 raise exception 'CLEANING_INVALID_ACTION';
end $$;
revoke all on function public.cleaning_connection_action(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.cleaning_connection_action(uuid,text,jsonb) to service_role;
commit;
