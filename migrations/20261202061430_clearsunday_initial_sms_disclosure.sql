-- Local preparation only. No tenant enabled by this migration.
begin;
create table public.inbox_sms_disclosure_policy (
 salon_id uuid primary key references public.salons(id),
 enabled boolean not null default false,
 version text not null default 'clearsunday-v1' check(version='clearsunday-v1')
);
alter table public.inbox_sms_disclosure_policy enable row level security;
revoke all on public.inbox_sms_disclosure_policy from public,anon,authenticated,service_role;
alter table public.inbox_outbox add column sms_wire_body text,
 add column sms_disclosure_version text,
 add column sms_initial_disclosure boolean not null default false;
create index inbox_sms_initial_disclosure_idx on public.inbox_outbox(conversation_id)
 where sms_initial_disclosure;

-- Preserve draft bodies/quote presentations for idempotency. Persist the final
-- wire body separately under the SAME conversation lease used by all workers.
alter function public.inbox_control_action(uuid,uuid,text,jsonb)
 rename to inbox_control_before_sms_disclosure;
revoke all on function public.inbox_control_before_sms_disclosure(uuid,uuid,text,jsonb)
 from public,anon,authenticated,service_role;
create function public.inbox_control_action(p_salon uuid,p_conversation uuid,p_action text,p_payload jsonb default '{}')
returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb;o public.inbox_outbox%rowtype;wire text;first_message boolean;policy_version text;
begin
 result:=public.inbox_control_before_sms_disclosure(p_salon,p_conversation,p_action,p_payload);
 if p_action<>'claim' or p_payload->>'kind'<>'send' or not coalesce((result->>'claimed')::boolean,false) then return result;end if;
 select version into policy_version from public.inbox_sms_disclosure_policy where salon_id=p_salon and enabled;
 if not found then return result;end if;
 select * into o from public.inbox_outbox where conversation_id=p_conversation and operation=(p_payload->>'operation')::uuid for update;
 -- Owner replies, follow-up campaigns and notifications keep their own wording.
 if o.actor<>'ai' then return result;end if;
 if o.sms_wire_body is null then
  if exists(select 1 from public.inbox_outbox where conversation_id=p_conversation and sms_initial_disclosure
   and (status in ('sending','uncertain') or delivery_conflict)) then raise exception 'INBOX_DISCLOSURE_UNRESOLVED';end if;
  first_message:=not exists(select 1 from public.inbox_outbox where conversation_id=p_conversation
   and sms_initial_disclosure and status in ('accepted','sent','delivered'));
  -- Only the exact known conversational suffix is managed here. Never strip
  -- arbitrary disclosures or apply this normalization to another message type.
  wire:=btrim(regexp_replace(o.body,'(\s*Reply STOP to opt out[.]?\s*)+$','','i'));
  if length(wire)=0 then raise exception 'INBOX_INVALID_BODY';end if;
  if first_message then
   if wire !~* '^ClearSunday Cleaning([ :.!-]|$)' then wire:='ClearSunday Cleaning: '||wire;end if;
   wire:=wire||' Reply STOP to opt out.';
  end if;
  if length(wire)>1600 then raise exception 'INBOX_INVALID_BODY';end if;
  update public.inbox_outbox set sms_wire_body=wire,sms_disclosure_version=policy_version,sms_initial_disclosure=first_message where id=o.id;
  update public.message_logs set body=wire where id=o.message_log_id;
 else wire:=o.sms_wire_body;end if;
 return result||jsonb_build_object('body',wire);
end $$;
revoke all on function public.inbox_control_action(uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.inbox_control_action(uuid,uuid,text,jsonb) to service_role;
commit;
