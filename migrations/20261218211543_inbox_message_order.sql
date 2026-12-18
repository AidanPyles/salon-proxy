-- Derived at read time, so old threads need no backfill. The caller's RLS on
-- both base tables applies. Neither reading a thread nor updating delivery
-- metadata can change the timestamp of its last message.
set local lock_timeout = '3s';
create index inbox_latest_thread_message
 on public.message_logs (salon_id,conversation_id,created_at desc nulls last,id desc);
create index inbox_legacy_message_number
 on public.message_logs (salon_id,(case when direction='inbound' then from_number else to_number end),created_at desc nulls last,id desc)
 where conversation_id is null;

create view public.inbox_conversation_list with (security_invoker=true) as
select c.*, coalesce(latest.created_at,c.created_at) as thread_at,
       latest.id as latest_message_id,latest.body as latest_body,
       latest.direction as latest_direction,latest.send_status as latest_send_status,
       latest.failure_reason as latest_failure_reason
from public.conversations c
left join lateral (
 select m.id,m.created_at,m.body,m.direction,m.send_status,m.failure_reason
 from public.message_logs m
 where m.salon_id=c.salon_id and m.created_at is not null
   and (m.conversation_id=c.id or
        (m.conversation_id is null and
         (case when m.direction='inbound' then m.from_number else m.to_number end)=c.customer_number))
 order by m.created_at desc nulls last,m.id desc limit 1
) latest on true;
revoke all on public.inbox_conversation_list from public,anon,authenticated;
grant select on public.inbox_conversation_list to authenticated;
