import { FunctionsHttpError } from '@supabase/supabase-js';
import { supabase } from '@/api/supabaseClient';
import type {
  ActivityEvent,
  DuplicateSuggestion,
  FeedbackSubmission,
  FeedbackAttachment,
  FeedbackType,
  Issue,
  IntelligenceSubmission,
  IntelligenceIssueReport,
  Project,
  PublicProject,
  SubmitFeedbackResult,
  TrackingView,
  AttachmentAccess,
  IssueStatus,
  ReporterMessage,
  WorkflowIssue,
  NotificationDelivery,
} from '@/lib/types';
import type { AttachmentSource } from '@/lib/attachments';

/** An Edge Function rejected the request; `message` is safe to show to the user. */
export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); this.name = 'ApiError'; }
}

/** Calls an Edge Function and turns its `{ error }` body into an `ApiError`. */
async function invoke<T>(name: string, body: unknown): Promise<T> {
  const { data, error } = await supabase.functions.invoke(name, { body: body as Record<string, unknown> | FormData });
  if (!error) return data as T;
  if (error instanceof FunctionsHttpError) {
    const response = error.context as Response;
    const payload = await response.json().catch(() => null) as { error?: string } | null;
    throw new ApiError(payload?.error ?? 'Something went wrong', response.status);
  }
  throw new ApiError('Could not reach VensaOS. Check your connection and try again.', 0);
}

type Row = Record<string, unknown>;
/** SQL nulls become `undefined` so rows keep the optional-field shape the UI was built on. */
export function fromRow<T>(row: Row | null): T {
  if (!row) throw new ApiError('Not found', 404);
  const out: Row = {};
  for (const [key, value] of Object.entries(row)) if (value !== null) out[key] = value;
  return out as T;
}
function fromRows<T>(rows: Row[] | null): T[] { return (rows ?? []).map((row) => fromRow<T>(row)); }
function check<T>(result: { data: T; error: { message: string; code?: string } | null }): T {
  if (result.error) throw new ApiError(result.error.code === '23505' ? 'That value is already in use.' : 'Something went wrong', 400);
  return result.data;
}
/** Every attachment column a browser may read (the private storage path is never granted). */
const ATTACHMENT_COLUMNS = 'id,project_id,owner_id,submission_id,submission_key,attachment_key,file_name,mime_type,size_bytes,width,height,source,reporter_message_id,attachment_purpose,upload_status,created_at,updated_at';

/** Extract a human-readable error message from a thrown functions.invoke error. */
export function apiErrorMessage(err: unknown): string {
  if (err && typeof err === 'object') {
    const anyErr = err as { message?: string };
    return anyErr.message || 'Something went wrong';
  }
  return 'Something went wrong';
}

// ---- Public (anonymous) backend functions ----

export interface SubmitFeedbackPayload {
  projectSlug: string;
  submissionKey: string;
  type: FeedbackType;
  description: string;
  expectedBehavior?: string;
  pageUrl?: string;
  reporterEmail?: string;
  emailUpdatesEnabled?: boolean;
  /** Honeypot — left empty by real users; a value signals a bot. */
  website?: string;
  /** Set when the form was opened from the embeddable widget. */
  channel?: 'public_form' | 'widget';
  browserName?: string;
  browserVersion?: string;
  operatingSystem?: string;
  deviceType?: string;
  screenWidth?: number;
  screenHeight?: number;
  viewportWidth?: number;
  viewportHeight?: number;
  contextIncluded?: boolean;
  attachmentIds?: string[];
}

export interface UploadFeedbackAttachmentPayload {
  projectSlug: string;
  submissionKey: string;
  attachmentKey: string;
  source: AttachmentSource;
  width?: number;
  height?: number;
  file: File;
}

export interface UploadFollowUpAttachmentPayload {
  token: string;
  followUpKey: string;
  attachmentKey: string;
  source: AttachmentSource;
  width?: number;
  height?: number;
  file: File;
}

