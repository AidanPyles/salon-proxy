-- INBOX project only. Additive, dormant until explicitly wired by the backend.
-- Requires controlled messaging, chat sessions and cleaning_pricing_versions.
begin;
set local lock_timeout='5s';
create table public.cleaning_customer_presentations(
 id uuid primary key default gen_random_uuid(),salon_id uuid not null,conversation_id uuid not null references public.conversations(id),
 quote_id uuid not null,kind text not null check(kind in('quote','booking')),generation bigint not null,
 quote_snapshot jsonb not null,slots jsonb not null,body text not null,
 outbox_id uuid not null unique references public.inbox_outbox(id),available_at timestamptz,
 created_at timestamptz not null default clock_timestamp(),
 foreign key(salon_id,quote_id) references public.cleaning_quotes(salon_id,id)
);
create index cleaning_presentations_conversation on public.cleaning_customer_presentations(salon_id,conversation_id,created_at desc);
create table public.cleaning_customer_approval_evidence(
 approval_id uuid primary key references public.cleaning_quote_approvals(id),
 presentation_id uuid not null references public.cleaning_customer_presentations(id),
 generation bigint not null,message_id uuid not null references public.message_logs(id),
 message_body text not null,decision_version text not null check(decision_version='conservative-en-v1')
);
-- Provider acceptance timestamp, not queue time. Delayed/duplicate callbacks never
-- move it backwards. Failed/uncertain deliveries are excluded at evidence read.
create function public.cleaning_presentation_sent() returns trigger language plpgsql security definer set search_path=pg_catalog,public as $$begin
 if new.status in('accepted','sent','delivered') and new.provider_sid is not null then
  update public.cleaning_customer_presentations set available_at=coalesce(available_at,clock_timestamp()) where outbox_id=new.id;
 end if;return new;end$$;
create trigger cleaning_presentation_sent after update on public.inbox_outbox for each row execute function public.cleaning_presentation_sent();
create function public.cleaning_quote_evidence_snapshot(q public.cleaning_quotes) returns jsonb language sql immutable set search_path=pg_catalog as $$
 select jsonb_build_object('id',q.id,'version_id',q.version_id,'scope_revision',q.scope_revision,'terms',q.terms,'expires_at',q.expires_at);
$$;
-- Service-role only, same scope/generation checks as Inbox. No public tool body can
-- select tenant, customer text, author, or delivery evidence.
create function public.cleaning_customer_evidence_action(p_salon uuid,p_conversation uuid,p_generation bigint,p_action text,p_payload jsonb default '{}') returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare h public.inbox_handling;q public.cleaning_quotes;p public.cleaning_customer_presentations;o public.inbox_outbox;
 m public.message_logs;t public.inbox_chat_turns;cs public.inbox_chat_sessions;latest_out uuid;slot_data jsonb;item jsonb;slot public.cleaning_quote_slots;result jsonb;a public.cleaning_quote_approvals;ev public.cleaning_customer_approval_evidence;
