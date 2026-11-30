-- Rubric coverage reads the script too (F-15 with F-16/17).
-- Once a script exists, the check judges what the student will show and say. A criterion the
-- script addresses but whose facts are still [square-bracket placeholders] is 'needs_details':
-- the gap is handled, and only the student can finish it.

alter table public.rubric_criteria
  drop constraint if exists rubric_criteria_coverage_check;
alter table public.rubric_criteria
  add constraint rubric_criteria_coverage_check
  check (coverage in ('covered', 'needs_details', 'partial', 'missing', 'not_in_slides'));

comment on column public.rubric_criteria.coverage is
  'How well the slides (and the latest script, once drafted) cover the criterion. '
  'needs_details: addressed, but facts are still placeholders the student must fill in.';

-- Which script version the last check read, and when it read the data. The rubric review page
-- re-checks when the script has changed since.
alter table public.rubrics
  add column coverage_script_id uuid references public.scripts (id) on delete set null,
  add column coverage_checked_at timestamptz;
