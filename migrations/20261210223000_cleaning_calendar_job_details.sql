-- Inbox only. Booking terms remain immutable. No feature activation.
begin;
set local lock_timeout='5s';
create table public.cleaning_job_details(
 booking_id uuid primary key references public.cleaning_booking_terms(id),
 salon_id uuid not null references public.salons(id),first_name text,
 instructions text not null default '',revision integer not null default 1,
 reviewed_by uuid references auth.users(id),message_id uuid references public.message_logs(id),
 updated_at timestamptz not null default clock_timestamp(),
 check(length(first_name)<=60),check(length(instructions)<=1500)
);
create table public.cleaning_job_details_audit(
 id bigint generated always as identity primary key,booking_id uuid not null references public.cleaning_job_details(booking_id),
 revision integer not null,actor uuid not null references auth.users(id),message_id uuid not null references public.message_logs(id),
 details jsonb not null,created_at timestamptz not null default clock_timestamp(),unique(booking_id,revision)
);
create function public.cleaning_capture_job_details() returns trigger language plpgsql security definer set search_path='' as $$
declare lead jsonb;begin
 select h.lead into lead from public.cleaning_intake_handoffs h where h.salon_id=new.salon_id and h.conversation_id=new.conversation_id order by h.created_at desc,h.intake_id desc limit 1;
 -- Freeze at reservation; later form submissions cannot rewrite an existing job.
 insert into public.cleaning_job_details(booking_id,salon_id,first_name,instructions)
 values(new.id,new.salon_id,nullif(split_part(trim(lead->>'name'),' ',1),''),coalesce(lead->'answers'->>'notes',''));
 return new;
end $$;
create trigger cleaning_capture_job_details after insert on public.cleaning_booking_terms for each row execute function public.cleaning_capture_job_details();
-- Historical context cannot safely be inferred from a newer lead. Require review.
insert into public.cleaning_job_details(booking_id,salon_id) select id,salon_id from public.cleaning_booking_terms;
create function public.cleaning_job_details_action(p_salon uuid,p_action text,p_payload jsonb default '{}',p_actor uuid default null) returns jsonb
language plpgsql security definer set search_path='' as $$
declare b public.cleaning_booking_terms;d public.cleaning_job_details;begin
 if p_action='confirmed' and p_actor is null then return coalesce((select jsonb_agg(jsonb_build_object('booking_id',id,'conversation_id',conversation_id)) from public.cleaning_booking_terms where salon_id=p_salon and status='confirmed'),'[]');end if;
 select * into b from public.cleaning_booking_terms where id=(p_payload->>'booking_id')::uuid and salon_id=p_salon;
 if not found then raise exception 'CLEANING_NOT_FOUND';end if;
 select * into d from public.cleaning_job_details where booking_id=b.id and salon_id=p_salon for update;
 if p_action='get' and p_actor is null then return jsonb_build_object('firstName',d.first_name,'instructions',d.instructions,'revision',d.revision);end if;
 if p_action<>'review' then raise exception 'CLEANING_INVALID_ACTION';end if;
 if p_actor is null or not exists(select 1 from public.admin_users where user_id=p_actor) or not exists(select 1 from public.salon_users where user_id=p_actor and salon_id=p_salon) then raise exception 'CLEANING_ADMIN_REQUIRED';end if;
 if b.status<>'confirmed' or p_payload->>'confirmed' is distinct from 'true' then raise exception 'CLEANING_VERIFIED_BOOKING_REQUIRED';end if;
 if d.revision is distinct from (p_payload->>'expected_revision')::integer then raise exception 'CLEANING_STALE_JOB_DETAILS';end if;
 if exists(select 1 from jsonb_object_keys(p_payload) k where k not in('booking_id','confirmed','expected_revision','message_id','firstName','instructions')) then raise exception 'CLEANING_INVALID_REQUEST';end if;
 if not exists(select 1 from public.message_logs where id=(p_payload->>'message_id')::uuid and salon_id=p_salon and conversation_id=b.conversation_id and direction='inbound') then raise exception 'CLEANING_CUSTOMER_EVIDENCE_REQUIRED';end if;
 if nullif(trim(p_payload->>'firstName'),'') is null or length(p_payload->>'firstName')>60 or jsonb_typeof(p_payload->'instructions') is distinct from 'string' or length(p_payload->>'instructions')>1500 then raise exception 'CLEANING_JOB_DETAILS_REQUIRED';end if;
 update public.cleaning_job_details set first_name=split_part(trim(p_payload->>'firstName'),' ',1),instructions=p_payload->>'instructions',revision=revision+1,reviewed_by=p_actor,message_id=(p_payload->>'message_id')::uuid,updated_at=clock_timestamp() where booking_id=b.id returning * into d;
 insert into public.cleaning_job_details_audit(booking_id,revision,actor,message_id,details) values(b.id,d.revision,p_actor,d.message_id,jsonb_build_object('firstName',d.first_name,'instructions',d.instructions));
 return jsonb_build_object('reviewed',true,'revision',d.revision);
end $$;
alter table public.cleaning_job_details enable row level security;
alter table public.cleaning_job_details_audit enable row level security;
revoke all on public.cleaning_job_details,public.cleaning_job_details_audit from public,anon,authenticated,service_role;
revoke all on function public.cleaning_capture_job_details(),public.cleaning_job_details_action(uuid,text,jsonb,uuid) from public,anon,authenticated,service_role;
grant execute on function public.cleaning_job_details_action(uuid,text,jsonb,uuid) to service_role;
commit;
