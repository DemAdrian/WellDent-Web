-- Patient information after approval: the Patient Information Record, filled in online.
--
-- Flow:
--   1. Staff approve a request in WellDent. WellDent sets status = 'confirmed' (see 001), then
--      calls issue_intake_link(id) and emails the patient
--      https://welldent-web.netlify.app/welcome.html#t=<token>
--   2. The welcome and patient-info pages send the token to the Netlify function /api/intake,
--      which calls get_intake() and submit_patient_info() with the secret key.
--   3. WellDent pulls online_patient_info, saves it to the patient's record, then DELETES the row,
--      so health information does not stay online.
--
-- Only sha256(token) is stored. A link works while the request is 'confirmed', until the end of
-- the appointment day (Manila), and for one submission. Issuing a new link replaces the old one.
--
-- Field keys and option values match WellDent's includes/patient_record.php and patients/form.php,
-- so the local import can copy them straight into the patients table. Keep them in sync.

alter table public.online_appointments
  add column intake_token_hash   text unique,
  add column intake_expires_at   timestamptz,
  add column intake_submitted_at timestamptz;

create table public.online_patient_info (
  request_id    uuid primary key references public.online_appointments (id) on delete cascade,
  submitted_at  timestamptz not null default now(),
  -- Cleaned by submit_patient_info(): only known keys, checked values.
  data          jsonb not null check (jsonb_typeof(data) = 'object')
);

alter table public.online_patient_info enable row level security;
revoke all on public.online_patient_info from anon, authenticated;
-- No policies on purpose: only service_role (which bypasses RLS) can touch it.

-- ---------------------------------------------------------------------------
-- issue_intake_link: called by WellDent after confirming. Returns the token (64 hex characters).
-- ---------------------------------------------------------------------------

create function public.issue_intake_link(p_request_id uuid) returns text
language plpgsql
set search_path = ''
as $$
declare
  v_status text;
  v_start  timestamptz;
  v_token  text;
begin
  select a.status, a.confirmed_start into v_status, v_start
  from public.online_appointments a where a.id = p_request_id
  for update;

  if not found then
    raise exception 'No online request with that id.';
  end if;
  if v_status <> 'confirmed' then
    raise exception 'Only confirmed requests can get a patient information link.';
  end if;

  -- Two v4 UUIDs from the server's strong random source: 244 random bits.
  v_token := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');

  update public.online_appointments
  set intake_token_hash = encode(sha256(convert_to(v_token, 'UTF8')), 'hex'),
      -- Midnight after the appointment day, Manila time.
      intake_expires_at = (((v_start at time zone 'Asia/Manila')::date + 1)::timestamp) at time zone 'Asia/Manila'
  where id = p_request_id;

  return v_token;
end;
$$;

-- ---------------------------------------------------------------------------
-- get_intake: what the welcome and form pages show. Null when the link is not valid.
-- ---------------------------------------------------------------------------

create function public.get_intake(p_token text) returns jsonb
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
  where a.intake_token_hash = encode(sha256(convert_to(coalesce(p_token, ''), 'UTF8')), 'hex')
    and a.status = 'confirmed'
    and a.intake_expires_at > now()
$$;

-- ---------------------------------------------------------------------------
-- submit_patient_info: checks every field, stores a cleaned copy. Once per link.
-- Error messages are shown to the patient as-is, so keep them friendly.
-- ---------------------------------------------------------------------------

create function public.submit_patient_info(p_token text, p_data jsonb) returns void
language plpgsql
set search_path = ''
as $$
declare
  v_id     uuid;
  v_done   timestamptz;
  v_out    jsonb := '{}'::jsonb;
  v_f      record;
  v_key    text;
  v_val    text;
  v_list   text[];
  v_today  date := (now() at time zone 'Asia/Manila')::date;
  v_birth  date;
  v_phone  text;
  v_email  text;
  -- Option keys: ALLERGY_OPTIONS, MEDICAL_CONDITIONS and NA_OPTION in WellDent.
  c_allergies  constant text[] := array['local_anesthetic', 'penicillin', 'latex', 'sulfa', 'aspirin', 'na'];
  c_conditions constant text[] := array[
    'high_bp', 'low_bp', 'epilepsy', 'hiv', 'std', 'stomach', 'fainting', 'weight_loss', 'radiation',
    'joint', 'heart_surgery', 'heart_attack', 'thyroid', 'heart_disease', 'heart_murmur', 'rheumatic',
    'hay_fever', 'kidney', 'diabetes', 'chest_pain', 'stroke', 'cancer', 'anemia', 'angina', 'asthma',
    'emphysema', 'bleeding', 'blood_disease', 'arthritis', 'head_injury', 'respiratory', 'hepatitis',
    'tuberculosis', 'swollen_ankles', 'na'];
  c_yes_no constant text[] := array[
    'good_health', 'under_treatment', 'serious_illness', 'hospitalized', 'takes_medication',
    'uses_tobacco', 'uses_drugs'];
  c_women  constant text[] := array['is_pregnant', 'is_nursing', 'birth_control'];