begin
 perform pg_advisory_xact_lock(hashtextextended('cleaning:'||p_salon::text,0));
 select * into h from public.inbox_handling where salon_id=p_salon and conversation_id=p_conversation for update;
 if not found or h.mode<>'ai' or h.suppressed or not h.consent_verified or h.generation is distinct from p_generation then raise exception 'CLEANING_HANDLING_BLOCKED';end if;
 if not exists(select 1 from public.inbox_control_bindings where salon_id=p_salon and enabled) then raise exception 'CLEANING_HANDLING_BLOCKED';end if;
 if p_action='operation' then
  select * into a from public.cleaning_quote_approvals where id=(p_payload->>'approval_id')::uuid;
  select * into ev from public.cleaning_customer_approval_evidence where approval_id=a.id;
  if ev.approval_id is null then raise exception 'CLEANING_CUSTOMER_EVIDENCE_REQUIRED';end if;
  select * into q from public.cleaning_quotes where id=a.quote_id and salon_id=p_salon and conversation_id=p_conversation;
 else select * into q from public.cleaning_quotes where id=(p_payload->>'quote_id')::uuid and salon_id=p_salon and conversation_id=p_conversation;end if;
 if q.id is null then raise exception 'CLEANING_NOT_FOUND';end if;
 if q.status not in('issued','accepted','booked') or q.expires_at<=clock_timestamp() or q.scope_revision is distinct from (select revision from public.cleaning_quote_scopes where salon_id=p_salon and conversation_id=p_conversation) then raise exception 'CLEANING_STALE_QUOTE';end if;
 if p_action='present' then
  if p_payload->'quote_snapshot' is distinct from public.cleaning_quote_evidence_snapshot(q) then raise exception 'CLEANING_STALE_QUOTE';end if;
  slot_data='[]';
  for item in select value from jsonb_array_elements(p_payload->'slots') loop
   select * into slot from public.cleaning_quote_slots where id=(item->>'id')::uuid and quote_id=q.id;
   if not found or item is distinct from jsonb_build_object('id',slot.id,'start_at',slot.start_at,'end_at',slot.end_at) then raise exception 'CLEANING_SLOT_REQUIRED';end if;
   slot_data=slot_data||jsonb_build_array(item);
  end loop;
  if (p_payload->>'kind'='quote' and jsonb_array_length(slot_data)<>0) or (p_payload->>'kind'='booking' and (q.status<>'accepted' or jsonb_array_length(slot_data) not between 1 and 10)) then raise exception 'CLEANING_INVALID_PRESENTATION';end if;
  select ct.* into t from public.inbox_chat_turns ct join public.inbox_chat_sessions ss on ss.id=ct.session_id
   where ct.id=(p_payload->>'operation')::uuid and ct.conversation_id=p_conversation and ct.revision=h.revision and ss.generation=p_generation and ss.status='ready';
  if t.id is null then raise exception 'CLEANING_ACTIVE_TURN_REQUIRED';end if;
  perform public.inbox_chat_action(p_salon,p_conversation,'turn_finish',jsonb_build_object('session_id',t.session_id,'turn_id',t.id,'body',p_payload->>'body'));
  select * into o from public.inbox_outbox where conversation_id=p_conversation and operation=(p_payload->>'operation')::uuid;
  if o.id is null or o.generation<>p_generation or o.actor<>'ai' then raise exception 'CLEANING_HANDLING_BLOCKED';end if;
  select * into p from public.cleaning_customer_presentations where outbox_id=o.id;
  if found then
   if p.quote_id<>q.id or p.kind<>p_payload->>'kind' or p.slots<>slot_data or p.body<>p_payload->>'body' then raise exception 'CLEANING_IDEMPOTENCY_CONFLICT';end if;
  else
   insert into public.cleaning_customer_presentations(salon_id,conversation_id,quote_id,kind,generation,quote_snapshot,slots,body,outbox_id)
    values(p_salon,p_conversation,q.id,p_payload->>'kind',p_generation,public.cleaning_quote_evidence_snapshot(q),slot_data,p_payload->>'body',o.id) returning * into p;
  end if;
  return to_jsonb(p);
 end if;
 select id into latest_out from public.message_logs where salon_id=p_salon and conversation_id=p_conversation and direction='outbound' order by created_at desc,id desc limit 1;
 select cp.* into p from public.cleaning_customer_presentations cp join public.inbox_outbox io on io.id=cp.outbox_id where cp.salon_id=p_salon and cp.conversation_id=p_conversation and io.message_log_id=latest_out;
 if p.id is null or p.quote_id<>q.id or p.generation<>p_generation or p.quote_snapshot<>public.cleaning_quote_evidence_snapshot(q) or p.available_at is null then raise exception 'CLEANING_PRESENTATION_REQUIRED';end if;
 select * into o from public.inbox_outbox where id=p.outbox_id;
 if o.status not in('accepted','sent','delivered') or o.delivery_conflict or o.body<>p.body then raise exception 'CLEANING_PRESENTATION_REQUIRED';end if;
 select * into m from public.message_logs where salon_id=p_salon and conversation_id=p_conversation and direction='inbound' order by created_at desc,id desc limit 1;
 if m.id is null or m.from_number<>h.customer or m.created_at<=p.available_at or not exists(select 1 from public.inbox_inbound_receipts where conversation_id=p_conversation and provider_account=o.provider_account and provider_sid=m.twilio_message_sid) then raise exception 'CLEANING_CUSTOMER_EVIDENCE_REQUIRED';end if;
 -- Stored slot IDs and times must still match the presentation.
 for item in select value from jsonb_array_elements(p.slots) loop
  if not exists(select 1 from public.cleaning_quote_slots where id=(item->>'id')::uuid and quote_id=q.id and start_at=(item->>'start_at')::timestamptz and end_at=(item->>'end_at')::timestamptz) then raise exception 'CLEANING_SLOT_REQUIRED';end if;
 end loop;
 if p_action='read' then return jsonb_build_object('presentation',p,'message',jsonb_build_object('id',m.id,'body',m.body),'quote',q);end if;
 if p_action in('accept','approve') then
  if p.id is distinct from (p_payload->>'presentation_id')::uuid or m.id is distinct from (p_payload->>'message_id')::uuid or m.body is distinct from p_payload->>'message_body' then raise exception 'CLEANING_STALE_EVIDENCE';end if;
  if p_action='accept' then
   if p.kind<>'quote' then raise exception 'CLEANING_PRESENTATION_REQUIRED';end if;
   return public.cleaning_pricing_action(p_salon,'accept',jsonb_build_object('conversation_id',p_conversation,'quote_id',q.id,'message_id',m.id));
  end if;
  if p.kind<>'booking' or not exists(select 1 from jsonb_array_elements(p.slots) x where x->>'id'=p_payload->>'slot_id') then raise exception 'CLEANING_SLOT_REQUIRED';end if;
  result=public.cleaning_pricing_action(p_salon,'approve',jsonb_build_object('conversation_id',p_conversation,'quote_id',q.id,'slot_id',p_payload->>'slot_id','message_id',m.id));
  insert into public.cleaning_customer_approval_evidence values((result->>'id')::uuid,p.id,p_generation,m.id,m.body,'conservative-en-v1') on conflict(approval_id) do nothing;
  return result;
 end if;
 if p_action='operation' then
  if ev.presentation_id<>p.id or ev.generation<>p_generation or ev.message_id<>m.id or ev.message_body<>m.body then raise exception 'CLEANING_STALE_EVIDENCE';end if;
  return jsonb_build_object('operation_id',a.id); -- Approval UUID is the stable operation, never model-selected.
 end if;
 raise exception 'CLEANING_INVALID_ACTION';
