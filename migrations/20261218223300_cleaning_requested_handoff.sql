-- An explicit request for a person ends the Retell branch. Allow the
-- acknowledgement through the normal send gate before fencing later turns.
begin;
set local lock_timeout='5s';
create function public.cleaning_requested_handoff() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if not exists(
  select 1 from public.cleaning_turn_interpretations i
  join public.inbox_chat_turns t on t.id=i.turn_id and t.session_id=new.chat_session_id
  join public.cleaning_production_bindings b on b.salon_id=i.salon_id and b.operating_mode='waitlist'
  where i.conversation_id=new.conversation_id and i.generation=new.generation
    and i.turn_id=new.chat_turn_id and i.escalated and i.result->>'intent'='owner_review'
 ) then return new; end if;
 -- Reuse takeover semantics. The current lease is released by finish, or
 -- remains fenced for reconciliation if Twilio acceptance is uncertain.
 update public.inbox_handling set generation=generation+1,
   mode=case when lease is null then 'human' else 'taking_over' end
 where conversation_id=new.conversation_id and generation=new.generation and mode='ai';
 if found then
  update public.inbox_chat_sessions set status='obsolete'
   where id=new.chat_session_id and generation=new.generation and status='ready';
  update public.inbox_outbox set status='canceled'
   where conversation_id=new.conversation_id and generation=new.generation
     and actor in ('ai','followup') and status='queued';
 end if;
 return new;
end $$;
revoke all on function public.cleaning_requested_handoff() from public,anon,authenticated,service_role;
create trigger cleaning_requested_handoff after update of status on public.inbox_outbox
 for each row when (new.actor='ai' and new.chat_turn_id is not null and
 ((old.status='sending' and new.status in ('accepted','uncertain','failed')) or
 (old.status='queued' and new.status='canceled')))
 execute function public.cleaning_requested_handoff();
commit;
