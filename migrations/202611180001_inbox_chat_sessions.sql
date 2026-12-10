-- LOCAL DRAFT ONLY. Requires 202611170001_controlled_messaging.sql.
-- Reconciled with supplied inbox catalog export on 2026-11-18; staging approval required.
begin;
set local lock_timeout='5s';
create table public.inbox_chat_bindings(
 salon_id uuid primary key references public.inbox_control_bindings(salon_id),
 enabled boolean not null default false,
 tenant_id uuid not null,location_id uuid not null,
 agent_id text not null check(length(agent_id) between 1 and 200),
 agent_version text not null check(length(agent_version) between 1 and 40),
 response_engine text not null default 'conversation_flow' check(response_engine='conversation_flow'),
 unique(tenant_id,location_id)
);
create table public.inbox_chat_sessions(
 id uuid primary key default gen_random_uuid(),
 conversation_id uuid not null references public.inbox_handling(conversation_id),
 generation bigint not null,
 agent_id text not null,agent_version text not null,
 tenant_id uuid not null,location_id uuid not null,
 capability_hash text not null unique check(capability_hash ~ '^[0-9a-f]{64}$'),
 status text not null default 'creating' check(status in ('creating','ready','obsolete','uncertain')),
 provider_chat_id text unique,
 created_at timestamptz not null default clock_timestamp(),
 booking_context jsonb not null default '{"status":"none"}'::jsonb check(jsonb_typeof(booking_context)='object'),
 unique(conversation_id,generation)
);
create table public.inbox_chat_turns(
 id uuid primary key default gen_random_uuid(),
 conversation_id uuid not null references public.inbox_handling(conversation_id),
 session_id uuid not null references public.inbox_chat_sessions(id),
 message_id uuid references public.message_logs(id),
 revision bigint not null,
 status text not null default 'running' check(status in ('running','queued','empty','discarded','uncertain')),
 unique(conversation_id,message_id)
);
alter table public.inbox_chat_turns add column origin text not null default 'customer' check(origin in ('customer','form'));
alter table public.inbox_chat_turns add column intake_id uuid;
create unique index inbox_chat_form_receipt on public.inbox_chat_turns(conversation_id,intake_id) where origin='form';
create unique index inbox_chat_one_form_turn on public.inbox_chat_turns(session_id) where origin='form';
create unique index inbox_chat_one_active_turn on public.inbox_chat_turns(session_id) where status in ('running','uncertain');
create table public.inbox_chat_tools(
 conversation_id uuid not null references public.inbox_handling(conversation_id),
 operation uuid not null,
 session_id uuid not null references public.inbox_chat_sessions(id),
 args_hash text not null check(args_hash ~ '^[0-9a-f]{64}$'),
 status text not null check(status in ('running','confirmed','uncertain')),
 result jsonb,
 primary key(conversation_id,operation)
);
alter table public.inbox_outbox add column chat_session_id uuid references public.inbox_chat_sessions(id);
alter table public.inbox_outbox add column chat_turn_id uuid references public.inbox_chat_turns(id);
alter table public.inbox_chat_bindings enable row level security;
alter table public.inbox_chat_sessions enable row level security;
alter table public.inbox_chat_turns enable row level security;
alter table public.inbox_chat_tools enable row level security;
revoke all on public.inbox_chat_bindings,public.inbox_chat_sessions,public.inbox_chat_turns,public.inbox_chat_tools from public,anon,authenticated,service_role;

create function public.inbox_chat_action(p_salon uuid,p_conversation uuid,p_action text,p_payload jsonb default '{}')
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 h public.inbox_handling%rowtype;
 b public.inbox_chat_bindings%rowtype;
 s public.inbox_chat_sessions%rowtype;
 t public.inbox_chat_turns%rowtype;
 tool public.inbox_chat_tools%rowtype;
 m public.message_logs%rowtype;
 v_result jsonb;v_history jsonb;v_operation uuid;
