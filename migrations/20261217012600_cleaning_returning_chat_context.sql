-- A distinct, authenticated returning form starts a fresh waitlist request.
-- Leave the entire transcript in Inbox. Retain the same context ceiling for
-- this request and the original conversation-wide check for every other path.
begin;
set local lock_timeout='5s';
do $migration$
declare
 fn regprocedure:='public.inbox_chat_before_reconsent(uuid,uuid,text,jsonb)'::regprocedure;
 def text:=pg_get_functiondef(fn);
 decl text:='v_result jsonb;v_history jsonb;v_operation uuid;';
 guard text:='if (select count(*)>100 from public.message_logs where conversation_id=h.conversation_id and salon_id=p_salon)';
 history text:='where ml.conversation_id=h.conversation_id and ml.salon_id=p_salon) x;';
begin
 if (select md5(replace(prosrc,chr(13),'')) from pg_proc where oid=fn) is distinct from '96a95df94f43989d9087a9f2d35cd215'
   or position(decl in def)=0 or position(guard in def)=0 or position(history in def)=0
 then raise exception 'RETURNING_CHAT_CONTEXT_PREREQUISITE';end if;
 def:=replace(def,decl,decl||' request_start timestamptz;');
 def:=replace(def,guard,$guard$
   -- Intake claim, generation and consent are established by the server.
   -- A caller cannot supply a timestamp or select its own context window.
   select i.created_at into request_start
   from public.cleaning_intake_handoffs i
   join public.cleaning_waitlist_entries w using (salon_id,conversation_id,intake_id)
   join public.cleaning_production_bindings binding using(salon_id)
   where i.salon_id=p_salon and i.conversation_id=h.conversation_id
     and binding.operating_mode='waitlist' and binding.automation_enabled and binding.consent_reviewed
     and i.status='claimed' and i.eligible and i.created_at is not null
     and i.initial_generation+1=h.generation and w.generation=h.generation
     and w.stage='collecting' and w.quote_id is null
     and (i.returning_revision is null or exists(select 1 from public.cleaning_waitlist_events e
       where e.salon_id=i.salon_id and e.conversation_id=i.conversation_id
         and e.operation=i.intake_id and e.outcome='returning_quote_request'));
   if (select count(*)>100 from public.message_logs where conversation_id=h.conversation_id
       and salon_id=p_salon and (request_start is null or created_at>=request_start))$guard$);
 def:=replace(def,history,'where ml.conversation_id=h.conversation_id and ml.salon_id=p_salon and (request_start is null or ml.created_at>=request_start)) x;');
 execute def;
end $migration$;
commit;
