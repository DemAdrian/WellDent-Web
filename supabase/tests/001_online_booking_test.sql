-- Tests for 001_online_booking.sql. Paste the whole file into the Supabase SQL Editor and run it.
-- The result is one table: every row should say PASS.
--
-- Needs an active 'Consultation' row in online_services.
-- Test bookings use @test.invalid emails and are deleted at the end.

-- Calls submit_booking and returns 'OK' or the error message.
create function pg_temp.try_booking(
  p_name text, p_phone text, p_email text, p_start timestamptz, p_service text,
  p_notes text default null, p_ip_hash text default null
) returns text
language plpgsql as $$
begin
  perform public.submit_booking(p_name, p_phone, p_email, p_start, p_service, p_notes, p_ip_hash);
  return 'OK';
exception when others then
  return sqlerrm;
end;
$$;

-- A time in Manila, counted from next week's Monday (0 = Monday, 5 = Saturday, 6 = Sunday).
create function pg_temp.slot(p_day int, p_time time) returns timestamptz
language sql as $$
  select ((date_trunc('week', now() at time zone 'Asia/Manila')::date + 7 + p_day) + p_time)
         at time zone 'Asia/Manila'
$$;

create temp table results (n int, test text, expected text, result text);

-- Valid requests
insert into results values (1, 'Monday 10:00 is accepted', 'OK',
  pg_temp.try_booking('Juan Dela Cruz', '0917 123 4567', 'juan@test.invalid', pg_temp.slot(0, '10:00'), 'Consultation'));
insert into results values (2, 'Saturday 3:00 PM (last slot, since 004) is accepted', 'OK',
  pg_temp.try_booking('Ana Santos', '09170000002', 'ana@test.invalid', pg_temp.slot(5, '15:00'), 'Consultation'));
insert into results values (3, '+63 phone and mixed-case email are accepted', 'OK',
  pg_temp.try_booking('Maria Reyes', '+63 917 000 0001', 'Maria@Test.Invalid', pg_temp.slot(1, '09:00'), 'Consultation'));
insert into results
  select 4, 'Phone stored as 09..., email lowercased', '09170000001 maria@test.invalid', phone || ' ' || email
  from public.online_appointments where email = 'maria@test.invalid';

-- Clinic rules
insert into results values (10, 'Sunday is rejected', 'closed on Sundays',
  pg_temp.try_booking('Test Patient', '09170000010', 'p@test.invalid', pg_temp.slot(6, '10:00'), 'Consultation'));
insert into results values (11, '8:30 AM is rejected', 'between 9:00 AM and 3:00 PM',
  pg_temp.try_booking('Test Patient', '09170000011', 'p@test.invalid', pg_temp.slot(0, '08:30'), 'Consultation'));
insert into results values (12, '3:30 PM is rejected', 'between 9:00 AM and 3:00 PM',
  pg_temp.try_booking('Test Patient', '09170000012', 'p@test.invalid', pg_temp.slot(0, '15:30'), 'Consultation'));
insert into results values (13, '10:15 is rejected', 'hour or half hour',
  pg_temp.try_booking('Test Patient', '09170000013', 'p@test.invalid', pg_temp.slot(0, '10:15'), 'Consultation'));
insert into results values (14, 'A past date is rejected', 'at least 2 hours from now',
  pg_temp.try_booking('Test Patient', '09170000014', 'p@test.invalid', pg_temp.slot(-14, '10:00'), 'Consultation'));
insert into results values (15, 'More than 60 days ahead is rejected', '60 days ahead',
  pg_temp.try_booking('Test Patient', '09170000015', 'p@test.invalid', pg_temp.slot(63, '10:00'), 'Consultation'));
insert into results values (16, 'Missing date is rejected', 'choose a date and time',
  pg_temp.try_booking('Test Patient', '09170000016', 'p@test.invalid', null, 'Consultation'));

-- Fields
insert into results values (20, 'Missing email is rejected', 'enter your email address',
  pg_temp.try_booking('Test Patient', '09170000020', '  ', pg_temp.slot(0, '10:00'), 'Consultation'));
insert into results values (21, 'Bad email is rejected', 'check your email address',
  pg_temp.try_booking('Test Patient', '09170000021', 'juan@', pg_temp.slot(0, '10:00'), 'Consultation'));
insert into results values (22, 'Bad phone is rejected', 'Philippine mobile number',
  pg_temp.try_booking('Test Patient', '12345', 'p@test.invalid', pg_temp.slot(0, '10:00'), 'Consultation'));
insert into results values (23, 'One-letter name is rejected', 'full name',
  pg_temp.try_booking('J', '09170000023', 'p@test.invalid', pg_temp.slot(0, '10:00'), 'Consultation'));
