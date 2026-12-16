-- Admin-only waitlist projection. Keep quote snapshots immutable, including old single-service terms.
begin;
set local lock_timeout='5s';
do $migration$
declare
  definition text:=pg_get_functiondef('public.cleaning_waitlist_action(uuid,text,jsonb,uuid)'::regprocedure);
  anchor text:=$old$qq.terms->'amount_cents' amount_cents,qq.version_id pricing_version$old$;
begin
  if position(anchor in definition)=0 then raise exception 'CLEANING_WAITLIST_LIST_PREREQUISITE';end if;
  execute replace(definition,anchor,anchor||$new$,
    qq.terms->'recurring_plan' recurring_plan,qq.accepted_at price_agreed_at$new$);
end $migration$;
commit;
