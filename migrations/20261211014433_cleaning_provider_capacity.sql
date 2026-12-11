-- Inbox only. No approval, seeds, feature activation, or provider calls.
begin;
set local lock_timeout='5s';
create table public.cleaning_usage_policy(
 salon_id uuid primary key references public.salons(id), mode text not null check(mode in('daily','restricted_test')),
 enabled boolean not null default false, approved_at timestamptz,approved_by uuid references auth.users(id),
 run_id uuid not null,starts_at timestamptz not null,expires_at timestamptz not null,
 owner_recipient text,staff_recipient text,calendar_id text,conversation_id uuid references public.conversations(id),
 max_chats integer not null check(max_chats between 0 and 10),max_completions integer not null check(max_completions between 0 and 100),
 max_customer_sms integer not null check(max_customer_sms between 0 and 110),max_staff_sms integer not null check(max_staff_sms between 0 and 110),
 max_total_sms integer not null check(max_total_sms between 0 and 110),max_segments integer not null default 3 check(max_segments between 1 and 3),
 allowance_cents integer not null check(allowance_cents between 1 and 1000),
 check(expires_at>starts_at),check(not enabled or approved_at is not null and approved_by is not null),
 check(mode<>'restricted_test' or (expires_at-starts_at<=interval '20 minutes' and owner_recipient is not null and owner_recipient ~ '^\+[1-9][0-9]{7,14}$' and staff_recipient is not null and staff_recipient ~ '^\+[1-9][0-9]{7,14}$' and calendar_id is not null and length(calendar_id)>5 and max_chats<=1 and max_completions<=10 and max_customer_sms<=10 and max_staff_sms<=1 and max_total_sms<=11 and allowance_cents<=100))
);
create table public.cleaning_usage_attempts(
 salon_id uuid not null references public.salons(id),conversation_id uuid not null references public.conversations(id),
 kind text not null check(kind in('chat','completion','customer_sms','staff_sms','booking')),
 operation uuid not null,period text not null,run_id uuid,status text not null check(status in('reserved','accepted','uncertain','blocked')),
 segments integer not null default 0,estimated_cents integer not null default 0,reason text,
 created_at timestamptz not null default clock_timestamp(),finished_at timestamptz,
 primary key(salon_id,kind,operation)
);
create index cleaning_usage_period on public.cleaning_usage_attempts(salon_id,period) where status<>'blocked';
alter table public.cleaning_usage_policy enable row level security;
alter table public.cleaning_usage_attempts enable row level security;
revoke all on public.cleaning_usage_policy,public.cleaning_usage_attempts from public,anon,authenticated,service_role;
alter table public.cleaning_owner_work drop constraint cleaning_owner_work_code_check;
alter table public.cleaning_owner_work add constraint cleaning_owner_work_code_check check(code in('CUSTOMER_REQUEST','REVIEW_REQUIRED','OUTCOME_UNCERTAIN','NO_AVAILABLE_SLOT','GOOGLE_RECONNECT_REQUIRED','TOOL_FAILED','USAGE_LIMIT_REACHED'));

