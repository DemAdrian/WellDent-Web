-- Tests for 002_patient_info.sql. Paste the whole file into the Supabase SQL Editor and run it.
-- The result is one table: every row should say PASS.
--
-- Needs 001 applied and an active 'Consultation' row in online_services.
-- The test request uses an @test.invalid email and is deleted at the end (with its patient info).

create function pg_temp.slot(p_day int, p_time time) returns timestamptz
language sql as $$
  select ((date_trunc('week', now() at time zone 'Asia/Manila')::date + 7 + p_day) + p_time)
         at time zone 'Asia/Manila'
$$;

create function pg_temp.try_issue(p_id uuid) returns text
language plpgsql as $$
begin
  perform public.issue_intake_link(p_id);
  return 'OK';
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

-- A complete, valid form (with a few things the database should clean up).
create function pg_temp.base() returns jsonb
language sql as $$
  select '{
    "last_name": "Dela Cruz", "first_name": "Juan", "middle_name": "Santos",
    "birth_date": "1990-05-01", "sex": "male",
    "phone": "+63 917 000 0099", "email": "Intake@Test.Invalid", "address": "123 Rizal St, Naic, Cavite",
    "good_health": true, "under_treatment": false, "treatment_condition": "dropped because No",
    "serious_illness": false, "hospitalized": false,
    "takes_medication": true, "medications": "Vitamin C",
    "uses_tobacco": false, "uses_drugs": false,
    "is_pregnant": true,
    "allergy_list": ["na", "latex"], "medical_conditions": ["na"], "blood_type": "O+",
    "not_a_field": "dropped",
    "consent": true
  }'::jsonb
$$;

create temp table results (n int, test text, expected text, result text);
create temp table t (id uuid, token text);

insert into t (id)
  select public.submit_booking('Juan Dela Cruz', '09170000099', 'intake@test.invalid',
                               pg_temp.slot(0, '10:00'), 'Consultation', null, null);

-- Issuing links
insert into results select 1, 'Pending request gets no link', 'Only confirmed requests', pg_temp.try_issue(id) from t;
insert into results values (2, 'Unknown request gets no link', 'No online request', pg_temp.try_issue(gen_random_uuid()));

update public.online_appointments a set status = 'confirmed', confirmed_start = pg_temp.slot(0, '10:00')
  from t where a.id = t.id;
update t set token = public.issue_intake_link(id);

insert into results select 3, 'Token is 64 hex characters', 'true', (token ~ '^[0-9a-f]{64}$')::text from t;
insert into results select 4, 'Only the hash is stored', 'true',
  (a.intake_token_hash = encode(sha256(convert_to(t.token, 'UTF8')), 'hex') and a.intake_token_hash <> t.token)::text
  from t join public.online_appointments a on a.id = t.id;
insert into results select 5, 'Link expires at midnight after the visit (Manila)', 'true',
  (a.intake_expires_at = pg_temp.slot(1, '00:00'))::text
  from t join public.online_appointments a on a.id = t.id;

-- Reading the link
insert into results select 10, 'Valid link shows the request', 'Juan Dela Cruz false',
  (public.get_intake(token) ->> 'full_name') || ' ' || (public.get_intake(token) ->> 'submitted') from t;
insert into results select 11, 'Reference is the first 8 characters, uppercase', 'true',
  (public.get_intake(token) ->> 'ref' = upper(left(id::text, 8)))::text from t;
insert into results values (12, 'Wrong token shows nothing', 'true', (public.get_intake(repeat('a', 64)) is null)::text);
insert into results values (13, 'Empty token shows nothing', 'true', (public.get_intake(null) is null)::text);

-- Field checks (nothing is stored when they fail)
insert into results select 20, 'Missing last name', 'Please fill in: Last name', pg_temp.try_submit(token, pg_temp.base() - 'last_name') from t;
insert into results select 21, 'Missing address', 'Please fill in: Home address', pg_temp.try_submit(token, pg_temp.base() || '{"address": "  "}') from t;
insert into results select 22, 'Birthdate in the future', 'check your birthdate', pg_temp.try_submit(token, pg_temp.base() || '{"birth_date": "2999-01-01"}') from t;
insert into results select 23, 'Impossible birthdate', 'check your birthdate', pg_temp.try_submit(token, pg_temp.base() || '{"birth_date": "1990-02-30"}') from t;
insert into results select 24, 'Minor without guardian', 'parent or guardian', pg_temp.try_submit(token,
  pg_temp.base() || jsonb_build_object('birth_date', to_char(current_date - 365 * 10, 'YYYY-MM-DD'))) from t;
