-- Fail before chat preparation for any non-owner, stale or unconsented test lead.
-- Normal customer activation remains separate; no existing evidence is cleared.
begin;
alter function public.cleaning_connection_action(uuid,text,jsonb) rename to cleaning_connection_before_restricted_readiness;
revoke all on function public.cleaning_connection_before_restricted_readiness(uuid,text,jsonb) from public,anon,authenticated,service_role;
create function public.cleaning_connection_action(p_salon uuid,p_action text,p_payload jsonb default '{}') returns jsonb
language plpgsql security definer set search_path='' as $$
declare u public.cleaning_usage_policy;r public.cleaning_intake_handoffs;completed timestamptz;
begin
 if p_action='claim' then
  select * into u from public.cleaning_usage_policy where salon_id=p_salon for share;
  if u.mode='restricted_test' then
   select * into r from public.cleaning_intake_handoffs where salon_id=p_salon and intake_id=(p_payload->>'intake_id')::uuid;
   begin completed:=(r.lead->'nativeConsentEvidence'->>'completedAt')::timestamptz;exception when others then return '{"claimed":false}';end;
   if not u.enabled or u.approved_at is null or clock_timestamp()<u.starts_at or clock_timestamp()>=u.expires_at
    or r.intake_id is null or r.lead->>'phone' is distinct from u.owner_recipient
    or completed is null or completed<u.starts_at or completed>=u.expires_at or completed>clock_timestamp()+interval '5 seconds'
    or (u.conversation_id is not null and r.conversation_id<>u.conversation_id)
    or not exists(select 1 from public.cleaning_reoptin_evidence e where e.salon_id=p_salon and e.conversation_id=r.conversation_id and e.run_id=u.run_id and e.consumed_intake=r.intake_id and e.verified_at is not null and not e.failed and e.expires_at>clock_timestamp())
   then return '{"claimed":false}';end if;
  end if;
 end if;
 return public.cleaning_connection_before_restricted_readiness(p_salon,p_action,p_payload);
end $$;
revoke all on function public.cleaning_connection_action(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.cleaning_connection_action(uuid,text,jsonb) to service_role;

create function public.cleaning_waitlist_readiness(p_salon uuid) returns jsonb
language sql stable security definer set search_path='' as $$
 select jsonb_build_object(
  'bindingFound',b.salon_id is not null,'mode',b.operating_mode,'modeRevision',b.mode_revision,
  'sourceId',b.source_id,'funnelId',b.funnel_id,'tenantId',c.tenant_id,'locationId',c.location_id,
  'salonActive',s.active,'intakeEnabled',b.intake_enabled,'automationEnabled',b.automation_enabled,
  'controlEnabled',i.enabled,'chatEnabled',c.enabled,'agentId',c.agent_id,'agentVersion',c.agent_version,'responseEngine',c.response_engine,
  'senderMatches',i.sender=s.twilio_number,'providerAccount',i.provider_account,'sender',i.sender,
  'consentReviewed',b.consent_reviewed,'consentVersion',b.consent_version,'consentFingerprint',b.consent_fingerprint,
  'pricingVersion',v.id,'pricingReviewed',v.reviewed_at is not null,'pricingSynthetic',v.policy->'synthetic',
  'policy',v.policy,'bookingPricingInactive',not exists(select 1 from public.cleaning_pricing_state ps where ps.salon_id=p_salon and ps.active_version is not null),
  'disclosureEnabled',coalesce((select enabled from public.inbox_sms_disclosure_policy where salon_id=p_salon),false),
  'usage',jsonb_build_object('mode',u.mode,'enabled',u.enabled,'runId',u.run_id,'startsAt',u.starts_at,'expiresAt',u.expires_at,
   'ownerConfigured',u.owner_recipient is not null,'ownerRecipientHash',encode(sha256(convert_to(u.owner_recipient,'UTF8')),'hex'),'approved',u.approved_at is not null,'maxChats',u.max_chats,'maxCompletions',u.max_completions,
   'maxCustomerSms',u.max_customer_sms,'maxStaffSms',u.max_staff_sms,'maxTotalSms',u.max_total_sms,'maxSegments',u.max_segments,'allowanceCents',u.allowance_cents),
  'ownerState',jsonb_build_object('found',h.conversation_id is not null,'suppressed',h.suppressed,'consentVerified',h.consent_verified,
   'leasePresent',h.lease is not null,'takeover',h.mode='taking_over' or coalesce((select action in('takeover','manual') from public.inbox_control_receipts where conversation_id=h.conversation_id and action in('takeover','manual','resume') order by created_at desc,operation desc limit 1),false),
   'unresolvedOutbox',(select count(*) from public.inbox_outbox where conversation_id=h.conversation_id and (status in('queued','sending','uncertain') or delivery_conflict)),
   'unresolvedChat',(select count(*) from public.inbox_chat_sessions where conversation_id=h.conversation_id and status in('creating','uncertain')),
   'unresolvedBooking',(select count(*) from public.cleaning_booking_terms where conversation_id=h.conversation_id and status in('reserved','uncertain'))))
 from (select p_salon id) target
 left join public.salons s on s.id=target.id
 left join public.cleaning_production_bindings b on b.salon_id=target.id
 left join public.inbox_chat_bindings c on c.salon_id=target.id
 left join public.inbox_control_bindings i on i.salon_id=target.id
 left join public.cleaning_policy_versions v on v.salon_id=target.id and v.id=b.waitlist_pricing_version
 left join public.cleaning_usage_policy u on u.salon_id=target.id
 left join public.inbox_handling h on h.salon_id=target.id and h.customer=u.owner_recipient;
$$;
revoke all on function public.cleaning_waitlist_readiness(uuid) from public,anon,authenticated;
grant execute on function public.cleaning_waitlist_readiness(uuid) to service_role;
commit;
