-- Run after 0009. (1) Puts the price back to KES 500. (2) Sets up the reminders that people forget: a noon nudge to record sales
-- on weekdays, and subscription warnings. Times are Kenya time (EAT, 3 hours ahead of UTC).

create or replace function public.record_payment(p_ref text, p_phone text, p_amount numeric, p_raw jsonb, p_codes text[] default '{}')
returns table (matched boolean, paid_until timestamptz, shop_name text)
language plpgsql security definer set search_path = public as $$
declare sid uuid; n int; base timestamptz; s shops; codes text[];
  price constant numeric := 500; -- one month costs KES 500. If the price changes, change this and the Paystack page together.
begin
  if exists (select 1 from billing_payments where reference = p_ref) then
    select true, sh.paid_until, sh.name into matched, paid_until, shop_name
      from billing_payments b left join shops sh on sh.id = b.shop_id where b.reference = p_ref;
    return next; return; -- already handled (Paystack may send the same event twice)
  end if;

  n := floor(p_amount / price);
  select array_agg(regexp_replace(upper(x), '[^A-Z0-9]', '', 'g')) into codes from unnest(coalesce(p_codes, '{}')) x;
  select sh.id into sid from shops sh where sh.pay_code = any (coalesce(codes, '{}')) limit 1;
  if sid is null and coalesce(p_phone, '') <> '' then
    select m.shop_id into sid from members m
      where m.phone = p_phone and m.role = 'owner' and m.active
      order by m.created_at limit 1;
  end if;

  if sid is null or n < 1 then
    insert into billing_payments (reference, phone, amount, months, matched, raw) values (p_ref, p_phone, p_amount, 0, false, p_raw);
    matched := false; paid_until := null; shop_name := null; return next; return;
  end if;

  select * into s from shops where id = sid for update;
  base := greatest(now(), coalesce(s.paid_until, now()), case when s.status = 'trial' then s.trial_ends_at else now() end);
  update shops set status = 'active', plan = 'Monthly 500', paid_until = base + (n * interval '30 days') where id = sid;
  insert into billing_payments (reference, shop_id, phone, amount, months, matched, raw) values (p_ref, sid, p_phone, p_amount, n, true, p_raw);
  select true, sh.paid_until, sh.name into matched, paid_until, shop_name from shops sh where sh.id = sid;
  return next;
end $$;
revoke execute on function public.record_payment(text, text, numeric, jsonb, text[]) from public, anon, authenticated;
grant execute on function public.record_payment(text, text, numeric, jsonb, text[]) to service_role;

-- Each reminder is sent once per shop per day or per subscription end. The row is written first, so repeated calls do nothing.
create table if not exists public.reminder_log (
  shop_id uuid not null references public.shops on delete cascade,
  kind text not null,
  day text not null,
  sent_at timestamptz not null default now(),
  primary key (shop_id, kind, day)
);
alter table public.reminder_log enable row level security; -- no policies: only the service role touches it

-- The clock. Needs the pg_cron extension (Supabase: Database > Extensions > pg_cron). If it cannot be switched on here,
-- the notice at the end says so and nothing else is affected.
do $$
begin
  create extension if not exists pg_cron;
  perform cron.unschedule(jobid) from cron.job where jobname in ('tallyfy-noon', 'tallyfy-billing');
  -- 09:00 UTC = 12:00 noon in Kenya, Monday to Friday
  perform cron.schedule('tallyfy-noon', '0 9 * * 1-5', $c$select net.http_post(url := 'https://rkvjhveblhiprvyttxus.supabase.co/functions/v1/notify', body := '{"type":"reminders","kind":"noon"}'::jsonb, headers := '{"Content-Type": "application/json"}'::jsonb)$c$);
  -- 05:00 UTC = 08:00 in Kenya, every day
  perform cron.schedule('tallyfy-billing', '0 5 * * *', $c$select net.http_post(url := 'https://rkvjhveblhiprvyttxus.supabase.co/functions/v1/notify', body := '{"type":"reminders","kind":"billing"}'::jsonb, headers := '{"Content-Type": "application/json"}'::jsonb)$c$);
exception when others then
  raise notice 'Reminders were NOT scheduled: %. Switch on pg_cron under Database > Extensions, then run this file again.', sqlerrm;
end $$;
