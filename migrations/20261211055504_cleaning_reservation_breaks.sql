-- Inbox only. Scheduling-only; no policy activation, data rewrites or payroll rules.
begin;
set local lock_timeout='5s';
create function public.cleaning_reservation_end(t jsonb,starts timestamptz) returns timestamptz
language plpgsql immutable set search_path='' as $$
declare ends timestamptz;minutes integer;s jsonb;r jsonb;x timestamptz;y timestamptz;a timestamp;prev_day integer:=-1;prev_end integer:=-1;d integer;lo integer;hi integer;
begin
 if t->>'required_duration_minutes' is null or t->>'required_duration_minutes' !~ '^[0-9]+$' or starts is null then raise exception 'CLEANING_DURATION_MISMATCH';end if;
 minutes:=(t->>'required_duration_minutes')::integer;
 if minutes not between 1 and 2880 then raise exception 'CLEANING_DURATION_MISMATCH';end if;
 ends:=starts+make_interval(mins=>minutes);
 if t->>'pricing_schema' is distinct from '2' then return ends;end if;
 s:=t->'scheduling';a:=starts at time zone 'America/Los_Angeles';
 if s->>'timeZone' is distinct from 'America/Los_Angeles' or jsonb_typeof(s->'breaks') is distinct from 'array' or jsonb_array_length(s->'breaks')>70 then raise exception 'CLEANING_INVALID_BREAK_RULES';end if;
 for r in select value from jsonb_array_elements(s->'breaks') order by (value->>'day')::integer,(value->>'startMinute')::integer loop
  if r->>'day' is null or r->>'startMinute' is null or r->>'endMinute' is null or r->>'day' !~ '^[0-9]+$' or r->>'startMinute' !~ '^[0-9]+$' or r->>'endMinute' !~ '^[0-9]+$' or exists(select 1 from jsonb_object_keys(r) k where k not in('day','startMinute','endMinute','kind','mode')) then raise exception 'CLEANING_INVALID_BREAK_RULES';end if;
  d:=(r->>'day')::integer;lo:=(r->>'startMinute')::integer;hi:=(r->>'endMinute')::integer;
  if d not between 0 and 6 or lo<(s->>'startMinute')::integer or hi>(s->>'endMinute')::integer or hi<=lo or (d=prev_day and lo<prev_end) or ((r?'kind' or r?'mode') and (coalesce(r->>'kind','') not in('meal','rest','other') or coalesce(r->>'mode','') not in('pause','block'))) then raise exception 'CLEANING_INVALID_BREAK_RULES';end if;
  prev_day:=d;prev_end:=hi;
  if d<>extract(dow from a)::integer then continue;end if;
  x:=(a::date+make_interval(mins=>lo)) at time zone 'America/Los_Angeles';y:=(a::date+make_interval(mins=>hi)) at time zone 'America/Los_Angeles';
  -- Reject ambiguous/nonexistent local wall times just like the JS planner.
  if (x at time zone 'America/Los_Angeles')<>a::date+make_interval(mins=>lo) or (y at time zone 'America/Los_Angeles')<>a::date+make_interval(mins=>hi)
    or ((x-interval '1 hour') at time zone 'America/Los_Angeles')=(x at time zone 'America/Los_Angeles') or ((x+interval '1 hour') at time zone 'America/Los_Angeles')=(x at time zone 'America/Los_Angeles')
    or ((y-interval '1 hour') at time zone 'America/Los_Angeles')=(y at time zone 'America/Los_Angeles') or ((y+interval '1 hour') at time zone 'America/Los_Angeles')=(y at time zone 'America/Los_Angeles') then raise exception 'CLEANING_INVALID_BREAK_RULES';end if;
  if starts<y and ends>x then
   if r->>'mode' is distinct from 'pause' or starts>=x then raise exception 'CLEANING_REQUIRED_BREAK';end if;
   ends:=ends+(y-x);
  end if;
 end loop;
 return ends;
end $$;

