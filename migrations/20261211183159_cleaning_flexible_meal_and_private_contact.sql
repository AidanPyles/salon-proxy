-- Inbox only; no activation, live data updates, payroll classification or waiver.
begin;
set local lock_timeout='5s';
alter function public.cleaning_reservation_end(jsonb,timestamptz) rename to cleaning_reservation_end_fixed_breaks;
create function public.cleaning_reservation_end(t jsonb,starts timestamptz) returns timestamptz language plpgsql immutable set search_path='' as $$
declare s jsonb:=t->'scheduling'; m jsonb:=s->'mealPolicy'; ends timestamptz;
begin
 ends:=public.cleaning_reservation_end_fixed_breaks(t,starts);
 if t->>'pricing_schema'='2' and m is not null then
  if m->>'mode' is distinct from 'between_jobs_with_in_job_fallback' or m->>'minutes' is distinct from '30' or m->>'latestStartAfterMinutes' is distinct from '300' or m->>'waiver' is distinct from 'false' or s->>'shortRestBreaks' is distinct from 'included_in_cleaning_duration' or jsonb_array_length(s->'breaks')<>0 or coalesce(s->>'travelBaselineMinutes','')!~ '^[0-9]{1,3}$' or (s->>'travelBaselineMinutes')::integer>240 then raise exception 'CLEANING_INVALID_BREAK_RULES';end if;
  if (t->>'required_duration_minutes')::integer>300 then ends:=ends+interval '30 minutes';end if;
 end if;
 return ends;
end $$;
create function public.cleaning_meal_pair(s jsonb,a timestamptz,b timestamptz,ta jsonb,c timestamptz,d timestamptz,tz jsonb,travel integer) returns void language plpgsql immutable set search_path='' as $$
declare deadline timestamptz:=a+interval '5 hours';route integer;fixed_meal boolean;
begin
 if s->'mealPolicy' is null then return;end if;
 route:=greatest(travel,(s->>'travelBaselineMinutes')::integer);
 if travel is null or travel<0 or a is null or b<=a or c<b or d<=c then raise exception 'CLEANING_SCHEDULING_EVIDENCE_REQUIRED';end if;
 if c-b<make_interval(mins=>route) then raise exception 'CLEANING_TRAVEL_BREAK_CONFLICT';end if;
 if d<=deadline then return;end if;
 -- Credit only an evidenced protected pause in the earlier immutable reservation.
 if ta->'scheduling'->'mealPolicy' is not null and (ta->>'required_duration_minutes')::integer>300 and b=public.cleaning_reservation_end(ta,a) then return;end if;
 select exists(select 1 from jsonb_array_elements(coalesce(ta->'scheduling'->'breaks','[]')) r where r->>'kind'='meal' and r->>'mode'='pause' and (r->>'day')::integer=extract(dow from a at time zone 'America/Los_Angeles')::integer and (r->>'endMinute')::integer-(r->>'startMinute')::integer>=30 and ((a at time zone 'America/Los_Angeles')::date+make_interval(mins=>(r->>'startMinute')::integer)) at time zone 'America/Los_Angeles' between a and deadline) into fixed_meal;
 if fixed_meal and b=public.cleaning_reservation_end(ta,a) then return;end if;
 if b>deadline then raise exception 'CLEANING_MEAL_TIMING_REVIEW_REQUIRED';end if;
 if c-b<make_interval(mins=>route+30) then raise exception 'CLEANING_MEAL_AND_TRAVEL_GAP';end if;
 if tz->'scheduling'->'mealPolicy' is not null and (tz->>'required_duration_minutes')::integer>300 then raise exception 'CLEANING_MEAL_PLAN_REVISION_REQUIRED';end if;
