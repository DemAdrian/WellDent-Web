-- Online booking: the contract between WellDent-Web and the local WellDent system.
--
-- Who can do what:
--   anon / authenticated (browser)  read active rows of online_services. Nothing else.
--   service_role (Netlify function) execute submit_booking() to create a request.
--   service_role (local WellDent)   read and update online_appointments, manage online_services.
--
-- The browser never writes to the database directly. Bookings go through the
-- Netlify function, which checks the Turnstile CAPTCHA first.

-- ---------------------------------------------------------------------------
-- Services shown in the booking form (pushed from the local procedures table)
-- ---------------------------------------------------------------------------

create table public.online_services (
  name        text primary key check (char_length(name) between 1 and 100),
  sort_order  integer not null default 0,
  active      boolean not null default true,
  updated_at  timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Booking requests
-- ---------------------------------------------------------------------------

create table public.online_appointments (
  id                    uuid primary key default gen_random_uuid(),
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),

  -- What the patient submitted (cleaned up by submit_booking)
  full_name             text not null check (char_length(full_name) between 2 and 100),
  phone                 text not null check (phone ~ '^09[0-9]{9}$'),
  email                 text not null check (
                          char_length(email) <= 254 and email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
                        ),
  preferred_start       timestamptz not null,
  service               text not null check (char_length(service) between 1 and 100),
  notes                 text check (notes is null or char_length(notes) <= 1000),

  -- Set by the local system
  status                text not null default 'pending'
                          check (status in ('pending', 'confirmed', 'rejected', 'cancelled')),
  status_reason         text check (status_reason is null or char_length(status_reason) <= 500),
  confirmed_start       timestamptz,   -- staff may confirm a different time than requested
  local_appointment_id  bigint,        -- appointments.id in the local database
  synced_at             timestamptz,   -- null until the local system has imported the row

  -- Used for rate limiting only: sha256(salt + IP), never the raw IP
  ip_hash               text,

  constraint confirmed_has_time check (status <> 'confirmed' or confirmed_start is not null)
);

create index online_appointments_unsynced on public.online_appointments (created_at) where synced_at is null;
create index online_appointments_phone    on public.online_appointments (phone, created_at);
create index online_appointments_ip       on public.online_appointments (ip_hash, created_at);

-- ---------------------------------------------------------------------------
-- updated_at
-- ---------------------------------------------------------------------------

create function public.touch_updated_at() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

create trigger online_appointments_touch before update on public.online_appointments
  for each row execute function public.touch_updated_at();

create trigger online_services_touch before update on public.online_services
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- Row Level Security and privileges
-- ---------------------------------------------------------------------------

alter table public.online_services     enable row level security;
alter table public.online_appointments enable row level security;

-- Supabase grants table privileges to anon/authenticated by default. Take them
-- away so access depends on more than RLS alone.
revoke all on public.online_appointments from anon, authenticated;
revoke all on public.online_services     from anon, authenticated;

grant select on public.online_services to anon, authenticated;

create policy "Anyone can read active services"
  on public.online_services for select
  to anon, authenticated
  using (active);

-- online_appointments has no policies on purpose: only service_role (which
-- bypasses RLS) can touch it.

-- ---------------------------------------------------------------------------
-- submit_booking: the only way a booking request gets created
-- ---------------------------------------------------------------------------
-- Clinic rules (keep in sync with CLAUDE.md):
--   Monday to Saturday, start times 9:00 AM to 4:00 PM on the hour or half hour,
--   Asia/Manila time, at least 2 hours from now and at most 60 days ahead.
-- Error messages are shown to the patient as-is, so keep them friendly.

create function public.submit_booking(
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
  if v_local::time < time '09:00' or v_local::time > time '16:00' then
    raise exception 'Please choose a time between 9:00 AM and 4:00 PM.';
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

  insert into public.online_appointments
    (full_name, phone, email, preferred_start, service, notes, ip_hash)
  values
    (v_name, v_phone, v_email, p_preferred_start, p_service, v_notes, p_ip_hash)
  returning id into v_id;

  return v_id;
end;
$$;

revoke execute on function public.submit_booking(text, text, text, timestamptz, text, text, text)
  from public, anon, authenticated;
grant execute on function public.submit_booking(text, text, text, timestamptz, text, text, text)
  to service_role;

revoke execute on function public.touch_updated_at() from public, anon, authenticated;