export type GroupingAction =
  | { action: 'accept'; suggestionId: string }
  | { action: 'reject'; suggestionId: string }
  | { action: 'merge'; sourceIssueId: string; targetIssueId: string }
  | { action: 'move'; submissionId: string; targetIssueId: string }
  | { action: 'separate'; submissionId: string }
  | {
      action: 'correct_classification';
      issueId: string;
      feedbackType?: 'bug' | 'feature' | 'general';
      category?: 'ui_ux' | 'functionality' | 'performance' | 'authentication' | 'data' | 'content' | 'other';
      productArea?: string;
      severity?: 'critical' | 'high' | 'medium' | 'low';
    };

export async function submitFeedback(
  payload: SubmitFeedbackPayload,
): Promise<SubmitFeedbackResult> {
  const res = await invoke<unknown>('submit-feedback', payload);
  return res as SubmitFeedbackResult;
}

export async function getPublicProject(slug: string): Promise<PublicProject> {
  const res = await invoke<unknown>('get-public-project', { slug });
  return res as PublicProject;
}

export async function accessTrackingPage(token: string): Promise<TrackingView> {
  const res = await invoke<unknown>('access-tracking-page', { token });
  return res as TrackingView;
}

export async function uploadFeedbackAttachment(payload: UploadFeedbackAttachmentPayload): Promise<{ attachmentId: string; duplicate: boolean }> {
  const { file, ...metadata } = payload;
  const form = new FormData();
  form.append('file', file);
  form.append('metadata', JSON.stringify({ ...metadata, purpose: 'initial_report' }));
  const res = await invoke<unknown>('upload-feedback-attachment', form);
  return res as { attachmentId: string; duplicate: boolean };
}

export async function uploadFollowUpAttachment(payload: UploadFollowUpAttachmentPayload): Promise<{ attachmentId: string; duplicate: boolean }> {
  const { file, ...metadata } = payload;
  const form = new FormData();
  form.append('file', file);
  form.append('metadata', JSON.stringify({ ...metadata, purpose: 'reporter_follow_up' }));
  const res = await invoke<unknown>('upload-feedback-attachment', form);
  return res as { attachmentId: string; duplicate: boolean };
}

export async function addReporterFollowUp(input: { token: string; idempotencyKey: string; body: string; resolvedFollowUpType?: 'general' | 'not_fixed'; attachmentIds?: string[] }): Promise<TrackingView> {
  const res = await invoke<unknown>('add-reporter-follow-up', input);
  return (res as { tracking: TrackingView }).tracking;
}

export async function confirmResolution(input: { token: string; idempotencyKey: string; choice: 'fixed' | 'not_fixed'; explanation?: string }): Promise<TrackingView> {
  const res = await invoke<unknown>('confirm-resolution', input);
  return (res as { tracking: TrackingView }).tracking;
}

export async function disableReporterEmailConsent(token: string): Promise<TrackingView> {
  const res = await invoke<unknown>('disable-reporter-email-consent', { token });
  return (res as { tracking: TrackingView }).tracking;
}

export async function getReporterAttachmentAccess(token: string, attachmentKey: string): Promise<AttachmentAccess> {
  const res = await invoke<unknown>('get-reporter-attachment-access', { token, attachmentKey });
  return res as AttachmentAccess;
}

export async function processFeedback(submissionId: string, retry = false): Promise<void> {
  await invoke<unknown>('process-feedback', { submissionId, retry });
}

export interface FreeMaintenanceResult {
  success: boolean;
  status: 'ran' | 'already_running' | 'recently_run' | 'unauthorized' | 'no_project';
  processed: number;
  sent: number;
  failed: number;
  skipped: number;
  deadLettered: number;
  reconciled: number;
  digestsQueued: number;
  digestsSkippedEmpty: number;
  digestsDuplicate: number;
  projectsChecked: number;
  orphanAttachments: number;
  lastAttemptAt?: string | null;
  lastSuccessAt?: string | null;
  leaseExpiresAt?: string | null;
  emailDeliveryDisabled: boolean;
}

export async function runFreeMaintenance(input: { projectId?: string; bypassThrottle?: boolean } = {}): Promise<FreeMaintenanceResult> {
  const res = await invoke<unknown>('run-free-maintenance', input);
  return res as FreeMaintenanceResult;
}