end $$;
create function public.cleaning_assert_meal_day(salon uuid,booking uuid,t jsonb,starts timestamptz,ends timestamptz,travel_before integer,travel_after integer) returns void language plpgsql security definer set search_path='' as $$
declare j record;s jsonb:=t->'scheduling';route integer;
begin
 if s->'mealPolicy' is null then return;end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('cleaning:'||salon::text,0));
 for j in select x.*,coalesce(cap.travel_before,0) prior_before,coalesce(cap.travel_after,0) prior_after from (
   select id,start_at,end_at,terms from public.cleaning_booking_terms where salon_id=salon and id<>booking and status<>'cancelled'
   union all select booking_id,(proposed->>'start_at')::timestamptz,(proposed->>'end_at')::timestamptz,proposed->'terms' from public.cleaning_booking_changes where salon_id=salon and booking_id<>booking and status in('applying','uncertain') and kind<>'cancel'
  ) x left join public.cleaning_booking_capacity cap on cap.booking_id=x.id where (x.start_at at time zone 'America/Los_Angeles')::date=(starts at time zone 'America/Los_Angeles')::date loop
  if j.end_at<=starts then perform public.cleaning_meal_pair(s,j.start_at,j.end_at,j.terms,starts,ends,t,greatest(travel_before,j.prior_after));
  elsif ends<=j.start_at then perform public.cleaning_meal_pair(s,starts,ends,t,j.start_at,j.end_at,j.terms,greatest(travel_after,j.prior_before));
  else raise exception 'CLEANING_CAPACITY_CONFLICT';end if;
 end loop;
end $$;
create function public.cleaning_guard_meal_day() returns trigger language plpgsql security definer set search_path='' as $$
declare cap public.cleaning_booking_capacity;begin
 if new.status='cancelled' or new.terms->'scheduling'->'mealPolicy' is null then return new;end if;
 select * into cap from public.cleaning_booking_capacity where booking_id=new.id;
 -- Actual capacity evidence is checked again after reserve/claim in the RPC.
 perform public.cleaning_assert_meal_day(new.salon_id,new.id,new.terms,new.start_at,new.end_at,greatest(coalesce(cap.travel_before,0),(new.terms->'scheduling'->>'travelBaselineMinutes')::integer),greatest(coalesce(cap.travel_after,0),(new.terms->'scheduling'->>'travelBaselineMinutes')::integer));return new;
end $$;
create trigger cleaning_guard_meal_day before insert or update of start_at,end_at,terms,status on public.cleaning_booking_terms for each row execute function public.cleaning_guard_meal_day();
-- Preserve existing locking, scope, consent and idempotency wrappers. Read-back
-- drift aborts this migration, rather than replacing unknown function versions.
do $patch$ declare definition text;needle text;replacement text;begin
 definition:=pg_get_functiondef('public.cleaning_pricing_action(uuid,text,jsonb,uuid)'::regprocedure);
 -- Find the installed capacity layer, not the outer import/usage wrapper.
 definition:=pg_get_functiondef('public.cleaning_pricing_before_import(uuid,text,jsonb,uuid)'::regprocedure);
 needle:='insert into public.cleaning_booking_capacity values(b.id,v_travel_before,v_travel_after);';
 if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 then raise exception 'CLEANING_MEAL_MIGRATION_DRIFT';end if;
 replacement:=needle||$x$perform public.cleaning_assert_meal_day(p_salon,b.id,b.terms,b.start_at,b.end_at,v_travel_before,v_travel_after);$x$;
 execute replace(definition,needle,replacement);
 definition:=pg_get_functiondef('public.cleaning_booking_change_action(uuid,text,jsonb,uuid)'::regprocedure);
 needle:='gap=greatest(travel,(sche->>''minimumGapMinutes'')::integer,(r.proposed->''terms''->>''buffer_before_minutes'')::integer,(r.proposed->''terms''->>''buffer_after_minutes'')::integer);';
 if (length(definition)-length(replace(definition,needle,'')))/length(needle)<>1 then raise exception 'CLEANING_MEAL_MIGRATION_DRIFT';end if;
 execute replace(definition,needle,needle||$x$perform public.cleaning_assert_meal_day(p_salon,b.id,r.proposed->'terms',(r.proposed->>'start_at')::timestamptz,(r.proposed->>'end_at')::timestamptz,travel,travel);$x$);
