-- Inbox only. Structured language interpretation is evidence, not permission.
begin;
set local lock_timeout='5s';
create table public.cleaning_turn_interpretations(
 turn_id uuid primary key references public.inbox_chat_turns(id),
 salon_id uuid not null references public.salons(id),conversation_id uuid not null references public.conversations(id),
 generation bigint not null,message_id uuid not null references public.message_logs(id),
 result jsonb not null,scope_revision bigint not null,failures integer not null default 0,
 escalated boolean not null default false,created_at timestamptz not null default clock_timestamp(),
 check(jsonb_typeof(result)='object' and octet_length(result::text)<16000),unique(conversation_id,message_id)
);
alter table public.cleaning_turn_interpretations enable row level security;
revoke all on public.cleaning_turn_interpretations from public,anon,authenticated,service_role;
create index cleaning_interpretation_history on public.cleaning_turn_interpretations(conversation_id,generation,created_at desc);
create function public.cleaning_interpretation_action(p_salon uuid,p_conversation uuid,p_generation bigint,p_action text,p_payload jsonb default '{}') returns jsonb
language plpgsql security definer set search_path='' as $$
declare c jsonb;r public.cleaning_turn_interpretations;prior public.cleaning_turn_interpretations;s public.cleaning_quote_scopes;
 result jsonb;f integer;changed boolean;review boolean;h public.inbox_handling;
begin
 -- Same locks and active-turn/session checks as the existing mutation paths.
 c:=public.cleaning_launch_action(p_salon,p_conversation,'context',jsonb_build_object('generation',p_generation));
 if c->'message' is null or c->'message'='null'::jsonb then return null;end if;
 if exists(select 1 from public.message_logs m where m.conversation_id=p_conversation and m.direction='inbound' and
  (m.created_at,m.id)>(select x.created_at,x.id from public.message_logs x where x.id=(c->'message'->>'id')::uuid)) then raise exception 'CLEANING_STALE_MESSAGE';end if;
 if not exists(select 1 from public.message_logs m join public.inbox_inbound_receipts ir on ir.provider_sid=m.twilio_message_sid and ir.conversation_id=m.conversation_id
  join public.inbox_control_bindings b on b.salon_id=m.salon_id and b.provider_account=ir.provider_account and b.enabled
  where m.id=(c->'message'->>'id')::uuid and m.salon_id=p_salon) then raise exception 'CLEANING_MESSAGE_EVIDENCE_REQUIRED';end if;
 select * into r from public.cleaning_turn_interpretations where turn_id=(c->>'turn_id')::uuid;
 if p_action='get' then return case when found then to_jsonb(r) else null end;end if;
 if p_action<>'save' then raise exception 'CLEANING_INVALID_ACTION';end if;
 if found then return to_jsonb(r);end if;
 if (p_payload->>'message_id')::uuid is distinct from (c->'message'->>'id')::uuid then raise exception 'CLEANING_STALE_MESSAGE';end if;
 select * into s from public.cleaning_quote_scopes where salon_id=p_salon and conversation_id=p_conversation for update;
 if s.revision is distinct from (p_payload->>'scope_revision')::bigint then raise exception 'CLEANING_STALE_SCOPE';end if;
 result:=p_payload->'result';changed:=s.input is distinct from p_payload->'input';
 if changed then
  perform public.cleaning_pricing_action(p_salon,'scope',jsonb_build_object('conversation_id',p_conversation,'expected_revision',s.revision,'input',p_payload->'input'));
 end if;
 select * into prior from public.cleaning_turn_interpretations where conversation_id=p_conversation and generation=p_generation order by created_at desc limit 1;
 -- Keep unresolved field-specific clarification across turns until that field is answered.
 result:=jsonb_set(result,'{pending}',(select coalesce(jsonb_agg(distinct x),'[]') from (
  select jsonb_array_elements_text(coalesce(result->'pending','[]')) x union
  select x from jsonb_array_elements_text(coalesce(prior.result->'pending','[]')) x where p_payload->'input'->x is null or p_payload->'input'->x='null'::jsonb
 ) fields));

 f:=case when changed then 0 when prior.result->>'question_hash' is distinct from result->>'question_hash' then 1 else coalesce(prior.failures,0)+1 end;
 review:=f>=3 or result->>'intent' in('owner_review','change_booking');
 insert into public.cleaning_turn_interpretations(turn_id,salon_id,conversation_id,generation,message_id,result,scope_revision,failures,escalated)
 values((c->>'turn_id')::uuid,p_salon,p_conversation,p_generation,(c->'message'->>'id')::uuid,result,(select revision from public.cleaning_quote_scopes where salon_id=p_salon and conversation_id=p_conversation),f,review) returning * into r;
 if review then perform public.cleaning_launch_action(p_salon,p_conversation,'record',jsonb_build_object('kind','owner_review','code','REVIEW_REQUIRED','operation',c->>'turn_id'));end if;
 if result->>'intent'='revoke_consent' then
  update public.inbox_handling set suppressed=true,consent_verified=false,revision=revision+1 where conversation_id=p_conversation;
  update public.inbox_outbox set status='canceled' where conversation_id=p_conversation and status='queued';
  update public.cleaning_waitlist_entries set status='suppressed' where conversation_id=p_conversation;
 end if;
 return to_jsonb(r);
end $$;
revoke all on function public.cleaning_interpretation_action(uuid,uuid,bigint,text,jsonb) from public,anon,authenticated;
grant execute on function public.cleaning_interpretation_action(uuid,uuid,bigint,text,jsonb) to service_role;
commit;