// ---- Authenticated owner: backend function ----

export interface UpdateIssueStatusInput {
  issueId: string;
  status: IssueStatus;
  publicMessage?: string;
  internalNote?: string;
  reason?: string;
  directResolutionOverrideReason?: string;
  duplicateOfIssueId?: string;
  assigneeId?: string;
}

export async function updateIssueStatus(input: UpdateIssueStatusInput): Promise<WorkflowIssue> {
  const res = await invoke<{ issue: Row }>('update-issue-status', input);
  return fromRow<WorkflowIssue>(res.issue);
}

export async function reviewGrouping(action: GroupingAction): Promise<void> {
  await invoke<unknown>('review-grouping', action);
}

export async function getAttachmentAccess(attachmentId: string): Promise<AttachmentAccess> {
  const res = await invoke<unknown>('get-attachment-access', { attachmentId });
  return res as AttachmentAccess;
}

// ---- Authenticated owner: direct entity access (RLS-scoped to the owner) ----

export interface CreateProjectInput {
  name: string;
  slug: string;
  productUrl?: string;
  description?: string;
}

export async function createProject(input: CreateProjectInput): Promise<Project> {
  // owner_id defaults to auth.uid(); RLS rejects any other owner.
  const row = check(await supabase.from('projects').insert({
    name: input.name,
    slug: input.slug,
    product_url: input.productUrl ?? null,
    description: input.description ?? null,
  }).select().single());
  return fromRow<Project>(row);
}

export interface UpdateProjectSettingsInput {
  name: string;
  productUrl?: string;
  description?: string;
  feedbackTypesEnabled: FeedbackType[];
  allowAnonymous: boolean;
  collectReporterEmail: boolean;
  reporterClarificationsEnabled?: boolean;
}

export interface UpdateNotificationSettingsInput {
  notificationDeliveryEnabled: boolean;
  criticalAlertsEnabled: boolean;
  ownerReplyAlertsEnabled: boolean;
  reporterStatusEmailsEnabled: boolean;
  dailyDigestEnabled: boolean;
  dailyDigestIncludeEmpty: boolean;
  digestTimezone: string;
  digestHourLocal: number;
  weeklyReportEnabled?: boolean;
}

export async function updateProjectSettings(
  projectId: string,
  input: UpdateProjectSettingsInput,
): Promise<Project> {
  const row = check(await supabase.from('projects').update({
    name: input.name,
    product_url: input.productUrl ?? null,
    description: input.description ?? null,
    feedback_types_enabled: input.feedbackTypesEnabled,
    allow_anonymous: input.allowAnonymous,
    collect_reporter_email: input.collectReporterEmail,
    reporter_clarifications_enabled: input.reporterClarificationsEnabled,
  }).eq('id', projectId).select().single());
  return fromRow<Project>(row);
}

export interface DeleteProjectResult {
  success: boolean;
  projectId: string;
  projectName: string;
  removedRecords: number;
}

export async function deleteProject(
  projectId: string,
  confirmationName: string,
): Promise<DeleteProjectResult> {
  const res = await invoke<unknown>('delete-project', { projectId, confirmationName });
  return res as DeleteProjectResult;
}

export async function updateNotificationSettings(
  projectId: string,
  input: UpdateNotificationSettingsInput,
): Promise<void> {
  await invoke<unknown>('update-notification-settings', {
    projectId,
    notificationDeliveryEnabled: input.notificationDeliveryEnabled,
    criticalAlertsEnabled: input.criticalAlertsEnabled,
    ownerReplyAlertsEnabled: input.ownerReplyAlertsEnabled,
    reporterStatusEmailsEnabled: input.reporterStatusEmailsEnabled,
    dailyDigestEnabled: input.dailyDigestEnabled,
    dailyDigestIncludeEmpty: input.dailyDigestIncludeEmpty,
    digestTimezone: input.digestTimezone,
    digestHourLocal: input.digestHourLocal,
    weeklyReportEnabled: input.weeklyReportEnabled,
  });
}

