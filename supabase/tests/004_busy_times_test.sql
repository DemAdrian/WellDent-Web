-- Tests for 004_busy_times.sql. Paste the whole file into the Supabase SQL Editor and run it.
-- The result is one table: every row should say PASS.
--
-- Needs 001–004 applied and an active 'Consultation' row in online_services. Run it when nothing
-- real is booked on the Wednesday two weeks from now between 9 AM and 4 PM, or the time checks
-- can fail. Test rows use
-- @test.invalid emails and local_appointment_id values below 0, and are deleted at the end.

-- Wednesday two weeks from now (Manila), at the given time.
create function pg_temp.slot(p_time time) returns timestamptz
language sql as $$
  select ((date_trunc('week', now() at time zone 'Asia/Manila')::date + 14 + 2) + p_time)
         at time zone 'Asia/Manila'
$$;

create function pg_temp.try_booking(p_phone text, p_start timestamptz) returns text
language plpgsql as $$
begin
  perform public.submit_booking('Busy Test', p_phone, 'busy@test.invalid', p_start, 'Consultation', null, null);
  return 'OK';
exception when others then
  return sqlerrm;
end;
$$;

create temp table results (n int, test text, expected text, result text);

-- A local appointment from 10:00 to 11:30
insert into public.online_busy_times (local_appointment_id, starts_at, ends_at)
  values (-1, pg_temp.slot('10:00'), pg_temp.slot('11:30'));

insert into results values (1, 'Same start as a booked time is rejected', 'already taken',
  pg_temp.try_booking('09170000401', pg_temp.slot('10:00')));
insert into results values (2, 'Starting inside a booked time is rejected', 'already taken',
  pg_temp.try_booking('09170000402', pg_temp.slot('11:00')));
insert into results values (3, 'Ending inside a booked time is rejected', 'already taken',
  pg_temp.try_booking('09170000403', pg_temp.slot('09:30')));
insert into results values (4, 'Right after a booked time is accepted', 'OK',
  pg_temp.try_booking('09170000404', pg_temp.slot('11:30')));
insert into results values (5, 'Ending right before a booked time is accepted', 'OK',
  pg_temp.try_booking('09170000405', pg_temp.slot('09:00')));
insert into results values (6, 'A pending request blocks its time too', 'already taken',
  pg_temp.try_booking('09170000406', pg_temp.slot('11:30')));

-- A confirmed online request not booked locally yet blocks its hour
update public.online_appointments set status = 'confirmed', confirmed_start = preferred_start
  where phone = '09170000404';
insert into results values (7, 'Confirmed request waiting for info blocks its time', 'already taken',
  pg_temp.try_booking('09170000407', pg_temp.slot('12:00')));
update public.online_appointments set local_appointment_id = 999999 where phone = '09170000404';
insert into results values (8, 'Once booked locally, only online_busy_times counts', 'OK',
  pg_temp.try_booking('09170000408', pg_temp.slot('12:00')));

-- Removing the booked time frees it
delete from public.online_busy_times where local_appointment_id = -1;
insert into results values (9, 'A freed time can be booked', 'OK',
  pg_temp.try_booking('09170000409', pg_temp.slot('10:00')));

-- A rejected request frees its time
update public.online_appointments set status = 'rejected' where phone = '09170000409';
insert into results values (12, 'A rejected request frees its time', 'OK',
  pg_temp.try_booking('09170000412', pg_temp.slot('10:00')));

-- 3:00 PM is the last start
insert into results values (10, '3:00 PM is accepted', 'OK',
  pg_temp.try_booking('09170000410', pg_temp.slot('15:00')));
insert into results values (11, '3:30 PM is rejected', 'between 9:00 AM and 3:00 PM',
  pg_temp.try_booking('09170000411', pg_temp.slot('15:30')));

-- get_busy_times
insert into public.online_busy_times (local_appointment_id, starts_at, ends_at)
  values (-2, pg_temp.slot('13:00'), pg_temp.slot('14:00'));
insert into results values (23, 'get_busy_times includes pending requests', '1',
  (select count(*) from public.get_busy_times((pg_temp.slot('00:00') at time zone 'Asia/Manila')::date,
                                              (pg_temp.slot('00:00') at time zone 'Asia/Manila')::date) b
    where b.starts_at = pg_temp.slot('09:00'))::text);
insert into results values (20, 'get_busy_times returns the booked time', '1',
  (select count(*) from public.get_busy_times((pg_temp.slot('00:00') at time zone 'Asia/Manila')::date,
                                              (pg_temp.slot('00:00') at time zone 'Asia/Manila')::date) b
    where b.starts_at = pg_temp.slot('13:00'))::text);
insert into results values (21, 'get_busy_times refuses ranges over 62 days', '0',
  (select count(*) from public.get_busy_times(current_date, current_date + 100))::text);
insert into results values (22, 'get_busy_times returns times only', 'starts_at timestamp with time zone, ends_at timestamp with time zone',
  pg_get_function_result('public.get_busy_times(date, date)'::regprocedure));

-- Access rules
insert into results values (30, 'RLS is on for online_busy_times', 'true',
  (select relrowsecurity from pg_class where oid = 'public.online_busy_times'::regclass)::text);
insert into results values (31, 'anon cannot read online_busy_times directly', 'false',
  has_table_privilege('anon', 'public.online_busy_times', 'select')::text);
insert into results values (32, 'anon cannot change online_busy_times', 'false',
  has_table_privilege('anon', 'public.online_busy_times', 'insert, update, delete')::text);
insert into results values (33, 'anon can run get_busy_times', 'true',
  has_function_privilege('anon', 'public.get_busy_times(date, date)', 'execute')::text);
insert into results values (34, 'anon still cannot run submit_booking', 'false',
  has_function_privilege('anon', 'public.submit_booking(text, text, text, timestamptz, text, text, text)', 'execute')::text);
insert into results values (35, 'service_role can run submit_booking', 'true',
  has_function_privilege('service_role', 'public.submit_booking(text, text, text, timestamptz, text, text, text)', 'execute')::text);

-- Clean up
delete from public.online_busy_times where local_appointment_id < 0;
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
