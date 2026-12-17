-- Service-only, authenticated current turn. Explanations never issue a quote
-- or update the customer's approval, enrollment, visit count or scope.
begin;
set local lock_timeout='5s';
do $migration$
declare
 fn regprocedure:='public.cleaning_interpretation_action(uuid,uuid,bigint,text,jsonb)'::regprocedure;
 def text:=pg_get_functiondef(fn);
 anchor text:=$old$if p_action='get' then return case when found then to_jsonb(r) else null end;end if;$old$;
 counter text:='f:=case when changed then 0';
begin
 if (select md5(replace(prosrc,chr(13),'')) from pg_proc where oid=fn) is distinct from 'fe2c1f7a91039364390614e865340e5d'
    or position(anchor in def)=0 or position(counter in def)=0 then raise exception 'QUOTE_QUESTION_PREREQUISITE';end if;
 def:=replace(def,anchor,anchor||$new$
 if p_action='question_policy' then
  -- The exact issued version, even if a different version is active now.
  if r.message_id is distinct from (c->'message'->>'id')::uuid or r.escalated or r.result->>'intent' is distinct from 'question'
    or r.result->>'changed' is distinct from 'false' then raise exception 'CLEANING_MESSAGE_EVIDENCE_REQUIRED';end if;
  select jsonb_build_object('id',v.id,'policy',v.policy) into result
  from public.cleaning_waitlist_entries w
  join public.cleaning_quotes q on q.id=w.quote_id and q.conversation_id=w.conversation_id and q.salon_id=w.salon_id
  join public.cleaning_policy_versions v on v.id=q.version_id and v.salon_id=q.salon_id
  join public.cleaning_quote_scopes qs on qs.conversation_id=w.conversation_id and qs.salon_id=w.salon_id
  where w.salon_id=p_salon and w.conversation_id=p_conversation and w.generation=p_generation
   and w.stage='quote_interest' and w.quote_interest='pending' and q.id=(p_payload->>'quote_id')::uuid
   and q.status='issued' and q.expires_at>clock_timestamp() and q.terms->>'quote_only'='true'
   and q.scope_revision=qs.revision and q.scope_revision=r.scope_revision;
  if not found then raise exception 'CLEANING_STALE_QUOTE';end if;
  return result;
 end if;
$new$);
 -- Answerable quote questions are successful interpretations. Do not count
 -- them as repeated failures. Unclear replies keep the existing review rule.
 execute replace(def,counter,$new$f:=case when changed or (
  result->>'intent'='question' and result->>'topic' in ('compare_services','service_scope','price_breakdown','recurring_rate','payment','validity')
  and result->'pending'='[]'::jsonb and result->'issues'='[]'::jsonb
  and exists(select 1 from public.cleaning_waitlist_entries w where w.salon_id=p_salon and w.conversation_id=p_conversation
    and w.generation=p_generation and w.stage='quote_interest' and w.quote_interest='pending')
 ) then 0$new$);
end $migration$;
commit;
