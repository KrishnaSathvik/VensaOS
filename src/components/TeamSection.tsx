import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, UserPlus } from 'lucide-react';
import {
  apiErrorMessage, createTeamInvite, getTeam, leaveProject, removeTeamMember, revokeTeamInvite,
} from '@/lib/api';
import { clearStoredActiveProjectId } from '@/lib/activeProject';
import { Button, InlineError, Skeleton } from '@/components/ui';

/** Team members for a project. Owners invite and remove; members can leave. */
export function TeamSection({ projectId, projectName }: { projectId: string; projectName: string }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [inviteUrl, setInviteUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const team = useQuery({ queryKey: ['team', projectId], queryFn: () => getTeam(projectId) });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['team', projectId] });
  const onError = (err: unknown) => setError(apiErrorMessage(err));

  const invite = useMutation({
    mutationFn: () => createTeamInvite(projectId),
    onSuccess: async (result) => { setInviteUrl(result.url); setCopied(false); setError(null); await refresh(); },
    onError,
  });
  const revoke = useMutation({ mutationFn: revokeTeamInvite, onSuccess: refresh, onError });
  const remove = useMutation({ mutationFn: (userId: string) => removeTeamMember(projectId, userId), onSuccess: refresh, onError });
  const leave = useMutation({
    mutationFn: () => leaveProject(projectId),
    onSuccess: async () => {
      clearStoredActiveProjectId();
      await queryClient.invalidateQueries({ queryKey: ['projects'] });
      await queryClient.invalidateQueries({ queryKey: ['issues'] });
      navigate('/app');
    },
    onError,
  });

  return (
    <section className="max-w-3xl border-t border-line py-8" aria-labelledby="team-heading">
      <p className="fi-eyebrow">Team</p>
      <h2 id="team-heading" className="fi-display mt-2 text-2xl font-medium">People on {projectName}</h2>
      {team.isLoading && <Skeleton className="mt-5 h-24" />}
      {team.isError && <div className="mt-5"><InlineError>The team could not be loaded.</InlineError></div>}
      {team.data && (
        <>
          <p className="mt-3 max-w-xl text-sm leading-6 text-ink-muted">
            {team.data.isOwner
              ? 'Members can triage, update and resolve issues and reply to reporters. Settings, integrations, API keys and the team stay with you.'
              : 'You can triage, update and resolve issues. The owner manages settings, integrations and the team.'}
          </p>
          <ul className="mt-5 divide-y divide-line rounded-lg border border-line">
            <li className="flex items-center justify-between gap-3 p-4 text-sm">
              <span className="min-w-0 truncate">{team.data.ownerEmail ?? 'Owner'}</span>
              <span className="fi-mono shrink-0 text-[10px] uppercase text-ink-faint">Owner</span>
            </li>
            {team.data.members.map((member) => (
              <li key={member.userId} className="flex items-center justify-between gap-3 p-4 text-sm">
                <span className="min-w-0 truncate">{member.email ?? 'Member'}</span>
                {team.data.isOwner ? (
                  <Button type="button" variant="secondary" disabled={remove.isPending} onClick={() => remove.mutate(member.userId)}>
                    Remove
                  </Button>
                ) : (
                  <span className="fi-mono shrink-0 text-[10px] uppercase text-ink-faint">Member</span>
                )}
              </li>
            ))}
          </ul>

          {team.data.isOwner ? (
            <div className="mt-6">
              <Button type="button" variant="secondary" disabled={invite.isPending} onClick={() => invite.mutate()}>
                <UserPlus className="h-4 w-4" />
                {invite.isPending ? 'Creating link…' : 'Create invitation link'}
              </Button>
              {inviteUrl && (
                <div className="mt-4 rounded-lg border border-line bg-surface p-4">
                  <p className="text-sm">Send this single-use link to one person. It expires in 7 days and is shown only once.</p>
                  <div className="mt-3 flex items-start gap-2">
                    <pre className="fi-mono min-w-0 flex-1 overflow-x-auto whitespace-pre-wrap break-all text-xs">{inviteUrl}</pre>
                    <Button
                      type="button"
                      variant="secondary"
                      aria-label="Copy invitation link"
                      onClick={() => { void navigator.clipboard.writeText(inviteUrl); setCopied(true); }}
                    >
                      <Copy className="h-4 w-4" />{copied ? 'Copied' : 'Copy'}
                    </Button>
                  </div>
                </div>
              )}
              {team.data.invitations.length > 0 && (
                <ul className="mt-4 space-y-2">
                  {team.data.invitations.map((invitation) => (
                    <li key={invitation.id} className="flex items-center justify-between gap-3 text-sm text-ink-muted">
                      <span>Unused link · expires {new Date(invitation.expiresAt).toLocaleDateString()}</span>
                      <Button type="button" variant="secondary" disabled={revoke.isPending} onClick={() => revoke.mutate(invitation.id)}>
                        Revoke
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : (
            <div className="mt-6">
              <Button type="button" variant="secondary" disabled={leave.isPending} onClick={() => leave.mutate()}>
                Leave project
              </Button>
            </div>
          )}
        </>
      )}
      {error && <div className="mt-4"><InlineError>{error}</InlineError></div>}
    </section>
  );
}
