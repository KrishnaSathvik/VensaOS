import { useEffect, useRef, useState } from 'react';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { acceptTeamInvite, apiErrorMessage } from '@/lib/api';
import { writeStoredActiveProjectId } from '@/lib/activeProject';
import { clearPendingInvite, readPendingInvite, storePendingInvite } from '@/lib/pendingInvite';
import { InlineError, Spinner } from '@/components/ui';

/** Public `/join#token`: keeps the token out of server logs, stores it, then continues to sign-in. */
export function JoinInvitationRedirect() {
  const token = typeof window !== 'undefined' ? window.location.hash.slice(1) : '';
  if (!storePendingInvite(token)) {
    return (
      <main className="mx-auto max-w-md px-4 py-16">
        <h1 className="fi-display text-2xl font-medium">This invitation link is incomplete</h1>
        <p className="mt-3 text-sm text-ink-muted">Ask the project owner to send the full link again.</p>
      </main>
    );
  }
  return <Navigate to="/app/join" replace />;
}

/** `/app/join`: runs after sign-in and accepts the stored invitation. */
export function AcceptInvitationPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const token = readPendingInvite();
    if (!token) {
      setError('There is no invitation to accept. Open the invitation link again.');
      return;
    }
    acceptTeamInvite(token)
      .then(async (result) => {
        clearPendingInvite();
        writeStoredActiveProjectId(result.projectId);
        await queryClient.invalidateQueries({ queryKey: ['projects'] });
        navigate('/app/overview', { replace: true });
      })
      .catch((err: unknown) => {
        clearPendingInvite();
        setError(apiErrorMessage(err));
      });
  }, [navigate, queryClient]);

  return (
    <div className="mx-auto max-w-md px-4 py-16">
      {error ? (
        <>
          <h1 className="fi-display text-2xl font-medium">Could not join this project</h1>
          <div className="mt-4"><InlineError>{error}</InlineError></div>
          <Link to="/app" className="mt-6 inline-block text-sm font-medium underline underline-offset-2">Go to your workspace</Link>
        </>
      ) : (
        <div className="flex items-center gap-3 text-sm text-ink-muted"><Spinner /> Joining the project…</div>
      )}
    </div>
  );
}
