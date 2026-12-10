-- INBOX project only. Additive; no activation, live seed, or provider action.
begin;
set local lock_timeout='5s';
create table public.cleaning_completed_visits(
 booking_id uuid primary key references public.cleaning_booking_terms(id),
 salon_id uuid not null references public.salons(id),customer text not null,
 completed_at timestamptz not null,recorded_at timestamptz not null default clock_timestamp(),
 recorded_by uuid not null references auth.users(id),
 evidence text not null check(evidence='owner_verified_service_completed')
);
create index cleaning_visit_customer on public.cleaning_completed_visits(salon_id,customer,completed_at);
create table public.cleaning_booking_capacity(
 booking_id uuid primary key references public.cleaning_booking_terms(id),
 travel_before integer not null check(travel_before between 0 and 1440),
 travel_after integer not null check(travel_after between 0 and 1440)
);
alter table public.cleaning_booking_capacity enable row level security;
revoke all on public.cleaning_booking_capacity from public,anon,authenticated,service_role;
create index cleaning_capacity_day on public.cleaning_booking_terms(salon_id,start_at);
alter table public.cleaning_completed_visits enable row level security;
revoke all on public.cleaning_completed_visits from public,anon,authenticated,service_role;
alter function public.cleaning_launch_action(uuid,uuid,text,jsonb,uuid) rename to cleaning_launch_before_visits;
revoke all on function public.cleaning_launch_before_visits(uuid,uuid,text,jsonb,uuid) from public,anon,authenticated,service_role;
create function public.cleaning_launch_action(p_salon uuid,p_conversation uuid,p_action text,p_payload jsonb default '{}',p_actor uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb;b public.cleaning_booking_terms;c public.conversations;prompt text;
begin
 if p_salon is null then raise exception 'CLEANING_SCOPE_REQUIRED';end if;
 if p_conversation is not null then
  select * into c from public.conversations where id=p_conversation and salon_id=p_salon;
  if not found then raise exception 'CLEANING_SCOPE_REQUIRED';end if;
 end if;
 if p_action in('visit_count','complete_visit') then
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cleaning:'||p_salon::text,0));
  if p_action='visit_count' then
   if p_actor is not null or c.customer_number is null or c.customer_number !~ '^\+[1-9][0-9]{7,14}$' then raise exception 'CLEANING_SCOPE_REQUIRED';end if;
   return jsonb_build_object('completed_visits',(select count(*) from public.cleaning_completed_visits where salon_id=p_salon and customer=c.customer_number and completed_at<=clock_timestamp()));
  end if;
  if p_actor is null or not exists(select 1 from public.admin_users where user_id=p_actor) or not exists(select 1 from public.salon_users where user_id=p_actor and salon_id=p_salon) then raise exception 'CLEANING_ADMIN_REQUIRED';end if;
  if p_payload->>'confirmed' is distinct from 'true' or p_payload->>'evidence' is distinct from 'owner_verified_service_completed' then raise exception 'CLEANING_COMPLETION_EVIDENCE_REQUIRED';end if;
  select * into b from public.cleaning_booking_terms where id=(p_payload->>'id')::uuid and salon_id=p_salon and (p_conversation is null or conversation_id=p_conversation);
  if not found or b.status<>'confirmed' or nullif(b.provider_reference,'') is null or b.end_at>clock_timestamp() then raise exception 'CLEANING_COMPLETION_NOT_ELIGIBLE';end if;
  select * into c from public.conversations where id=b.conversation_id and salon_id=p_salon;
  if c.customer_number is null or c.customer_number !~ '^\+[1-9][0-9]{7,14}$' then raise exception 'CLEANING_SCOPE_REQUIRED';end if;
  insert into public.cleaning_completed_visits(booking_id,salon_id,customer,completed_at,recorded_by,evidence)
   values(b.id,p_salon,c.customer_number,clock_timestamp(),p_actor,'owner_verified_service_completed') on conflict(booking_id) do nothing;
  return (select to_jsonb(v)-'customer' from public.cleaning_completed_visits v where booking_id=b.id);
 end if;
 result:=public.cleaning_launch_before_visits(p_salon,p_conversation,p_action,p_payload,p_actor);
 if p_action='list' then
  result:=result||jsonb_build_object('completed_visits',coalesce((select jsonb_agg(to_jsonb(v)-'customer') from public.cleaning_completed_visits v join public.cleaning_booking_terms t on t.id=v.booking_id where v.salon_id=p_salon and (p_conversation is null or t.conversation_id=p_conversation)),'[]'::jsonb),
   'completion_candidates',coalesce((select jsonb_agg(to_jsonb(x)) from (select id,conversation_id,end_at from public.cleaning_booking_terms t where salon_id=p_salon and status='confirmed' and end_at<=clock_timestamp() and (p_conversation is null or conversation_id=p_conversation) and not exists(select 1 from public.cleaning_completed_visits v where v.booking_id=t.id) order by end_at desc limit 100)x),'[]'::jsonb));
 elsif p_action='context' and result->'message'->>'id' is not null then
  -- Only the latest outbound, successfully delivered before this inbound, may
  -- supply context for a bare count/yes/no. Uncertain delivery fails closed.
  select p.plan->>'body' into prompt from public.message_logs m
   join public.inbox_outbox o on o.message_log_id=m.id
   join public.cleaning_turn_plans p on p.turn_id=o.chat_turn_id and p.salon_id=m.salon_id and p.conversation_id=m.conversation_id
   where m.salon_id=p_salon and m.conversation_id=p_conversation and m.direction='outbound'
    and (p.plan->>'scope_revision')::bigint=(select revision from public.cleaning_quote_scopes where salon_id=p_salon and conversation_id=p_conversation)
    and o.status='delivered' and not o.delivery_conflict and p.generation=(p_payload->>'generation')::bigint
    and m.id=(select id from public.message_logs where salon_id=p_salon and conversation_id=p_conversation and direction='outbound' order by created_at desc,id desc limit 1)
    and m.created_at<(select created_at from public.message_logs where id=(result->'message'->>'id')::uuid);
  result:=result||jsonb_build_object('question',prompt);
 end if;
 return result;
end$$;
revoke all on function public.cleaning_launch_action(uuid,uuid,text,jsonb,uuid) from public,anon,authenticated;
grant execute on function public.cleaning_launch_action(uuid,uuid,text,jsonb,uuid) to service_role;

-- Serialize all reservations for the single-cleaner tenant. The wrapped call
-- checks actual approval/STOP/takeover/idempotency first. A failed capacity check
-- rolls back its reservation. Uncertain reservations continue occupying capacity.
alter function public.cleaning_pricing_action(uuid,text,jsonb,uuid) rename to cleaning_pricing_before_capacity;
revoke all on function public.cleaning_pricing_before_capacity(uuid,text,jsonb,uuid) from public,anon,authenticated,service_role;
create function public.cleaning_pricing_action(p_salon uuid,p_action text,p_payload jsonb default '{}',p_actor uuid default null)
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
 if (select count(*) from public.cleaning_booking_terms where salon_id=p_salon and start_at>=day_start and start_at<day_end)>(s->>'maximumJobsPerDay')::integer then raise exception 'CLEANING_DAILY_CAPACITY';end if;
 gap:=greatest(0,(s->>'minimumGapMinutes')::integer);
 if coalesce(p_payload->'capacity_evidence'->>'travelBeforeMinutes','') !~ '^[0-9]{1,4}$' or coalesce(p_payload->'capacity_evidence'->>'travelAfterMinutes','') !~ '^[0-9]{1,4}$' then raise exception 'CLEANING_SCHEDULING_EVIDENCE_REQUIRED';end if;
 v_travel_before:=(p_payload->'capacity_evidence'->>'travelBeforeMinutes')::integer;v_travel_after:=(p_payload->'capacity_evidence'->>'travelAfterMinutes')::integer;
 insert into public.cleaning_booking_capacity values(b.id,v_travel_before,v_travel_after);
 if exists(select 1 from public.cleaning_booking_terms t left join public.cleaning_booking_capacity tc on tc.booking_id=t.id where t.salon_id=p_salon and t.id<>b.id and t.start_at<b.end_at+make_interval(mins=>greatest(gap,v_travel_after,coalesce(tc.travel_before,0))) and t.end_at>b.start_at-make_interval(mins=>greatest(gap,v_travel_before,coalesce(tc.travel_after,0)))) then raise exception 'CLEANING_CAPACITY_CONFLICT';end if;
 return r;
end$$;
revoke all on function public.cleaning_pricing_action(uuid,text,jsonb,uuid) from public,anon,authenticated;
grant execute on function public.cleaning_pricing_action(uuid,text,jsonb,uuid) to service_role;
commit;
