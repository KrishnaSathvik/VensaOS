import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Lightbulb, Search } from 'lucide-react';
import { apiErrorMessage, askVensa, getInsights, type AskResult } from '@/lib/api';
import { Button, InlineError, Input, Skeleton } from '@/components/ui';

/** Proactive insights and Ask Vensa, shown on the owner overview. */
export function VensaIntelligence({ projectId }: { projectId: string }) {
  return (
    <section className="border-b border-line py-10">
      <h2 className="fi-display text-xl font-medium sm:text-2xl">Intelligence</h2>
      <div className="mt-6 grid gap-8 lg:grid-cols-2">
        <AskVensa projectId={projectId} />
        <Insights projectId={projectId} />
      </div>
    </section>
  );
}

function AskVensa({ projectId }: { projectId: string }) {
  const [question, setQuestion] = useState('');
  const [result, setResult] = useState<AskResult | null>(null);
  const mutation = useMutation({
    mutationFn: () => askVensa(projectId, question.trim()),
    onSuccess: setResult,
  });

  return (
    <div>
      <p className="fi-eyebrow">Ask Vensa</p>
      <form
        className="mt-3 flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (question.trim().length >= 3) mutation.mutate();
        }}
      >
        <label htmlFor="ask-vensa" className="sr-only">Ask about your feedback</label>
        <Input
          id="ask-vensa"
          value={question}
          maxLength={500}
          placeholder="What are people saying about checkout?"
          onChange={(event) => setQuestion(event.target.value)}
        />
        <Button type="submit" variant="secondary" disabled={mutation.isPending || question.trim().length < 3}>
          <Search className="h-4 w-4" />
          {mutation.isPending ? 'Asking…' : 'Ask'}
        </Button>
      </form>
      {mutation.isError && (
        <div className="mt-3">
          <InlineError>{apiErrorMessage(mutation.error)}</InlineError>
        </div>
      )}
      {result && (
        <div className="mt-4" aria-live="polite">
          <p className="text-sm leading-6">{result.answer}</p>
          {result.mode === 'search' && (
            <p className="mt-1 text-xs text-ink-faint">Answered from search results.</p>
          )}
          {result.issues.length > 0 && (
            <ul className="mt-3 border-t border-line">
              {result.issues.map((issue) => (
                <li key={issue.id}>
                  <Link
                    to={`/app/issues/${issue.id}`}
                    className="flex items-center justify-between gap-3 border-b border-line py-3 text-sm transition hover:bg-surface/60 sm:px-2"
                  >
                    <span className="min-w-0 truncate">
                      <span className="fi-mono mr-2 text-[10px] text-ink-faint">{issue.publicCode}</span>
                      {issue.title}
                    </span>
                    <span className="fi-mono shrink-0 text-[9px] uppercase text-ink-faint">
                      {issue.reportCount} reports
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function Insights({ projectId }: { projectId: string }) {
  const insights = useQuery({ queryKey: ['insights', projectId], queryFn: () => getInsights(projectId) });

  return (
    <div>
      <p className="fi-eyebrow">This week</p>
      {insights.isLoading && <Skeleton className="mt-3 h-24" />}
      {insights.isError && (
        <div className="mt-3">
          <InlineError>Insights could not be loaded.</InlineError>
        </div>
      )}
      {insights.data && insights.data.length === 0 && (
        <p className="mt-3 text-sm leading-6 text-ink-muted">Nothing unusual this week.</p>
      )}
      {insights.data && insights.data.length > 0 && (
        <ul className="mt-3 border-t border-line">
          {insights.data.map((insight, index) => {
            const body = (
              <>
                <span className="flex items-center gap-2 text-sm font-medium">
                  <Lightbulb className="h-4 w-4 shrink-0 text-ink-muted" />
                  {insight.title}
                </span>
                <span className="mt-1 block text-xs leading-5 text-ink-muted">{insight.detail}</span>
              </>
            );
            return (
              <li key={`${insight.kind}-${insight.issueId ?? index}`} className="border-b border-line">
                {insight.issueId ? (
                  <Link to={`/app/issues/${insight.issueId}`} className="block py-3 transition hover:bg-surface/60 sm:px-2">{body}</Link>
                ) : (
                  <div className="py-3 sm:px-2">{body}</div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
