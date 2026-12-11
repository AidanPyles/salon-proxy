-- Inbox only. Additive owner-managed revisions; no activation or provider calls.
begin;
set local lock_timeout='5s';
alter table public.cleaning_booking_terms add column revision integer not null default 1;
alter table public.cleaning_booking_terms drop constraint cleaning_booking_terms_status_check;
alter table public.cleaning_booking_terms add constraint cleaning_booking_terms_status_check check(status in('reserved','confirmed','uncertain','cancelled'));
create table public.cleaning_booking_changes(
 id uuid primary key,salon_id uuid not null references public.salons(id),booking_id uuid not null references public.cleaning_booking_terms(id),
 conversation_id uuid not null references public.conversations(id),kind text not null check(kind in('cancel','reschedule','scope')),
 base_revision integer not null,before_snapshot jsonb not null,proposed jsonb not null,version_id uuid references public.cleaning_policy_versions(id),
 body text not null,created_by uuid not null references auth.users(id),created_at timestamptz not null default clock_timestamp(),expires_at timestamptz not null,
 status text not null default 'draft' check(status in('draft','presented','approved','applying','uncertain','completed','abandoned')),
 outbox_id uuid references public.inbox_outbox(id),approval_message uuid references public.message_logs(id),approved_by uuid references auth.users(id),approved_at timestamptz,
 attempted_at timestamptz,attempted_by uuid references auth.users(id),completed_at timestamptz,completed_by uuid references auth.users(id),provider_evidence jsonb,notification_recorded boolean not null default false
);
create unique index cleaning_one_pending_change on public.cleaning_booking_changes(booking_id) where status not in('completed','abandoned');
create index cleaning_change_history on public.cleaning_booking_changes(salon_id,conversation_id,created_at desc);
create function public.cleaning_booking_revision_guard() returns trigger language plpgsql security definer set search_path='' as $$begin
 if tg_op='DELETE' then raise exception 'CLEANING_IMMUTABLE';end if;
 if old.status='cancelled' and new is distinct from old then raise exception 'CLEANING_IMMUTABLE';end if;
 if old.status<>'confirmed' then
  if (new.terms,new.start_at,new.end_at,new.salon_id,new.quote_id,new.blocked_start,new.blocked_end,new.revision) is distinct from (old.terms,old.start_at,old.end_at,old.salon_id,old.quote_id,old.blocked_start,old.blocked_end,old.revision) then raise exception 'CLEANING_IMMUTABLE';end if;
 elsif new is distinct from old then
  if (new.id,new.salon_id,new.conversation_id,new.operation_id,new.quote_id,new.provider_reference,new.created_at) is distinct from (old.id,old.salon_id,old.conversation_id,old.operation_id,old.quote_id,old.provider_reference,old.created_at)
   or new.revision<>old.revision+1 or not exists(select 1 from public.cleaning_booking_changes r where r.booking_id=old.id and r.base_revision=old.revision and r.status='completed' and r.provider_evidence->>'verified'='true' and r.proposed->'terms'=new.terms and (r.proposed->>'start_at')::timestamptz=new.start_at and (r.proposed->>'end_at')::timestamptz=new.end_at and new.status=case when r.kind='cancel' then 'cancelled' else 'confirmed' end)
   then raise exception 'CLEANING_APPROVED_REVISION_REQUIRED';end if;
 end if;return new;end $$;
drop trigger cleaning_bookings_immutable on public.cleaning_booking_terms;
create trigger cleaning_bookings_immutable before update or delete on public.cleaning_booking_terms for each row execute function public.cleaning_booking_revision_guard();

