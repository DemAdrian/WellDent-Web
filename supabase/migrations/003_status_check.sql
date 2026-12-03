-- Appointment status page (public/status.html, POST /api/status).
--
-- A patient enters their reference (first 8 characters of the request id) and the mobile number
-- or email they booked with. check_status() returns the request's status. When the request is
-- confirmed and the patient information is still to come, it also returns a fresh link token for
-- the patient-info form. That token is stored in its own column (status_token_hash), so it does
-- not cancel the link WellDent emailed (intake_token_hash), and get_intake() and
-- submit_patient_info() accept either one.
--
-- Abuse: the Netlify function checks Turnstile first. Here, every lookup with an IP hash is
-- counted, found or not, and an IP gets at most 10 lookups per 15 minutes. "Not found" is
-- returned as data, not raised as an error, so the count is not rolled back.

alter table public.online_appointments
  add column status_token_hash text unique;

-- Lookups by reference.
create index online_appointments_ref on public.online_appointments (upper(left(id::text, 8)));

create table public.online_status_checks (
  id          bigint generated always as identity primary key,
  ip_hash     text not null,
  created_at  timestamptz not null default now()
);
create index online_status_checks_ip on public.online_status_checks (ip_hash, created_at);

alter table public.online_status_checks enable row level security;
revoke all on public.online_status_checks from anon, authenticated;

-- ---------------------------------------------------------------------------
-- check_status
-- ---------------------------------------------------------------------------

create function public.check_status(p_ref text, p_contact text, p_ip_hash text) returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_ref      text := upper(regexp_replace(coalesce(p_ref, ''), '[^0-9A-Za-z]', '', 'g'));
  v_contact  text := btrim(coalesce(p_contact, ''));
  v_phone    text;
  v_email    text;
  v_today    date := (now() at time zone 'Asia/Manila')::date;
  v_req      public.online_appointments;
  v_token    text;
begin
  if v_ref !~ '^[0-9A-F]{8}$' then
    raise exception 'Please enter the 8-character reference from your booking, like 3F2A9C1B.';
  end if;

  if position('@' in v_contact) > 0 then
    v_email := lower(v_contact);
  else
    v_phone := regexp_replace(v_contact, '[^0-9+]', '', 'g');
    if v_phone ~ '^\+639[0-9]{9}$' then
      v_phone := '0' || substr(v_phone, 4);
    elsif v_phone ~ '^639[0-9]{9}$' then
      v_phone := '0' || substr(v_phone, 3);
    end if;
    if v_phone !~ '^09[0-9]{9}$' then
      raise exception 'Please enter the mobile number or email you used when booking.';
    end if;
  end if;

  if p_ip_hash is not null then
    if (select count(*) from public.online_status_checks c
        where c.ip_hash = p_ip_hash and c.created_at > now() - interval '15 minutes') >= 10 then
      raise exception 'Too many checks. Please wait a few minutes and try again.';
    end if;
    insert into public.online_status_checks (ip_hash) values (p_ip_hash);
    delete from public.online_status_checks where created_at < now() - interval '1 day';
  end if;

  select * into v_req
  from public.online_appointments a
  where upper(left(a.id::text, 8)) = v_ref
    and (a.phone = v_phone or a.email = v_email)
  order by a.created_at desc
  limit 1
  for update;

  if not found then
    return jsonb_build_object('found', false);
  end if;

  -- A link to the patient-info form, while it is still useful.
  if v_req.status = 'confirmed'
     and v_req.confirmed_start is not null
     and v_req.intake_submitted_at is null
     and (v_req.confirmed_start at time zone 'Asia/Manila')::date >= v_today then
    v_token := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
    update public.online_appointments
    set status_token_hash = encode(sha256(convert_to(v_token, 'UTF8')), 'hex'),
        intake_expires_at = (((v_req.confirmed_start at time zone 'Asia/Manila')::date + 1)::timestamp) at time zone 'Asia/Manila'
    where id = v_req.id;
  end if;

  return jsonb_build_object(
    'found',            true,
    'ref',              v_ref,
    'full_name',        v_req.full_name,
    'status',           v_req.status,
    'status_reason',    v_req.status_reason,
    'service',          v_req.service,
    'preferred_start',  v_req.preferred_start,
    'confirmed_start',  v_req.confirmed_start,
    'created_at',       v_req.created_at,
    'intake_submitted', v_req.intake_submitted_at is not null,
    'intake_token',     v_token
  );
end;
$$;

revoke execute on function public.check_status(text, text, text) from public, anon, authenticated;
grant  execute on function public.check_status(text, text, text) to service_role;

-- ---------------------------------------------------------------------------
-- get_intake and submit_patient_info: also accept the status page's token
-- (unchanged from 002 apart from the token match)
-- ---------------------------------------------------------------------------

create or replace function public.get_intake(p_token text) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'ref',             upper(left(a.id::text, 8)),
    'full_name',       a.full_name,
    'phone',           a.phone,
    'email',           a.email,
    'service',         a.service,
    'confirmed_start', a.confirmed_start,
    'submitted',       a.intake_submitted_at is not null
  )
  from public.online_appointments a
  where encode(sha256(convert_to(coalesce(p_token, ''), 'UTF8')), 'hex') in (a.intake_token_hash, a.status_token_hash)
    and a.status = 'confirmed'
    and a.intake_expires_at > now()
$$;

-- Only the lookup at the top differs from 002; the rest is copied as-is.
do $do$
declare
  v_src text;
begin
  select pg_get_functiondef('public.submit_patient_info(text, jsonb)'::regprocedure) into v_src;
  v_src := replace(v_src,
    'where a.intake_token_hash = encode(sha256(convert_to(coalesce(p_token, ''''), ''UTF8'')), ''hex'')',
    'where encode(sha256(convert_to(coalesce(p_token, ''''), ''UTF8'')), ''hex'') in (a.intake_token_hash, a.status_token_hash)');
  if position('a.status_token_hash' in v_src) = 0 then
    raise exception 'submit_patient_info: token lookup not found, update it by hand';
  end if;
  execute v_src;
end;
$do$;

revoke execute on function public.get_intake(text)                from public, anon, authenticated;
revoke execute on function public.submit_patient_info(text, jsonb) from public, anon, authenticated;
grant  execute on function public.get_intake(text)                to service_role;
grant  execute on function public.submit_patient_info(text, jsonb) to service_role;