insert into results select 25, 'Bad sex value', 'choose your sex', pg_temp.try_submit(token, pg_temp.base() || '{"sex": "x"}') from t;
insert into results select 26, 'Bad phone', 'Philippine mobile number', pg_temp.try_submit(token, pg_temp.base() || '{"phone": "12345"}') from t;
insert into results select 27, 'Bad email', 'check your email', pg_temp.try_submit(token, pg_temp.base() || '{"email": "nope"}') from t;
insert into results select 28, 'Unanswered question 1', 'Yes or No to every', pg_temp.try_submit(token, pg_temp.base() - 'good_health') from t;
insert into results select 29, 'Question answered with text', 'Yes or No to every', pg_temp.try_submit(token, pg_temp.base() || '{"uses_drugs": "no"}') from t;
insert into results select 30, 'Woman without question 9', 'question 9', pg_temp.try_submit(token, pg_temp.base() || '{"sex": "female"}') from t;
insert into results select 31, 'Unknown allergy', 'Question 8: please choose', pg_temp.try_submit(token, pg_temp.base() || '{"allergy_list": ["peanuts"]}') from t;
insert into results select 32, 'Question 8 left empty', 'Question 8: tick', pg_temp.try_submit(token, pg_temp.base() || '{"allergy_list": []}') from t;
insert into results select 33, 'Question 12 left empty', 'Question 12: tick', pg_temp.try_submit(token, pg_temp.base() - 'medical_conditions') from t;
insert into results select 34, 'Bad blood type', 'blood type from the list', pg_temp.try_submit(token, pg_temp.base() || '{"blood_type": "C+"}') from t;
insert into results select 35, 'No consent', 'consent box', pg_temp.try_submit(token, pg_temp.base() || '{"consent": false}') from t;
insert into results select 36, 'Text too long', 'at most 80 characters', pg_temp.try_submit(token, pg_temp.base() || jsonb_build_object('first_name', repeat('x', 81))) from t;
insert into results select 37, 'Not an object', 'refresh the page', pg_temp.try_submit(token, '[1, 2]'::jsonb) from t;
insert into results select 38, 'Wrong token cannot submit', 'no longer valid', pg_temp.try_submit(repeat('b', 64), pg_temp.base());
insert into results select 39, 'Nothing stored after failures', '0',
  (select count(*) from public.online_patient_info p where p.request_id = t.id)::text from t;

-- A valid submission, cleaned up by the database
insert into results select 40, 'Valid form is accepted', 'OK', pg_temp.try_submit(token, pg_temp.base()) from t;
insert into results select 41, 'Phone and email normalised', '09170000099 intake@test.invalid',
  (p.data ->> 'phone') || ' ' || (p.data ->> 'email') from t join public.online_patient_info p on p.request_id = t.id;
insert into results select 42, 'N/A dropped when an allergy is ticked', '["latex"]',
  (p.data -> 'allergy_list')::text from t join public.online_patient_info p on p.request_id = t.id;
insert into results select 43, 'N/A kept when it is the only answer', '["na"]',
  (p.data -> 'medical_conditions')::text from t join public.online_patient_info p on p.request_id = t.id;
insert into results select 44, 'Follow-up dropped when the answer is No', 'false',
  (p.data ? 'treatment_condition')::text from t join public.online_patient_info p on p.request_id = t.id;
insert into results select 45, 'Follow-up kept when the answer is Yes', 'Vitamin C',
  p.data ->> 'medications' from t join public.online_patient_info p on p.request_id = t.id;
insert into results select 46, 'Question 9 dropped for men', 'false',
  (p.data ? 'is_pregnant')::text from t join public.online_patient_info p on p.request_id = t.id;
insert into results select 47, 'Unknown keys dropped', 'false',
  (p.data ? 'not_a_field')::text from t join public.online_patient_info p on p.request_id = t.id;
insert into results select 48, 'Consent date recorded', 'true',
  (p.data ->> 'online_consent' = 'true' and p.data ->> 'consent_date' = to_char((now() at time zone 'Asia/Manila')::date, 'YYYY-MM-DD'))::text
  from t join public.online_patient_info p on p.request_id = t.id;
insert into results select 49, 'Link now shows submitted', 'true', public.get_intake(token) ->> 'submitted' from t;
insert into results select 50, 'Second submission is refused', 'already received', pg_temp.try_submit(token, pg_temp.base()) from t;

-- Link stops working
update public.online_appointments a set intake_expires_at = now() - interval '1 second' from t where a.id = t.id;
insert into results select 60, 'Expired link shows nothing', 'true', (public.get_intake(token) is null)::text from t;
update public.online_appointments a set intake_expires_at = now() + interval '1 day', status = 'cancelled' from t where a.id = t.id;
insert into results select 61, 'Cancelled request link shows nothing', 'true', (public.get_intake(token) is null)::text from t;

-- Privileges
insert into results values (70, 'anon cannot read patient info', 'false',
  has_table_privilege('anon', 'public.online_patient_info', 'select')::text);
insert into results values (71, 'authenticated cannot read patient info', 'false',
  has_table_privilege('authenticated', 'public.online_patient_info', 'select')::text);
insert into results values (72, 'anon cannot run get_intake', 'false',
  has_function_privilege('anon', 'public.get_intake(text)', 'execute')::text);
insert into results values (73, 'anon cannot run submit_patient_info', 'false',
  has_function_privilege('anon', 'public.submit_patient_info(text, jsonb)', 'execute')::text);
insert into results values (74, 'anon cannot issue links', 'false',
  has_function_privilege('anon', 'public.issue_intake_link(uuid)', 'execute')::text);
insert into results values (75, 'service_role can submit', 'true',
  has_function_privilege('service_role', 'public.submit_patient_info(text, jsonb)', 'execute')::text);

-- Clean up (deleting the request also deletes its patient info)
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