create function public.cleaning_travel_fits(s jsonb,starts timestamptz,ends timestamptz,minutes integer) returns boolean
language plpgsql immutable set search_path='' as $$
declare a timestamp:=starts at time zone 'America/Los_Angeles';z timestamp:=ends at time zone 'America/Los_Angeles';cursor_min numeric;end_min numeric;r jsonb;
begin
 if starts is null or ends is null or a::date<>z::date or minutes is null or minutes<0 then return false;end if;
 cursor_min:=greatest((s->>'startMinute')::integer,extract(hour from a)*60+extract(minute from a)+extract(second from a)/60);
 end_min:=least((s->>'endMinute')::integer,extract(hour from z)*60+extract(minute from z)+extract(second from z)/60);
 if minutes=0 then return end_min>=cursor_min;end if;
 for r in select value from jsonb_array_elements(s->'breaks') where (value->>'day')::integer=extract(dow from a)::integer order by (value->>'startMinute')::integer loop
  if (r->>'endMinute')::integer<=cursor_min or (r->>'startMinute')::integer>=end_min then continue;end if;
  if (r->>'startMinute')::integer-cursor_min>=minutes then return true;end if;
  cursor_min:=greatest(cursor_min,(r->>'endMinute')::integer);
 end loop;
 return end_min-cursor_min>=minutes;
end $$;

create function public.cleaning_assert_reservation(t jsonb,starts timestamptz,ends timestamptz,travel_before integer,travel_after integer,earlier_end timestamptz,later_start timestamptz) returns void
language plpgsql immutable set search_path='' as $$
declare s jsonb:=t->'scheduling';a timestamp:=starts at time zone 'America/Los_Angeles';z timestamp:=ends at time zone 'America/Los_Angeles';x timestamp;y timestamp;r jsonb;
begin
 if ends is distinct from public.cleaning_reservation_end(t,starts) then raise exception 'CLEANING_DURATION_MISMATCH';end if;
 if t->>'pricing_schema' is distinct from '2' then return;end if;
 if travel_before is null or travel_after is null or travel_before<0 or travel_after<0 then raise exception 'CLEANING_SCHEDULING_EVIDENCE_REQUIRED';end if;
 if s->>'availabilityConfirmed' is distinct from 'true' or s->>'durationsReviewed' is distinct from 'true' or s->>'breaksConfirmed' is distinct from 'true' then raise exception 'CLEANING_CLEANER_REVIEW_REQUIRED';end if;
 if a::date<>z::date or a::date<(s->>'startDate')::date or not(s->'workingDays' @> jsonb_build_array(extract(dow from a)::integer)) or extract(hour from a)*60+extract(minute from a)+extract(second from a)/60<(s->>'startMinute')::integer or extract(hour from z)*60+extract(minute from z)+extract(second from z)/60>(s->>'endMinute')::integer then raise exception 'CLEANING_WORKING_HOURS';end if;
 if (earlier_end is not null and not public.cleaning_travel_fits(s,earlier_end,starts,travel_before)) or (later_start is not null and not public.cleaning_travel_fits(s,ends,later_start,travel_after)) then raise exception 'CLEANING_TRAVEL_BREAK_CONFLICT';end if;
end $$;
revoke all on function public.cleaning_reservation_end(jsonb,timestamptz),public.cleaning_assert_reservation(jsonb,timestamptz,timestamptz,integer,integer,timestamptz,timestamptz),public.cleaning_travel_fits(jsonb,timestamptz,timestamptz,integer) from public,anon,authenticated;
grant execute on function public.cleaning_reservation_end(jsonb,timestamptz),public.cleaning_assert_reservation(jsonb,timestamptz,timestamptz,integer,integer,timestamptz,timestamptz),public.cleaning_travel_fits(jsonb,timestamptz,timestamptz,integer) to service_role;

-- Narrow, guarded replacements retain the installed authorization/history/locking wrappers.
-- Abort on schema drift rather than silently replacing a different function revision.
do $patch$ declare definition text;old_text text:=$old$((item->>'end_at')::timestamptz-(item->>'start_at')::timestamptz)<>make_interval(mins=>(q.terms->>'required_duration_minutes')::integer)$old$;new_text text:=$new$(item->>'end_at')::timestamptz is distinct from public.cleaning_reservation_end(q.terms,(item->>'start_at')::timestamptz)$new$;begin
 definition:=pg_get_functiondef('public.cleaning_pricing_before_capacity(uuid,text,jsonb,uuid)'::regprocedure);
 if (length(definition)-length(replace(definition,old_text,'')))/length(old_text)<>1 then raise exception 'CLEANING_BREAK_MIGRATION_SCHEMA_DRIFT';end if;
 execute replace(definition,old_text,new_text);
