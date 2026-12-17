-- Only the service may reconcile a verified ended qualification.
-- No data backfill, task resolution, session creation, message or consent mutation.
begin;
set local lock_timeout='5s';
alter table public.inbox_chat_sessions
 add column provider_ended_at timestamptz,
 add column end_verified_at timestamptz;

create function public.cleaning_review_session(p_salon uuid,p_action text,p_payload jsonb default '{}')
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 target uuid; ended timestamptz; item record; items jsonb:='[]'; customer_phone text;
begin
 if p_action='confirm' then
  target:=(p_payload->>'session_id')::uuid;
  ended:=(p_payload->>'ended_at')::timestamptz;
  if target is null or ended is null or not isfinite(ended) or ended>clock_timestamp()
    or p_payload->>'provider_status' is distinct from 'ended' then return '{"closed":false}'; end if;
  -- Match the same locks and order as the authenticated intake. Never hold
  -- them across the Retell GET. Re-read eligibility after acquiring locks.
  perform 1 from public.cleaning_production_bindings where salon_id=p_salon for update;
  perform 1 from public.inbox_handling h join public.inbox_chat_sessions s using(conversation_id)
   join public.cleaning_waitlist_entries w on w.conversation_id=h.conversation_id
   where h.salon_id=p_salon and w.salon_id=p_salon and s.id=target for update of h,s,w;
  if not found then return '{"closed":false}';end if;
 elsif p_action='lookup' then
  customer_phone:=p_payload->>'phone';
  if customer_phone is null then return '[]';end if;
 elsif p_action is distinct from 'recent' then raise exception 'CLEANING_INVALID_RECONCILIATION';
 end if;
 for item in
  select s.id session_id,s.agent_id,s.agent_version,s.provider_chat_id chat_id,
   h.conversation_id,h.revision,h.generation,w.intake_id,s.created_at,
   w.status='interested' and w.update_consent_evidence is not null and w.response_message_id is not null as retained
  from public.inbox_handling h
  join public.inbox_chat_sessions s using(conversation_id,generation)
  join public.cleaning_waitlist_entries w using(salon_id,conversation_id,generation)
  join public.cleaning_intake_handoffs i using(salon_id,conversation_id,intake_id)
  join public.cleaning_production_bindings b using(salon_id)
  join public.cleaning_usage_policy u using(salon_id)
  join public.inbox_chat_bindings cb on cb.salon_id=h.salon_id and cb.tenant_id=s.tenant_id and cb.location_id=s.location_id
  where h.salon_id=p_salon and b.operating_mode='waitlist' and b.mode_revision=w.mode_revision
   and b.automation_enabled and b.consent_reviewed and cb.enabled and u.enabled and u.mode='daily'
   and h.mode='ai' and h.consent_verified and not h.suppressed and h.lease is null
   and w.stage in('collecting','review') and w.status<>'suppressed' and w.quote_id is null and w.quote_interest='not_asked'
   and i.status='completed' and i.eligible
   and s.status='ready' and s.provider_chat_id is not null and s.end_verified_at is null
   and (target is null or s.id=target) and (customer_phone is null or h.customer=customer_phone)
   and (p_action<>'recent' or exists(
    select 1 from public.cleaning_owner_work r join public.inbox_chat_turns t on t.id=r.operation
    where r.salon_id=p_salon and r.conversation_id=h.conversation_id and r.kind='owner_review'
     and t.session_id=s.id and r.created_at>clock_timestamp()-interval '10 minutes'))
   and not exists(select 1 from public.cleaning_intake_handoffs other where other.conversation_id=h.conversation_id and other.status in('pending','claimed','uncertain'))
   and not exists(select 1 from public.inbox_chat_sessions other where other.conversation_id=h.conversation_id and other.status in('creating','uncertain'))
   and not exists(select 1 from public.inbox_chat_turns t where t.conversation_id=h.conversation_id and t.status in('running','uncertain'))
   and not exists(select 1 from public.inbox_chat_tools a where a.conversation_id=h.conversation_id and a.status in('running','uncertain'))
   and not exists(select 1 from public.inbox_outbox o where o.conversation_id=h.conversation_id and (o.delivery_conflict or o.status in('queued','sending','uncertain','accepted','sent')))
   and not exists(select 1 from public.cleaning_booking_terms j where j.conversation_id=h.conversation_id and j.status in('reserved','uncertain'))
   and not exists(select 1 from public.message_logs m where m.conversation_id=h.conversation_id and m.direction='inbound' and m.created_at>=s.created_at
     and (m.created_at>ended or not exists(select 1 from public.inbox_chat_turns t where t.session_id=s.id and t.message_id=m.id and t.status='queued')))
   and exists(select 1 from public.inbox_outbox o where o.chat_session_id=s.id and o.status='delivered')
   order by s.created_at desc limit 10
 loop
  if target is null then items:=items||jsonb_build_array(to_jsonb(item)); continue;end if;
  if (to_jsonb(item) <@ p_payload) is not true or ended<item.created_at then return '{"closed":false}';end if;
  update public.inbox_chat_sessions set status='obsolete',provider_ended_at=ended,end_verified_at=clock_timestamp()
   where id=target and status='ready';
  if not found then raise exception 'CLEANING_STALE_SESSION';end if;
  -- Membership and price decisions are independent of the ended chat.
  -- Keep the provider time as the cutoff for any subsequent fresh form.
  update public.cleaning_waitlist_entries set stage=case when item.retained then 'enrolled' else 'review' end,
   updated_at=greatest(updated_at,ended)
   where conversation_id=item.conversation_id and salon_id=p_salon and intake_id=item.intake_id and generation=item.generation;
  if not found then raise exception 'CLEANING_STALE_SESSION';end if;
  return '{"closed":true}';
 end loop;
 if target is not null then return '{"closed":false}';end if;
 return items;
end $$;
revoke all on function public.cleaning_review_session(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.cleaning_review_session(uuid,text,jsonb) to service_role;

-- Do not interpret review itself as a terminal state. A distinct submission
-- can proceed only after an exact verified end, under the existing guards.
do $migration$
declare
 fn regprocedure:='public.cleaning_connection_before_restricted_readiness(uuid,text,jsonb)'::regprocedure;
 def text:=pg_get_functiondef(fn);
 anchor text:=$old$w.stage not in ('enrolled','declined') and not$old$;
begin
 if (select md5(replace(prosrc,chr(13),'')) from pg_proc where oid=fn) is distinct from 'fc15413e4d349294c42f78335276a9f0'
    or position(anchor in def)=0 then raise exception 'REVIEW_SESSION_PREREQUISITE';end if;
 execute replace(def,anchor,$new$w.stage not in ('enrolled','declined') and not
     (w.stage='review' and w.generation=h.generation and w.quote_id is null and exists(
       select 1 from public.inbox_chat_sessions prev where prev.conversation_id=h.conversation_id
       and prev.generation=h.generation and prev.status='obsolete' and prev.end_verified_at is not null
       and prev.provider_ended_at<completed)) and not$new$);
end $migration$;
commit;
