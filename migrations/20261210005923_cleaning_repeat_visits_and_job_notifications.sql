-- Inbox only. No settings activation, contacts, routing or provider calls.
begin;
set local lock_timeout='5s';
alter table public.cleaning_booking_terms drop constraint cleaning_booking_terms_conversation_id_key;
create index cleaning_bookings_conversation_history on public.cleaning_booking_terms(salon_id,conversation_id,created_at desc);
create table public.cleaning_booking_cycles(
 conversation_id uuid primary key references public.conversations(id),salon_id uuid not null references public.salons(id),
 floor_revision integer not null check(floor_revision>0),message_id uuid not null unique references public.message_logs(id)
);
create table public.cleaning_draft_imports(
 salon_id uuid not null references public.salons(id),source_hash text not null check(source_hash ~ '^[a-f0-9]{64}$'),
 version_id uuid not null,primary key(salon_id,source_hash),foreign key(salon_id,version_id) references public.cleaning_policy_versions(salon_id,id)
);
create or replace function public.cleaning_pricing_before_capacity(p_salon uuid,p_action text,p_payload jsonb default '{}',p_actor uuid default null) returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare v public.cleaning_policy_versions;q public.cleaning_quotes;b public.cleaning_booking_terms;s public.cleaning_quote_scopes;a uuid;c uuid;answer jsonb;start_time timestamptz;end_time timestamptz;slot public.cleaning_quote_slots;approval public.cleaning_quote_approvals;item jsonb;
begin
 if p_salon is null then raise exception 'CLEANING_SCOPE_REQUIRED';end if;
 if p_action in('list','version','save','preview','review','activate') and (p_actor is null or not exists(select 1 from public.admin_users where user_id=p_actor) or not exists(select 1 from public.salon_users where user_id=p_actor and salon_id=p_salon)) then raise exception 'CLEANING_ADMIN_REQUIRED';end if;
 perform pg_advisory_xact_lock(hashtextextended('cleaning:'||p_salon::text,0));
 insert into public.cleaning_pricing_state(salon_id) values(p_salon) on conflict do nothing;
 select active_version into a from public.cleaning_pricing_state where salon_id=p_salon for update;
 if p_action='list' then return jsonb_build_object('active_version',a,'versions',coalesce((select jsonb_agg(to_jsonb(t) order by t.created_at desc) from public.cleaning_policy_versions t where salon_id=p_salon),'[]'::jsonb));end if;
 if p_action='active' then select * into v from public.cleaning_policy_versions where id=a and salon_id=p_salon;return case when found then to_jsonb(v) else null end;end if;
 if p_action='save' then
  insert into public.cleaning_policy_versions(salon_id,policy,created_by) values(p_salon,p_payload->'policy',p_actor) returning * into v;
  insert into public.cleaning_policy_audit(salon_id,actor,action,version_id) values(p_salon,p_actor,p_action,v.id);return to_jsonb(v);
 end if;
 if p_action in('version','preview','review','activate') then
  select * into v from public.cleaning_policy_versions where salon_id=p_salon and id=(p_payload->>'version_id')::uuid for update;if not found then raise exception 'CLEANING_NOT_FOUND';end if;
  if p_action='version' then return to_jsonb(v);end if;
  if p_action='preview' then
   if v.reviewed_at is not null then raise exception 'CLEANING_ALREADY_REVIEWED';end if;
   update public.cleaning_policy_versions set preview=jsonb_build_object('input',p_payload->'input','result',p_payload->'result','synthetic_customer',true) where id=v.id returning * into v;
  elsif p_action='review' then
   if v.preview->'result'->>'status' is distinct from 'quoted' then raise exception 'CLEANING_PREVIEW_REQUIRED';end if;
   update public.cleaning_policy_versions set reviewed_by=p_actor,reviewed_at=now() where id=v.id returning * into v;
  else
   if v.reviewed_at is null then raise exception 'CLEANING_REVIEW_REQUIRED';end if;
   if a is distinct from nullif(p_payload->>'expected_active','')::uuid then raise exception 'CLEANING_ACTIVATION_CONFLICT';end if;
   update public.cleaning_pricing_state set active_version=v.id,activated_by=p_actor,activated_at=now() where salon_id=p_salon;
  end if;
  insert into public.cleaning_policy_audit(salon_id,actor,action,version_id) values(p_salon,p_actor,p_action,v.id);return to_jsonb(v);
 end if;
 c=(p_payload->>'conversation_id')::uuid;
 if not exists(select 1 from public.conversations where id=c and salon_id=p_salon) then raise exception 'CLEANING_NOT_FOUND';end if;
 select * into s from public.cleaning_quote_scopes where conversation_id=c and salon_id=p_salon for update;
 if p_action='scope_get' then if s.conversation_id is null then raise exception 'CLEANING_SCOPE_REQUIRED';end if;return to_jsonb(s);end if;
 if p_action='scope' then
  if s.conversation_id is not null and s.revision<>(p_payload->>'expected_revision')::integer then raise exception 'CLEANING_STALE_SCOPE';end if;
  if exists(select 1 from public.cleaning_booking_terms prior_booking join public.cleaning_quotes z on z.id=prior_booking.quote_id where prior_booking.conversation_id=c and prior_booking.salon_id=p_salon and z.scope_revision>=coalesce((select floor_revision from public.cleaning_booking_cycles where conversation_id=c and salon_id=p_salon),1)) then raise exception 'CLEANING_BOOKING_SCOPE_LOCKED';end if;
  if s.conversation_id is null then insert into public.cleaning_quote_scopes(salon_id,conversation_id,input) values(p_salon,c,p_payload->'input') returning * into s;
  elsif s.input is distinct from p_payload->'input' then update public.cleaning_quote_scopes set input=p_payload->'input',revision=revision+1 where conversation_id=c returning * into s;
   update public.cleaning_quotes set status='superseded' where salon_id=p_salon and conversation_id=c and status in('issued','accepted');
  end if;return to_jsonb(s);
 end if;
 if p_action='quote_lookup' then select * into q from public.cleaning_quotes where salon_id=p_salon and request_id=(p_payload->>'request_id')::uuid;
  if not found then return null;end if;
  if q.conversation_id<>c or q.input_hash<>p_payload->>'input_hash' then raise exception 'CLEANING_IDEMPOTENCY_CONFLICT';end if;return to_jsonb(q);
 end if;
 if p_action='issue' then
  if a is distinct from (p_payload->>'version_id')::uuid then raise exception 'CLEANING_STALE_POLICY';end if;
  if s.revision is distinct from (p_payload->>'scope_revision')::integer or s.input is distinct from p_payload->'terms'->'inputs' then raise exception 'CLEANING_STALE_SCOPE';end if;
  select * into v from public.cleaning_policy_versions where id=a and salon_id=p_salon;
  insert into public.cleaning_quotes(salon_id,conversation_id,version_id,request_id,input_hash,scope_revision,terms,expires_at)
   values(p_salon,c,a,(p_payload->>'request_id')::uuid,p_payload->>'input_hash',s.revision,p_payload->'terms',now()+make_interval(mins=>(v.policy->>'quoteValidityMinutes')::integer)) on conflict(salon_id,request_id) do nothing returning * into q;
  if not found then select * into q from public.cleaning_quotes where salon_id=p_salon and request_id=(p_payload->>'request_id')::uuid;if q.conversation_id<>c or q.input_hash<>p_payload->>'input_hash' then raise exception 'CLEANING_IDEMPOTENCY_CONFLICT';end if;end if;return to_jsonb(q);
 end if;
 select * into q from public.cleaning_quotes where id=(p_payload->>'quote_id')::uuid and salon_id=p_salon and conversation_id=c for update;if not found then raise exception 'CLEANING_NOT_FOUND';end if;
 if p_action='quote' then return to_jsonb(q);end if;
 if p_action='booking_lookup' then select * into b from public.cleaning_booking_terms where salon_id=p_salon and quote_id=q.id and operation_id=(p_payload->>'operation_id')::uuid;return case when found then to_jsonb(b) else null end;end if;
 if p_action='accept' then
  if q.expires_at<=now() or q.status not in('issued','accepted') or q.scope_revision<>s.revision then raise exception 'CLEANING_STALE_QUOTE';end if;
  if not exists(select 1 from public.message_logs where id=(p_payload->>'message_id')::uuid and salon_id=p_salon and conversation_id=c and direction='inbound') then raise exception 'CLEANING_CUSTOMER_EVIDENCE_REQUIRED';end if;
  update public.cleaning_quotes set status='accepted',acceptance_message=(p_payload->>'message_id')::uuid,accepted_at=coalesce(accepted_at,now()) where id=q.id returning * into q;return to_jsonb(q);
 end if;
 if p_action='slots' then
  if q.status<>'accepted' or q.expires_at<=now() or q.scope_revision<>s.revision then raise exception 'CLEANING_STALE_QUOTE';end if;
  for item in select * from jsonb_array_elements(p_payload->'slots') loop
   if ((item->>'end_at')::timestamptz-(item->>'start_at')::timestamptz)<>make_interval(mins=>(q.terms->>'required_duration_minutes')::integer) then raise exception 'CLEANING_DURATION_MISMATCH';end if;
   insert into public.cleaning_quote_slots(quote_id,start_at,end_at) values(q.id,(item->>'start_at')::timestamptz,(item->>'end_at')::timestamptz);
  end loop;return jsonb_build_object('slots',coalesce((select jsonb_agg(to_jsonb(t)) from public.cleaning_quote_slots t where quote_id=q.id),'[]'::jsonb));
 end if;
 if p_action in('slot','approve','reserve') then
  select * into slot from public.cleaning_quote_slots where id=(p_payload->>'slot_id')::uuid and quote_id=q.id;if not found then raise exception 'CLEANING_SLOT_REQUIRED';end if;
  if p_action='slot' then return to_jsonb(slot);end if;
 end if;
 if p_action='approve' then
  if q.status<>'accepted' or q.expires_at<=now() or q.scope_revision<>s.revision then raise exception 'CLEANING_STALE_QUOTE';end if;
  if (p_payload->>'message_id')::uuid is distinct from (select id from public.message_logs where salon_id=p_salon and conversation_id=c and direction='inbound' order by created_at desc,id desc limit 1) then raise exception 'CLEANING_CUSTOMER_EVIDENCE_REQUIRED';end if;
  insert into public.cleaning_quote_approvals(quote_id,slot_id,message_id) values(q.id,slot.id,(p_payload->>'message_id')::uuid) on conflict(quote_id,slot_id,message_id) do update set message_id=excluded.message_id returning * into approval;return to_jsonb(approval);
 end if;
 if p_action='reserve' then
  select * into b from public.cleaning_booking_terms where salon_id=p_salon and operation_id=(p_payload->>'operation_id')::uuid;
  if found then if b.quote_id<>q.id then raise exception 'CLEANING_IDEMPOTENCY_CONFLICT';end if;return to_jsonb(b)||jsonb_build_object('claimed',false);end if;
  if exists(select 1 from public.cleaning_booking_terms prior_booking join public.cleaning_quotes z on z.id=prior_booking.quote_id where prior_booking.salon_id=p_salon and prior_booking.conversation_id=c and z.scope_revision>=coalesce((select floor_revision from public.cleaning_booking_cycles where conversation_id=c and salon_id=p_salon),1)) then raise exception 'CLEANING_BOOKING_SCOPE_LOCKED';end if;
  if q.status<>'accepted' or q.expires_at<=now() or q.scope_revision<>s.revision then raise exception 'CLEANING_STALE_QUOTE';end if;
  select * into approval from public.cleaning_quote_approvals where id=(p_payload->>'approval_id')::uuid and quote_id=q.id and slot_id=slot.id;
  if not found or approval.message_id is distinct from (select id from public.message_logs where salon_id=p_salon and conversation_id=c and direction='inbound' order by created_at desc,id desc limit 1) then raise exception 'CLEANING_CUSTOMER_EVIDENCE_REQUIRED';end if;
  if not exists(select 1 from public.inbox_handling where conversation_id=c and salon_id=p_salon and mode='ai' and not suppressed and consent_verified and generation=(p_payload->>'generation')::bigint) then raise exception 'CLEANING_HANDLING_BLOCKED';end if;
  start_time=slot.start_at;end_time=slot.end_at;
  if start_time<now()+make_interval(mins=>(q.terms->>'minimum_notice_minutes')::integer) then raise exception 'CLEANING_NOTICE_REQUIRED';end if;
  if exists(select 1 from public.cleaning_booking_terms t where t.salon_id=p_salon and t.blocked_start<end_time+make_interval(mins=>(q.terms->>'buffer_after_minutes')::integer) and t.blocked_end>start_time-make_interval(mins=>(q.terms->>'buffer_before_minutes')::integer)) then raise exception 'CLEANING_CONFLICT';end if;
  insert into public.cleaning_booking_terms(salon_id,conversation_id,quote_id,operation_id,terms,start_at,end_at,blocked_start,blocked_end) values(p_salon,c,q.id,(p_payload->>'operation_id')::uuid,q.terms,start_time,end_time,start_time-make_interval(mins=>(q.terms->>'buffer_before_minutes')::integer),end_time+make_interval(mins=>(q.terms->>'buffer_after_minutes')::integer)) returning * into b;return to_jsonb(b)||jsonb_build_object('claimed',true);
 end if;
 if p_action='finish' then
  select * into b from public.cleaning_booking_terms where quote_id=q.id and salon_id=p_salon and operation_id=(p_payload->>'operation_id')::uuid for update;if not found then raise exception 'CLEANING_NOT_FOUND';end if;
  if b.status='confirmed' then return to_jsonb(b);end if;
  update public.cleaning_booking_terms set status=case when p_payload->>'status'='confirmed' and length(p_payload->>'provider_reference')>0 then 'confirmed' else 'uncertain' end,provider_reference=p_payload->>'provider_reference' where id=b.id returning * into b;
  if b.status='confirmed' then update public.cleaning_quotes set status='booked' where id=q.id;end if;return to_jsonb(b);
 end if;
 raise exception 'CLEANING_INVALID_ACTION';
