-- Booked times: the local WellDent system pushes its upcoming appointments' times here, so the
-- booking form only offers open times and submit_booking() refuses taken ones.
-- Also moves the last online start time to 3:00 PM (the clinic takes no new patients after 3).
--
-- Who can do what:
--   service_role (local WellDent)   insert, update and delete online_busy_times.
--   anon (browser)                  get_busy_times(): start and end times only, at most 62 days.
-- No names, services or other patient details are stored here.

-- ---------------------------------------------------------------------------
-- Booked times from the local schedule
-- ---------------------------------------------------------------------------

create table public.online_busy_times (
  local_appointment_id  bigint primary key,   -- appointments.id in the local database
  starts_at             timestamptz not null,
  ends_at               timestamptz not null,
  updated_at            timestamptz not null default now(),
  constraint busy_time_order check (ends_at > starts_at)
);

create index online_busy_times_range on public.online_busy_times (starts_at, ends_at);

create trigger online_busy_times_touch before update on public.online_busy_times
  for each row execute function public.touch_updated_at();

alter table public.online_busy_times enable row level security;
revoke all on public.online_busy_times from anon, authenticated;
-- No policies on purpose: only service_role (which bypasses RLS) can touch the table.

-- ---------------------------------------------------------------------------
-- get_busy_times: taken times between two dates (Manila), for the booking form
-- ---------------------------------------------------------------------------
-- A time is taken when the local schedule has an appointment then, when an online request for
-- it is waiting for the clinic (pending), or when the clinic confirmed an online request that
-- isn't booked locally yet (it is booked when the patient sends their information).
-- Online requests count as 60 minutes. Rejected and cancelled requests free their time.

create function public.get_busy_times(p_from date, p_to date)
returns table (starts_at timestamptz, ends_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  with win as (
    select (p_from::timestamp at time zone 'Asia/Manila') as lo,
           ((p_to + 1)::timestamp at time zone 'Asia/Manila') as hi
    where p_from is not null and p_to is not null and p_to >= p_from and p_to - p_from <= 62
  )
  select b.starts_at, b.ends_at
    from public.online_busy_times b, win
   where b.ends_at > win.lo and b.starts_at < win.hi
  union all
  select r.t, r.t + interval '60 minutes'
    from (select case when a.status = 'pending' then a.preferred_start else a.confirmed_start end as t
            from public.online_appointments a
           where a.status = 'pending'
              or (a.status = 'confirmed' and a.local_appointment_id is null)) r, win
   where r.t is not null
     and r.t + interval '60 minutes' > win.lo
     and r.t < win.hi
  order by 1
$$;

revoke execute on function public.get_busy_times(date, date) from public;
grant execute on function public.get_busy_times(date, date) to anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- submit_booking: same as 001, plus the 3:00 PM last start and the taken-time check
-- ---------------------------------------------------------------------------
-- Clinic rules (keep in sync with CLAUDE.md):
--   Monday to Saturday, start times 9:00 AM to 3:00 PM on the hour or half hour,
--   Asia/Manila time, at least 2 hours from now and at most 60 days ahead,
--   and not overlapping a taken time (a request is treated as 60 minutes long). That check comes
--   last, under a lock, so two requests sent at the same moment can't both take one time.

create or replace function public.submit_booking(
  p_full_name        text,
  p_phone            text,
  p_email            text,
  p_preferred_start  timestamptz,
  p_service          text,
  p_notes            text,
  p_ip_hash          text
) returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_name   text := btrim(regexp_replace(coalesce(p_full_name, ''), '\s+', ' ', 'g'));
  v_phone  text := regexp_replace(coalesce(p_phone, ''), '[^0-9+]', '', 'g');
  v_email  text := nullif(lower(btrim(coalesce(p_email, ''))), '');
  v_notes  text := nullif(btrim(coalesce(p_notes, '')), '');
  v_local  timestamp := p_preferred_start at time zone 'Asia/Manila';
  v_today  date := (now() at time zone 'Asia/Manila')::date;
  v_id     uuid;
begin
  -- Name
  if char_length(v_name) < 2 or char_length(v_name) > 100 then
    raise exception 'Please enter your full name.';
  end if;

  -- Phone: accept +639…, 639… or 09…, store as 09XXXXXXXXX
  if v_phone ~ '^\+639[0-9]{9}$' then
    v_phone := '0' || substr(v_phone, 4);
  elsif v_phone ~ '^639[0-9]{9}$' then
    v_phone := '0' || substr(v_phone, 3);
  end if;
  if v_phone !~ '^09[0-9]{9}$' then
    raise exception 'Please enter a Philippine mobile number, like 0917 123 4567.';
  end if;

  -- Email (required: confirmations and reminders are sent by email)
  if v_email is null then
    raise exception 'Please enter your email address. We send your confirmation there.';
  end if;
  if char_length(v_email) > 254 or v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then
    raise exception 'Please check your email address.';
  end if;

  -- Date and time
  if p_preferred_start is null then
    raise exception 'Please choose a date and time.';
  end if;
  if extract(isodow from v_local) = 7 then
    raise exception 'The clinic is closed on Sundays. Please choose Monday to Saturday.';
  end if;
  if v_local::time < time '09:00' or v_local::time > time '15:00' then
    raise exception 'Please choose a time between 9:00 AM and 3:00 PM.';
  end if;
  if extract(minute from v_local) not in (0, 30) or extract(second from v_local) <> 0 then
    raise exception 'Please choose a time on the hour or half hour.';
  end if;
  if p_preferred_start < now() + interval '2 hours' then
    raise exception 'Please choose a time at least 2 hours from now.';
  end if;
  if v_local::date > v_today + 60 then
    raise exception 'You can book up to 60 days ahead.';
  end if;

  -- Service
  if not exists (select 1 from public.online_services s where s.name = p_service and s.active) then
    raise exception 'Please choose a service from the list.';
  end if;

  -- Notes
  if v_notes is not null and char_length(v_notes) > 1000 then
    raise exception 'Please keep your notes under 1000 characters.';
  end if;

  -- Rate limits
  if (select count(*) from public.online_appointments a
      where a.phone = v_phone and a.created_at > now() - interval '24 hours') >= 3 then
    raise exception 'This number already has several requests today. The clinic will contact you soon.';
  end if;
  if p_ip_hash is not null
     and (select count(*) from public.online_appointments a
          where a.ip_hash = p_ip_hash and a.created_at > now() - interval '1 hour') >= 5 then
    raise exception 'Too many requests. Please try again later.';
  end if;

  -- Taken times: the local schedule and other online requests. The lock (held until this
  -- transaction ends) makes simultaneous requests take turns, so both can't pass this check.
  perform pg_advisory_xact_lock(hashtext('welldent_submit_booking'));
  if exists (select 1 from public.get_busy_times(v_local::date, v_local::date) b
             where b.starts_at < p_preferred_start + interval '60 minutes'
               and b.ends_at > p_preferred_start) then
    raise exception 'Sorry, that time is already taken. Please choose another time.';
  end if;

  insert into public.online_appointments
    (full_name, phone, email, preferred_start, service, notes, ip_hash)
  values
    (v_name, v_phone, v_email, p_preferred_start, p_service, v_notes, p_ip_hash)
  returning id into v_id;

  return v_id;
end;
$$;

-- create or replace keeps the privileges from 001; set them again so this file stands alone.
revoke execute on function public.submit_booking(text, text, text, timestamptz, text, text, text)
  from public, anon, authenticated;
grant execute on function public.submit_booking(text, text, text, timestamptz, text, text, text)
  to service_role;