begin
  -- The link
  select a.id, a.intake_submitted_at into v_id, v_done
  from public.online_appointments a
  where a.intake_token_hash = encode(sha256(convert_to(coalesce(p_token, ''), 'UTF8')), 'hex')
    and a.status = 'confirmed'
    and a.intake_expires_at > now()
  for update;

  if not found then
    raise exception 'This link is no longer valid. Please contact the clinic.';
  end if;
  if v_done is not null then
    raise exception 'We already received your patient information. If something changed, tell the clinic at your visit.';
  end if;
  if p_data is null or jsonb_typeof(p_data) <> 'object' or pg_column_size(p_data) > 65536 then
    raise exception 'Something is wrong with the form. Please refresh the page and try again.';
  end if;

  -- Free-text fields: key, maximum length, label, required
  for v_f in
    select * from (values
      ('last_name', 80, 'Last name', true),
      ('first_name', 80, 'First name', true),
      ('middle_name', 80, 'Middle name', false),
      ('nickname', 60, 'Nickname', false),
      ('religion', 60, 'Religion', false),
      ('nationality', 60, 'Nationality', false),
      ('occupation', 100, 'Occupation', false),
      ('address', 255, 'Home address', true),
      ('guardian_name', 150, 'Parent/guardian''s name', false),
      ('guardian_occupation', 100, 'Parent/guardian''s occupation', false),
      ('referred_by', 150, 'Referred by', false),
      ('consultation_reason', 255, 'Reason for dental consultation', false),
      ('previous_dentist', 150, 'Previous dentist', false),
      ('last_dental_visit', 60, 'Last dental visit', false),
      ('dental_history', 2000, 'Other dental history', false),
      ('physician_name', 150, 'Name of physician', false),
      ('physician_specialty', 100, 'Specialty', false),
      ('physician_address', 255, 'Office address', false),
      ('physician_phone', 30, 'Office no.', false),
      ('treatment_condition', 255, 'Condition being treated', false),
      ('illness_details', 255, 'Illness or surgical operation', false),
      ('hospitalization_details', 255, 'When and why hospitalized', false),
      ('medications', 2000, 'Medication', false),
      ('allergies', 1000, 'Other allergies', false),
      ('blood_pressure', 20, 'Blood pressure', false),
      ('conditions', 1000, 'Other conditions', false)
    ) as t(key, max_len, label, required)
  loop
    v_val := nullif(btrim(coalesce(p_data ->> v_f.key, '')), '');
    if v_val is null and v_f.required then
      raise exception 'Please fill in: %.', v_f.label;
    end if;
    if char_length(v_val) > v_f.max_len then
      raise exception '% can be at most % characters.', v_f.label, v_f.max_len;
    end if;
    if v_val is not null then
      v_out := v_out || jsonb_build_object(v_f.key, v_val);
    end if;
  end loop;

  if char_length(concat_ws(' ', v_out ->> 'first_name', v_out ->> 'middle_name', v_out ->> 'last_name')) > 150 then
    raise exception 'Your full name can be at most 150 characters.';
  end if;

  -- Birthdate
  v_val := p_data ->> 'birth_date';
  if v_val is null or v_val !~ '^\d{4}-\d{2}-\d{2}$' then
    raise exception 'Please enter your birthdate.';
  end if;
  begin
    v_birth := v_val::date;
  exception when others then
    raise exception 'Please check your birthdate.';
  end;
  if v_birth > v_today or v_birth < date '1900-01-01' then
    raise exception 'Please check your birthdate.';
  end if;
  v_out := v_out || jsonb_build_object('birth_date', to_char(v_birth, 'YYYY-MM-DD'));

  if extract(year from age(v_today, v_birth)) < 18 and not v_out ? 'guardian_name' then
    raise exception 'For patients under 18, please enter the parent or guardian''s name.';
  end if;

  -- Sex
  v_val := p_data ->> 'sex';
  if v_val is null or v_val not in ('female', 'male') then
    raise exception 'Please choose your sex.';
  end if;
  v_out := v_out || jsonb_build_object('sex', v_val);

  -- Mobile number: same rules as submit_booking()
  v_phone := regexp_replace(coalesce(p_data ->> 'phone', ''), '[^0-9+]', '', 'g');
  if v_phone ~ '^\+639[0-9]{9}$' then
    v_phone := '0' || substr(v_phone, 4);
  elsif v_phone ~ '^639[0-9]{9}$' then
    v_phone := '0' || substr(v_phone, 3);
  end if;
  if v_phone !~ '^09[0-9]{9}$' then
    raise exception 'Please enter a Philippine mobile number, like 0917 123 4567.';
  end if;
  v_out := v_out || jsonb_build_object('phone', v_phone);

  -- Email
  v_email := nullif(lower(btrim(coalesce(p_data ->> 'email', ''))), '');
  if v_email is null then
    raise exception 'Please enter your email address.';
  end if;
  if char_length(v_email) > 150 or v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then
    raise exception 'Please check your email address.';
  end if;
  v_out := v_out || jsonb_build_object('email', v_email);

  -- Questions 1 to 7, and 9 for women
  foreach v_key in array c_yes_no loop
    if jsonb_typeof(p_data -> v_key) is distinct from 'boolean' then
      raise exception 'Please answer Yes or No to every medical history question.';
    end if;
    v_out := v_out || jsonb_build_object(v_key, (p_data -> v_key)::boolean);
  end loop;
  if v_out ->> 'sex' = 'female' then
    foreach v_key in array c_women loop
      if jsonb_typeof(p_data -> v_key) is distinct from 'boolean' then
        raise exception 'Please answer Yes or No to question 9.';
      end if;
      v_out := v_out || jsonb_build_object(v_key, (p_data -> v_key)::boolean);
    end loop;
  end if;

  -- A follow-up answer only stands while its question is "Yes" (as in WellDent).
  if not (v_out ->> 'under_treatment')::boolean then v_out := v_out - 'treatment_condition'; end if;
  if not (v_out ->> 'serious_illness')::boolean then v_out := v_out - 'illness_details'; end if;
  if not (v_out ->> 'hospitalized')::boolean then v_out := v_out - 'hospitalization_details'; end if;
  if not (v_out ->> 'takes_medication')::boolean then v_out := v_out - 'medications'; end if;

  -- Question 8: allergies. "N/A" only stands when nothing else is ticked or written.
  if jsonb_typeof(coalesce(p_data -> 'allergy_list', '[]'::jsonb)) <> 'array' then
    raise exception 'Question 8: please choose from the list.';
  end if;
  select coalesce(array_agg(distinct e.v order by e.v), '{}') into v_list
  from jsonb_array_elements_text(coalesce(p_data -> 'allergy_list', '[]'::jsonb)) as e(v);
  if not v_list <@ c_allergies then
    raise exception 'Question 8: please choose from the list.';
  end if;
  if 'na' = any(v_list) and (cardinality(v_list) > 1 or v_out ? 'allergies') then
    v_list := array_remove(v_list, 'na');
  end if;
  if cardinality(v_list) = 0 and not v_out ? 'allergies' then
    raise exception 'Question 8: tick any allergies, or N/A if you have none.';
  end if;
  v_out := v_out || jsonb_build_object('allergy_list', to_jsonb(v_list));

  -- Question 10: blood type
  v_val := nullif(p_data ->> 'blood_type', '');
  if v_val is not null then
    if v_val not in ('A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-', 'Unknown') then
      raise exception 'Please choose a blood type from the list.';
    end if;
    v_out := v_out || jsonb_build_object('blood_type', v_val);
  end if;

  -- Question 12: conditions. Same "N/A" rule as question 8.
  if jsonb_typeof(coalesce(p_data -> 'medical_conditions', '[]'::jsonb)) <> 'array' then
    raise exception 'Question 12: please choose from the list.';
  end if;
  select coalesce(array_agg(distinct e.v order by e.v), '{}') into v_list
  from jsonb_array_elements_text(coalesce(p_data -> 'medical_conditions', '[]'::jsonb)) as e(v);
  if not v_list <@ c_conditions then
    raise exception 'Question 12: please choose from the list.';
  end if;
  if 'na' = any(v_list) and (cardinality(v_list) > 1 or v_out ? 'conditions') then
    v_list := array_remove(v_list, 'na');
  end if;
  if cardinality(v_list) = 0 and not v_out ? 'conditions' then
    raise exception 'Question 12: tick any that apply, or N/A if none.';
  end if;
  v_out := v_out || jsonb_build_object('medical_conditions', to_jsonb(v_list));

  -- Consent (Data Privacy Act of 2012)
  if (p_data -> 'consent') is distinct from 'true'::jsonb then
    raise exception 'Please tick the consent box to send your information.';
  end if;
  v_out := v_out || jsonb_build_object('online_consent', true, 'consent_date', to_char(v_today, 'YYYY-MM-DD'));

  insert into public.online_patient_info (request_id, data) values (v_id, v_out);
  update public.online_appointments set intake_submitted_at = now() where id = v_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Privileges: service_role only
-- ---------------------------------------------------------------------------

revoke execute on function public.issue_intake_link(uuid)         from public, anon, authenticated;
revoke execute on function public.get_intake(text)                from public, anon, authenticated;
revoke execute on function public.submit_patient_info(text, jsonb) from public, anon, authenticated;
grant  execute on function public.issue_intake_link(uuid)         to service_role;
grant  execute on function public.get_intake(text)                to service_role;
grant  execute on function public.submit_patient_info(text, jsonb) to service_role;
