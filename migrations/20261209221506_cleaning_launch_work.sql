-- Inbox project only. Additive local preparation; no feature activation or seed.
-- After 20261208041309_cleaning_customer_delivered_prompt_guard.sql.
begin;
set local lock_timeout='5s';
create table public.cleaning_owner_work(
 id uuid primary key default gen_random_uuid(),salon_id uuid not null references public.salons(id),
 conversation_id uuid not null references public.conversations(id),operation uuid not null,
 kind text not null check(kind in('owner_review','booking_failed','booking_uncertain','google_reconnect')),
 code text not null check(code in('CUSTOMER_REQUEST','REVIEW_REQUIRED','OUTCOME_UNCERTAIN','NO_AVAILABLE_SLOT','GOOGLE_RECONNECT_REQUIRED','TOOL_FAILED')),
 created_at timestamptz not null default clock_timestamp(),acknowledged_by uuid references auth.users(id),acknowledged_at timestamptz,
 unique(salon_id,conversation_id,operation,kind),check((acknowledged_by is null)=(acknowledged_at is null))
);
create index cleaning_owner_work_queue on public.cleaning_owner_work(salon_id,created_at desc);
create table public.cleaning_turn_plans(
 turn_id uuid primary key references public.inbox_chat_turns(id),salon_id uuid not null references public.salons(id),
 conversation_id uuid not null references public.conversations(id),generation bigint not null,plan jsonb not null,
 check(jsonb_typeof(plan)='object' and octet_length(plan::text)<=16000)
);
alter table public.cleaning_owner_work enable row level security;
alter table public.cleaning_turn_plans enable row level security;
revoke all on public.cleaning_owner_work,public.cleaning_turn_plans from public,anon,authenticated,service_role;
create function public.cleaning_launch_action(p_salon uuid,p_conversation uuid,p_action text,p_payload jsonb default '{}',p_actor uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare w public.cleaning_owner_work;t public.inbox_chat_turns;s public.inbox_chat_sessions;h public.inbox_handling;m public.message_logs;
begin
 if p_salon is null then raise exception 'CLEANING_SCOPE_REQUIRED';end if;
 if p_conversation is not null and not exists(select 1 from public.conversations where id=p_conversation and salon_id=p_salon) then raise exception 'CLEANING_SCOPE_REQUIRED';end if;
 if p_action in('list','acknowledge') then
  if p_actor is null or not exists(select 1 from public.admin_users where user_id=p_actor) or not exists(select 1 from public.salon_users where user_id=p_actor and salon_id=p_salon) then raise exception 'CLEANING_ADMIN_REQUIRED';end if;
  if p_action='acknowledge' then
   update public.cleaning_owner_work set acknowledged_by=coalesce(acknowledged_by,p_actor),acknowledged_at=coalesce(acknowledged_at,clock_timestamp()) where id=(p_payload->>'id')::uuid and salon_id=p_salon and (p_conversation is null or conversation_id=p_conversation) returning * into w;
   if not found then raise exception 'CLEANING_WORK_NOT_FOUND';end if;return to_jsonb(w);
  end if;
  return jsonb_build_object('items',coalesce((select jsonb_agg(to_jsonb(x)) from (select * from public.cleaning_owner_work where salon_id=p_salon and (p_conversation is null or conversation_id=p_conversation) order by created_at desc limit 100)x),'[]'::jsonb),
   'bookings',coalesce((select jsonb_agg(to_jsonb(x)) from (select id,conversation_id,operation_id,status,provider_reference,created_at from public.cleaning_booking_terms where salon_id=p_salon and status in('reserved','uncertain') and (p_conversation is null or conversation_id=p_conversation) order by created_at desc limit 100)x),'[]'::jsonb));
 end if;
 if p_actor is not null or p_conversation is null then raise exception 'CLEANING_SCOPE_REQUIRED';end if;
 if p_action='record' then
  insert into public.cleaning_owner_work(salon_id,conversation_id,operation,kind,code) values(p_salon,p_conversation,(p_payload->>'operation')::uuid,p_payload->>'kind',p_payload->>'code')
  on conflict(salon_id,conversation_id,operation,kind) do update set code=cleaning_owner_work.code returning * into w;return to_jsonb(w);
 end if;
 -- Same lock order as pricing/approval prevents stale plan or address persistence.
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cleaning:'||p_salon::text,0));
 select * into h from public.inbox_handling where salon_id=p_salon and conversation_id=p_conversation for update;
 if not found or h.mode<>'ai' or h.suppressed or not h.consent_verified or h.generation<>(p_payload->>'generation')::bigint then raise exception 'CLEANING_SESSION_REQUIRED';end if;
 select * into s from public.inbox_chat_sessions where conversation_id=p_conversation and generation=h.generation and status='ready';
 if not found then raise exception 'CLEANING_SESSION_REQUIRED';end if;
 select * into t from public.inbox_chat_turns where session_id=s.id and status='running' and revision=h.revision;
 if not found or (p_payload ? 'turn_id' and t.id<>(p_payload->>'turn_id')::uuid) then raise exception 'CLEANING_TURN_REQUIRED';end if;
 if p_action='context' then
  select * into m from public.message_logs where id=t.message_id and conversation_id=p_conversation and salon_id=p_salon and direction='inbound' and twilio_message_sid is not null;
  return jsonb_build_object('turn_id',t.id,'session_id',s.id,'message',case when m.id is not null then jsonb_build_object('id',m.id,'body',m.body) else null end);
 elsif p_action='plan_save' then
  insert into public.cleaning_turn_plans values(t.id,p_salon,p_conversation,h.generation,p_payload->'plan') on conflict(turn_id) do update set plan=excluded.plan;
  return jsonb_build_object('saved',true);
 elsif p_action='plan_get' then
  return (select plan from public.cleaning_turn_plans where turn_id=t.id and salon_id=p_salon and conversation_id=p_conversation and generation=h.generation);
 end if;
 raise exception 'CLEANING_INVALID_ACTION';
end$$;
revoke all on function public.cleaning_launch_action(uuid,uuid,text,jsonb,uuid) from public,anon,authenticated;
grant execute on function public.cleaning_launch_action(uuid,uuid,text,jsonb,uuid) to service_role;
create function public.cleaning_launch_generation(p_salon uuid,p_conversation uuid,p_session uuid) returns bigint
language sql security definer set search_path='' as $$
 select s.generation from public.inbox_chat_sessions s join public.inbox_handling h on h.conversation_id=s.conversation_id
 join public.conversations c on c.id=h.conversation_id and c.salon_id=h.salon_id
 where h.salon_id=p_salon and h.conversation_id=p_conversation and s.id=p_session and s.status='ready'
 and s.generation=h.generation and h.mode='ai' and not h.suppressed and h.consent_verified;
$$;
revoke all on function public.cleaning_launch_generation(uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function public.cleaning_launch_generation(uuid,uuid,uuid) to service_role;
commit;