end $patch$;
do $patch$ declare definition text;old_text text:=$old$(proposed->>'end_at')::timestamptz-(proposed->>'start_at')::timestamptz<>make_interval(mins=>(proposed->'terms'->>'required_duration_minutes')::integer)$old$;new_text text:=$new$(proposed->>'end_at')::timestamptz is distinct from public.cleaning_reservation_end(proposed->'terms',(proposed->>'start_at')::timestamptz)$new$;begin
 definition:=pg_get_functiondef('public.cleaning_booking_change_action(uuid,text,jsonb,uuid)'::regprocedure);
 if (length(definition)-length(replace(definition,old_text,'')))/length(old_text)<>1 then raise exception 'CLEANING_BREAK_MIGRATION_SCHEMA_DRIFT';end if;
 execute replace(definition,old_text,new_text);
end $patch$;
do $patch$ declare definition text;old_text text:=$old$if exists(select 1 from jsonb_array_elements(s->'breaks') x where (x->>'day')::integer=extract(dow from a)::integer and extract(hour from a)*60+extract(minute from a)<(x->>'endMinute')::integer and extract(hour from z)*60+extract(minute from z)>(x->>'startMinute')::integer) then raise exception 'CLEANING_REQUIRED_BREAK';end if;$old$;new_text text:=$new$-- Break overlap is validated by cleaning_assert_reservation below.$new$;begin
 definition:=pg_get_functiondef('public.cleaning_pricing_before_import(uuid,text,jsonb,uuid)'::regprocedure);
 if (length(definition)-length(replace(definition,old_text,'')))/length(old_text)<>1 then raise exception 'CLEANING_BREAK_MIGRATION_SCHEMA_DRIFT';end if;
 execute replace(definition,old_text,new_text);
end $patch$;
do $patch$ declare definition text;old_text text:=$old$v_travel_after:=(p_payload->'capacity_evidence'->>'travelAfterMinutes')::integer;$old$;new_text text:=$new$v_travel_after:=(p_payload->'capacity_evidence'->>'travelAfterMinutes')::integer;
 perform public.cleaning_assert_reservation(b.terms,b.start_at,b.end_at,v_travel_before,v_travel_after,(select max(t.end_at) from public.cleaning_booking_terms t where t.salon_id=p_salon and t.id<>b.id and t.status<>'cancelled' and (t.start_at at time zone 'America/Los_Angeles')::date=a::date and t.end_at<=b.start_at),(select min(t.start_at) from public.cleaning_booking_terms t where t.salon_id=p_salon and t.id<>b.id and t.status<>'cancelled' and (t.start_at at time zone 'America/Los_Angeles')::date=a::date and t.start_at>=b.end_at));$new$;begin
 definition:=pg_get_functiondef('public.cleaning_pricing_before_import(uuid,text,jsonb,uuid)'::regprocedure);
 if (length(definition)-length(replace(definition,old_text,'')))/length(old_text)<>1 then raise exception 'CLEANING_BREAK_MIGRATION_SCHEMA_DRIFT';end if;
 execute replace(definition,old_text,new_text);
end $patch$;
do $patch$ declare definition text;old_text text:=$old$gap=greatest(travel,(sche->>'minimumGapMinutes')::integer,(r.proposed->'terms'->>'buffer_before_minutes')::integer,(r.proposed->'terms'->>'buffer_after_minutes')::integer);$old$;new_text text:=$new$gap=greatest(travel,(sche->>'minimumGapMinutes')::integer,(r.proposed->'terms'->>'buffer_before_minutes')::integer,(r.proposed->'terms'->>'buffer_after_minutes')::integer);
   perform public.cleaning_assert_reservation(r.proposed->'terms',(r.proposed->>'start_at')::timestamptz,(r.proposed->>'end_at')::timestamptz,travel,travel,(select max(t.end_at) from public.cleaning_booking_terms t where t.salon_id=p_salon and t.id<>b.id and t.status<>'cancelled' and (t.start_at at time zone 'America/Los_Angeles')::date=local_start::date and t.end_at<=(r.proposed->>'start_at')::timestamptz),(select min(t.start_at) from public.cleaning_booking_terms t where t.salon_id=p_salon and t.id<>b.id and t.status<>'cancelled' and (t.start_at at time zone 'America/Los_Angeles')::date=local_start::date and t.start_at>=(r.proposed->>'end_at')::timestamptz));$new$;begin
 definition:=pg_get_functiondef('public.cleaning_booking_change_action(uuid,text,jsonb,uuid)'::regprocedure);
 if (length(definition)-length(replace(definition,old_text,'')))/length(old_text)<>1 then raise exception 'CLEANING_BREAK_MIGRATION_SCHEMA_DRIFT';end if;
 execute replace(definition,old_text,new_text);
end $patch$;
commit;
