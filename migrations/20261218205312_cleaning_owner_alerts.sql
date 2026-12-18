-- No backfill. Record only IDs, never another copy of customer texts or phone numbers.
set local lock_timeout='3s';
create table public.cleaning_owner_alerts(
 id uuid primary key default gen_random_uuid(),
 salon_id uuid not null, conversation_id uuid not null,
 kind text not null check(kind in ('lead','inbound')), event_key text not null,
 intake_id uuid, created_at timestamptz not null default clock_timestamp(),
 status text not null default 'queued' check(status in ('queued','sending','accepted','delivered','failed','uncertain','skipped')),
 claimed_at timestamptz, updated_at timestamptz not null default clock_timestamp(),
 provider_sid text unique, error_code text,
 unique(salon_id,kind,event_key)
);
create index cleaning_owner_alert_pending on public.cleaning_owner_alerts(salon_id,created_at) where status in ('queued','sending');
alter table public.cleaning_owner_alerts enable row level security;
revoke all on public.cleaning_owner_alerts from public,anon,authenticated,service_role;

create table public.cleaning_owner_alert_binding(
 salon_id uuid primary key, enabled_from timestamptz not null default clock_timestamp(),
 destination_hash bytea not null, worker_seen_at timestamptz
);
alter table public.cleaning_owner_alert_binding enable row level security;
revoke all on public.cleaning_owner_alert_binding from public,anon,authenticated,service_role;
-- Pin the verified destination. Changing the recipient in a browser cannot redirect private texts.
insert into public.cleaning_owner_alert_binding(salon_id,destination_hash)
 select id,sha256(convert_to(owner_phone,'UTF8')) from public.salons
 where id='b38eb4a0-3362-405c-9970-4340b2c9febb' and owner_phone ~ '^\+1[0-9]{10}$' and right(owner_phone,4)='4108';

create function public.cleaning_owner_enqueue() returns trigger
language plpgsql security definer set search_path='' as $$
declare sid uuid; event_id text; source_id uuid; kind_name text; since timestamptz;
begin
 select c.salon_id,b.enabled_from into sid,since from public.conversations c
 join public.cleaning_owner_alert_binding b on b.salon_id=c.salon_id
 join public.salons s on s.id=b.salon_id and s.active and s.owner_sms_alerts_enabled
 where c.id=new.conversation_id;
 if not found or new.created_at<since then return new; end if;
 if tg_table_name='cleaning_intake_handoffs' then
  if new.salon_id<>sid or (new.lead->>'completedAt')::timestamptz<since then return new; end if;
  kind_name:='lead';source_id:=new.intake_id;
  event_id:=coalesce(nullif(new.lead->>'submissionId',''),new.intake_id::text);
 else
  if not exists(select 1 from public.inbox_control_bindings where salon_id=sid and enabled and provider_account=new.provider_account) then return new;end if;
  kind_name:='inbound';event_id:=new.provider_sid;
 end if;
 insert into public.cleaning_owner_alerts(salon_id,conversation_id,kind,event_key,intake_id)
 values(sid,new.conversation_id,kind_name,event_id,source_id)
 on conflict(salon_id,kind,event_key) do nothing;
 return new;
exception when others then
 -- A notification failure must never roll back customer intake or STOP processing.
 raise warning 'cleaning_owner_alert_enqueue failed source=% sqlstate=%',tg_table_name,sqlstate;
 return new;
end $$;
revoke all on function public.cleaning_owner_enqueue() from public,anon,authenticated,service_role;
create trigger cleaning_owner_alert_lead after insert on public.cleaning_intake_handoffs
 for each row execute function public.cleaning_owner_enqueue();
create trigger cleaning_owner_alert_inbound after insert on public.inbox_inbound_receipts
 for each row execute function public.cleaning_owner_enqueue();