create function public.cleaning_usage_action(p_salon uuid,p_conversation uuid,p_action text,p_payload jsonb default '{}',p_actor uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare cfg public.cleaning_usage_policy; prior public.cleaning_usage_attempts; k text=p_payload->>'kind'; op uuid=(p_payload->>'operation')::uuid; seg integer=coalesce((p_payload->>'segments')::integer,0);
 c public.conversations; body text; recipient text; reason text; period_key text; totals record; cents integer; ref uuid; result jsonb;
begin
 if p_salon is null then raise exception 'CLEANING_SCOPE_REQUIRED';end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cleaning_usage:'||p_salon::text,0));
 if p_action='configure' then
  if p_actor is null or not exists(select 1 from public.admin_users where user_id=p_actor) or not exists(select 1 from public.salon_users where user_id=p_actor and salon_id=p_salon) then raise exception 'CLEANING_ADMIN_REQUIRED';end if;
  if p_payload->>'approved' is distinct from 'true' then raise exception 'CLEANING_USAGE_APPROVAL_REQUIRED';end if;
  insert into public.cleaning_usage_policy(salon_id,mode,enabled,approved_at,approved_by,run_id,starts_at,expires_at,owner_recipient,staff_recipient,calendar_id,max_chats,max_completions,max_customer_sms,max_staff_sms,max_total_sms,max_segments,allowance_cents)
  values(p_salon,p_payload->>'mode',true,clock_timestamp(),p_actor,(p_payload->>'run_id')::uuid,(p_payload->>'starts_at')::timestamptz,(p_payload->>'expires_at')::timestamptz,p_payload->>'owner_recipient',p_payload->>'staff_recipient',p_payload->>'calendar_id',(p_payload->>'max_chats')::integer,(p_payload->>'max_completions')::integer,(p_payload->>'max_customer_sms')::integer,(p_payload->>'max_staff_sms')::integer,(p_payload->>'max_total_sms')::integer,(p_payload->>'max_segments')::integer,(p_payload->>'allowance_cents')::integer)
  on conflict(salon_id) do update set conversation_id=case when cleaning_usage_policy.run_id=excluded.run_id then cleaning_usage_policy.conversation_id else null end,(mode,enabled,approved_at,approved_by,run_id,starts_at,expires_at,owner_recipient,staff_recipient,calendar_id,max_chats,max_completions,max_customer_sms,max_staff_sms,max_total_sms,max_segments,allowance_cents)=(excluded.mode,excluded.enabled,excluded.approved_at,excluded.approved_by,excluded.run_id,excluded.starts_at,excluded.expires_at,excluded.owner_recipient,excluded.staff_recipient,excluded.calendar_id,excluded.max_chats,excluded.max_completions,excluded.max_customer_sms,excluded.max_staff_sms,excluded.max_total_sms,excluded.max_segments,excluded.allowance_cents);
  return jsonb_build_object('configured',true);
 end if;
 if p_action='disable' then
  if p_actor is null or not exists(select 1 from public.admin_users where user_id=p_actor) or not exists(select 1 from public.salon_users where user_id=p_actor and salon_id=p_salon) then raise exception 'CLEANING_ADMIN_REQUIRED';end if;
  update public.cleaning_usage_policy set enabled=false where salon_id=p_salon;return '{"disabled":true}';
 end if;
 if p_action='profile' and p_actor is null then select * into cfg from public.cleaning_usage_policy where salon_id=p_salon;return jsonb_build_object('mode',cfg.mode,'enabled',coalesce(cfg.enabled,false),'approved',cfg.approved_at is not null);end if;
 if p_actor is not null then raise exception 'CLEANING_SCOPE_REQUIRED';end if;
 select * into c from public.conversations where id=p_conversation and salon_id=p_salon;
 if not found or op is null or k not in('chat','completion','customer_sms','staff_sms','booking') then raise exception 'CLEANING_SCOPE_REQUIRED';end if;
 select * into prior from public.cleaning_usage_attempts where salon_id=p_salon and kind=k and operation=op;
 if prior.operation is not null and prior.conversation_id<>p_conversation then raise exception 'CLEANING_SCOPE_REQUIRED';end if;
 if p_action='finish' then
  if prior.status is distinct from 'reserved' then return jsonb_build_object('status',prior.status);end if;
  if p_payload->>'status' not in('accepted','uncertain') then raise exception 'CLEANING_USAGE_INVALID';end if;
  update public.cleaning_usage_attempts set status=p_payload->>'status',finished_at=clock_timestamp() where salon_id=p_salon and kind=k and operation=op;
  return jsonb_build_object('recorded',true);
 end if;
 if p_action<>'reserve' then raise exception 'CLEANING_USAGE_INVALID';end if;
 if prior.operation is not null then return jsonb_build_object('allowed',false,'reason','operation_already_reserved','status',prior.status);end if;
 -- Bind every charge to a durable server operation, not a model-supplied token.
 if k='chat' then select id into ref from public.inbox_chat_sessions where id=op and conversation_id=p_conversation and status='creating';
 elsif k='completion' then select id into ref from public.inbox_chat_turns where id=op and conversation_id=p_conversation and status='running';
 elsif k='customer_sms' then select id,coalesce(sms_wire_body,inbox_outbox.body) into ref,body from public.inbox_outbox where operation=op and conversation_id=p_conversation and status='sending';
 elsif k='staff_sms' then select n.id,n.body,n.recipient into ref,body,recipient from public.cleaning_job_notifications n join public.cleaning_booking_terms b on b.id=n.booking_id where n.id=op and n.salon_id=p_salon and b.conversation_id=p_conversation and n.status='sending';
 else select id into ref from public.cleaning_booking_terms where operation_id=op and salon_id=p_salon and conversation_id=p_conversation and status='reserved';end if;
 if ref is null then raise exception 'CLEANING_USAGE_OPERATION_REQUIRED';end if;
 if k in('customer_sms','staff_sms') and (seg<1 or seg>24 or body is distinct from p_payload->>'body') then raise exception 'CLEANING_USAGE_MESSAGE_MISMATCH';end if;
 select * into cfg from public.cleaning_usage_policy where salon_id=p_salon;
 period_key=case when cfg.mode='restricted_test' then 'test:'||cfg.run_id::text else 'day:'||(clock_timestamp() at time zone 'America/Los_Angeles')::date::text end;
 cents=case when k='completion' then 3 when k='chat' then 1 when k in('customer_sms','staff_sms') then seg*2 else 0 end;
 if cfg.salon_id is null or not cfg.enabled or cfg.approved_at is null then reason='spending_not_approved';
 elsif clock_timestamp()<cfg.starts_at or clock_timestamp()>=cfg.expires_at then reason='usage_window_closed';
 elsif cfg.mode='restricted_test' and (c.customer_number is distinct from cfg.owner_recipient or k='staff_sms' and recipient is distinct from cfg.staff_recipient) then reason='restricted_recipient';
 elsif cfg.mode='restricted_test' and (cfg.conversation_id is not null and cfg.conversation_id<>p_conversation or cfg.conversation_id is null and k<>'chat') then reason='restricted_conversation';
 elsif cfg.mode='restricted_test' and k='staff_sms' and not exists(select 1 from public.cleaning_job_notifications n join public.cleaning_booking_terms b on b.id=n.booking_id join public.cleaning_usage_attempts u on u.operation=b.operation_id and u.salon_id=p_salon and u.kind='booking' and u.status='accepted' and u.run_id=cfg.run_id where n.id=op) then reason='restricted_booking';
 elsif seg>cfg.max_segments then reason='segment_limit';
 end if;
 select count(*) filter(where kind='chat') chats,count(*) filter(where kind='completion') completions,count(*) filter(where kind='customer_sms') customer_sms,count(*) filter(where kind='staff_sms') staff_sms,count(*) filter(where kind in('customer_sms','staff_sms')) total_sms,count(*) filter(where kind='booking') bookings,coalesce(sum(estimated_cents),0) estimated into totals from public.cleaning_usage_attempts where salon_id=p_salon and period=period_key and status<>'blocked';
 if reason is null and (k='chat' and totals.chats>=cfg.max_chats or k='completion' and totals.completions>=cfg.max_completions or k='customer_sms' and totals.customer_sms>=cfg.max_customer_sms or k='staff_sms' and totals.staff_sms>=cfg.max_staff_sms or k in('customer_sms','staff_sms') and totals.total_sms>=cfg.max_total_sms or k='booking' and cfg.mode='restricted_test' and totals.bookings>=1 or totals.estimated+cents>cfg.allowance_cents) then reason='capacity_limit';end if;
 if reason is null and cfg.mode='restricted_test' and k='chat' and cfg.conversation_id is null then update public.cleaning_usage_policy set conversation_id=p_conversation where salon_id=p_salon;end if;
 insert into public.cleaning_usage_attempts(salon_id,conversation_id,kind,operation,period,run_id,status,segments,estimated_cents,reason) values(p_salon,p_conversation,k,op,period_key,cfg.run_id,case when reason is null then 'reserved' else 'blocked' end,seg,case when reason is null then cents else 0 end,reason);
 if reason is not null then
  insert into public.cleaning_owner_work(salon_id,conversation_id,operation,kind,code) values(p_salon,p_conversation,op,'owner_review','USAGE_LIMIT_REACHED') on conflict do nothing;
 end if;
 return jsonb_build_object('allowed',reason is null,'reason',reason,'mode',cfg.mode,'calendar_id',cfg.calendar_id,'expires_at',cfg.expires_at);
end$$;
revoke all on function public.cleaning_usage_action(uuid,uuid,text,jsonb,uuid) from public,anon,authenticated;
grant execute on function public.cleaning_usage_action(uuid,uuid,text,jsonb,uuid) to service_role;
commit;
