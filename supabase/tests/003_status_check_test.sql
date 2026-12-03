-- Tests for 003_status_check.sql. Paste the whole file into the Supabase SQL Editor and run it.
-- The result is one table: every row should say PASS.
--
-- Needs 001 and 002 applied and an active 'Consultation' row in online_services.
-- The test request uses an @test.invalid email and is deleted at the end, with its status checks.

create function pg_temp.slot(p_day int, p_time time) returns timestamptz
language sql as $$
  select ((date_trunc('week', now() at time zone 'Asia/Manila')::date + 7 + p_day) + p_time)
         at time zone 'Asia/Manila'
$$;

create function pg_temp.try_check(p_ref text, p_contact text, p_ip text default null) returns text
language plpgsql as $$
declare
  v jsonb;
begin
  v := public.check_status(p_ref, p_contact, p_ip);
  return case when (v ->> 'found')::boolean then 'FOUND ' || (v ->> 'status') else 'NOT FOUND' end;
exception when others then
  return sqlerrm;
end;
$$;

create function pg_temp.try_submit(p_token text, p_data jsonb) returns text
language plpgsql as $$
begin
  perform public.submit_patient_info(p_token, p_data);
  return 'OK';
exception when others then
  return sqlerrm;
end;
$$;

create temp table results (n int, test text, expected text, result text);
create temp table t (id uuid, ref text);

insert into t (id)
  select public.submit_booking('Status Test', '09170000097', 'status@test.invalid',
                               pg_temp.slot(1, '10:00'), 'Consultation', null, null);
update t set ref = upper(left(id::text, 8));

-- Finding a request
insert into results select 1, 'Reference and phone find it', 'FOUND pending', pg_temp.try_check(ref, '0917 000 0097') from t;
insert into results select 2, 'Lowercase reference and +63 phone', 'FOUND pending', pg_temp.try_check(lower(ref), '+639170000097') from t;
insert into results select 3, 'Reference and email (any case)', 'FOUND pending', pg_temp.try_check(ref, 'Status@Test.Invalid') from t;
insert into results select 4, 'Wrong phone', 'NOT FOUND', pg_temp.try_check(ref, '09170000000') from t;
insert into results select 5, 'Wrong email', 'NOT FOUND', pg_temp.try_check(ref, 'other@test.invalid') from t;
insert into results values (6, 'Unknown reference', 'NOT FOUND', pg_temp.try_check('00000000', '09170000097'));
insert into results values (7, 'Short reference', '8-character reference', pg_temp.try_check('3F2A', '09170000097'));
insert into results select 8, 'Bad contact', 'mobile number or email', pg_temp.try_check(ref, '12345') from t;
insert into results select 9, 'Pending request gets no form link', 'true',
  (public.check_status(ref, '09170000097', null) -> 'intake_token' = 'null'::jsonb)::text from t;

-- Confirmed: a form link that works with get_intake and submit_patient_info
update public.online_appointments a
  set status = 'confirmed', confirmed_start = pg_temp.slot(1, '10:00'), status_reason = 'See you!'
  from t where a.id = t.id;

create temp table s (token text);
insert into s select public.check_status(ref, '09170000097', null) ->> 'intake_token' from t;

insert into results select 20, 'Confirmed request gets a form link', 'true', (token ~ '^[0-9a-f]{64}$')::text from s;
insert into results select 21, 'Status and reason are shown', 'confirmed See you!',
  (v ->> 'status') || ' ' || (v ->> 'status_reason') from t, lateral (select public.check_status(t.ref, '09170000097', null) v) x;
-- That second check made a new status token; take the latest one.
delete from s;
insert into s select public.check_status(ref, '09170000097', null) ->> 'intake_token' from t;
insert into results select 22, 'get_intake accepts the status token', 'Status Test', public.get_intake(token) ->> 'full_name' from s;

-- An emailed link still works alongside it
create temp table e (token text);
insert into e select public.issue_intake_link(id) from t;
insert into results select 23, 'Emailed link still works', 'Status Test', public.get_intake(token) ->> 'full_name' from e;
insert into results select 24, 'Status token still works after an email link', 'Status Test', public.get_intake(token) ->> 'full_name' from s;

insert into results select 25, 'Form can be sent with the status token', 'OK',
  pg_temp.try_submit(s.token, '{
     "last_name": "Test", "first_name": "Status", "birth_date": "1990-01-01", "sex": "male",
     "phone": "09170000097", "email": "status@test.invalid", "address": "Naic, Cavite",
     "good_health": true, "under_treatment": false, "serious_illness": false, "hospitalized": false,
     "takes_medication": false, "uses_tobacco": false, "uses_drugs": false,
     "allergy_list": ["na"], "medical_conditions": ["na"], "consent": true}'::jsonb)
  from s;
insert into results select 26, 'After sending: marked as received, no new link', 'true null',
  (v ->> 'intake_submitted') || ' ' || coalesce(v ->> 'intake_token', 'null')
  from t, lateral (select public.check_status(t.ref, '09170000097', null) v) x;

-- Rate limit: 10 lookups per IP per 15 minutes, found or not
insert into results select 30, 'Lookups 1 to 10 from one IP are allowed', 'NOT FOUND',
  (select pg_temp.try_check('00000000', '09170000097', 'test-ip-hash') from generate_series(1, 10) offset 9 limit 1);
insert into results values (31, 'Lookup 11 from the same IP is refused', 'Too many checks',
  pg_temp.try_check('00000000', '09170000097', 'test-ip-hash'));
insert into results values (32, 'Another IP is not affected', 'NOT FOUND',
  pg_temp.try_check('00000000', '09170000097', 'other-test-ip-hash'));

-- Privileges
insert into results values (40, 'anon cannot run check_status', 'false',
  has_function_privilege('anon', 'public.check_status(text, text, text)', 'execute')::text);
insert into results values (41, 'authenticated cannot run check_status', 'false',
  has_function_privilege('authenticated', 'public.check_status(text, text, text)', 'execute')::text);
insert into results values (42, 'anon cannot read status checks', 'false',
  has_table_privilege('anon', 'public.online_status_checks', 'select')::text);
insert into results values (43, 'anon still cannot run get_intake', 'false',
  has_function_privilege('anon', 'public.get_intake(text)', 'execute')::text);
insert into results values (44, 'service_role can run check_status', 'true',
  has_function_privilege('service_role', 'public.check_status(text, text, text)', 'execute')::text);

-- Clean up
delete from public.online_appointments where email like '%@test.invalid';
delete from public.online_status_checks where ip_hash in ('test-ip-hash', 'other-test-ip-hash');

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