create function public.cleaning_owner_alert_action(p_salon uuid,p_action text,p_payload jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare a public.cleaning_owner_alerts; cfg public.cleaning_owner_alert_binding;
 s public.salons; binding public.inbox_control_bindings; customer text; lead jsonb; msg text;
 target text:=p_payload->>'status'; provider text:=p_payload->>'sid';
begin
 select * into strict cfg from public.cleaning_owner_alert_binding where salon_id=p_salon;
 if p_action='claim' then
  if cfg.worker_seen_at is null or cfg.worker_seen_at<now()-interval '5 minutes' then
   if not exists(select 1 from public.inbox_control_bindings b join public.salons z on z.id=b.salon_id
     where b.salon_id=p_salon and b.enabled and b.provider_account=p_payload->>'account'
       and b.sender=p_payload->>'sender' and b.sender=z.twilio_number) then raise exception 'OWNER_ALERT_BINDING_MISMATCH';end if;
   update public.cleaning_owner_alert_binding set worker_seen_at=clock_timestamp() where salon_id=p_salon;
  end if;
  -- A crash after claiming can include a successful external write. Never requeue it.
  update public.cleaning_owner_alerts set status='uncertain',error_code='INTERRUPTED',updated_at=clock_timestamp()
   where salon_id=p_salon and status='sending' and claimed_at<now()-interval '5 minutes';
  select * into a from public.cleaning_owner_alerts where salon_id=p_salon and status='queued'
   order by created_at,id limit 1 for update skip locked;
  if not found then return null;end if;
  select * into s from public.salons where id=p_salon;
  select * into binding from public.inbox_control_bindings where salon_id=p_salon;
  select customer_number into customer from public.conversations where salon_id=p_salon and id=a.conversation_id;
  if not coalesce(s.active and s.owner_sms_alerts_enabled and binding.enabled and binding.sender=s.twilio_number
    and binding.provider_account=p_payload->>'account' and s.twilio_number=p_payload->>'sender'
    and sha256(convert_to(s.owner_phone,'UTF8'))=cfg.destination_hash and s.owner_phone<>s.twilio_number
    and customer is not null,false)
    or exists(select 1 from public.inbox_handling h where h.salon_id=p_salon and h.customer=s.owner_phone and h.suppressed) then
   update public.cleaning_owner_alerts set status='skipped',error_code='DESTINATION_DISABLED',updated_at=clock_timestamp() where id=a.id;
   return jsonb_build_object('id',a.id,'skipped',true);
  end if;
  if a.kind='lead' then
   select h.lead into lead from public.cleaning_intake_handoffs h where h.salon_id=p_salon and h.conversation_id=a.conversation_id and h.intake_id=a.intake_id;
  else
   select m.body into msg from public.message_logs m where m.salon_id=p_salon and m.conversation_id=a.conversation_id
    and m.twilio_message_sid=a.event_key and m.direction='inbound' and m.from_number=customer and m.to_number=binding.sender;
  end if;
  update public.cleaning_owner_alerts set status='sending',claimed_at=clock_timestamp(),updated_at=clock_timestamp() where id=a.id;
  return jsonb_build_object('id',a.id,'kind',a.kind,'conversation',a.conversation_id,'phone',customer,
   'lead',lead,'message',msg,'to',s.owner_phone,'from',binding.sender);
 end if;
 if p_action<>'finish' or target is null or target not in ('accepted','delivered','failed','uncertain') then raise exception 'INVALID_ALERT_ACTION';end if;
 select * into strict a from public.cleaning_owner_alerts where salon_id=p_salon and id=(p_payload->>'id')::uuid for update;
 if a.status in ('queued','skipped') or (a.provider_sid is not null and a.provider_sid is distinct from provider)
   or (target in ('accepted','delivered') and provider is null) then raise exception 'INVALID_ALERT_RECEIPT';end if;
 if a.status not in ('delivered','failed') and not (a.status='accepted' and target='uncertain') then
  update public.cleaning_owner_alerts set status=target,provider_sid=provider,updated_at=clock_timestamp(),
   error_code=case when target in ('failed','uncertain') then left(p_payload->>'code',48) end where id=a.id;
 end if;
 return 'true'::jsonb;
end $$;
revoke all on function public.cleaning_owner_alert_action(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.cleaning_owner_alert_action(uuid,text,jsonb) to service_role;
