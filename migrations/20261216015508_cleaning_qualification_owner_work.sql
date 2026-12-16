-- Inbox only. Keep consent, evidence, authorizations and provider leases intact.
begin;
set local lock_timeout='5s';
alter table public.cleaning_owner_work
 add column superseded_at timestamptz,
 add column qualification_issue text;
create unique index cleaning_open_qualification_issue on public.cleaning_owner_work
 (salon_id,conversation_id,qualification_issue)
 where qualification_issue is not null and acknowledged_at is null and superseded_at is null;

-- The inner connection function sees returning leads before verified reconsent.
-- Only the final result can distinguish an exception from a normal handoff.
do $migration$
declare def text;
 early text:=$old$if r.status='review' then perform public.cleaning_launch_action(p_salon,h.conversation_id,'record',jsonb_build_object('kind','owner_review','code','REVIEW_REQUIRED','operation',r.intake_id));end if;$old$;
 tail text:=$old$return public.cleaning_connection_before_restricted_readiness(p_salon,p_action,p_payload);$old$;
 final_result text:=$new$
 declare outcome jsonb;
 begin
  outcome:=public.cleaning_connection_before_restricted_readiness(p_salon,p_action,p_payload);
  if p_action='ingest' then
   select * into r from public.cleaning_intake_handoffs
    where salon_id=p_salon and intake_id=(outcome->>'intake_id')::uuid;
   if r.status='review' and outcome->>'duplicate'='false' then
    perform public.cleaning_launch_action(p_salon,r.conversation_id,'record',
     jsonb_build_object('kind','owner_review','code','REVIEW_REQUIRED','operation',r.intake_id));
   elsif r.status='pending' and outcome->>'reconsent_verified'='true' then
    -- A verified START may finish after the form. Retire just its provisional
    -- review, without fabricating an owner acknowledgment or erasing evidence.
    update public.cleaning_owner_work set superseded_at=clock_timestamp()
     where salon_id=p_salon and conversation_id=r.conversation_id and operation=r.intake_id
      and kind='owner_review' and code='REVIEW_REQUIRED'
      and acknowledged_at is null and superseded_at is null;
   end if;
  end if;
  return outcome;
 end;
$new$;
begin
 def:=pg_get_functiondef('public.cleaning_connection_before_waitlist(uuid,text,jsonb)'::regprocedure);
 if position(early in def)=0 then raise exception 'CLEANING_INTAKE_TASK_PREREQUISITE';end if;
 execute replace(def,early,'');
 def:=pg_get_functiondef('public.cleaning_connection_action(uuid,text,jsonb)'::regprocedure);
 if position(tail in def)=0 then raise exception 'CLEANING_FINAL_INTAKE_PREREQUISITE';end if;
 execute replace(def,tail,final_result);
end $migration$;

-- Scope repeated requests to the actual chat session and server-selected
-- reason. Preserve operation-level idempotency for all other work, including
-- uncertain writes, delivery failures and distinct booking change requests.
do $migration$
declare def text;
 old_list text:='select * from public.cleaning_owner_work where salon_id=p_salon and (p_conversation is null or conversation_id=p_conversation) order by created_at desc limit 100';
 old_insert text:=$old$insert into public.cleaning_owner_work(salon_id,conversation_id,operation,kind,code) values(p_salon,p_conversation,(p_payload->>'operation')::uuid,p_payload->>'kind',p_payload->>'code')$old$;
 new_insert text:=$new$
  declare issue text; turn uuid:=(p_payload->>'operation')::uuid;
  begin
   if p_payload->>'kind'='owner_review' and p_payload->>'code' in ('REVIEW_REQUIRED','CUSTOMER_REQUEST') then
    select chat_turn.session_id::text||':'||(p_payload->>'code')||':'||
     case when p_payload->>'issue' ~ '^[a-z_]{1,64}$' then p_payload->>'issue'
          when r.escalated then 'interpretation_'||(r.result->>'intent') end
    into issue from public.inbox_chat_turns chat_turn
     left join public.cleaning_turn_interpretations r on r.turn_id=chat_turn.id
    where chat_turn.id=turn and chat_turn.conversation_id=p_conversation;
   end if;
   if issue is not null then
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('qualification:'||p_salon::text||':'||p_conversation::text||':'||issue,0));
    select * into w from public.cleaning_owner_work
     where salon_id=p_salon and conversation_id=p_conversation and kind='owner_review'
      and (operation=turn or (qualification_issue=issue and acknowledged_at is null and superseded_at is null))
     order by (operation=turn) desc limit 1 for update;
    if found then return to_jsonb(w);end if;
   end if;
   insert into public.cleaning_owner_work(salon_id,conversation_id,operation,kind,code,qualification_issue)
    values(p_salon,p_conversation,turn,p_payload->>'kind',p_payload->>'code',issue)
    on conflict(salon_id,conversation_id,operation,kind) do update set code=cleaning_owner_work.code returning * into w;
   return to_jsonb(w);
  end;
$new$;
begin
 def:=pg_get_functiondef('public.cleaning_launch_before_visits(uuid,uuid,text,jsonb,uuid)'::regprocedure);
 def:=replace(def,chr(13),'');
 old_insert:=old_insert||chr(10)||'  on conflict(salon_id,conversation_id,operation,kind) do update set code=cleaning_owner_work.code returning * into w;return to_jsonb(w);';
 if position(old_list in def)=0 or position(old_insert in def)=0 then raise exception 'CLEANING_WORK_PREREQUISITE';end if;
 execute replace(replace(def,old_insert,new_insert),old_list,replace(old_list,'where salon_id','where superseded_at is null and salon_id'));
end $migration$;
commit;