end $patch$;
-- Include immutable job terms in server-only roster evidence, including uncertain revisions.
do $patch$ declare d text;old_text text;new_text text;begin
 d:=pg_get_functiondef('public.cleaning_connection_action(uuid,text,jsonb)'::regprocedure);
 old_text:=$x$jsonb_build_object('id',id,'start_at',start_at,'end_at',end_at)) from (select id,start_at,end_at from public.cleaning_booking_terms$x$;
 new_text:=$x$jsonb_build_object('id',id,'start_at',start_at,'end_at',end_at,'terms',terms,'travel_before',coalesce((select travel_before from public.cleaning_booking_capacity where booking_id=held.id),0),'travel_after',coalesce((select travel_after from public.cleaning_booking_capacity where booking_id=held.id),0))) from (select id,start_at,end_at,terms from public.cleaning_booking_terms$x$;
 if position(old_text in d)=0 then raise exception 'CLEANING_MEAL_MIGRATION_DRIFT';end if;d:=replace(d,old_text,new_text);
 d:=replace(d,$x$select booking_id,(proposed->>'start_at')::timestamptz,(proposed->>'end_at')::timestamptz from public.cleaning_booking_changes$x$,$x$select booking_id,(proposed->>'start_at')::timestamptz,(proposed->>'end_at')::timestamptz,proposed->'terms' from public.cleaning_booking_changes$x$);execute d;
end $patch$;
-- Snapshot the actual tenant-scoped conversation contact at reservation time.
-- Historical jobs are NOT backfilled from a newer or unrelated lead.
alter table public.cleaning_job_details add column customer_phone text check(customer_phone is null or customer_phone ~ '^\+[1-9][0-9]{7,14}$');
do $patch$ declare d text;signature text;old_text text;new_text text;begin
 d:=pg_get_functiondef('public.cleaning_capture_job_details()'::regprocedure);
 old_text:='return new;';new_text:=$x$update public.cleaning_job_details set customer_phone=(select customer_number from public.conversations where id=new.conversation_id and salon_id=new.salon_id) where booking_id=new.id;return new;$x$;
 if position(old_text in d)=0 then raise exception 'CLEANING_CONTACT_MIGRATION_DRIFT';end if;execute replace(d,old_text,new_text);
 foreach signature in array array['public.cleaning_job_details_before_changes(uuid,text,jsonb,uuid)','public.cleaning_booking_change_action(uuid,text,jsonb,uuid)'] loop
  d:=pg_get_functiondef(signature::regprocedure);old_text:=$x$'firstName',d.first_name,'instructions',d.instructions,'revision',d.revision$x$;new_text:=old_text||$x$,'customerPhone',d.customer_phone$x$;
  if position(old_text in d)=0 then raise exception 'CLEANING_CONTACT_MIGRATION_DRIFT';end if;execute replace(d,old_text,new_text);
 end loop;
end $patch$;
revoke all on function public.cleaning_reservation_end(jsonb,timestamptz),public.cleaning_reservation_end_fixed_breaks(jsonb,timestamptz),public.cleaning_meal_pair(jsonb,timestamptz,timestamptz,jsonb,timestamptz,timestamptz,jsonb,integer),public.cleaning_assert_meal_day(uuid,uuid,jsonb,timestamptz,timestamptz,integer,integer),public.cleaning_guard_meal_day() from public,anon,authenticated,service_role;
grant execute on function public.cleaning_reservation_end(jsonb,timestamptz),public.cleaning_meal_pair(jsonb,timestamptz,timestamptz,jsonb,timestamptz,timestamptz,jsonb,integer) to service_role;
-- Invoker helper requires access to its fixed-window implementation.
grant execute on function public.cleaning_reservation_end_fixed_breaks(jsonb,timestamptz) to service_role;
commit;
