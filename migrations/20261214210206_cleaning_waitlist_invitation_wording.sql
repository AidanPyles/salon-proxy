-- Inbox only. New approved invitation wording; retain historical v1 evidence.
-- No data backfill, provider call, consent grant, or activation.
begin;
set local lock_timeout='5s';
do $migration$
declare definition text; previous_guard text := $old$position('would you like to join our waitlist and receive texts from clearsunday cleaning when appointments become available?' in lower(invitation.body))=0$old$;
 new_guard text := $new$(position('would you like to join our waitlist and receive texts from clearsunday cleaning when appointments become available?' in lower(invitation.body))=0 and position('would you like to join our waitlist and receive a text when an opening becomes available?' in lower(invitation.body))=0)$new$;
 previous_version text := $old$'version','clearsunday-waitlist-updates-2026-12-14-v1'$old$;
 new_version text := $new$'version',case when position('would you like to join our waitlist and receive a text when an opening becomes available?' in lower(invitation.body))>0 then 'clearsunday-waitlist-updates-2026-12-14-v2' else 'clearsunday-waitlist-updates-2026-12-14-v1' end$new$;
begin
 definition:=pg_get_functiondef('public.cleaning_waitlist_action(uuid,text,jsonb,uuid)'::regprocedure);
 if position(previous_guard in definition)=0 or position(previous_version in definition)=0 then raise exception 'CLEANING_WAITLIST_MIGRATION_PREREQUISITE';end if;
 execute replace(replace(definition,previous_guard,new_guard),previous_version,new_version);
end $migration$;
commit;