export async function listMyProjects(): Promise<Project[]> {
  return fromRows<Project>(check(await supabase.from('projects').select('*').order('created_at', { ascending: false })));
}

export async function listMyNotificationDeliveries(): Promise<NotificationDelivery[]> {
  return fromRows<NotificationDelivery>(check(await supabase.from('notification_deliveries').select('*').order('created_at', { ascending: false }).limit(200)));
}

export async function retryNotification(deliveryId: string): Promise<NotificationDelivery> {
  const res = await invoke<{ delivery: Row }>('retry-notification', { deliveryId });
  return fromRow<NotificationDelivery>(res.delivery);
}

export async function listMyIssues(): Promise<Issue[]> {
  return fromRows<Issue>(check(await supabase.from('issues').select('*').order('created_at', { ascending: false }).limit(200)));
}

export async function listMyReporterMessages(): Promise<ReporterMessage[]> {
  return fromRows<ReporterMessage>(check(await supabase.from('reporter_messages').select('*').order('created_at', { ascending: false }).limit(500)));
}

export async function getReporterMessagesForIssue(issueId: string): Promise<ReporterMessage[]> {
  return fromRows<ReporterMessage>(check(await supabase.from('reporter_messages').select('*').eq('issue_id', issueId).order('created_at')));
}

export async function markOwnerMessagesRead(projectId: string, messageIds: string[]): Promise<void> {
  await invoke<unknown>('mark-owner-messages-read', { projectId, messageIds });
}

export async function listMySubmissions(): Promise<IntelligenceSubmission[]> {
  return fromRows<IntelligenceSubmission>(check(await supabase.from('feedback_submissions').select('*').order('created_at', { ascending: false }).limit(200)));
}

export async function listMyIssueReports(): Promise<IntelligenceIssueReport[]> {
  return fromRows<IntelligenceIssueReport>(check(await supabase.from('issue_reports').select('*').order('created_at', { ascending: false }).limit(500)));
}

export async function listMyDuplicateSuggestions(): Promise<DuplicateSuggestion[]> {
  return fromRows<DuplicateSuggestion>(check(await supabase.from('duplicate_suggestions').select('*').order('created_at', { ascending: false }).limit(200)));
}

export async function listMyAttachments(): Promise<FeedbackAttachment[]> {
  return fromRows<FeedbackAttachment>(check(await supabase.from('feedback_attachments').select(ATTACHMENT_COLUMNS).order('created_at', { ascending: false }).limit(500)) as unknown as Row[]);
}

export async function getAttachmentsForSubmission(submissionId: string): Promise<FeedbackAttachment[]> {
  return fromRows<FeedbackAttachment>(check(await supabase.from('feedback_attachments').select(ATTACHMENT_COLUMNS).eq('submission_id', submissionId).order('created_at')) as unknown as Row[]);
}

export async function getIssue(id: string): Promise<Issue> {
  return fromRow<Issue>(check(await supabase.from('issues').select('*').eq('id', id).single()));
}

export async function getReportsForIssue(issueId: string): Promise<IntelligenceIssueReport[]> {
  return fromRows<IntelligenceIssueReport>(check(await supabase.from('issue_reports').select('*').eq('issue_id', issueId)));
}

export async function getSubmission(id: string): Promise<FeedbackSubmission> {
  return fromRow<FeedbackSubmission>(check(await supabase.from('feedback_submissions').select('*').eq('id', id).single()));
}

export async function getActivityForIssue(issueId: string): Promise<ActivityEvent[]> {
  return fromRows<ActivityEvent>(check(await supabase.from('activity_events').select('*').eq('issue_id', issueId).order('created_at')));
}

// ---- Engineering briefs, GitHub and API keys (VensaOS 2.0) ----

export interface ApiKeySummary {
  id: string;
  name: string;
  key_prefix: string;
  created_at: string;
  last_used_at?: string;
  revoked_at?: string;
}

export interface GithubIntegration {
  repository: string;
  repositoryUrl?: string;
}

export async function generateEngineeringBrief(issueId: string): Promise<{ brief: string; mode: 'ai' | 'template' }> {
  return invoke<{ brief: string; mode: 'ai' | 'template' }>('generate-engineering-brief', { issueId });
}

