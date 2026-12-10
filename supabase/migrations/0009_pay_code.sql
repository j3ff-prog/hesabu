-- Run after 0008. Gives every shop a short payment code (like JEF482) and lets payments be matched by that code.
alter table public.shops add column if not exists pay_code text;
create unique index if not exists shops_pay_code_key on public.shops (pay_code);

-- 3 letters from the shop name + 3 digits, never repeated. Letters/digits that are easy to misread are left out.
create or replace function public.make_pay_code(p_name text)
returns text language plpgsql as $$
declare letters text; c text; tries int := 0;
begin
  letters := upper(regexp_replace(coalesce(p_name, ''), '[^A-Za-z]', '', 'g'));
  letters := regexp_replace(letters, '[IOQ]', '', 'g');
  letters := rpad(left(letters, 3), 3, 'X');
  loop
    c := letters || (2 + floor(random() * 8))::int || (2 + floor(random() * 8))::int || (2 + floor(random() * 8))::int;
    exit when not exists (select 1 from public.shops where pay_code = c);
    tries := tries + 1;
    if tries > 40 then letters := left(letters, 2) || chr(65 + floor(random() * 26)::int); tries := 0; end if;
  end loop;
  return c;
end $$;

create or replace function public.set_pay_code() returns trigger language plpgsql as $$
begin
  if new.pay_code is null or new.pay_code = '' then new.pay_code := public.make_pay_code(new.name); end if;
  return new;
end $$;
drop trigger if exists shops_pay_code on public.shops;
create trigger shops_pay_code before insert on public.shops for each row execute function public.set_pay_code();

-- Shops that already exist get one now.
do $$ declare r record; begin
  for r in select id, name from public.shops where pay_code is null or pay_code = '' loop
    update public.shops set pay_code = public.make_pay_code(r.name) where id = r.id;
  end loop;
end $$;

-- Payments: the code decides the shop. The phone number is only a fallback for payments that carry no code.
drop function if exists public.record_payment(text, text, numeric, jsonb);
create or replace function public.record_payment(p_ref text, p_phone text, p_amount numeric, p_raw jsonb, p_codes text[] default '{}')
returns table (matched boolean, paid_until timestamptz, shop_name text)
language plpgsql security definer set search_path = public as $$
declare sid uuid; n int; base timestamptz; s shops; codes text[];
  price constant numeric := 3; -- TESTING ONLY. Change back to 500 before real customers pay.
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