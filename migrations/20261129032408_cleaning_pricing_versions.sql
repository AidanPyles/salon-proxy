-- INBOX database only. Locally prepared; never applied to live.
-- Requires exported salons/conversations/auth schema and controlled messaging migrations.
begin;
set local lock_timeout='5s';
create table public.cleaning_policy_versions(
 id uuid primary key default gen_random_uuid(),salon_id uuid not null references public.salons(id),
 policy jsonb not null check(jsonb_typeof(policy)='object'),created_by uuid not null references auth.users(id),
 created_at timestamptz not null default now(),preview jsonb,reviewed_by uuid references auth.users(id),reviewed_at timestamptz,
 unique(salon_id,id)
);
create index cleaning_versions_history on public.cleaning_policy_versions(salon_id,created_at desc);
create table public.cleaning_pricing_state(
 salon_id uuid primary key references public.salons(id),active_version uuid,
 activated_by uuid references auth.users(id),activated_at timestamptz,
 foreign key(salon_id,active_version) references public.cleaning_policy_versions(salon_id,id)
);
create table public.cleaning_quote_scopes(
 salon_id uuid not null references public.salons(id),conversation_id uuid primary key references public.conversations(id),
 input jsonb not null,revision integer not null default 1 check(revision>0)
);
create table public.cleaning_quotes(
 id uuid primary key default gen_random_uuid(),salon_id uuid not null references public.salons(id),conversation_id uuid not null references public.conversations(id),
 version_id uuid not null,request_id uuid not null,input_hash text not null,scope_revision integer not null,
 terms jsonb not null,created_at timestamptz not null default now(),expires_at timestamptz not null,
 status text not null default 'issued' check(status in('issued','accepted','superseded','booked')),
 acceptance_message uuid references public.message_logs(id),accepted_at timestamptz,
 foreign key(salon_id,version_id) references public.cleaning_policy_versions(salon_id,id),unique(salon_id,request_id),unique(salon_id,id)
);
create index cleaning_quotes_conversation on public.cleaning_quotes(salon_id,conversation_id,created_at desc);
create table public.cleaning_quote_slots(id uuid primary key default gen_random_uuid(),quote_id uuid not null references public.cleaning_quotes(id),start_at timestamptz not null,end_at timestamptz not null,created_at timestamptz not null default now(),check(end_at>start_at));
create index cleaning_slots_quote on public.cleaning_quote_slots(quote_id);
create table public.cleaning_quote_approvals(id uuid primary key default gen_random_uuid(),quote_id uuid not null references public.cleaning_quotes(id),slot_id uuid not null references public.cleaning_quote_slots(id),message_id uuid not null references public.message_logs(id),created_at timestamptz not null default now(),unique(quote_id,slot_id,message_id));
create table public.cleaning_booking_terms(
 id uuid primary key default gen_random_uuid(),salon_id uuid not null references public.salons(id),conversation_id uuid not null unique references public.conversations(id),
 quote_id uuid not null unique,operation_id uuid not null unique,terms jsonb not null,start_at timestamptz not null,end_at timestamptz not null,
 blocked_start timestamptz not null,blocked_end timestamptz not null,status text not null default 'reserved' check(status in('reserved','confirmed','uncertain')),
 provider_reference text,created_at timestamptz not null default now(),foreign key(salon_id,quote_id) references public.cleaning_quotes(salon_id,id),check(end_at>start_at)
);
create index cleaning_booking_conflicts on public.cleaning_booking_terms(salon_id,blocked_start,blocked_end);
create table public.cleaning_policy_audit(id bigint generated always as identity primary key,salon_id uuid not null references public.salons(id),actor uuid references auth.users(id),action text not null,version_id uuid references public.cleaning_policy_versions(id),created_at timestamptz not null default now());
create index cleaning_policy_audit_history on public.cleaning_policy_audit(salon_id,created_at desc);
create function public.cleaning_preserve_terms() returns trigger language plpgsql set search_path=pg_catalog,public as $$begin
 if tg_op='DELETE' then raise exception 'CLEANING_IMMUTABLE';end if;
 if tg_table_name='cleaning_policy_versions' then if (new.policy,new.salon_id,new.created_by,new.created_at) is distinct from (old.policy,old.salon_id,old.created_by,old.created_at) then raise exception 'CLEANING_IMMUTABLE';end if;end if;
 if tg_table_name='cleaning_quotes' then if (new.terms,new.salon_id,new.conversation_id,new.version_id,new.scope_revision,new.expires_at) is distinct from (old.terms,old.salon_id,old.conversation_id,old.version_id,old.scope_revision,old.expires_at) then raise exception 'CLEANING_IMMUTABLE';end if;end if;
 if tg_table_name='cleaning_booking_terms' then if (new.terms,new.start_at,new.end_at,new.salon_id,new.quote_id,new.blocked_start,new.blocked_end) is distinct from (old.terms,old.start_at,old.end_at,old.salon_id,old.quote_id,old.blocked_start,old.blocked_end) or (old.status='confirmed' and new is distinct from old) then raise exception 'CLEANING_IMMUTABLE';end if;end if;
 return new;end$$;
create trigger cleaning_versions_immutable before update or delete on public.cleaning_policy_versions for each row execute function public.cleaning_preserve_terms();
create trigger cleaning_quotes_immutable before update or delete on public.cleaning_quotes for each row execute function public.cleaning_preserve_terms();
create trigger cleaning_bookings_immutable before update or delete on public.cleaning_booking_terms for each row execute function public.cleaning_preserve_terms();
create function public.cleaning_pricing_action(p_salon uuid,p_action text,p_payload jsonb default '{}',p_actor uuid default null) returns jsonb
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
  if exists(select 1 from public.cleaning_booking_terms where conversation_id=c and salon_id=p_salon) then raise exception 'CLEANING_BOOKING_SCOPE_LOCKED';end if;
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
  if exists(select 1 from public.cleaning_booking_terms where salon_id=p_salon and conversation_id=c) then raise exception 'CLEANING_BOOKING_SCOPE_LOCKED';end if;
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
do $$declare t text;begin foreach t in array array['cleaning_policy_versions','cleaning_pricing_state','cleaning_quote_scopes','cleaning_quotes','cleaning_quote_slots','cleaning_quote_approvals','cleaning_booking_terms','cleaning_policy_audit'] loop
 execute format('alter table public.%I enable row level security',t);
 execute format('revoke all on public.%I from public,anon,authenticated,service_role',t);
end loop;end$$;
revoke all on function public.cleaning_preserve_terms() from public,anon,authenticated;
revoke all on function public.cleaning_pricing_action(uuid,text,jsonb,uuid) from public,anon,authenticated;
grant execute on function public.cleaning_pricing_action(uuid,text,jsonb,uuid) to service_role;
commit;