export async function createGithubIssue(issueId: string): Promise<{ url: string; number: number; idempotent: boolean }> {
  return invoke<{ url: string; number: number; idempotent: boolean }>('create-github-issue', { issueId });
}

export async function listApiKeys(projectId: string): Promise<ApiKeySummary[]> {
  return fromRows<ApiKeySummary>(check(await supabase.from('project_api_keys')
    .select('id, name, key_prefix, created_at, last_used_at, revoked_at')
    .eq('project_id', projectId).order('created_at', { ascending: false })));
}

export async function createApiKey(projectId: string, name: string): Promise<{ key: string; keyId: string; prefix: string }> {
  return invoke<{ key: string; keyId: string; prefix: string }>('manage-api-keys', { action: 'create', projectId, name });
}

export async function revokeApiKey(keyId: string): Promise<void> {
  await invoke('manage-api-keys', { action: 'revoke', keyId });
}

export async function getGithubIntegration(projectId: string): Promise<GithubIntegration | null> {
  const { data, error } = await supabase.from('project_integrations')
    .select('config').eq('project_id', projectId).eq('provider', 'github').maybeSingle();
  if (error) throw new ApiError(error.message, 500);
  const config = data?.config as { repository?: string; repositoryUrl?: string } | undefined;
  return config?.repository ? { repository: config.repository, repositoryUrl: config.repositoryUrl } : null;
}

export async function connectGithub(projectId: string, repository: string, token: string): Promise<GithubIntegration> {
  const res = await invoke<{ config: GithubIntegration }>('manage-integration', { action: 'connect', projectId, provider: 'github', repository, token });
  return res.config;
}

export async function disconnectGithub(projectId: string): Promise<void> {
  await invoke('manage-integration', { action: 'disconnect', projectId, provider: 'github' });
}

export type InsightKind = 'regression' | 'spike' | 'stale_high_priority' | 'waiting_reporters' | 'pending_reviews';

export interface Insight {
  kind: InsightKind;
  title: string;
  detail: string;
  issueId?: string;
  publicCode?: string;
}

export async function getInsights(projectId: string): Promise<Insight[]> {
  const res = await invoke<{ insights: Insight[] }>('get-insights', { projectId });
  return res.insights;
}

export interface AskIssue {
  id: string;
  publicCode: string;
  title: string;
  status: string;
  severity: string | null;
  priorityScore: number;
  reportCount: number;
}

export interface AskResult {
  answer: string;
  mode: 'ai' | 'search';
  issues: AskIssue[];
}

export async function askVensa(projectId: string, question: string): Promise<AskResult> {
  return invoke<AskResult>('ask-vensa', { projectId, question });
}

export interface TeamMember {
  userId: string;
  email: string | null;
  joinedAt: string;
}

export interface TeamInvitation {
  id: string;
  createdAt: string;
  expiresAt: string;
}

export interface Team {
  isOwner: boolean;
  ownerEmail: string | null;
  members: TeamMember[];
  invitations: TeamInvitation[];
}

export async function getTeam(projectId: string): Promise<Team> {
  return invoke<Team>('manage-team', { action: 'list', projectId });
}

export async function createTeamInvite(projectId: string): Promise<{ url: string; expiresAt: string }> {
  return invoke<{ url: string; expiresAt: string }>('manage-team', { action: 'invite', projectId });
}

export async function revokeTeamInvite(invitationId: string): Promise<void> {
  await invoke<unknown>('manage-team', { action: 'revoke_invite', invitationId });
}

export async function removeTeamMember(projectId: string, userId: string): Promise<void> {
  await invoke<unknown>('manage-team', { action: 'remove_member', projectId, userId });
}

export async function leaveProject(projectId: string): Promise<void> {
  await invoke<unknown>('manage-team', { action: 'leave', projectId });
}

export async function acceptTeamInvite(token: string): Promise<{ projectId: string; projectName: string }> {
  return invoke<{ projectId: string; projectName: string }>('manage-team', { action: 'accept', token });
}
