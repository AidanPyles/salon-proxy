-- INBOX project only. Additive gate for the existing customer-evidence path.
-- No data rewrite, policy activation, provider operation or consent change.
begin;
set local lock_timeout='5s';
alter function public.cleaning_customer_evidence_action(uuid,uuid,bigint,text,jsonb)
 rename to cleaning_customer_evidence_before_delivery;
revoke all on function public.cleaning_customer_evidence_before_delivery(uuid,uuid,bigint,text,jsonb)
 from public,anon,authenticated,service_role;
create function public.cleaning_customer_evidence_action(p_salon uuid,p_conversation uuid,p_generation bigint,p_action text,p_payload jsonb default '{}') returns jsonb
language plpgsql security definer set search_path=pg_catalog,public as $$
declare result jsonb;
begin
 -- Original function retains tenant, consent, generation, scope, snapshot,
 -- latest-message and receipt checks and acquires the existing transaction lock.
 result:=public.cleaning_customer_evidence_before_delivery(p_salon,p_conversation,p_generation,p_action,p_payload);
 if p_action in ('read','accept','approve','operation') and not exists(
  select 1 from public.inbox_outbox o join public.cleaning_customer_presentations p on p.outbox_id=o.id
  where p.salon_id=p_salon and p.conversation_id=p_conversation
   and o.status='delivered' and not o.delivery_conflict
   and o.message_log_id=(select m.id from public.message_logs m
    where m.salon_id=p_salon and m.conversation_id=p_conversation and m.direction='outbound'
    order by m.created_at desc,m.id desc limit 1)
 ) then
  -- This exception rolls back any accept/approve mutation in the wrapped call.
  -- A delayed callback can resolve delivery evidence; never resend the prompt.
  raise exception 'CLEANING_DELIVERY_UNCONFIRMED';
 end if;
 return result;
end$$;
revoke all on function public.cleaning_customer_evidence_action(uuid,uuid,bigint,text,jsonb)
 from public,anon,authenticated,service_role;
grant execute on function public.cleaning_customer_evidence_action(uuid,uuid,bigint,text,jsonb) to service_role;
commit;
