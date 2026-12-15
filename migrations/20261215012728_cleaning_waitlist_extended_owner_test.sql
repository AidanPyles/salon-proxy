-- Approved owner-only 20-minute quote/waitlist verification. No activation or seeds.
begin;
set local lock_timeout='5s';
alter table public.cleaning_usage_policy drop constraint cleaning_usage_restricted_check;
alter table public.cleaning_usage_policy add constraint cleaning_usage_restricted_check check(mode<>'restricted_test' or
 (expires_at-starts_at<=interval '20 minutes' and owner_recipient ~ '^\+[1-9][0-9]{7,14}$' and owner_recipient is not null and max_chats<=1 and
  ((max_staff_sms=0 and calendar_id is null and max_completions<=20 and max_customer_sms<=20 and max_total_sms<=20 and allowance_cents<=200)
   or (max_completions<=10 and max_customer_sms<=10 and max_staff_sms<=1 and max_total_sms<=11 and allowance_cents<=100 and staff_recipient is not null and staff_recipient ~ '^\+[1-9][0-9]{7,14}$' and calendar_id is not null and length(calendar_id)>5))));
commit;
