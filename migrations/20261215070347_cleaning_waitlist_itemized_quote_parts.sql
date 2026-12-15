-- Ordered itemized quote delivery using the existing controlled outbox.
-- No tenant, consent, pricing or provider activation changes.
begin;
set local lock_timeout='5s';
create table public.cleaning_quote_message_parts(
 presentation_id uuid not null references public.cleaning_customer_presentations(id),
 part_number integer not null check(part_number between 1 and 8),
 outbox_id uuid not null unique references public.inbox_outbox(id),
 delivered_at timestamptz,
 primary key(presentation_id,part_number)
);
alter table public.cleaning_quote_message_parts enable row level security;
revoke all on public.cleaning_quote_message_parts from public,anon,authenticated,service_role;
alter function public.cleaning_customer_evidence_action(uuid,uuid,bigint,text,jsonb) rename to cleaning_evidence_before_parts;
revoke all on function public.cleaning_evidence_before_parts(uuid,uuid,bigint,text,jsonb) from public,anon,authenticated,service_role;
create function public.cleaning_customer_evidence_action(p_salon uuid,p_conversation uuid,p_generation bigint,p_action text,p_payload jsonb default '{}') returns jsonb
language plpgsql security definer set search_path='' as $$
declare result jsonb;parts jsonb:=p_payload->'parts';n integer;j integer;pid uuid;lastbox public.inbox_outbox;oid uuid;op uuid;msg uuid;at timestamptz;existing jsonb;
begin
 if p_action='present' and parts is not null then
  if p_payload->>'kind'<>'quote' or jsonb_typeof(parts)<>'array' or jsonb_array_length(parts) not between 2 and 8 then raise exception 'CLEANING_INVALID_PRESENTATION';end if;
  n:=jsonb_array_length(parts);
  if exists(select 1 from jsonb_array_elements(parts) x where jsonb_typeof(x)<>'string' or length(btrim(x#>>'{}')) not between 1 and 1600) then raise exception 'CLEANING_INVALID_PRESENTATION';end if;
  -- Existing function enforces current quote/scope/session/consent/tenant before
  -- any child rows are inserted. Its final body is the actual approval prompt.
  result:=public.cleaning_evidence_before_parts(p_salon,p_conversation,p_generation,p_action,jsonb_set(p_payload-'parts','{body}',parts->(n-1)));
  pid:=(result->>'id')::uuid;
  select jsonb_agg(o.body order by qp.part_number) into existing from public.cleaning_quote_message_parts qp join public.inbox_outbox o on o.id=qp.outbox_id where qp.presentation_id=pid;
  if existing is not null then
   if existing<>parts then raise exception 'CLEANING_IDEMPOTENCY_CONFLICT';end if;
   return result||jsonb_build_object('part_count',n);
  end if;
  select * into lastbox from public.inbox_outbox where id=(result->>'outbox_id')::uuid;
  if lastbox.status<>'queued' then raise exception 'CLEANING_PRESENTATION_REQUIRED';end if;
  at:=clock_timestamp();
  for j in 1..n loop
   if j=n then oid:=lastbox.id;msg:=lastbox.message_log_id;
   else
    op:=md5(lastbox.operation::text||':quote-part:'||j::text)::uuid;
    perform public.inbox_control_action(p_salon,p_conversation,'queue_ai',jsonb_build_object('operation',op,'generation',p_generation,'body',parts->>(j-1)));
    select id,message_log_id into oid,msg from public.inbox_outbox where conversation_id=p_conversation and operation=op;
    if oid is null then raise exception 'CLEANING_HANDLING_BLOCKED';end if;
    update public.inbox_outbox set chat_session_id=lastbox.chat_session_id,chat_turn_id=lastbox.chat_turn_id where id=oid;
   end if;
   update public.inbox_outbox set created_at=at+make_interval(secs=>j*0.000001) where id=oid;
   update public.message_logs set created_at=at+make_interval(secs=>j*0.000001) where id=msg;
   insert into public.cleaning_quote_message_parts values(pid,j,oid,null);
  end loop;
  return result||jsonb_build_object('part_count',n);
 end if;
 result:=public.cleaning_evidence_before_parts(p_salon,p_conversation,p_generation,p_action,p_payload);
 if p_action in('read','accept','approve','operation') then
  select p.id into pid from public.cleaning_customer_presentations p join public.inbox_outbox o on o.id=p.outbox_id
   where p.salon_id=p_salon and p.conversation_id=p_conversation and o.message_log_id=(select id from public.message_logs where salon_id=p_salon and conversation_id=p_conversation and direction='outbound' order by created_at desc,id desc limit 1);
  if exists(select 1 from public.cleaning_quote_message_parts qp join public.inbox_outbox o on o.id=qp.outbox_id where qp.presentation_id=pid and (o.status<>'delivered' or o.delivery_conflict or qp.delivered_at is null))
   or exists(select 1 from public.cleaning_quote_message_parts qp where qp.presentation_id=pid and qp.delivered_at >= (select created_at from public.message_logs where salon_id=p_salon and conversation_id=p_conversation and direction='inbound' order by created_at desc,id desc limit 1)) then raise exception 'CLEANING_DELIVERY_UNCONFIRMED';end if;
 end if;
 return result;
end $$;
revoke all on function public.cleaning_customer_evidence_action(uuid,uuid,bigint,text,jsonb) from public,anon,authenticated;
grant execute on function public.cleaning_customer_evidence_action(uuid,uuid,bigint,text,jsonb) to service_role;

alter function public.inbox_control_action(uuid,uuid,text,jsonb) rename to inbox_control_before_quote_parts;
revoke all on function public.inbox_control_before_quote_parts(uuid,uuid,text,jsonb) from public,anon,authenticated,service_role;
create function public.inbox_control_action(p_salon uuid,p_conversation uuid,p_action text,p_payload jsonb default '{}') returns jsonb
language plpgsql security definer set search_path='' as $$
declare part public.cleaning_quote_message_parts;
begin
 if p_action='claim' and p_payload->>'kind'='send' then
  perform 1 from public.inbox_handling where salon_id=p_salon and conversation_id=p_conversation for update;
  select qp.* into part from public.cleaning_quote_message_parts qp join public.inbox_outbox o on o.id=qp.outbox_id join public.inbox_handling h on h.conversation_id=o.conversation_id where h.salon_id=p_salon and o.conversation_id=p_conversation and o.operation=(p_payload->>'operation')::uuid;
  if found and exists(select 1 from public.cleaning_quote_message_parts qp join public.inbox_outbox o on o.id=qp.outbox_id where qp.presentation_id=part.presentation_id and qp.part_number<part.part_number and (o.status<>'delivered' or o.delivery_conflict)) then return '{"claimed":false,"reason":"prior_quote_part_unconfirmed"}';end if;
 end if;
 return public.inbox_control_before_quote_parts(p_salon,p_conversation,p_action,p_payload);
end $$;
revoke all on function public.inbox_control_action(uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.inbox_control_action(uuid,uuid,text,jsonb) to service_role;
create function public.cleaning_quote_part_delivered() returns trigger language plpgsql security definer set search_path='' as $$begin
 if new.status='delivered' and not new.delivery_conflict and new.provider_sid is not null then update public.cleaning_quote_message_parts set delivered_at=coalesce(delivered_at,clock_timestamp()) where outbox_id=new.id;end if;return new;
end $$;
revoke all on function public.cleaning_quote_part_delivered() from public,anon,authenticated,service_role;
create trigger cleaning_quote_part_delivered after update on public.inbox_outbox for each row execute function public.cleaning_quote_part_delivered();
commit;
