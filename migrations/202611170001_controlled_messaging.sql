-- LOCAL DRAFT. Target is INBOX database, not the sales-coordinator database.
-- Reconciled with supplied inbox catalog export on 2026-11-18.
-- Apply only after staging approval; no existing table grants or RLS are changed.
begin;
set local lock_timeout = '5s';
do $$
declare t text;
begin
  foreach t in array array['salons','conversations','message_logs'] loop
    if not exists(select 1 from information_schema.columns where table_schema='public' and table_name=t and column_name='id' and udt_name='uuid') then
      raise exception 'INBOX_SCHEMA_REVIEW_REQUIRED: %.id UUID prerequisite', t;
    end if;
  end loop;
  if not exists(select 1 from information_schema.columns where table_schema='public' and table_name='conversations' and column_name='salon_id' and udt_name='uuid') then
    raise exception 'INBOX_SCHEMA_REVIEW_REQUIRED: conversations.salon_id';
  end if;
end $$;

create table public.inbox_control_bindings (
  salon_id uuid primary key references public.salons(id),
  enabled boolean not null default false,
  provider_account text not null,
  sender text not null,
  unique(provider_account,sender)
);
create table public.inbox_handling (
  conversation_id uuid primary key references public.conversations(id),
  salon_id uuid not null references public.salons(id),
  customer text not null,
  mode text not null default 'human' check(mode in ('ai','human','taking_over')),
  generation bigint not null default 0,
  revision bigint not null default 0,
  suppressed boolean not null default false,
  consent_verified boolean not null default false,
  lease uuid,
  lease_operation uuid,
  lease_kind text check(lease_kind in ('send','mutation')),
  lease_started_at timestamptz,
  lease_status text check(lease_status in ('active','uncertain')),
  unique(salon_id,customer)
);
create table public.inbox_outbox (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.inbox_handling(conversation_id),
  operation uuid not null,
  actor text not null check(actor in ('owner','ai','followup','mutation')),
  generation bigint not null,
  body text not null check(length(body) <= 1600),
  status text not null default 'queued' check(status in ('queued','canceled','sending','uncertain','accepted','sent','delivered','failed','undelivered')),
  provider_account text not null,
  provider_sid text,
  delivery_conflict boolean not null default false,
  message_log_id uuid references public.message_logs(id),
  created_at timestamptz not null default now(),
  unique(conversation_id,operation),
  unique(provider_account,provider_sid)
);
create index inbox_outbox_pending on public.inbox_outbox(conversation_id,created_at) where status='queued';
create table public.inbox_inbound_receipts (
  provider_account text not null,
  provider_sid text not null,
  conversation_id uuid not null references public.inbox_handling(conversation_id),
  created_at timestamptz not null default now(),
  media jsonb not null default '[]'::jsonb check(jsonb_typeof(media)='array' and jsonb_array_length(media)<=10),
  primary key(provider_account,provider_sid)
);
create table public.inbox_control_receipts (
  conversation_id uuid not null references public.inbox_handling(conversation_id),
  operation uuid not null,
  action text not null,
  user_id uuid not null,
  created_at timestamptz not null default now(),
  primary key(conversation_id,operation)
);
create table public.inbox_delivery_events (
  id bigint generated always as identity primary key,
  provider_account text not null,
  provider_sid text not null,
  status text not null,
  error_code text,
  created_at timestamptz not null default now(),
  unique(provider_account,provider_sid,status)
);

alter table public.inbox_control_bindings enable row level security;
alter table public.inbox_handling enable row level security;
alter table public.inbox_outbox enable row level security;
alter table public.inbox_inbound_receipts enable row level security;
alter table public.inbox_control_receipts enable row level security;
alter table public.inbox_delivery_events enable row level security;
revoke all on public.inbox_control_bindings,public.inbox_handling,public.inbox_outbox,public.inbox_inbound_receipts,public.inbox_control_receipts,public.inbox_delivery_events from public,anon,authenticated,service_role;
revoke all on sequence public.inbox_delivery_events_id_seq from public,anon,authenticated,service_role;

