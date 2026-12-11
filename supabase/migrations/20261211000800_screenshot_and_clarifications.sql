-- Phase 6: screenshot intelligence and automatic reporter clarification questions.

alter table public.feedback_submissions
  add column ai_screenshot_summary text check (char_length(ai_screenshot_summary) <= 600),
  add column ai_visible_errors text[] not null default '{}' check (cardinality(ai_visible_errors) <= 8);

-- Off by default: owners opt in before Vensa asks reporters anything on their behalf.
alter table public.projects
  add column reporter_clarifications_enabled boolean not null default false;

grant update (reporter_clarifications_enabled) on public.projects to authenticated;
