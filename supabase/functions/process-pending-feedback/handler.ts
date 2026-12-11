import { processFeedbackSubmission, PROCESSING_LEASE_MS } from "../_shared/feedback-processing.ts";
import type { Row } from "../_shared/db.ts";
import { embedSafely } from "../_shared/embeddings.ts";
import { storeIssueEmbedding } from "../_shared/hybrid-retrieval.ts";
import { dispatchGate, json, requireCronSecret, type Handler } from "../_shared/runtime.ts";

/** Reports that inline processing did not finish: never started, failed a few times, or a stale lease. */
export const MAX_AUTOMATIC_ATTEMPTS = 3;
const BATCH_SIZE = 10;
const EMBEDDING_BACKFILL = 20;

export const handler: Handler = async (req, deps) => {
  requireCronSecret(req, deps);
  const staleLease = new Date(Date.now() - PROCESSING_LEASE_MS).toISOString();
  const rows = await deps.store.sql`
    select id, processing_status from public.feedback_submissions
    where (processing_status = 'pending' and created_at < now() - interval '2 minutes')
       or (processing_status = 'failed' and processing_attempts < ${MAX_AUTOMATIC_ATTEMPTS}
           and coalesce(processing_completed_at, updated_at) < now() - interval '5 minutes')
       or (processing_status = 'processing' and processing_started_at < ${staleLease})
    order by created_at
    limit ${BATCH_SIZE}` as Row[];
  const counts = { checked: rows.length, completed: 0, failed: 0 };
  for (const row of rows) {
    const result = await processFeedbackSubmission({
      store: deps.store, submissionId: row.id, llm: deps.llm, embedder: deps.embedder, storage: deps.storage, trustedInline: true,
      retry: row.processing_status !== "pending", dispatchGate: dispatchGate(deps),
    }).catch(() => ({ success: false }));
    if (result.success) counts.completed += 1; else counts.failed += 1;
  }
  // Issues created while embeddings were unavailable, or whose text changed, get one now.
  let embedded = 0;
  if (deps.embedder) {
    const missing = await deps.store.sql`
      select i.id, i.title, i.description from public.issue_search s join public.issues i on i.id = s.issue_id
      where s.embedding is null and i.status <> 'duplicate' order by i.last_seen_at desc nulls last limit ${EMBEDDING_BACKFILL}` as Row[];
    for (const issue of missing) {
      const vector = await embedSafely(deps.embedder, `${issue.title} ${issue.description ?? ""}`);
      if (vector) { await storeIssueEmbedding(deps.store, issue.id, vector, deps.embedder.model); embedded += 1; }
    }
  }
  return json({ success: true, ...counts, embedded });
};
