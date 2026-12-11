-- Covering indexes for foreign keys (keeps cascading project deletes and joins fast).
create index if not exists activity_events_owner_idx on public.activity_events (owner_id);
create index if not exists duplicate_suggestions_candidate_idx on public.duplicate_suggestions (candidate_issue_id);
create index if not exists duplicate_suggestions_source_idx on public.duplicate_suggestions (source_issue_id);
create index if not exists duplicate_suggestions_reviewed_by_idx on public.duplicate_suggestions (reviewed_by);
create index if not exists feedback_attachments_message_idx on public.feedback_attachments (reporter_message_id);
create index if not exists issue_reports_project_idx on public.issue_reports (project_id);
create index if not exists issues_duplicate_of_idx on public.issues (duplicate_of_issue_id);
create index if not exists notification_deliveries_activity_idx on public.notification_deliveries (activity_event_id);
create index if not exists notification_deliveries_issue_idx on public.notification_deliveries (issue_id);
create index if not exists notification_deliveries_message_idx on public.notification_deliveries (reporter_message_id);
create index if not exists notification_deliveries_submission_idx on public.notification_deliveries (submission_id);
create index if not exists reporter_access_delivery_idx on public.reporter_access (notification_delivery_id);
create index if not exists reporter_access_owner_idx on public.reporter_access (owner_id);
create index if not exists reporter_access_project_idx on public.reporter_access (project_id);
create index if not exists reporter_messages_project_idx on public.reporter_messages (project_id);