end$$;
-- Recheck evidence under the reservation transaction, closing the adapter-to-book
-- race. Legacy synthetic fixtures without this adapter retain their old behavior.
create function public.cleaning_customer_booking_guard() returns trigger language plpgsql security definer set search_path=pg_catalog,public as $$
declare e public.cleaning_customer_approval_evidence;begin
 select * into e from public.cleaning_customer_approval_evidence where approval_id=new.operation_id;
 if found then perform public.cleaning_customer_evidence_action(new.salon_id,new.conversation_id,e.generation,'operation',jsonb_build_object('approval_id',e.approval_id));end if;
 return new;end$$;
create trigger cleaning_customer_booking_guard before insert on public.cleaning_booking_terms for each row execute function public.cleaning_customer_booking_guard();
alter table public.cleaning_customer_presentations enable row level security;
alter table public.cleaning_customer_approval_evidence enable row level security;
revoke all on public.cleaning_customer_presentations,public.cleaning_customer_approval_evidence from public,anon,authenticated,service_role;
revoke all on function public.cleaning_presentation_sent(),public.cleaning_quote_evidence_snapshot(public.cleaning_quotes),public.cleaning_customer_booking_guard(),public.cleaning_customer_evidence_action(uuid,uuid,bigint,text,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.cleaning_customer_evidence_action(uuid,uuid,bigint,text,jsonb) to service_role;
commit;