begin
 -- Tool identity is resolved exclusively by stored chat/capability binding.
 if p_action in ('tool_context','tool_lookup','tool_claim','tool_finish') then
   select * into s from public.inbox_chat_sessions where provider_chat_id=p_payload->>'chat_id' and capability_hash=p_payload->>'capability_hash';
   if not found then raise exception 'INBOX_CHAT_UNAUTHORIZED'; end if;
   if p_salon is not null or p_conversation is not null then raise exception 'INBOX_CHAT_SCOPE_OVERRIDE'; end if;
   p_conversation:=s.conversation_id;
   select salon_id into p_salon from public.inbox_handling where conversation_id=p_conversation;
 end if;
 select x.* into h from public.inbox_handling x join public.conversations c on c.id=x.conversation_id and c.salon_id=x.salon_id
   where x.conversation_id=p_conversation and x.salon_id=p_salon for update of x;
 if not found then raise exception 'INBOX_CHAT_NOT_FOUND'; end if;
 select cb.* into b from public.inbox_chat_bindings cb join public.inbox_control_bindings ib on ib.salon_id=cb.salon_id and ib.enabled
   join public.salons sal on sal.id=ib.salon_id and sal.twilio_number=ib.sender where cb.salon_id=p_salon and cb.enabled;
 if not found then raise exception 'INBOX_CHAT_DISABLED'; end if;
 if p_action='prepare' then
   if h.mode<>'ai' or h.suppressed or not h.consent_verified or h.lease is not null or h.generation is distinct from (p_payload->>'generation')::bigint then return jsonb_build_object('claimed',false); end if;
   select * into s from public.inbox_chat_sessions where conversation_id=h.conversation_id and generation=h.generation;
   if found then return jsonb_build_object('claimed',false,'status',s.status,'session_id',s.id,'chat_id',s.provider_chat_id); end if;
   -- Do not silently truncate history; a larger conversation needs explicit review.
   if (select count(*)>100 from public.message_logs where conversation_id=h.conversation_id and salon_id=p_salon) then raise exception 'INBOX_CHAT_CONTEXT_LIMIT'; end if;
   select coalesce(jsonb_agg(jsonb_build_object('message_id',x.id,'role',case when x.direction='inbound' then 'customer' when x.actor='owner' then 'owner' when x.actor='ai' then 'ai' else 'business_unknown' end,
     'content',case when x.direction='inbound' or x.outbox_status in ('accepted','sent','delivered') or (x.actor is null and x.twilio_message_sid is not null) then x.body else '[Unsent content omitted]' end,
     'delivery',case when x.direction='inbound' then 'received' else coalesce(x.outbox_status,x.send_status,'unknown') end) order by x.created_at,x.id),'[]'::jsonb)
     into v_history from (select ml.*,o.actor,o.status as outbox_status from public.message_logs ml left join public.inbox_outbox o on o.message_log_id=ml.id
       where ml.conversation_id=h.conversation_id and ml.salon_id=p_salon) x;
   update public.inbox_chat_sessions set status='obsolete' where conversation_id=h.conversation_id and generation<>h.generation and status='ready';
   insert into public.inbox_chat_sessions(conversation_id,generation,agent_id,agent_version,tenant_id,location_id,capability_hash,booking_context)
     values(h.conversation_id,h.generation,b.agent_id,b.agent_version,b.tenant_id,b.location_id,p_payload->>'capability_hash',p_payload->'booking_context') returning * into s;
   return jsonb_build_object('claimed',true,'session_id',s.id,'generation',s.generation,'agent_id',b.agent_id,'agent_version',b.agent_version,'history',v_history,
     'booking_context',s.booking_context,'scope',jsonb_build_object('tenantId',b.tenant_id,'locationId',b.location_id,'conversationId',h.conversation_id));
 end if;
 if p_action='mapping' then return jsonb_build_object('tenantId',b.tenant_id,'locationId',b.location_id,'conversationId',h.conversation_id); end if;
 if p_action not in ('tool_context','tool_lookup','tool_claim','tool_finish') then
   select * into s from public.inbox_chat_sessions where id=(p_payload->>'session_id')::uuid and conversation_id=h.conversation_id for update;
   if not found then raise exception 'INBOX_CHAT_NOT_FOUND'; end if;
 end if;
 if s.tenant_id<>b.tenant_id or s.location_id<>b.location_id or s.agent_id<>b.agent_id or s.agent_version<>b.agent_version then raise exception 'INBOX_CHAT_BINDING_CHANGED'; end if;
 if p_action='ready' then
   if s.status<>'creating' then return jsonb_build_object('ready',false); end if;
   if nullif(p_payload->>'chat_id','') is null or length(p_payload->>'chat_id')>200 then raise exception 'INBOX_CHAT_INVALID_RESPONSE'; end if;
   if h.mode<>'ai' or h.suppressed or h.generation<>s.generation then
     update public.inbox_chat_sessions set status='obsolete',provider_chat_id=p_payload->>'chat_id' where id=s.id;return jsonb_build_object('ready',false);
   end if;
   update public.inbox_chat_sessions set status='ready',provider_chat_id=p_payload->>'chat_id' where id=s.id;return jsonb_build_object('ready',true,'session_id',s.id,'chat_id',p_payload->>'chat_id');
 elsif p_action='fail' then
   update public.inbox_chat_sessions set status='uncertain' where id=s.id;
   update public.inbox_chat_turns set status='uncertain' where session_id=s.id and status='running';
   if h.generation=s.generation then
     update public.inbox_handling set mode=case when lease is null then 'human' else 'taking_over' end,generation=generation+1 where conversation_id=h.conversation_id;
     update public.inbox_outbox set status='canceled' where conversation_id=h.conversation_id and actor in ('ai','followup') and status='queued';
   end if;
   return jsonb_build_object('status','uncertain');
 end if;
 -- Finishing an accepted mutation must remain possible after takeover.
 if p_action='tool_finish' then
   v_operation:=(p_payload->>'operation')::uuid;
   select * into tool from public.inbox_chat_tools where conversation_id=h.conversation_id and operation=v_operation and session_id=s.id for update;
   if not found or tool.status<>'running' then raise exception 'INBOX_CHAT_TOOL_MISMATCH'; end if;
   v_result:=public.inbox_control_action(p_salon,h.conversation_id,'finish',jsonb_build_object('lease',p_payload->>'lease','status',p_payload->>'status'));
   update public.inbox_chat_tools set status=case when p_payload->>'status'='accepted' then 'confirmed' else 'uncertain' end,result=p_payload->'result' where conversation_id=h.conversation_id and operation=v_operation;
   if p_payload->>'status'='accepted' then update public.inbox_chat_sessions set booking_context=p_payload->'result' where conversation_id=h.conversation_id and status in ('ready','obsolete'); end if;
   return coalesce(p_payload->'result','{"status":"uncertain"}'::jsonb);
 end if;
 if s.status<>'ready' or h.mode<>'ai' or h.suppressed or not h.consent_verified or h.generation<>s.generation then
   if p_action in ('turn_finish','turn_begin') then
     if p_action='turn_finish' then update public.inbox_chat_turns set status='discarded' where id=(p_payload->>'turn_id')::uuid and session_id=s.id and status='running'; end if;
     return jsonb_build_object('discarded',true);
   end if;
   raise exception 'INBOX_CHAT_OBSOLETE';
 end if;
 if p_action='tool_claim' and not exists(select 1 from public.inbox_chat_turns where session_id=s.id and status='running' and revision=h.revision) then raise exception 'INBOX_CHAT_TOOL_STALE_TURN'; end if;

 if p_action='form_begin' then
   if h.mode<>'ai' or h.suppressed or not h.consent_verified or s.status<>'ready' or s.generation<>h.generation then return jsonb_build_object('claimed',false);end if;
   if nullif(p_payload->>'intake_id','') is null then raise exception 'INBOX_CHAT_INVALID_TURN';end if;
   if exists(select 1 from public.inbox_chat_turns where conversation_id=h.conversation_id and intake_id=(p_payload->>'intake_id')::uuid) then return jsonb_build_object('claimed',false);end if;
   if exists(select 1 from public.inbox_chat_turns where session_id=s.id) then return jsonb_build_object('claimed',false);end if;
   if nullif(p_payload->>'content','') is null or length(p_payload->>'content')>12000 then raise exception 'INBOX_CHAT_INVALID_TURN';end if;
   insert into public.inbox_chat_turns(conversation_id,session_id,message_id,revision,origin,intake_id) values(h.conversation_id,s.id,null,h.revision,'form',(p_payload->>'intake_id')::uuid) returning * into t;
   return jsonb_build_object('claimed',true,'turn_id',t.id,'content',p_payload->>'content','chat_id',s.provider_chat_id,'generation',s.generation);
 end if;
 if p_action='tool_context' then
   return jsonb_build_object('session_id',s.id,'generation',s.generation,'salon_id',p_salon,'conversation_id',h.conversation_id,
     'tenantId',b.tenant_id,'locationId',b.location_id,'booking_context',s.booking_context);
 elsif p_action='turn_begin' then
   select * into t from public.inbox_chat_turns where conversation_id=h.conversation_id and message_id=(p_payload->>'message_id')::uuid;
   if found then return jsonb_build_object('claimed',false,'status',t.status); end if;
   if exists(select 1 from public.inbox_chat_turns where session_id=s.id and status in ('running','uncertain')) then return jsonb_build_object('claimed',false,'status','busy'); end if;
   select * into m from public.message_logs where id=(p_payload->>'message_id')::uuid and conversation_id=h.conversation_id and salon_id=p_salon and direction='inbound' and created_at>s.created_at;
   if not found then raise exception 'INBOX_CHAT_INVALID_TURN'; end if;
   if m.id is distinct from (select id from public.message_logs where conversation_id=h.conversation_id and direction='inbound' order by created_at desc,id desc limit 1) then raise exception 'INBOX_CHAT_STALE_TURN'; end if;
   insert into public.inbox_chat_turns(conversation_id,session_id,message_id,revision) values(h.conversation_id,s.id,m.id,h.revision) returning * into t;
   return jsonb_build_object('claimed',true,'turn_id',t.id,'content',m.body,'chat_id',s.provider_chat_id,'generation',s.generation);
 elsif p_action='turn_finish' then
   select * into t from public.inbox_chat_turns where id=(p_payload->>'turn_id')::uuid and session_id=s.id for update;
   if not found or t.status<>'running' then return jsonb_build_object('discarded',true); end if;
   if t.revision<>h.revision then update public.inbox_chat_turns set status='discarded' where id=t.id;update public.inbox_chat_sessions set status='obsolete' where id=s.id;return jsonb_build_object('discarded',true); end if;
   if nullif(p_payload->>'body','') is null then update public.inbox_chat_turns set status='empty' where id=t.id;return jsonb_build_object('queued',false); end if;
   v_result:=public.inbox_control_action(p_salon,h.conversation_id,'queue_ai',jsonb_build_object('operation',t.id,'generation',s.generation,'body',p_payload->>'body'));
   update public.inbox_outbox set chat_session_id=s.id,chat_turn_id=t.id where conversation_id=h.conversation_id and operation=t.id;
   update public.inbox_chat_turns set status='queued' where id=t.id;
   return jsonb_build_object('queued',true,'operation',t.id);
 elsif p_action in ('tool_lookup','tool_claim') then
   v_operation:=(p_payload->>'operation')::uuid;
   select * into tool from public.inbox_chat_tools where conversation_id=h.conversation_id and operation=v_operation for update;
   if found then
     if tool.args_hash<>p_payload->>'args_hash' then raise exception 'INBOX_CHAT_TOOL_CONFLICT'; end if;
     return jsonb_build_object('claimed',false,'result',coalesce(tool.result,jsonb_build_object('status',tool.status)));
   end if;
   if p_action='tool_lookup' then return jsonb_build_object('found',false); end if;
   v_result:=public.inbox_control_action(p_salon,h.conversation_id,'claim',jsonb_build_object('kind','mutation','generation',s.generation,'operation',v_operation));
   if not (v_result->>'claimed')::boolean then return v_result; end if;
   insert into public.inbox_chat_tools values(h.conversation_id,v_operation,s.id,p_payload->>'args_hash','running',null);
   return v_result||jsonb_build_object('salon_id',p_salon,'conversation_id',h.conversation_id,'tenantId',b.tenant_id,'locationId',b.location_id);
 end if;
 raise exception 'INBOX_CHAT_INVALID_ACTION';