insert into results values (24, 'Unknown service is rejected', 'choose a service',
  pg_temp.try_booking('Test Patient', '09170000024', 'p@test.invalid', pg_temp.slot(0, '10:00'), 'Teeth Whitening XYZ'));
insert into results values (25, 'Notes over 1000 characters are rejected', 'under 1000 characters',
  pg_temp.try_booking('Test Patient', '09170000025', 'p@test.invalid', pg_temp.slot(0, '10:00'), 'Consultation', repeat('x', 1001)));

-- Rate limit: 3 per phone per 24 hours
insert into results values (30, 'Phone limit: request 1', 'OK',
  pg_temp.try_booking('Rate Test', '09179999999', 'rate@test.invalid', pg_temp.slot(0, '13:00'), 'Consultation'));
insert into results values (31, 'Phone limit: request 2', 'OK',
  pg_temp.try_booking('Rate Test', '09179999999', 'rate@test.invalid', pg_temp.slot(1, '10:00'), 'Consultation'));
insert into results values (32, 'Phone limit: request 3', 'OK',
  pg_temp.try_booking('Rate Test', '09179999999', 'rate@test.invalid', pg_temp.slot(2, '10:00'), 'Consultation'));
insert into results values (33, 'Phone limit: request 4 is rejected', 'several requests today',
  pg_temp.try_booking('Rate Test', '09179999999', 'rate@test.invalid', pg_temp.slot(3, '10:00'), 'Consultation'));

-- Rate limit: 5 per IP per hour
insert into results values (40, 'IP limit: request 1', 'OK',
  pg_temp.try_booking('IP Test', '09180000001', 'ip@test.invalid', pg_temp.slot(2, '11:00'), 'Consultation', null, 'test-ip-hash'));
insert into results values (41, 'IP limit: request 2', 'OK',
  pg_temp.try_booking('IP Test', '09180000002', 'ip@test.invalid', pg_temp.slot(2, '12:00'), 'Consultation', null, 'test-ip-hash'));
insert into results values (42, 'IP limit: request 3', 'OK',
  pg_temp.try_booking('IP Test', '09180000003', 'ip@test.invalid', pg_temp.slot(2, '13:00'), 'Consultation', null, 'test-ip-hash'));
insert into results values (43, 'IP limit: request 4', 'OK',
  pg_temp.try_booking('IP Test', '09180000004', 'ip@test.invalid', pg_temp.slot(2, '14:00'), 'Consultation', null, 'test-ip-hash'));
insert into results values (44, 'IP limit: request 5', 'OK',
  pg_temp.try_booking('IP Test', '09180000005', 'ip@test.invalid', pg_temp.slot(2, '15:00'), 'Consultation', null, 'test-ip-hash'));
insert into results values (45, 'IP limit: request 6 is rejected', 'Too many requests',
  pg_temp.try_booking('IP Test', '09180000006', 'ip@test.invalid', pg_temp.slot(2, '09:00'), 'Consultation', null, 'test-ip-hash'));

-- Access rules
insert into results values (50, 'RLS is on for online_appointments', 'true',
  (select relrowsecurity from pg_class where oid = 'public.online_appointments'::regclass)::text);
insert into results values (51, 'RLS is on for online_services', 'true',
  (select relrowsecurity from pg_class where oid = 'public.online_services'::regclass)::text);
insert into results values (52, 'anon cannot read requests', 'false',
  has_table_privilege('anon', 'public.online_appointments', 'select')::text);
insert into results values (53, 'anon cannot insert requests', 'false',
  has_table_privilege('anon', 'public.online_appointments', 'insert')::text);
insert into results values (54, 'anon cannot update requests', 'false',
  has_table_privilege('anon', 'public.online_appointments', 'update')::text);
insert into results values (55, 'anon cannot run submit_booking', 'false',
  has_function_privilege('anon', 'public.submit_booking(text, text, text, timestamptz, text, text, text)', 'execute')::text);
insert into results values (56, 'authenticated cannot run submit_booking', 'false',
  has_function_privilege('authenticated', 'public.submit_booking(text, text, text, timestamptz, text, text, text)', 'execute')::text);
insert into results values (57, 'anon cannot change services', 'false',
  has_table_privilege('anon', 'public.online_services', 'insert, update, delete')::text);
insert into results values (58, 'anon can read services', 'true',
  has_table_privilege('anon', 'public.online_services', 'select')::text);
insert into results values (59, 'service_role can run submit_booking', 'true',
  has_function_privilege('service_role', 'public.submit_booking(text, text, text, timestamptz, text, text, text)', 'execute')::text);

-- Clean up test bookings
delete from public.online_appointments where email like '%@test.invalid';

select
  n,
  case
    when expected = 'OK' and result = 'OK' then 'PASS'
    when expected <> 'OK' and result like '%' || expected || '%' then 'PASS'
    else 'FAIL'
  end as outcome,
  test,
  result
from results
order by outcome, n;