create function public.cleaning_booking_change_action(p_salon uuid,p_action text,p_payload jsonb default '{}',p_actor uuid default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare b public.cleaning_booking_terms;r public.cleaning_booking_changes;d public.cleaning_job_details;h public.inbox_handling;m public.message_logs;o public.inbox_outbox;
 proposed jsonb;j jsonb;travel integer;gap integer;local_start timestamp;local_end timestamp;sche jsonb;result jsonb;
begin
 if p_actor is not null and (not exists(select 1 from public.admin_users where user_id=p_actor) or not exists(select 1 from public.salon_users where user_id=p_actor and salon_id=p_salon)) then raise exception 'CLEANING_ADMIN_REQUIRED';end if;
 if p_action in('list','context','prepare','present','evidence','approve','claim','abandon') and p_actor is null then raise exception 'CLEANING_ADMIN_REQUIRED';end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cleaning:'||p_salon::text,0));
 if p_action='list' then return jsonb_build_object('changes',coalesce((select jsonb_agg(to_jsonb(x)) from (select * from public.cleaning_booking_changes where salon_id=p_salon order by created_at desc limit 100)x),'[]'),
  'change_candidates',coalesce((select jsonb_agg(to_jsonb(x)) from (select id,conversation_id,start_at,end_at,terms,revision from public.cleaning_booking_terms where salon_id=p_salon and status='confirmed' and end_at>clock_timestamp() order by start_at limit 100)x),'[]'));end if;
 if p_action in('context','prepare') then select * into b from public.cleaning_booking_terms where id=(p_payload->>'booking_id')::uuid and salon_id=p_salon for update;
 else
  select * into r from public.cleaning_booking_changes where id=(p_payload->>'id')::uuid and salon_id=p_salon for update;
  if not found then raise exception 'CLEANING_CHANGE_NOT_FOUND';end if;
  select * into b from public.cleaning_booking_terms where id=r.booking_id and salon_id=p_salon for update;
 end if;
 if b.id is null then raise exception 'CLEANING_NOT_FOUND';end if;
 select * into d from public.cleaning_job_details where booking_id=b.id for update;
 select * into h from public.inbox_handling where conversation_id=b.conversation_id and salon_id=p_salon for update;
 if p_action='get' then
  select travel_minutes into travel from public.cleaning_production_bindings where salon_id=p_salon and travel_reviewed;
  return to_jsonb(r)||jsonb_build_object('travel_minutes',travel,'current_minimum_notice_minutes',coalesce((select (notice_policy.policy->>'minimumNoticeMinutes')::integer from public.cleaning_pricing_state ps join public.cleaning_policy_versions notice_policy on notice_policy.id=ps.active_version and notice_policy.salon_id=ps.salon_id where ps.salon_id=p_salon),0));end if;
 if p_action='context' then return jsonb_build_object('booking',to_jsonb(b),'job_details',jsonb_build_object('firstName',d.first_name,'instructions',d.instructions,'revision',d.revision),
  'customer_messages',coalesce((select jsonb_agg(to_jsonb(mm)) from (select id,body,created_at from public.message_logs where salon_id=p_salon and conversation_id=b.conversation_id and direction='inbound' and twilio_message_sid is not null order by created_at desc,id desc limit 10)mm),'[]'),
  'completed_visits',(select count(*) from public.cleaning_completed_visits where salon_id=p_salon and customer=h.customer));end if;
 if p_action='uncertain' then
  update public.cleaning_booking_changes set status='uncertain' where id=r.id and status='applying';
  insert into public.cleaning_owner_work(salon_id,conversation_id,operation,kind,code) values(p_salon,b.conversation_id,r.id,'booking_uncertain','OUTCOME_UNCERTAIN') on conflict do nothing;return '{}';end if;
 if p_action='notified' then update public.cleaning_booking_changes set notification_recorded=true where id=r.id and status='completed';return '{}';end if;
 if p_action='finish' then
  if r.status='completed' then return to_jsonb(r);end if;
  if r.status not in('applying','uncertain') or p_payload->'evidence'->>'verified' is distinct from 'true' or p_payload->'evidence'->>'change_id' is distinct from r.id::text or p_payload->'evidence'->>'event_id' is distinct from b.provider_reference or p_payload->'evidence'->>'status' is distinct from (case when r.kind='cancel' then 'cancelled' else 'confirmed' end) then raise exception 'CLEANING_CHANGE_EVIDENCE_REQUIRED';end if;
  if b.revision<>r.base_revision then raise exception 'CLEANING_STALE_CHANGE';end if;
  update public.cleaning_booking_changes set status='completed',completed_at=clock_timestamp(),completed_by=p_actor,provider_evidence=p_payload->'evidence' where id=r.id returning * into r;
  update public.cleaning_booking_terms set terms=r.proposed->'terms',start_at=(r.proposed->>'start_at')::timestamptz,end_at=(r.proposed->>'end_at')::timestamptz,
   blocked_start=(r.proposed->>'start_at')::timestamptz-make_interval(mins=>(r.proposed->'terms'->>'buffer_before_minutes')::integer),blocked_end=(r.proposed->>'end_at')::timestamptz+make_interval(mins=>(r.proposed->'terms'->>'buffer_after_minutes')::integer),
   status=case when r.kind='cancel' then 'cancelled' else 'confirmed' end,revision=revision+1 where id=b.id;
  update public.cleaning_job_notifications set status='suppressed',updated_at=clock_timestamp() where booking_id=b.id and status='queued';
  insert into public.cleaning_owner_work(salon_id,conversation_id,operation,kind,code) values(p_salon,b.conversation_id,r.id,'cleaner_notification','REVIEW_REQUIRED') on conflict do nothing;
  return to_jsonb(r);
 end if;
 if p_action='abandon' then
  if r.status not in('draft','presented','approved') then raise exception 'CLEANING_CHANGE_UNCERTAIN';end if;
  if exists(select 1 from public.inbox_outbox where id=r.outbox_id and status in('sending','uncertain')) then raise exception 'CLEANING_CHANGE_UNCERTAIN';end if;
  update public.inbox_outbox set status='canceled' where id=r.outbox_id and status='queued';update public.cleaning_booking_changes set status='abandoned' where id=r.id returning * into r;return to_jsonb(r);end if;
 if b.status<>'confirmed' or b.end_at<=clock_timestamp() or exists(select 1 from public.cleaning_completed_visits where booking_id=b.id) then raise exception 'CLEANING_VERIFIED_BOOKING_REQUIRED';end if;
 -- Human handling is required. This is not an AI tool and never resumes AI.
 if h.mode is distinct from 'human' or h.lease is not null then raise exception 'CLEANING_OWNER_TAKEOVER_REQUIRED';end if;
 if p_action='prepare' then
  select * into r from public.cleaning_booking_changes where id=(p_payload->>'id')::uuid;
  if found then if r.salon_id<>p_salon or r.booking_id<>b.id or r.proposed is distinct from p_payload->'proposed' or r.kind is distinct from p_payload->>'kind' then raise exception 'CLEANING_IDEMPOTENCY_CONFLICT';end if;return to_jsonb(r);end if;
  if b.revision is distinct from (p_payload->>'expected_revision')::integer then raise exception 'CLEANING_STALE_CHANGE';end if;
  proposed=p_payload->'proposed';
  if proposed->>'id' is distinct from b.id::text or proposed->>'operation_id' is distinct from b.operation_id::text or proposed->>'provider_reference' is distinct from b.provider_reference or proposed->'job_details' is distinct from jsonb_build_object('firstName',d.first_name,'instructions',d.instructions,'revision',d.revision) then raise exception 'CLEANING_STALE_CHANGE';end if;
  if p_payload->>'kind' in('cancel','reschedule') and proposed->'terms' is distinct from b.terms then raise exception 'CLEANING_IMMUTABLE';end if;
  if p_payload->>'kind'='cancel' and ((proposed->>'start_at')::timestamptz<>b.start_at or (proposed->>'end_at')::timestamptz<>b.end_at) then raise exception 'CLEANING_IMMUTABLE';end if;
  if p_payload->>'kind'='scope' and not exists(select 1 from public.cleaning_pricing_state where salon_id=p_salon and active_version=(p_payload->>'version_id')::uuid) then raise exception 'CLEANING_STALE_POLICY';end if;
  if (proposed->>'end_at')::timestamptz-(proposed->>'start_at')::timestamptz<>make_interval(mins=>(proposed->'terms'->>'required_duration_minutes')::integer) or (proposed->'terms'->>'required_duration_minutes')::integer<=0 or length(p_payload->>'body') not between 1 and 1500 then raise exception 'CLEANING_INVALID_TERMS';end if;
  insert into public.cleaning_booking_changes(id,salon_id,booking_id,conversation_id,kind,base_revision,before_snapshot,proposed,version_id,body,created_by,expires_at)
   values((p_payload->>'id')::uuid,p_salon,b.id,b.conversation_id,p_payload->>'kind',b.revision,to_jsonb(b)||jsonb_build_object('job_details',proposed->'job_details'),proposed,nullif(p_payload->>'version_id','')::uuid,p_payload->>'body',p_actor,clock_timestamp()+make_interval(mins=>least(10080,(p_payload->>'valid_minutes')::integer))) returning * into r;
  insert into public.cleaning_owner_work(salon_id,conversation_id,operation,kind,code) values(p_salon,b.conversation_id,r.id,'owner_review','REVIEW_REQUIRED') on conflict do nothing;return to_jsonb(r);
 end if;
 if r.base_revision<>b.revision or d.revision is distinct from (r.proposed->'job_details'->>'revision')::integer or r.expires_at<=clock_timestamp() then raise exception 'CLEANING_STALE_CHANGE';end if;
 if r.kind<>'cancel' and (h.suppressed or not h.consent_verified) then raise exception 'CLEANING_CONSENT_REQUIRED';end if;
 if p_action='present' then
  if r.status not in('draft','presented') or h.suppressed or not h.consent_verified then raise exception 'CLEANING_CHANGE_NOT_PRESENTABLE';end if;
  if r.outbox_id is not null then return to_jsonb(r);end if;
  perform public.inbox_control_action(p_salon,b.conversation_id,'manual',jsonb_build_object('user',p_actor,'operation',r.id,'body',r.body,'customer',h.customer));
  select * into o from public.inbox_outbox where conversation_id=b.conversation_id and operation=r.id;
  update public.cleaning_booking_changes set status='presented',outbox_id=o.id where id=r.id returning * into r;return to_jsonb(r);
 end if;
 if p_action in('evidence','approve','claim','authorize_write') then
  select * into m from public.message_logs where id=case when p_action in('claim','authorize_write') then r.approval_message else (p_payload->>'message_id')::uuid end and salon_id=p_salon and conversation_id=b.conversation_id and direction='inbound' and twilio_message_sid is not null;
  if m.id is null or m.id is distinct from (select id from public.message_logs where salon_id=p_salon and conversation_id=b.conversation_id and direction='inbound' order by created_at desc,id desc limit 1) then raise exception 'CLEANING_CUSTOMER_EVIDENCE_REQUIRED';end if;
  if r.kind='cancel' then
   if lower(trim(m.body)) !~ '^(please )?cancel (my|the|this) (cleaning|appointment|booking)[.!]?$' then raise exception 'CLEANING_CHANGE_CLARIFICATION_REQUIRED';end if;
  else
   select * into o from public.inbox_outbox where id=r.outbox_id and conversation_id=b.conversation_id and body=r.body and status='delivered' and not delivery_conflict;
   if o.id is null or not exists(select 1 from public.message_logs where id=o.message_log_id and created_at<m.created_at) or o.message_log_id is distinct from (select id from public.message_logs where salon_id=p_salon and conversation_id=b.conversation_id and direction='outbound' order by created_at desc,id desc limit 1) then raise exception 'CLEANING_DELIVERED_PROPOSAL_REQUIRED';end if;
  end if;
  if p_action='evidence' then return jsonb_build_object('change',to_jsonb(r),'message',jsonb_build_object('id',m.id,'body',m.body));end if;
  if p_action='approve' then
   if r.status not in('draft','presented','approved') or p_payload->>'confirmed' is distinct from 'true' then raise exception 'CLEANING_OWNER_REVIEW_REQUIRED';end if;
   update public.cleaning_booking_changes set status='approved',approval_message=m.id,approved_by=p_actor,approved_at=clock_timestamp() where id=r.id returning * into r;return to_jsonb(r);
  end if;
  if not exists(select 1 from public.cleaning_production_bindings where salon_id=p_salon and automation_enabled) then raise exception 'CLEANING_BOOKING_DISABLED';end if;
  if r.kind<>'cancel' and (r.proposed->>'start_at')::timestamptz<clock_timestamp()+make_interval(mins=>greatest((r.proposed->'terms'->>'minimum_notice_minutes')::integer,coalesce((select (notice_policy.policy->>'minimumNoticeMinutes')::integer from public.cleaning_pricing_state ps join public.cleaning_policy_versions notice_policy on notice_policy.id=ps.active_version and notice_policy.salon_id=ps.salon_id where ps.salon_id=p_salon),0))) then raise exception 'CLEANING_NOTICE_REQUIRED';end if;
  if p_action='authorize_write' then
   if r.status<>'applying' then raise exception 'CLEANING_CHANGE_NOT_APPROVED';end if;return to_jsonb(r)||jsonb_build_object('current_minimum_notice_minutes',coalesce((select (notice_policy.policy->>'minimumNoticeMinutes')::integer from public.cleaning_pricing_state ps join public.cleaning_policy_versions notice_policy on notice_policy.id=ps.active_version and notice_policy.salon_id=ps.salon_id where ps.salon_id=p_salon),0));
  end if;
  if r.status in('applying','uncertain','completed') then return to_jsonb(r)||'{"claimed":false}';end if;
  if r.status<>'approved' then raise exception 'CLEANING_CHANGE_NOT_APPROVED';end if;
  if r.kind<>'cancel' then
   sche=r.proposed->'terms'->'scheduling';
   if sche->>'availabilityConfirmed' is distinct from 'true' or sche->>'durationsReviewed' is distinct from 'true' or sche->>'breaksConfirmed' is distinct from 'true' or sche->>'timeZone' is distinct from 'America/Los_Angeles' then raise exception 'CLEANING_CLEANER_REVIEW_REQUIRED';end if;
   local_start=(r.proposed->>'start_at')::timestamptz at time zone 'America/Los_Angeles';local_end=(r.proposed->>'end_at')::timestamptz at time zone 'America/Los_Angeles';
   if local_start::date<(sche->>'startDate')::date or local_start::date<>local_end::date or not(sche->'workingDays' @> jsonb_build_array(extract(dow from local_start)::integer)) or extract(hour from local_start)*60+extract(minute from local_start)<(sche->>'startMinute')::integer or extract(hour from local_end)*60+extract(minute from local_end)>(sche->>'endMinute')::integer or (r.proposed->>'start_at')::timestamptz<clock_timestamp()+make_interval(mins=>greatest((r.proposed->'terms'->>'minimum_notice_minutes')::integer,coalesce((select (notice_policy.policy->>'minimumNoticeMinutes')::integer from public.cleaning_pricing_state ps join public.cleaning_policy_versions notice_policy on notice_policy.id=ps.active_version and notice_policy.salon_id=ps.salon_id where ps.salon_id=p_salon),0))) or (r.proposed->>'start_at')::timestamptz>clock_timestamp()+make_interval(days=>(sche->>'maximumHorizonDays')::integer) then raise exception 'CLEANING_WORKING_HOURS';end if;
   select travel_minutes into travel from public.cleaning_production_bindings where salon_id=p_salon and travel_reviewed;
   if travel is null then raise exception 'CLEANING_SCHEDULING_EVIDENCE_REQUIRED';end if;
   gap=greatest(travel,(sche->>'minimumGapMinutes')::integer,(r.proposed->'terms'->>'buffer_before_minutes')::integer,(r.proposed->'terms'->>'buffer_after_minutes')::integer);
   if exists(select 1 from public.cleaning_booking_terms t where t.salon_id=p_salon and t.id<>b.id and t.status<>'cancelled' and t.start_at<(r.proposed->>'end_at')::timestamptz+make_interval(mins=>gap) and t.end_at>(r.proposed->>'start_at')::timestamptz-make_interval(mins=>gap)) or exists(select 1 from public.cleaning_booking_changes t where t.salon_id=p_salon and t.booking_id<>b.id and t.status in('applying','uncertain') and t.kind<>'cancel' and (t.proposed->>'start_at')::timestamptz<(r.proposed->>'end_at')::timestamptz+make_interval(mins=>gap) and (t.proposed->>'end_at')::timestamptz>(r.proposed->>'start_at')::timestamptz-make_interval(mins=>gap)) then raise exception 'CLEANING_CAPACITY_CONFLICT';end if;
   if (select count(distinct id) from (select t.id from public.cleaning_booking_terms t where t.salon_id=p_salon and t.id<>b.id and t.status<>'cancelled' and (t.start_at at time zone 'America/Los_Angeles')::date=local_start::date union select t.booking_id from public.cleaning_booking_changes t where t.salon_id=p_salon and t.booking_id<>b.id and t.status in('applying','uncertain') and t.kind<>'cancel' and ((t.proposed->>'start_at')::timestamptz at time zone 'America/Los_Angeles')::date=local_start::date)x)>=(sche->>'maximumJobsPerDay')::integer then raise exception 'CLEANING_DAILY_CAPACITY';end if;
  end if;
  update public.cleaning_booking_changes set status='applying',attempted_at=clock_timestamp(),attempted_by=p_actor where id=r.id returning * into r;return to_jsonb(r)||'{"claimed":true}';
 end if;
 raise exception 'CLEANING_INVALID_ACTION';
end $$;
alter table public.cleaning_booking_changes enable row level security;
revoke all on public.cleaning_booking_changes from public,anon,authenticated,service_role;
revoke all on function public.cleaning_booking_revision_guard(),public.cleaning_booking_change_action(uuid,text,jsonb,uuid) from public,anon,authenticated,service_role;
grant execute on function public.cleaning_booking_change_action(uuid,text,jsonb,uuid) to service_role;

-- Existing quote acceptance remains unchanged; released cancellations no longer occupy slots.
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
  if start_time<now()+make_interval(mins=>greatest((q.terms->>'minimum_notice_minutes')::integer,coalesce((select (notice_policy.policy->>'minimumNoticeMinutes')::integer from public.cleaning_pricing_state ps join public.cleaning_policy_versions notice_policy on notice_policy.id=ps.active_version and notice_policy.salon_id=ps.salon_id where ps.salon_id=p_salon),0))) then raise exception 'CLEANING_NOTICE_REQUIRED';end if;
  if exists(select 1 from public.cleaning_booking_terms t where t.salon_id=p_salon and t.status<>'cancelled' and t.blocked_start<end_time+make_interval(mins=>(q.terms->>'buffer_after_minutes')::integer) and t.blocked_end>start_time-make_interval(mins=>(q.terms->>'buffer_before_minutes')::integer)) then raise exception 'CLEANING_CONFLICT';end if;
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
create or replace function public.cleaning_pricing_before_import(p_salon uuid,p_action text,p_payload jsonb default '{}',p_actor uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare r jsonb;b public.cleaning_booking_terms;s jsonb;a timestamp;z timestamp;day_start timestamptz;day_end timestamptz;gap integer;v_travel_before integer;v_travel_after integer;
begin
 r:=public.cleaning_pricing_before_capacity(p_salon,p_action,p_payload,p_actor);
 if p_action<>'reserve' or r->>'claimed' is distinct from 'true' or r->'terms'->>'pricing_schema' is distinct from '2' then return r;end if;
 select * into b from public.cleaning_booking_terms where id=(r->>'id')::uuid and salon_id=p_salon;
 s:=b.terms->'scheduling';
 if s->>'availabilityConfirmed' is distinct from 'true' or s->>'durationsReviewed' is distinct from 'true' or s->>'breaksConfirmed' is distinct from 'true' or nullif(s->>'startDate','') is null then raise exception 'CLEANING_CLEANER_REVIEW_REQUIRED';end if;
 if s->>'timeZone' is distinct from 'America/Los_Angeles' then raise exception 'CLEANING_SCHEDULING_INVALID';end if;
 a:=b.start_at at time zone 'America/Los_Angeles';z:=b.end_at at time zone 'America/Los_Angeles';
 day_start:=a::date::timestamp at time zone 'America/Los_Angeles';day_end:=(a::date+1)::timestamp at time zone 'America/Los_Angeles';
 if a::date<(s->>'startDate')::date or a::date<>z::date or not (s->'workingDays' @> jsonb_build_array(extract(dow from a)::integer)) or extract(hour from a)*60+extract(minute from a)<(s->>'startMinute')::integer or extract(hour from z)*60+extract(minute from z)>(s->>'endMinute')::integer or b.start_at>clock_timestamp()+make_interval(days=>(s->>'maximumHorizonDays')::integer) then raise exception 'CLEANING_WORKING_HOURS';end if;
 if exists(select 1 from jsonb_array_elements(s->'breaks') x where (x->>'day')::integer=extract(dow from a)::integer and extract(hour from a)*60+extract(minute from a)<(x->>'endMinute')::integer and extract(hour from z)*60+extract(minute from z)>(x->>'startMinute')::integer) then raise exception 'CLEANING_REQUIRED_BREAK';end if;
 if (select count(*) from public.cleaning_booking_terms where salon_id=p_salon and status<>'cancelled' and start_at>=day_start and start_at<day_end)>(s->>'maximumJobsPerDay')::integer then raise exception 'CLEANING_DAILY_CAPACITY';end if;
 gap:=greatest(0,(s->>'minimumGapMinutes')::integer);
 if coalesce(p_payload->'capacity_evidence'->>'travelBeforeMinutes','') !~ '^[0-9]{1,4}$' or coalesce(p_payload->'capacity_evidence'->>'travelAfterMinutes','') !~ '^[0-9]{1,4}$' then raise exception 'CLEANING_SCHEDULING_EVIDENCE_REQUIRED';end if;
 v_travel_before:=(p_payload->'capacity_evidence'->>'travelBeforeMinutes')::integer;v_travel_after:=(p_payload->'capacity_evidence'->>'travelAfterMinutes')::integer;
 insert into public.cleaning_booking_capacity values(b.id,v_travel_before,v_travel_after);
 if exists(select 1 from public.cleaning_booking_terms t left join public.cleaning_booking_capacity tc on tc.booking_id=t.id where t.salon_id=p_salon and t.status<>'cancelled' and t.id<>b.id and t.start_at<b.end_at+make_interval(mins=>greatest(gap,v_travel_after,coalesce(tc.travel_before,0))) and t.end_at>b.start_at-make_interval(mins=>greatest(gap,v_travel_before,coalesce(tc.travel_after,0)))) then raise exception 'CLEANING_CAPACITY_CONFLICT';end if;
 if exists(select 1 from public.cleaning_booking_changes x where x.salon_id=p_salon and x.status in('applying','uncertain') and x.kind<>'cancel' and (x.proposed->>'start_at')::timestamptz<b.end_at+make_interval(mins=>greatest(gap,v_travel_after)) and (x.proposed->>'end_at')::timestamptz>b.start_at-make_interval(mins=>greatest(gap,v_travel_before))) then raise exception 'CLEANING_CAPACITY_CONFLICT';end if;
 if (select count(distinct id) from (select t.id from public.cleaning_booking_terms t where t.salon_id=p_salon and t.status<>'cancelled' and t.start_at>=day_start and t.start_at<day_end union select x.booking_id from public.cleaning_booking_changes x where x.salon_id=p_salon and x.status in('applying','uncertain') and x.kind<>'cancel' and (x.proposed->>'start_at')::timestamptz>=day_start and (x.proposed->>'start_at')::timestamptz<day_end) jobs)>(s->>'maximumJobsPerDay')::integer then raise exception 'CLEANING_DAILY_CAPACITY';end if;
 return r;
end$$;
create or replace function public.cleaning_connection_action(p_salon uuid,p_action text,p_payload jsonb default '{}') returns jsonb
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
  if p_action='jobs' then return jsonb_build_object('jobs',coalesce((select jsonb_agg(jsonb_build_object('id',id,'start_at',start_at,'end_at',end_at)) from (select id,start_at,end_at from public.cleaning_booking_terms where salon_id=p_salon and status<>'cancelled' union all select booking_id,(proposed->>'start_at')::timestamptz,(proposed->>'end_at')::timestamptz from public.cleaning_booking_changes where salon_id=p_salon and status in('applying','uncertain') and kind<>'cancel') held),'[]'),'currentMinimumNoticeMinutes',coalesce((select (notice_policy.policy->>'minimumNoticeMinutes')::integer from public.cleaning_pricing_state ps join public.cleaning_policy_versions notice_policy on notice_policy.id=ps.active_version and notice_policy.salon_id=ps.salon_id where ps.salon_id=p_salon),0),'travelBeforeMinutes',b.travel_minutes,'travelAfterMinutes',b.travel_minutes,'complete',b.travel_reviewed and b.travel_minutes is not null);end if;
  if p_action='lead' then
   select * into r from public.cleaning_intake_handoffs where salon_id=p_salon and conversation_id=(p_payload->>'conversation_id')::uuid order by created_at desc,intake_id desc limit 1;
   if not found then raise exception 'CLEANING_LEAD_REQUIRED';end if;return jsonb_build_object('lead',r.lead,'intake_id',r.intake_id);
  end if;
  select * into j from public.cleaning_booking_terms where salon_id=p_salon and (id=nullif(p_payload->>'booking_id','')::uuid or operation_id=nullif(p_payload->>'operation_id','')::uuid);
  if not found then raise exception 'CLEANING_BOOKING_REQUIRED';end if;
  if p_action='assign' then
   if exists(select 1 from public.cleaning_job_assignments where booking_id=j.id and salon_id=p_salon) then return '{"assigned":true}';end if;
   if b.staff_id is null or j.status<>'confirmed' or not exists(select 1 from public.cleaning_staff_recipients where salon_id=p_salon and staff_id=b.staff_id and verified_at is not null) then raise exception 'CLEANING_STAFF_REQUIRED';end if;
   insert into public.cleaning_job_assignments values(j.id,p_salon,b.staff_id) on conflict(booking_id) do nothing;return jsonb_build_object('assigned',true);
  end if;
  select * into h from public.inbox_handling where conversation_id=j.conversation_id and salon_id=p_salon;
  return to_jsonb(j)||jsonb_build_object('tenantId',cb.tenant_id,'locationId',cb.location_id,'booking_notice_minutes',greatest((j.terms->>'minimum_notice_minutes')::integer,coalesce((select (notice_policy.policy->>'minimumNoticeMinutes')::integer from public.cleaning_pricing_state ps join public.cleaning_policy_versions notice_policy on notice_policy.id=ps.active_version and notice_policy.salon_id=ps.salon_id where ps.salon_id=p_salon),0)),'write_authorized',b.automation_enabled and cb.enabled and h.mode='ai' and not h.suppressed and h.consent_verified and h.lease_kind='mutation' and h.lease_status='active' and j.status='reserved');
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
create or replace function public.cleaning_staff_action(p_salon uuid,p_action text,p_payload jsonb default '{}',p_actor uuid default null) returns jsonb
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
  if b.status<>(case when p_payload->>'kind'='cancelled' then 'cancelled' else 'confirmed' end) or b.provider_reference is null or p_payload->'evidence'->>'event_id' is distinct from b.provider_reference or p_payload->'evidence'->>'verified' is distinct from 'true' then raise exception 'CLEANING_CALENDAR_EVIDENCE_REQUIRED';end if;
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
  if exists(select 1 from public.cleaning_booking_changes x where x.booking_id=n.booking_id and x.status in('applying','uncertain')) then return '{"claimed":false,"status":"change_pending"}';end if;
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

create function public.cleaning_capture_change_request() returns trigger language plpgsql security definer set search_path='' as $$begin
 if new.direction='inbound' and new.twilio_message_sid is not null and lower(new.body) ~ '(cancel .*(clean|book|appointment)|reschedul|change .*(clean|book|appointment|address|scope)|move .*(clean|appointment))' and exists(select 1 from public.cleaning_booking_terms where salon_id=new.salon_id and conversation_id=new.conversation_id and status='confirmed') then
 insert into public.cleaning_owner_work(salon_id,conversation_id,operation,kind,code) values(new.salon_id,new.conversation_id,new.id,'owner_review','CUSTOMER_REQUEST') on conflict do nothing;
 end if;return new;end $$;
create trigger cleaning_capture_change_request after insert on public.message_logs for each row execute function public.cleaning_capture_change_request();
revoke all on function public.cleaning_capture_change_request() from public,anon,authenticated,service_role;
alter function public.cleaning_job_details_action(uuid,text,jsonb,uuid) rename to cleaning_job_details_before_changes;
create function public.cleaning_job_details_action(p_salon uuid,p_action text,p_payload jsonb default '{}',p_actor uuid default null) returns jsonb language plpgsql security definer set search_path='' as $$begin
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cleaning:'||p_salon::text,0));
 if p_action='review' and exists(select 1 from public.cleaning_booking_changes where salon_id=p_salon and booking_id=(p_payload->>'booking_id')::uuid and status not in('completed','abandoned')) then raise exception 'CLEANING_CHANGE_PENDING';end if;
 return public.cleaning_job_details_before_changes(p_salon,p_action,p_payload,p_actor);end $$;
revoke all on function public.cleaning_job_details_before_changes(uuid,text,jsonb,uuid),public.cleaning_job_details_action(uuid,text,jsonb,uuid) from public,anon,authenticated,service_role;
grant execute on function public.cleaning_job_details_action(uuid,text,jsonb,uuid) to service_role;
create or replace function public.cleaning_launch_action(p_salon uuid,p_conversation uuid,p_action text,p_payload jsonb default '{}',p_actor uuid default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare context jsonb;s public.cleaning_quote_scopes;cy public.cleaning_booking_cycles;answer jsonb;
begin
 if p_action='context' then
  context=public.cleaning_launch_before_cycles(p_salon,p_conversation,p_action,p_payload,p_actor);
  return context||jsonb_build_object('owner_change_requested',exists(select 1 from public.cleaning_owner_work where salon_id=p_salon and conversation_id=p_conversation and operation=(context->'message'->>'id')::uuid and code='CUSTOMER_REQUEST'));
 end if;
 if p_action<>'begin_visit' then return public.cleaning_launch_before_cycles(p_salon,p_conversation,p_action,p_payload,p_actor);end if;
 if p_actor is not null then raise exception 'CLEANING_SESSION_REQUIRED';end if;
 context=public.cleaning_launch_before_cycles(p_salon,p_conversation,'context',p_payload,null);
 if lower(btrim(context->'message'->>'body')) !~ '^(please |i would like to |i''d like to |can i |could i )?(book|schedule|quote)( me)? (another|a new|my next) cleaning[.!?]?$' or context->'message'->>'id' is null then return jsonb_build_object('started',false);end if;
 select * into cy from public.cleaning_booking_cycles where conversation_id=p_conversation and salon_id=p_salon;
 if cy.message_id=(context->'message'->>'id')::uuid then return jsonb_build_object('started',true,'revision',cy.floor_revision);end if;
 if exists(select 1 from public.cleaning_booking_terms where salon_id=p_salon and conversation_id=p_conversation and status not in('confirmed','cancelled')) then raise exception 'CLEANING_PRIOR_BOOKING_UNCERTAIN';end if;
 select * into s from public.cleaning_quote_scopes where salon_id=p_salon and conversation_id=p_conversation for update;
 if not exists(select 1 from public.cleaning_booking_terms b join public.cleaning_quotes q on q.id=b.quote_id where b.salon_id=p_salon and b.conversation_id=p_conversation and q.scope_revision>=coalesce(cy.floor_revision,1)) then return jsonb_build_object('started',false);end if;
 update public.cleaning_quote_scopes set revision=revision+1,input=(input-'reviewFlags')||case when input ? 'condition' then jsonb_build_object('condition',null) else '{}'::jsonb end where conversation_id=p_conversation returning * into s;
 update public.cleaning_quotes set status='superseded' where salon_id=p_salon and conversation_id=p_conversation and status in('issued','accepted');
 insert into public.cleaning_booking_cycles values(p_conversation,p_salon,s.revision,(context->'message'->>'id')::uuid) on conflict(conversation_id) do update set floor_revision=excluded.floor_revision,message_id=excluded.message_id;
 return jsonb_build_object('started',true,'revision',s.revision);
end$$;

commit;