end $$;
revoke all on function public.inbox_chat_action(uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.inbox_chat_action(uuid,uuid,text,jsonb) to service_role;

-- Protect the send-time boundary even if a generic controlled worker claims AI.
create function public.inbox_chat_send_guard() returns trigger language plpgsql security definer set search_path='' as $$
declare h public.inbox_handling%rowtype;s public.inbox_chat_sessions%rowtype;t public.inbox_chat_turns%rowtype;
begin
 if new.status='sending' and old.status='queued' and new.actor='ai' and exists(select 1 from public.inbox_chat_bindings b join public.inbox_handling x on x.salon_id=b.salon_id where x.conversation_id=new.conversation_id and b.enabled) then
   select * into h from public.inbox_handling where conversation_id=new.conversation_id;
   select * into s from public.inbox_chat_sessions where id=new.chat_session_id;
   select * into t from public.inbox_chat_turns where id=new.chat_turn_id;
   if s.id is null or t.id is null or s.status<>'ready' or t.status<>'queued' or s.generation<>h.generation or t.revision<>h.revision or h.mode<>'ai' or h.suppressed then raise exception 'INBOX_CHAT_STALE_SEND'; end if;
 end if;
 return new;
end $$;
revoke all on function public.inbox_chat_send_guard() from public,anon,authenticated,service_role;
create trigger inbox_chat_validate_send before update of status on public.inbox_outbox for each row execute function public.inbox_chat_send_guard();

-- Operator reconciliation: private append-only evidence, no provider execution.
create table public.inbox_reconciliations(
 id uuid primary key, conversation_id uuid not null references public.inbox_handling(conversation_id),
 operation uuid not null, user_id uuid not null, outcome text not null,
 evidence jsonb not null, created_at timestamptz not null default now()
);
alter table public.inbox_reconciliations enable row level security;
revoke all on public.inbox_reconciliations from public,anon,authenticated,service_role;
create function public.inbox_reconcile(p_salon uuid,p_conversation uuid,p_action text,p_payload jsonb default '{}')
returns jsonb language plpgsql security definer set search_path='' as $$
declare h public.inbox_handling%rowtype; o public.inbox_outbox%rowtype;
 v_user uuid:=(p_payload->>'user')::uuid; v_id uuid:=(p_payload->>'request_id')::uuid;
 v_outcome text:=p_payload->>'outcome'; v_evidence jsonb:=p_payload->'evidence'; v_status text; v_old public.inbox_reconciliations%rowtype;
begin
 if not exists(select 1 from public.salon_users where user_id=v_user and salon_id=p_salon)
 and not exists(select 1 from public.admin_users where user_id=v_user) then raise exception 'INBOX_FORBIDDEN';end if;
 if not exists(select 1 from public.inbox_control_bindings where salon_id=p_salon and enabled) then raise exception 'INBOX_FEATURE_DISABLED';end if;
 select * into h from public.inbox_handling where salon_id=p_salon and conversation_id=p_conversation for update;
 if not found then raise exception 'INBOX_NOT_FOUND';end if;
 if p_action='resolve' then
  select * into v_old from public.inbox_reconciliations where id=v_id;
  if found then
   if v_old.conversation_id<>p_conversation or v_old.user_id<>v_user or v_old.operation<>(p_payload->>'operation')::uuid then raise exception 'INBOX_RECONCILE_CONFLICT';end if;
   return jsonb_build_object('outcome',v_old.outcome,'reused',true);
  end if;
  select * into o from public.inbox_outbox where conversation_id=p_conversation and operation=(p_payload->>'operation')::uuid for update;
  if not found then raise exception 'INBOX_NOT_FOUND';end if;
  if h.lease_operation is distinct from o.operation or o.status not in ('sending','uncertain','sent','delivered','failed','undelivered') then raise exception 'INBOX_RECONCILE_STALE';end if;
  if v_id is null or v_outcome not in ('unresolved','accepted','sent','delivered','failed','undelivered','confirmed','not_performed') then raise exception 'INBOX_INVALID_RESULT';end if;
  if v_outcome<>'unresolved' then
   if v_evidence->>'operation' is distinct from o.operation::text or v_evidence->>'conversation_id' is distinct from p_conversation::text
     or v_evidence->>'salon_id' is distinct from p_salon::text or v_evidence->>'verified' is distinct from 'true'
     or coalesce(v_evidence->>'digest','') !~ '^[0-9a-f]{64}$' then raise exception 'INBOX_RECONCILE_EVIDENCE_REQUIRED';end if;
   if v_outcome='not_performed' and (h.lease_status<>'uncertain' or v_evidence->>'terminal_negative' is distinct from 'true') then raise exception 'INBOX_RECONCILE_EVIDENCE_REQUIRED';end if;
   if o.actor='mutation' then
    if v_outcome not in ('confirmed','not_performed') or v_evidence->>'kind'<>'booking'
     or (v_outcome='confirmed' and nullif(v_evidence->>'provider_id','') is null) then raise exception 'INBOX_INVALID_RESULT';end if;
   else
    if v_outcome not in ('accepted','sent','delivered','failed','undelivered','not_performed') or v_evidence->>'kind'<>'sms'
     or v_evidence->>'account' is distinct from o.provider_account
     or (v_outcome<>'not_performed' and coalesce(v_evidence->>'provider_id','') !~ '^SM[0-9a-fA-F]{32}$') then raise exception 'INBOX_INVALID_RESULT';end if;
    if o.provider_sid is not null and o.provider_sid is distinct from v_evidence->>'provider_id' then raise exception 'INBOX_RECONCILE_CONFLICT';end if;
    if o.delivery_conflict or (v_outcome='not_performed' and o.provider_sid is not null) then v_outcome:='unresolved';end if;
    if (select count(distinct status) from public.inbox_delivery_events where provider_account=o.provider_account and provider_sid=v_evidence->>'provider_id' and status in ('delivered','failed','undelivered'))>1 then v_outcome:='unresolved';end if;
    select status into v_status from public.inbox_delivery_events where provider_account=o.provider_account and provider_sid=v_evidence->>'provider_id' and status in ('sent','delivered','failed','undelivered') order by (status<>'sent') desc,created_at desc limit 1;
    if v_status is not null and v_outcome='not_performed' then v_outcome:='unresolved';end if;
    if v_status is not null and v_outcome in ('delivered','failed','undelivered','not_performed') and v_status in ('delivered','failed','undelivered') and v_outcome<>v_status then v_outcome:='unresolved';end if;
    if v_outcome in ('delivered','failed','undelivered') and v_status='sent' then v_status:=v_outcome;end if;
   end if;
  end if;
  insert into public.inbox_reconciliations values(v_id,p_conversation,o.operation,v_user,v_outcome,coalesce(v_evidence,'{}'),now());
  if v_outcome<>'unresolved' then
   update public.inbox_outbox set status=case when v_outcome='not_performed' then 'failed' when v_outcome='confirmed' then 'accepted' else coalesce(v_status,v_outcome) end,
    provider_sid=case when actor='mutation' then provider_sid else nullif(v_evidence->>'provider_id','') end where id=o.id;
   update public.message_logs set send_status=(select status from public.inbox_outbox where id=o.id),twilio_message_sid=coalesce(nullif(v_evidence->>'provider_id',''),twilio_message_sid) where id=o.message_log_id;
   if o.actor='mutation' then
    update public.inbox_chat_tools set status=case when v_outcome='confirmed' then 'confirmed' else 'uncertain' end,
     result=case when v_outcome='confirmed' then jsonb_build_object('status','confirmed','appointment_id',v_evidence->>'provider_id') else '{"status":"not_booked","requires_new_approval":true}'::jsonb end where conversation_id=p_conversation and operation=o.operation;
    update public.inbox_chat_sessions set booking_context=case when v_outcome='confirmed' then jsonb_build_object('status','confirmed','appointment_id',v_evidence->>'provider_id') else '{"status":"none"}'::jsonb end where conversation_id=p_conversation;
   end if;
   -- Never resume automation or remove opt-out/consent. Explicit operator resume required.
   update public.inbox_handling set mode='human',generation=generation+1,lease=null,lease_operation=null,lease_kind=null,lease_started_at=null,lease_status=null where conversation_id=p_conversation;
   update public.inbox_outbox set status='canceled' where conversation_id=p_conversation and status='queued' and actor in ('ai','followup');
   update public.message_logs m set send_status='canceled' from public.inbox_outbox x where x.message_log_id=m.id and x.conversation_id=p_conversation and x.status='canceled';
   update public.inbox_chat_sessions set status='obsolete' where conversation_id=p_conversation and status='ready';
  end if;
  return jsonb_build_object('outcome',v_outcome);
 elsif p_action<>'list' then raise exception 'INBOX_INVALID_ACTION';end if;
 return jsonb_build_object('actions',coalesce((select jsonb_agg(jsonb_build_object('operation',x.operation,'kind',case when x.actor='mutation' then 'booking' else 'sms' end,'status',x.status,'provider_id',x.provider_sid,'lease_status',h.lease_status)) from public.inbox_outbox x where x.conversation_id=p_conversation and x.operation=h.lease_operation),'[]'::jsonb),
 'audit',coalesce((select jsonb_agg(to_jsonb(x)) from (select id,operation,user_id,outcome,evidence,created_at from public.inbox_reconciliations where conversation_id=p_conversation order by created_at desc,id limit 20)x),'[]'::jsonb));
end $$;
revoke all on function public.inbox_reconcile(uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.inbox_reconcile(uuid,uuid,text,jsonb) to service_role;


-- Service-only runtime access; no direct private-table grants to the dispatcher.
create function public.inbox_provider(p_salon uuid,p_conversation uuid,p_action text,p_payload jsonb default '{}')
returns jsonb language plpgsql security definer set search_path='' as $$
declare h public.inbox_handling%rowtype;o public.inbox_outbox%rowtype;b public.inbox_control_bindings%rowtype;
begin
 if p_action='candidates' then
  return coalesce((select jsonb_agg(to_jsonb(x)) from (
   select hh.salon_id,hh.conversation_id,hh.customer,ss.id session_id,
    (select id from public.message_logs where conversation_id=hh.conversation_id and direction='inbound' order by created_at desc,id desc limit 1) message_id,
    (select operation from public.inbox_outbox where conversation_id=hh.conversation_id and status='queued' and actor<>'mutation' order by created_at,id limit 1) operation
   from public.inbox_handling hh join public.inbox_control_bindings bb on bb.salon_id=hh.salon_id and bb.enabled
    left join public.inbox_chat_sessions ss on ss.conversation_id=hh.conversation_id and ss.generation=hh.generation and ss.status='ready'
   where p_payload->'salons' ? hh.salon_id::text and not hh.suppressed and hh.lease is null
   order by hh.conversation_id limit 25)x),'[]');
 end if;
 select * into b from public.inbox_control_bindings where salon_id=p_salon and enabled;
 if not found then raise exception 'INBOX_FEATURE_DISABLED';end if;
 select * into h from public.inbox_handling where salon_id=p_salon and conversation_id=p_conversation for update;
 if not found then raise exception 'INBOX_NOT_FOUND';end if;
 select * into o from public.inbox_outbox where conversation_id=p_conversation and operation=(p_payload->>'operation')::uuid for update;
 if not found then raise exception 'INBOX_NOT_FOUND';end if;
 if p_action='link_callback' then
  if o.actor='mutation' or o.status not in ('sending','uncertain','accepted','sent','delivered','failed','undelivered')
    or p_payload->>'account' is distinct from b.provider_account
    or coalesce(p_payload->>'sid','') !~ '^SM[0-9a-fA-F]{32}$'
    or (o.provider_sid is not null and o.provider_sid is distinct from p_payload->>'sid') then raise exception 'INBOX_RECONCILE_CONFLICT';end if;
  update public.inbox_outbox set provider_sid=p_payload->>'sid' where id=o.id;
 elsif p_action<>'context' then raise exception 'INBOX_INVALID_ACTION';end if;
 return jsonb_build_object('provider_sid',coalesce(o.provider_sid,case when p_action='link_callback' then p_payload->>'sid' end),'provider_account',o.provider_account,'sender',b.sender,'customer',h.customer);
end $$;
revoke all on function public.inbox_provider(uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.inbox_provider(uuid,uuid,text,jsonb) to service_role;

commit;
