-- Waitlist only. The null marker on older receipts is deliberate: no replay.
begin;
set local lock_timeout='5s';
alter table public.inbox_inbound_receipts add column waitlist_session uuid;
alter table public.inbox_chat_turns add column ordered_inputs uuid[], add column deferred_busy boolean not null default false,
 add column busy_retries uuid[] not null default '{}';
alter table public.cleaning_usage_attempts drop constraint cleaning_usage_attempts_status_check,
 add constraint cleaning_usage_attempts_status_check check(status in('reserved','accepted','uncertain','blocked','rejected_busy'));

do $migration$
declare
 f regprocedure; src text; anchor text;
begin
 -- Record the active session while holding the existing inbound lock. Use the
 -- time of serialization, not the start time of a contending transaction.
 f:='public.inbox_control_before_sms_disclosure(uuid,uuid,text,jsonb)'::regprocedure;
 select pg_get_functiondef(f) into src;
 if (select md5(replace(prosrc,chr(13),'')) from pg_proc where oid=f)<>'d929ec9a1478a1193f37de67271a15c1' then raise exception 'CONTROL_VERSION';end if;
 anchor:=$a$insert into public.message_logs(salon_id,conversation_id,direction,from_number,to_number,body,created_at,twilio_message_sid)$a$;
 if position(anchor in src)=0 then raise exception 'RECEIPT_VERSION';end if;
 src:=replace(src,anchor,$body$
   update public.inbox_inbound_receipts ir set waitlist_session=s.id
   from public.inbox_chat_sessions s join public.cleaning_production_bindings cb on cb.salon_id=p_salon and cb.operating_mode='waitlist'
   where ir.provider_account=b.provider_account and ir.provider_sid=p_payload->>'sid'
    and ir.conversation_id=h.conversation_id and s.conversation_id=h.conversation_id
    and s.generation=h.generation and s.status='ready' and h.mode='ai' and h.consent_verified and not h.suppressed
    and upper(btrim(v_body)) not in('STOP','STOPALL','UNSUBSCRIBE','CANCEL','END','QUIT','REVOKE','OPTOUT','HELP','START','UNSTOP')
    and p_payload->>'optout' is distinct from 'STOP';
   $body$||anchor);
 execute replace(src,$a$h.customer,b.sender,v_body,now(),p_payload->>'sid'$a$,
  $a$h.customer,b.sender,v_body,case when exists(select 1 from public.cleaning_production_bindings where salon_id=p_salon and operating_mode='waitlist') then clock_timestamp() else now() end,p_payload->>'sid'$a$);

 f:='public.inbox_chat_action(uuid,uuid,text,jsonb)'::regprocedure;
 if (select md5(replace(prosrc,chr(13),'')) from pg_proc where oid=f)<>'44ea4c47947644a3abb11a147410058e' then raise exception 'CHAT_VERSION';end if;
 src:=pg_get_functiondef(f);
 anchor:='return public.inbox_chat_before_reconsent(p_salon,p_conversation,p_action,p_payload);';
 if position(anchor in src)=0 then raise exception 'CHAT_PATH';end if;
 execute replace(src,anchor,$body$
 if p_action in ('turn_begin','fail','turn_finish') and exists(select 1 from public.cleaning_production_bindings where salon_id=p_salon and operating_mode='waitlist') then
  declare res jsonb; ids uuid[]; combined text; sid uuid:=(p_payload->>'session_id')::uuid; tid uuid; gen bigint;
  begin
   select generation into gen from public.inbox_handling where conversation_id=p_conversation and salon_id=p_salon for update;
   if p_action='turn_begin' and (p_payload->>'message_id')::uuid is distinct from
    (select id from public.message_logs where conversation_id=p_conversation and salon_id=p_salon and direction='inbound' order by created_at desc,id desc limit 1)
    then return '{"claimed":false,"status":"superseded"}';end if;
   if p_action='fail' then
    select t.id into tid from public.inbox_chat_turns t join public.inbox_chat_sessions s on s.id=t.session_id
     where t.session_id=sid and t.conversation_id=p_conversation and t.status='running' and s.generation=gen;
   end if;
   res:=public.inbox_chat_before_reconsent(p_salon,p_conversation,p_action,p_payload);
   if p_action='turn_begin' and res->>'claimed'='true' then
    tid:=(res->>'turn_id')::uuid;
    -- A turn is keyed by its newest inbound. Its ordered IDs refer to
    -- original, individually signed and deduplicated SMS records.
    select array_agg(m.id order by m.created_at,m.id),string_agg(m.body,chr(10) order by m.created_at,m.id)
     into ids,combined from public.message_logs m join public.inbox_inbound_receipts ir
      on ir.conversation_id=m.conversation_id and ir.provider_sid=m.twilio_message_sid
     where m.salon_id=p_salon and m.conversation_id=p_conversation and m.direction='inbound' and ir.waitlist_session=sid
      and not exists(select 1 from public.inbox_chat_turns x join public.message_logs last_m on last_m.id=x.message_id
       where x.session_id=sid and x.id<>tid and not x.deferred_busy and (last_m.created_at,last_m.id)>=(m.created_at,m.id));
    if cardinality(ids)>1 and ids[cardinality(ids)]=(p_payload->>'message_id')::uuid then
     update public.inbox_chat_turns set ordered_inputs=ids where id=tid;
     res:=res||jsonb_build_object('content',combined,'input_count',cardinality(ids));
    end if;
   elsif p_action='turn_finish' and res->>'discarded'='true' then
    select t.id into tid from public.inbox_chat_turns t join public.inbox_chat_sessions s on s.id=t.session_id
     where t.id=(p_payload->>'turn_id')::uuid and t.session_id=sid and s.generation=gen and t.status='discarded';
   end if;
   if p_action in ('fail','turn_finish') and tid is not null then
    insert into public.cleaning_owner_work(salon_id,conversation_id,operation,kind,code)
     values(p_salon,p_conversation,tid,'owner_review','TOOL_FAILED') on conflict do nothing;
   end if;
   return res;
  end;
 end if;
 return public.inbox_chat_before_reconsent(p_salon,p_conversation,p_action,p_payload);
 $body$);

 -- Reconstruct just the active batch for grounded fact extraction. Keep
 -- message.id and the original evidence rows untouched for consent checks.
 f:='public.cleaning_launch_action(uuid,uuid,text,jsonb,uuid)'::regprocedure;
 if (select md5(replace(prosrc,chr(13),'')) from pg_proc where oid=f)<>'c23923f141cc66e289f47aec33f4ee6c' then raise exception 'LAUNCH_VERSION';end if;
 src:=pg_get_functiondef(f);
 anchor:='return context||jsonb_build_object(''owner_change_requested''';
 if position(anchor in src)=0 then raise exception 'LAUNCH_PATH';end if;
 execute replace(src,anchor,$body$
  select context||coalesce((select jsonb_build_object('ordered_text',string_agg(m.body,chr(10) order by u.pos))
    from public.inbox_chat_turns t cross join lateral unnest(t.ordered_inputs) with ordinality u(mid,pos)
    join public.message_logs m on m.id=u.mid and m.salon_id=p_salon and m.conversation_id=p_conversation
    where t.id=(context->>'turn_id')::uuid and t.conversation_id=p_conversation and t.status='running'
    having count(*)>1),'{}'::jsonb) into context;
  $body$||anchor);

 -- A storage-busy refusal is definitive only for this specific completion.
 -- Authorize at most two fresh, single-use capacity reservations. Never
 -- release a prior charge, reuse its key, retry a send or create a new chat.
 f:='public.cleaning_usage_before_waitlist(uuid,uuid,text,jsonb,uuid)'::regprocedure;
 if (select md5(replace(prosrc,chr(13),'')) from pg_proc where oid=f)<>'418a09bec8b5149cab67ae42f19d8292' then raise exception 'USAGE_VERSION';end if;
 src:=pg_get_functiondef(f);
 anchor:=$a$if p_payload->>'status' not in('accepted','uncertain')$a$;
 if position(anchor in src)=0 then raise exception 'USAGE_FINISH_PATH';end if;
 src:=replace(src,anchor,$body$
  if k='completion' and p_payload->>'status'='rejected_busy' then
   update public.cleaning_usage_attempts set status='rejected_busy',finished_at=clock_timestamp()
    where salon_id=p_salon and kind=k and operation=op and conversation_id=p_conversation and status='reserved';
   update public.inbox_chat_turns t set busy_retries=array_append(t.busy_retries,gen_random_uuid())
    where t.conversation_id=p_conversation and t.status='running' and cardinality(t.busy_retries)<2
     and coalesce(t.busy_retries[cardinality(t.busy_retries)],t.id)=op
     and exists(select 1 from public.cleaning_production_bindings b where b.salon_id=p_salon and b.operating_mode='waitlist')
     and not exists(select 1 from public.cleaning_turn_interpretations i where i.turn_id=t.id)
     and not exists(select 1 from public.cleaning_turn_plans p where p.turn_id=t.id)
    returning t.busy_retries[cardinality(t.busy_retries)] into ref;
   return jsonb_build_object('retry_operation',ref);
  end if;
  $body$||anchor);
 anchor:=$a$elsif k='completion' then select id into ref from public.inbox_chat_turns where id=op and conversation_id=p_conversation and status='running';$a$;
 if position(anchor in src)=0 then raise exception 'USAGE_RESERVE_PATH';end if;
 execute replace(src,anchor,$body$
 elsif k='completion' then
  -- A newer normal SMS arrived during backoff. Only an explicit refusal
  -- without tool effects can release these inputs for the enlarged batch.
  update public.inbox_chat_turns t set status='discarded',deferred_busy=true
    from public.inbox_handling h,public.inbox_chat_sessions s
    where t.conversation_id=p_conversation and t.status='running'
     and t.message_id is not null and t.busy_retries[cardinality(t.busy_retries)]=op
     and h.salon_id=p_salon and h.conversation_id=p_conversation and h.mode='ai' and h.consent_verified
     and not h.suppressed and s.id=t.session_id and s.status='ready' and s.generation=h.generation
     and t.revision<h.revision and exists(select 1 from public.cleaning_production_bindings where salon_id=p_salon and operating_mode='waitlist')
     and not exists(select 1 from public.cleaning_turn_interpretations i where i.turn_id=t.id)
     and not exists(select 1 from public.cleaning_turn_plans p where p.turn_id=t.id)
     and exists(select 1 from public.inbox_inbound_receipts ir join public.message_logs m
      on m.conversation_id=ir.conversation_id and m.twilio_message_sid=ir.provider_sid
      where ir.waitlist_session=s.id and m.id=(select id from public.message_logs where conversation_id=p_conversation and direction='inbound' order by created_at desc,id desc limit 1)
       and m.id<>t.message_id);
  if found then return '{"allowed":false,"deferred_busy":true}';end if;
  select t.id into ref from public.inbox_chat_turns t
   where t.conversation_id=p_conversation and t.status='running' and
   (t.id=op or (t.busy_retries[cardinality(t.busy_retries)]=op
     and not exists(select 1 from public.cleaning_turn_interpretations i where i.turn_id=t.id)
     and not exists(select 1 from public.cleaning_turn_plans p where p.turn_id=t.id)
     and exists(select 1 from public.inbox_handling h join public.inbox_chat_sessions s on s.id=t.session_id
       join public.cleaning_production_bindings b on b.salon_id=h.salon_id and b.operating_mode='waitlist'
       where h.conversation_id=p_conversation and h.salon_id=p_salon and h.generation=s.generation
        and h.revision=t.revision and h.mode='ai' and h.consent_verified and not h.suppressed and h.lease is null and s.status='ready')));
 $body$);
end $migration$;
commit;