create function public.inbox_control_action(p_salon uuid,p_conversation uuid,p_action text,p_payload jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 b public.inbox_control_bindings%rowtype;
 h public.inbox_handling%rowtype;
 o public.inbox_outbox%rowtype;
 c public.conversations%rowtype;
 receipt public.inbox_control_receipts%rowtype;
 v_conversation uuid := p_conversation;
 v_customer text := p_payload->>'customer';
 v_operation uuid := nullif(p_payload->>'operation','')::uuid;
 v_status text := p_payload->>'status';
 v_lease uuid;
 v_log uuid;
 v_body text := p_payload->>'body';
 v_early text;
 v_constraint text;
 v_attempt integer;
begin
 if p_action='callback' then
   if nullif(p_payload->>'sid','') is null or nullif(p_payload->>'account','') is null or
      v_status not in ('queued','sending','sent','delivered','failed','undelivered') or v_status is null then raise exception 'INBOX_INVALID_CALLBACK'; end if;
   -- Account + SID + persisted enabled binding prevent cross-account/tenant updates.
   select x.* into o from public.inbox_outbox x join public.inbox_handling s using(conversation_id)
     join public.inbox_control_bindings cb on cb.salon_id=s.salon_id
     where x.provider_account=p_payload->>'account' and x.provider_sid=p_payload->>'sid'
       and cb.enabled and p_payload->'enabled_salons' ? s.salon_id::text;
   if not found then
     -- Hold early callbacks only for an explicitly enabled account binding.
     if exists(select 1 from public.inbox_control_bindings cb where cb.enabled and cb.provider_account=p_payload->>'account' and p_payload->'enabled_salons' ? cb.salon_id::text) then
       insert into public.inbox_delivery_events(provider_account,provider_sid,status,error_code)
         values(p_payload->>'account',p_payload->>'sid',v_status,p_payload->>'code') on conflict do nothing;
     end if;
     return jsonb_build_object('handled',false);
   end if;
   -- Same lock order as dispatch/takeover; callback never downgrades a terminal status.
   select * into h from public.inbox_handling where conversation_id=o.conversation_id for update;
   select * into o from public.inbox_outbox where id=o.id for update;
   insert into public.inbox_delivery_events(provider_account,provider_sid,status,error_code)
     values(o.provider_account,o.provider_sid,v_status,p_payload->>'code') on conflict do nothing;
   if o.status in ('delivered','failed','undelivered') and v_status in ('delivered','failed','undelivered') and o.status<>v_status then
     update public.inbox_outbox set delivery_conflict=true where id=o.id;
   end if;
   if o.status in ('accepted','sending','uncertain') or
      (o.status='sent' and v_status in ('delivered','failed','undelivered')) then
     if v_status in ('sent','delivered','failed','undelivered') then
       update public.inbox_outbox set status=v_status where id=o.id;
       update public.message_logs set send_status=v_status where id=o.message_log_id;
     end if;
   end if;
   return jsonb_build_object('handled',true);
 end if;

 select cb.* into b from public.inbox_control_bindings cb join public.salons s on s.id=cb.salon_id and s.twilio_number=cb.sender where cb.salon_id=p_salon and cb.enabled;
 if not found then raise exception 'INBOX_FEATURE_DISABLED'; end if;
 if p_action in ('inbound','manual') then
   if v_customer is null or v_customer !~ '^\+[1-9][0-9]{7,14}$' then raise exception 'INBOX_INVALID_CUSTOMER'; end if;
   perform pg_advisory_xact_lock(hashtextextended(p_salon::text||':'||v_customer,0));
   if p_action='inbound' then
     if p_payload->>'account' is distinct from b.provider_account or coalesce(p_payload->>'sid','') !~ '^SM[0-9a-fA-F]{32}$' then raise exception 'INBOX_INVALID_PROVIDER'; end if;
     if exists(select 1 from public.inbox_inbound_receipts where provider_account=b.provider_account and provider_sid=p_payload->>'sid') then return jsonb_build_object('duplicate',true); end if;
   end if;
   if v_conversation is not null then
     select * into c from public.conversations where id=v_conversation and salon_id=p_salon and customer_number=v_customer;
     if not found then raise exception 'INBOX_NOT_FOUND'; end if;
   else
     select x.* into c from public.conversations x left join public.inbox_handling s on s.conversation_id=x.id
       where x.salon_id=p_salon and x.customer_number=v_customer
       order by (s.conversation_id is not null) desc,x.last_activity_at desc nulls last,x.id limit 1;
     if not found then
       -- Existing tenant-scoped five-character thread codes are unique. Retry
       -- only that local allocation collision; never retry an external action.
       for v_attempt in 1..8 loop
         begin
           insert into public.conversations(id,salon_id,customer_number,thread_code,status,unread_count,last_activity_at)
             values(gen_random_uuid(),p_salon,v_customer,substr(replace(gen_random_uuid()::text,'-',''),1,5),'open',0,now()) returning * into c;
           exit;
         exception when unique_violation then
           get stacked diagnostics v_constraint = CONSTRAINT_NAME;
           if v_constraint <> 'conversations_client_id_thread_code_key' or v_attempt=8 then raise; end if;
         end;
       end loop;
     end if;
     v_conversation := c.id;
   end if;
   insert into public.inbox_handling(conversation_id,salon_id,customer) values(v_conversation,p_salon,v_customer) on conflict(conversation_id) do nothing;
 end if;
 select s.* into h from public.inbox_handling s join public.conversations x on x.id=s.conversation_id and x.salon_id=s.salon_id
   where s.conversation_id=v_conversation and s.salon_id=p_salon for update of s;
 if not found then
   -- Read/takeover an existing thread before its first controlled message.
   select * into c from public.conversations where id=v_conversation and salon_id=p_salon;
   if not found or p_action not in ('get','takeover','resume') then raise exception 'INBOX_NOT_FOUND'; end if;
   insert into public.inbox_handling(conversation_id,salon_id,customer) values(c.id,p_salon,c.customer_number) on conflict(conversation_id) do nothing;
   select * into h from public.inbox_handling where conversation_id=c.id for update;
 end if;
 if p_action in ('takeover','resume','manual') then
   if not exists(select 1 from public.salon_users where salon_id=p_salon and user_id=(p_payload->>'user')::uuid)
      and not exists(select 1 from public.admin_users where user_id=(p_payload->>'user')::uuid) then raise exception 'INBOX_FORBIDDEN'; end if;
   if v_operation is null then raise exception 'INBOX_OPERATION_REQUIRED'; end if;
   select * into receipt from public.inbox_control_receipts where conversation_id=h.conversation_id and operation=v_operation;
   if found then
     if receipt.action<>p_action or receipt.user_id<>(p_payload->>'user')::uuid then raise exception 'INBOX_OPERATION_CONFLICT'; end if;
     if p_action='manual' and not exists(select 1 from public.inbox_outbox where conversation_id=h.conversation_id and operation=v_operation and body=v_body) then raise exception 'INBOX_OPERATION_CONFLICT'; end if;
     return jsonb_build_object('state',to_jsonb(h)-'lease','duplicate',true);
   end if;
 end if;
 if p_action='inbound' then
   if v_body is null or length(v_body)>1600 then raise exception 'INBOX_INVALID_BODY'; end if;
   if p_payload->>'optout'='STOP' or upper(trim(v_body)) in ('STOP','STOPALL','UNSUBSCRIBE','CANCEL','END','QUIT','REVOKE','OPTOUT') then
     update public.inbox_handling set suppressed=true,generation=generation+1,mode=case when lease is null then 'human' else 'taking_over' end where conversation_id=h.conversation_id;
     update public.inbox_outbox set status='canceled' where conversation_id=h.conversation_id and status='queued';
   end if;
   -- START/HELP are recorded, never clear suppression/consent or resume AI.
   insert into public.inbox_inbound_receipts(provider_account,provider_sid,conversation_id,media)
     values(b.provider_account,p_payload->>'sid',h.conversation_id,coalesce(p_payload->'media','[]'::jsonb));
   insert into public.message_logs(salon_id,conversation_id,direction,from_number,to_number,body,created_at,twilio_message_sid)
     values(p_salon,h.conversation_id,'inbound',h.customer,b.sender,v_body,now(),p_payload->>'sid');
   update public.inbox_handling set revision=revision+1 where conversation_id=h.conversation_id;
   -- A fresh customer turn supersedes unsent AI/follow-up drafts. Cancel them
   -- atomically so an obsolete head of the queue cannot starve the current reply.
   update public.inbox_outbox set status='canceled' where conversation_id=h.conversation_id and status='queued' and actor in ('ai','followup');
   update public.conversations set status='open',unread_count=coalesce(unread_count,0)+1,last_message=v_body,last_customer_message_at=now(),last_activity_at=now() where id=h.conversation_id;
 elsif p_action in ('takeover','manual') then
   if p_action='manual' and (h.suppressed or v_body is null or length(trim(v_body))=0 or length(v_body)>1600) then raise exception 'INBOX_SEND_BLOCKED'; end if;
   update public.inbox_handling set mode=case when lease is null then 'human' else 'taking_over' end,generation=generation+1 where conversation_id=h.conversation_id;
   update public.inbox_outbox set status='canceled' where conversation_id=h.conversation_id and actor in ('ai','followup') and status='queued';
   if p_action='manual' then
     insert into public.message_logs(salon_id,conversation_id,direction,from_number,to_number,body,created_at,send_status)
       values(p_salon,h.conversation_id,'outbound',b.sender,h.customer,v_body,now(),'queued') returning id into v_log;
     insert into public.inbox_outbox(conversation_id,operation,actor,generation,body,provider_account,message_log_id)
       values(h.conversation_id,v_operation,'owner',h.generation+1,v_body,b.provider_account,v_log);
   end if;
 elsif p_action='resume' then
   if h.suppressed or not h.consent_verified or h.lease is not null or
      (p_payload->>'expected_generation')::bigint is distinct from h.generation or
      exists(select 1 from public.inbox_outbox where conversation_id=h.conversation_id and status in ('queued','sending','uncertain')) then raise exception 'INBOX_RESUME_BLOCKED'; end if;
   update public.inbox_handling set mode='ai',generation=generation+1 where conversation_id=h.conversation_id;
 elsif p_action='check_ai' then
   return jsonb_build_object('allowed',h.mode='ai' and not h.suppressed and h.consent_verified and h.generation=(p_payload->>'generation')::bigint);
 elsif p_action='queue_ai' then
   if h.mode<>'ai' or h.suppressed or not h.consent_verified or h.generation is distinct from (p_payload->>'generation')::bigint then return jsonb_build_object('discarded',true); end if;
   if v_operation is null or v_body is null or length(trim(v_body))=0 or length(v_body)>1600 then raise exception 'INBOX_INVALID_BODY'; end if;
   select * into o from public.inbox_outbox where conversation_id=h.conversation_id and operation=v_operation;
   if found then
     if o.body<>v_body or o.actor<>'ai' then raise exception 'INBOX_OPERATION_CONFLICT'; end if;
     return jsonb_build_object('duplicate',true);
   end if;
   insert into public.message_logs(salon_id,conversation_id,direction,from_number,to_number,body,created_at,send_status)
     values(p_salon,h.conversation_id,'outbound',b.sender,h.customer,v_body,now(),'queued') returning id into v_log;
   insert into public.inbox_outbox(conversation_id,operation,actor,generation,body,provider_account,message_log_id)
     values(h.conversation_id,v_operation,'ai',h.generation,v_body,b.provider_account,v_log);
 elsif p_action='claim' then
   if h.lease is not null or h.suppressed then return jsonb_build_object('claimed',false); end if;
   select * into o from public.inbox_outbox where conversation_id=h.conversation_id and operation=v_operation for update;
   if p_payload->>'kind'='mutation' then
     if h.mode<>'ai' or not h.consent_verified or h.generation is distinct from (p_payload->>'generation')::bigint then return jsonb_build_object('claimed',false); end if;
     if found then return jsonb_build_object('claimed',false); end if;
     insert into public.inbox_outbox(conversation_id,operation,actor,generation,body,provider_account,status)
       values(h.conversation_id,v_operation,'mutation',h.generation,'',b.provider_account,'sending');
   elsif p_payload->>'kind'='send' then
     if not found or o.status<>'queued' or (o.actor<>'owner' and (h.mode<>'ai' or not h.consent_verified or o.generation<>h.generation)) or (o.actor='owner' and h.mode<>'human') then return jsonb_build_object('claimed',false); end if;
     update public.inbox_outbox set status='sending' where id=o.id;
     update public.message_logs set send_status='sending' where id=o.message_log_id;
   else raise exception 'INBOX_INVALID_ACTION'; end if;
   v_lease := gen_random_uuid();
   update public.inbox_handling set lease=v_lease,lease_operation=v_operation,lease_kind=p_payload->>'kind',lease_started_at=now(),lease_status='active' where conversation_id=h.conversation_id;
   return jsonb_build_object('claimed',true,'lease',v_lease,'from',b.sender,'to',h.customer,'body',o.body);
 elsif p_action='finish' then
   if h.lease is null or h.lease is distinct from (p_payload->>'lease')::uuid then raise exception 'INBOX_LEASE_MISMATCH'; end if;
   select * into o from public.inbox_outbox where conversation_id=h.conversation_id and operation=h.lease_operation for update;
   if v_status='uncertain' then
     update public.inbox_outbox set status='uncertain' where id=o.id;
     update public.message_logs set send_status='uncertain' where id=o.message_log_id;
     update public.inbox_handling set lease_status='uncertain' where conversation_id=h.conversation_id;
   elsif v_status='accepted' and (h.lease_kind='mutation' or coalesce(p_payload->>'sid','') ~ '^SM[0-9a-fA-F]{32}$') then
     update public.inbox_outbox set status='accepted',provider_sid=p_payload->>'sid' where id=o.id;
     update public.inbox_handling set lease=null,lease_operation=null,lease_kind=null,lease_started_at=null,lease_status=null,
       mode=case when mode='taking_over' then 'human' else mode end where conversation_id=h.conversation_id;
     update public.message_logs set twilio_message_sid=p_payload->>'sid',send_status='queued' where id=o.message_log_id;
     select status into v_early from public.inbox_delivery_events where provider_account=b.provider_account and provider_sid=p_payload->>'sid'
       and status in ('sent','delivered','failed','undelivered') order by (status<>'sent') desc,created_at,id limit 1;
     if found then
       update public.inbox_outbox set status=v_early,delivery_conflict=(select count(distinct status)>1 from public.inbox_delivery_events
         where provider_account=b.provider_account and provider_sid=p_payload->>'sid' and status in ('delivered','failed','undelivered')) where id=o.id;
       update public.message_logs set send_status=v_early where id=o.message_log_id;
     end if;
   else raise exception 'INBOX_INVALID_RESULT'; end if;
 else
   if p_action<>'get' then raise exception 'INBOX_INVALID_ACTION'; end if;
 end if;
 if p_action in ('takeover','resume','manual') then
   insert into public.inbox_control_receipts(conversation_id,operation,action,user_id) values(h.conversation_id,v_operation,p_action,(p_payload->>'user')::uuid);
 end if;
 -- Canceled drafts must not appear queued in the existing transcript UI.
 update public.message_logs m set send_status='canceled' from public.inbox_outbox x where x.conversation_id=h.conversation_id and x.status='canceled' and m.id=x.message_log_id;
 select * into h from public.inbox_handling where conversation_id=h.conversation_id;
 return jsonb_build_object('state',to_jsonb(h)-'lease','conversation',jsonb_build_object('id',h.conversation_id,'salon_id',h.salon_id,'customer_number',h.customer),
   'outbox',coalesce((select jsonb_agg(jsonb_build_object('operation',x.operation,'actor',x.actor,'status',x.status,'delivery_conflict',x.delivery_conflict))
     from (select * from public.inbox_outbox where conversation_id=h.conversation_id order by created_at desc,id desc limit 20) x),'[]'::jsonb));
end $$;
revoke all on function public.inbox_control_action(uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.inbox_control_action(uuid,uuid,text,jsonb) to service_role;
commit;