end$$;

alter function public.cleaning_pricing_action(uuid,text,jsonb,uuid) rename to cleaning_pricing_before_import;
revoke all on function public.cleaning_pricing_before_import(uuid,text,jsonb,uuid) from public,anon,authenticated,service_role;
create function public.cleaning_pricing_action(p_salon uuid,p_action text,p_payload jsonb default '{}',p_actor uuid default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v public.cleaning_policy_versions;answer jsonb;
begin
 if p_action<>'import_draft' then return public.cleaning_pricing_before_import(p_salon,p_action,p_payload,p_actor);end if;
 if p_actor is null or not exists(select 1 from public.admin_users where user_id=p_actor) or not exists(select 1 from public.salon_users where user_id=p_actor and salon_id=p_salon) then raise exception 'CLEANING_ADMIN_REQUIRED';end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cleaning:'||p_salon::text,0));
 select v1.* into v from public.cleaning_draft_imports i join public.cleaning_policy_versions v1 on v1.id=i.version_id and v1.salon_id=i.salon_id where i.salon_id=p_salon and i.source_hash=p_payload->>'source_hash';
 if found then if v.policy is distinct from p_payload->'policy' then raise exception 'CLEANING_IMPORT_CONFLICT';end if;return to_jsonb(v);end if;
 answer=public.cleaning_pricing_before_import(p_salon,'save',jsonb_build_object('policy',p_payload->'policy'),p_actor);
 insert into public.cleaning_draft_imports values(p_salon,p_payload->>'source_hash',(answer->>'id')::uuid);
 return answer;
end$$;
revoke all on function public.cleaning_pricing_action(uuid,text,jsonb,uuid) from public,anon,authenticated;
grant execute on function public.cleaning_pricing_action(uuid,text,jsonb,uuid) to service_role;
alter function public.cleaning_launch_action(uuid,uuid,text,jsonb,uuid) rename to cleaning_launch_before_cycles;
revoke all on function public.cleaning_launch_before_cycles(uuid,uuid,text,jsonb,uuid) from public,anon,authenticated,service_role;
create function public.cleaning_launch_action(p_salon uuid,p_conversation uuid,p_action text,p_payload jsonb default '{}',p_actor uuid default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare context jsonb;s public.cleaning_quote_scopes;cy public.cleaning_booking_cycles;answer jsonb;
begin
 if p_action<>'begin_visit' then return public.cleaning_launch_before_cycles(p_salon,p_conversation,p_action,p_payload,p_actor);end if;
 if p_actor is not null then raise exception 'CLEANING_SESSION_REQUIRED';end if;
 context=public.cleaning_launch_before_cycles(p_salon,p_conversation,'context',p_payload,null);
 if lower(btrim(context->'message'->>'body')) !~ '^(please |i would like to |i''d like to |can i |could i )?(book|schedule|quote)( me)? (another|a new|my next) cleaning[.!?]?$' or context->'message'->>'id' is null then return jsonb_build_object('started',false);end if;
 select * into cy from public.cleaning_booking_cycles where conversation_id=p_conversation and salon_id=p_salon;
 if cy.message_id=(context->'message'->>'id')::uuid then return jsonb_build_object('started',true,'revision',cy.floor_revision);end if;
 if exists(select 1 from public.cleaning_booking_terms where salon_id=p_salon and conversation_id=p_conversation and status<>'confirmed') then raise exception 'CLEANING_PRIOR_BOOKING_UNCERTAIN';end if;
 select * into s from public.cleaning_quote_scopes where salon_id=p_salon and conversation_id=p_conversation for update;
 if not exists(select 1 from public.cleaning_booking_terms b join public.cleaning_quotes q on q.id=b.quote_id where b.salon_id=p_salon and b.conversation_id=p_conversation and q.scope_revision>=coalesce(cy.floor_revision,1)) then return jsonb_build_object('started',false);end if;
 update public.cleaning_quote_scopes set revision=revision+1,input=(input-'reviewFlags')||case when input ? 'condition' then jsonb_build_object('condition',null) else '{}'::jsonb end where conversation_id=p_conversation returning * into s;
 update public.cleaning_quotes set status='superseded' where salon_id=p_salon and conversation_id=p_conversation and status in('issued','accepted');
 insert into public.cleaning_booking_cycles values(p_conversation,p_salon,s.revision,(context->'message'->>'id')::uuid) on conflict(conversation_id) do update set floor_revision=excluded.floor_revision,message_id=excluded.message_id;
 return jsonb_build_object('started',true,'revision',s.revision);
end$$;
revoke all on function public.cleaning_launch_action(uuid,uuid,text,jsonb,uuid) from public,anon,authenticated;
grant execute on function public.cleaning_launch_action(uuid,uuid,text,jsonb,uuid) to service_role;

-- Staff recipients are separate from customer consent and customer outbox routing.
create table public.cleaning_staff_recipients(
 salon_id uuid not null references public.salons(id),staff_id text not null,phone text not null check(phone ~ '^\+[1-9][0-9]{7,14}$'),
 verified_at timestamptz not null,verified_by uuid not null references auth.users(id),evidence text not null check(length(evidence) between 5 and 200),
 enabled boolean not null default false,primary key(salon_id,staff_id)
);
create table public.cleaning_job_assignments(
 booking_id uuid primary key references public.cleaning_booking_terms(id),salon_id uuid not null references public.salons(id),staff_id text not null,
 foreign key(salon_id,staff_id) references public.cleaning_staff_recipients(salon_id,staff_id)
);
create table public.cleaning_job_notifications(
 id uuid primary key default gen_random_uuid(),salon_id uuid not null references public.salons(id),booking_id uuid not null references public.cleaning_booking_terms(id),
 kind text not null check(kind in('confirmed','cancelled','rescheduled','changed')),revision text not null check(revision ~ '^[a-f0-9]{64}$'),
 staff_id text not null,recipient text not null,body text not null check(length(body) between 1 and 1600),
 evidence jsonb not null,status text not null default 'queued' check(status in('queued','sending','accepted','sent','delivered','failed','undelivered','uncertain','suppressed')),
 provider_sid text unique,created_at timestamptz not null default clock_timestamp(),attempted_at timestamptz,updated_at timestamptz not null default clock_timestamp(),
 unique(booking_id,staff_id,kind,revision),foreign key(salon_id,staff_id) references public.cleaning_staff_recipients(salon_id,staff_id)
);
create index cleaning_job_notifications_queue on public.cleaning_job_notifications(salon_id,status,created_at);
create function public.cleaning_staff_action(p_salon uuid,p_action text,p_payload jsonb default '{}',p_actor uuid default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare b public.cleaning_booking_terms;n public.cleaning_job_notifications;r public.cleaning_staff_recipients;st text;answer jsonb;
begin
 if p_salon is null then raise exception 'CLEANING_SCOPE_REQUIRED';end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cleaning-staff:'||p_salon::text,0));
 if p_action in('recipient','assign','list') then
  if p_actor is null or not exists(select 1 from public.admin_users where user_id=p_actor) or not exists(select 1 from public.salon_users where user_id=p_actor and salon_id=p_salon) then raise exception 'CLEANING_ADMIN_REQUIRED';end if;
 elsif p_actor is not null then raise exception 'CLEANING_SCOPE_REQUIRED';end if;
 if p_action='recipient' then
  if p_payload->>'verified' is distinct from 'true' or (p_payload->>'verified_at')::timestamptz>clock_timestamp() then raise exception 'CLEANING_RECIPIENT_VERIFICATION_REQUIRED';end if;
  insert into public.cleaning_staff_recipients values(p_salon,p_payload->>'staff_id',p_payload->>'phone',(p_payload->>'verified_at')::timestamptz,p_actor,p_payload->>'evidence',false)
  on conflict(salon_id,staff_id) do update set phone=excluded.phone,verified_at=excluded.verified_at,verified_by=excluded.verified_by,evidence=excluded.evidence,enabled=false;
  return jsonb_build_object('configured',true,'enabled',false);
 end if;
 if p_action='list' then return coalesce((select jsonb_agg(jsonb_build_object('id',id,'booking_id',booking_id,'kind',kind,'status',status,'staff_id',staff_id,'attempted_at',attempted_at,'updated_at',updated_at)) from public.cleaning_job_notifications j where j.salon_id=p_salon and (p_payload->>'conversation_id' is null or exists(select 1 from public.cleaning_booking_terms bt where bt.id=j.booking_id and bt.conversation_id=(p_payload->>'conversation_id')::uuid))),'[]');end if;
 if p_action='pending' then return coalesce((select jsonb_agg(jsonb_build_object('booking_id',bt.id)) from public.cleaning_booking_terms bt where bt.salon_id=p_salon and bt.status='confirmed' and not exists(select 1 from public.cleaning_job_notifications j where j.booking_id=bt.id and j.kind='confirmed')),'[]');end if;
 if p_action='job' then select * into b from public.cleaning_booking_terms where id=(p_payload->>'booking_id')::uuid and salon_id=p_salon; if not found then raise exception 'CLEANING_NOT_FOUND';end if;return to_jsonb(b);end if;
 if p_action in('assign','enqueue') then
  select * into b from public.cleaning_booking_terms where id=(p_payload->>'booking_id')::uuid and salon_id=p_salon;
  if not found then raise exception 'CLEANING_NOT_FOUND';end if;
  if p_action='assign' then insert into public.cleaning_job_assignments values(b.id,p_salon,p_payload->>'staff_id') on conflict(booking_id) do update set staff_id=excluded.staff_id;return jsonb_build_object('assigned',true);end if;
  select r1.* into r from public.cleaning_job_assignments a join public.cleaning_staff_recipients r1 on r1.salon_id=a.salon_id and r1.staff_id=a.staff_id where a.booking_id=b.id and a.salon_id=p_salon;
  if not found then raise exception 'CLEANING_ASSIGNED_RECIPIENT_REQUIRED';end if;
  if b.status<>'confirmed' or b.provider_reference is null or p_payload->'evidence'->>'event_id' is distinct from b.provider_reference or p_payload->'evidence'->>'verified' is distinct from 'true' then raise exception 'CLEANING_CALENDAR_EVIDENCE_REQUIRED';end if;
  if exists(select 1 from public.cleaning_job_notifications prior where prior.booking_id=b.id and (prior.evidence->>'updated_at')::timestamptz>(p_payload->'evidence'->>'updated_at')::timestamptz) then raise exception 'CLEANING_STALE_JOB_EVIDENCE';end if;
  if p_payload->>'kind'='confirmed' then select * into n from public.cleaning_job_notifications prior where prior.booking_id=b.id and prior.staff_id=r.staff_id and prior.kind='confirmed' limit 1;if found then return jsonb_build_object('id',n.id,'status',n.status);end if;end if;
  if p_payload->>'kind' in('changed','rescheduled') and (select prior.evidence->>'content_hash' from public.cleaning_job_notifications prior where prior.booking_id=b.id and prior.staff_id=r.staff_id order by (prior.evidence->>'updated_at')::timestamptz desc,prior.created_at desc limit 1)=p_payload->'evidence'->>'content_hash' then return jsonb_build_object('status','unchanged');end if;
  insert into public.cleaning_job_notifications(salon_id,booking_id,kind,revision,staff_id,recipient,body,evidence) values(p_salon,b.id,p_payload->>'kind',p_payload->>'revision',r.staff_id,r.phone,p_payload->>'body',p_payload->'evidence') on conflict(booking_id,staff_id,kind,revision) do nothing returning * into n;
  if not found then select * into n from public.cleaning_job_notifications where booking_id=b.id and staff_id=r.staff_id and kind=p_payload->>'kind' and revision=p_payload->>'revision';end if;
  update public.cleaning_job_notifications prior set status='suppressed',updated_at=clock_timestamp() where prior.booking_id=b.id and prior.staff_id=r.staff_id and prior.id<>n.id and prior.status='queued' and (prior.evidence->>'updated_at')::timestamptz<(n.evidence->>'updated_at')::timestamptz;
  return jsonb_build_object('id',n.id,'status',n.status);
 end if;
 select * into n from public.cleaning_job_notifications where id=(p_payload->>'id')::uuid and salon_id=p_salon for update;
 if not found then raise exception 'CLEANING_NOT_FOUND';end if;
 if p_action='context' then return to_jsonb(n);end if;
 if p_action='claim' then
  if n.status<>'queued' then return jsonb_build_object('claimed',false,'status',n.status);end if;
  select * into r from public.cleaning_staff_recipients where salon_id=p_salon and staff_id=n.staff_id;
  if not r.enabled then return jsonb_build_object('claimed',false,'status','disabled');end if;
  if r.phone<>n.recipient or not exists(select 1 from public.cleaning_job_assignments where booking_id=n.booking_id and salon_id=p_salon and staff_id=n.staff_id) then
   update public.cleaning_job_notifications set status='suppressed',updated_at=clock_timestamp() where id=n.id;return jsonb_build_object('claimed',false,'status','suppressed');end if;
  update public.cleaning_job_notifications set status='sending',attempted_at=clock_timestamp(),updated_at=clock_timestamp() where id=n.id returning * into n;return to_jsonb(n)||jsonb_build_object('claimed',true);
 end if;
 if p_action='receipt' then
  if n.attempted_at is null then raise exception 'CLEANING_NOTIFICATION_NOT_ATTEMPTED';end if;
  st=p_payload->>'status';if st not in('accepted','sent','delivered','failed','undelivered','uncertain') then raise exception 'CLEANING_INVALID_STATUS';end if;
  if n.provider_sid is not null and p_payload->>'sid' is not null and n.provider_sid<>p_payload->>'sid' then raise exception 'CLEANING_PROVIDER_MISMATCH';end if;
  if st<>'uncertain' and (p_payload->>'sid' is null or p_payload->>'sid' !~ '^SM[a-fA-F0-9]{32}$') then raise exception 'CLEANING_PROVIDER_MISMATCH';end if;
  if n.status in('delivered','failed','undelivered') or n.status='sent' and st in('accepted','uncertain') then return jsonb_build_object('status',n.status);end if;
  update public.cleaning_job_notifications set status=st,provider_sid=coalesce(provider_sid,p_payload->>'sid'),updated_at=clock_timestamp() where id=n.id returning * into n;
  if st in('failed','undelivered','uncertain') then
   select * into b from public.cleaning_booking_terms where id=n.booking_id;
   insert into public.cleaning_owner_work(salon_id,conversation_id,operation,kind,code) values(p_salon,b.conversation_id,n.id,'cleaner_notification',case when st='uncertain' then 'OUTCOME_UNCERTAIN' else 'TOOL_FAILED' end) on conflict do nothing;
  end if;return jsonb_build_object('status',n.status);
 end if;
 raise exception 'CLEANING_INVALID_ACTION';
end$$;
alter table public.cleaning_owner_work drop constraint cleaning_owner_work_kind_check;
alter table public.cleaning_owner_work add constraint cleaning_owner_work_kind_check check(kind in('owner_review','booking_failed','booking_uncertain','google_reconnect','cleaner_notification'));
revoke all on function public.cleaning_staff_action(uuid,text,jsonb,uuid) from public,anon,authenticated;
grant execute on function public.cleaning_staff_action(uuid,text,jsonb,uuid) to service_role;
do $$declare t text;begin foreach t in array array['cleaning_booking_cycles','cleaning_draft_imports','cleaning_staff_recipients','cleaning_job_assignments','cleaning_job_notifications'] loop
 execute format('alter table public.%I enable row level security',t);execute format('revoke all on public.%I from public,anon,authenticated,service_role',t);
end loop;end$$;
create function public.cleaning_pending_staff_notice() returns trigger language plpgsql security definer set search_path='' as $$begin
 if new.status='confirmed' and (tg_op='INSERT' or old.status is distinct from 'confirmed') then
  insert into public.cleaning_owner_work(salon_id,conversation_id,operation,kind,code) values(new.salon_id,new.conversation_id,new.id,'cleaner_notification','REVIEW_REQUIRED') on conflict do nothing;
 end if;return new;
end$$;
revoke all on function public.cleaning_pending_staff_notice() from public,anon,authenticated,service_role;
create trigger cleaning_pending_staff_notice after insert or update on public.cleaning_booking_terms for each row execute function public.cleaning_pending_staff_notice();
commit;
