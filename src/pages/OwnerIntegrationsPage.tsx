import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot, Copy, Github, KeyRound, Plug } from 'lucide-react';
import { Button, Field, InlineError, Input, Skeleton, Toast } from '@/components/ui';
import { NoProjectOnboarding } from '@/components/NoProjectOnboarding';
import {
  apiErrorMessage, connectGithub, createApiKey, disconnectGithub, getGithubIntegration, listApiKeys, revokeApiKey,
} from '@/lib/api';
import { useActiveProject } from '@/lib/useActiveProject';
import { useCurrentUser } from '@/lib/useCurrentUser';
import { frontendRuntimeConfig } from '@/lib/config';

function CopyBlock({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mt-3 flex flex-col gap-3 rounded-lg border border-line bg-surface p-4 sm:flex-row sm:items-start">
      <pre className="fi-mono min-w-0 flex-1 overflow-x-auto whitespace-pre-wrap break-all text-xs">{value}</pre>
      <Button
        type="button"
        variant="secondary"
        aria-label={`Copy ${label}`}
        onClick={async () => {
          await navigator.clipboard.writeText(value);
          setCopied(true);
        }}
      >
        <Copy className="h-4 w-4" />
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </div>
  );
}

export function OwnerIntegrationsPage() {
  const { project, projectsQuery } = useActiveProject();
  const { user } = useCurrentUser();
  const queryClient = useQueryClient();
  const isMember = !!user && !!project && project.owner_id !== user.id;
  const projectId = isMember ? undefined : project?.id;
  const [repository, setRepository] = useState('');
  const [token, setToken] = useState('');
  const [keyName, setKeyName] = useState('');
  const [newKey, setNewKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const github = useQuery({
    queryKey: ['integration', 'github', projectId],
    queryFn: () => getGithubIntegration(projectId!),
    enabled: !!projectId,
  });
  const keys = useQuery({
    queryKey: ['api-keys', projectId],
    queryFn: () => listApiKeys(projectId!),
    enabled: !!projectId,
  });

  const connect = useMutation({
    mutationFn: () => connectGithub(projectId!, repository.trim(), token.trim()),
    onSuccess: async () => {
      setToken('');
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ['integration', 'github', projectId] });
    },
    onError: (err) => setError(apiErrorMessage(err)),
  });
  const disconnect = useMutation({
    mutationFn: () => disconnectGithub(projectId!),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['integration', 'github', projectId] }),
    onError: (err) => setError(apiErrorMessage(err)),
  });
  const createKey = useMutation({
    mutationFn: () => createApiKey(projectId!, keyName.trim()),
    onSuccess: async (result) => {
      setNewKey(result.key);
      setKeyName('');
      setError(null);
      await queryClient.invalidateQueries({ queryKey: ['api-keys', projectId] });
    },
    onError: (err) => setError(apiErrorMessage(err)),
  });
  const revokeKey = useMutation({
    mutationFn: (keyId: string) => revokeApiKey(keyId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['api-keys', projectId] }),
    onError: (err) => setError(apiErrorMessage(err)),
  });

  if (projectsQuery.isLoading) {
    return <div className="mx-auto max-w-3xl px-4 py-10"><Skeleton className="h-80 w-full" /></div>;
  }
  if (!project) {
    return (
      <NoProjectOnboarding
        eyebrow="VensaOS workspace"
        title="Create your first feedback board"
        description="Integrations become available after your first feedback board is created."
      />
    );
  }
  if (isMember) {
    return (
      <div className="mx-auto max-w-3xl px-4 py-8 md:py-10">
        <p className="fi-eyebrow">Workspace</p>
        <h1 className="fi-display mt-2 text-3xl font-medium">Integrations</h1>
        <p className="mt-3 text-sm text-ink-muted">
          The owner of <span className="font-medium text-ink">{project.name}</span> manages the widget, GitHub, API keys and the MCP server.
        </p>
      </div>
    );
  }

  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://vensaos.com';
  const widgetSnippet = `<script src="${origin}/widget.js" data-project="${project.slug}" async></script>`;
  const ingestUrl = `${frontendRuntimeConfig.supabaseUrl}/functions/v1/ingest-feedback`;
  const curlExample = [
    `curl -X POST ${ingestUrl} \\`,
    `  -H "content-type: application/json" \\`,
    `  -H "x-vensa-key: $VENSA_KEY" \\`,
    `  -d '{"submissionKey":"<uuid>","type":"bug","description":"What went wrong"}'`,
  ].join('\n');
  const mcpUrl = `${frontendRuntimeConfig.supabaseUrl}/functions/v1/mcp`;
  const mcpConfig = JSON.stringify({
    mcpServers: { vensaos: { type: 'http', url: mcpUrl, headers: { Authorization: 'Bearer ${VENSA_KEY}' } } },
  }, null, 2);
  const activeKeys = (keys.data ?? []).filter((key) => !key.revoked_at);

  return (
    <div className="mx-auto max-w-3xl px-4 py-8 md:py-10">
      <p className="fi-eyebrow">Workspace</p>
      <h1 className="fi-display mt-2 text-3xl font-medium">Integrations</h1>
      <p className="mt-3 text-sm text-ink-muted">
        Collect feedback from more places and send issues to where your team works. Settings apply to{' '}
        <span className="font-medium text-ink">{project.name}</span>.
      </p>

      {error && <div className="mt-6"><InlineError>{error}</InlineError></div>}

      <section className="mt-8 border-t border-line py-8" aria-labelledby="widget-heading">
        <div className="flex items-center gap-2"><Plug className="h-4 w-4" /><h2 id="widget-heading" className="text-lg font-medium">Feedback widget</h2></div>
        <p className="mt-2 text-sm text-ink-muted">
          Add a Feedback button to your product. It opens your board in a small window and records which page it came from.
        </p>
        <CopyBlock value={widgetSnippet} label="widget snippet" />
      </section>

      <section className="border-t border-line py-8" aria-labelledby="github-heading">
        <div className="flex items-center gap-2"><Github className="h-4 w-4" /><h2 id="github-heading" className="text-lg font-medium">GitHub</h2></div>
        <p className="mt-2 text-sm text-ink-muted">
          Create GitHub issues from engineering briefs. Use a fine-grained personal access token with Issues read and write access to one repository.
          The token is encrypted and never shown again.
        </p>
        {github.isLoading ? (
          <Skeleton className="mt-4 h-16 w-full" />
        ) : github.data ? (
          <div className="mt-4 flex flex-col gap-3 rounded-lg border border-line bg-surface p-4 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-sm">Connected to <span className="fi-mono font-medium">{github.data.repository}</span></p>
            <Button type="button" variant="secondary" disabled={disconnect.isPending} onClick={() => disconnect.mutate()}>
              Disconnect
            </Button>
          </div>
        ) : (
          <form
            className="mt-4 grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              connect.mutate();
            }}
          >
            <Field label="Repository" htmlFor="github-repo" hint="owner/name">
              <Input id="github-repo" value={repository} onChange={(event) => setRepository(event.target.value)} placeholder="acme/web-app" required />
            </Field>
            <Field label="Access token" htmlFor="github-token">
              <Input id="github-token" type="password" autoComplete="off" value={token} onChange={(event) => setToken(event.target.value)} required />
            </Field>
            <div>
              <Button type="submit" disabled={connect.isPending || !repository.trim() || !token.trim()}>
                {connect.isPending ? 'Checking…' : 'Connect repository'}
              </Button>
            </div>
          </form>
        )}
      </section>

      <section className="border-t border-line py-8" aria-labelledby="api-heading">
        <div className="flex items-center gap-2"><KeyRound className="h-4 w-4" /><h2 id="api-heading" className="text-lg font-medium">Ingestion API</h2></div>
        <p className="mt-2 text-sm text-ink-muted">
          Send reports from your own backend, support tool or app. Reports are grouped and prioritised like any other.
          Reuse the same submissionKey when retrying so a report is never counted twice.
        </p>
        <CopyBlock value={curlExample} label="API example" />
        {newKey && (
          <div className="mt-4">
            <Toast>Copy this key now. It will not be shown again.</Toast>
            <CopyBlock value={newKey} label="new API key" />
          </div>
        )}
        <form
          className="mt-6 flex flex-col gap-3 sm:flex-row sm:items-end"
          onSubmit={(event) => {
            event.preventDefault();
            createKey.mutate();
          }}
        >
          <div className="flex-1">
            <Field label="Key name" htmlFor="api-key-name">
              <Input id="api-key-name" value={keyName} maxLength={80} onChange={(event) => setKeyName(event.target.value)} placeholder="Support backend" />
            </Field>
          </div>
          <Button type="submit" disabled={createKey.isPending || !keyName.trim()}>Create key</Button>
        </form>
        <ul className="mt-6 divide-y divide-line rounded-lg border border-line">
          {activeKeys.length === 0 && <li className="p-4 text-sm text-ink-muted">No active keys.</li>}
          {activeKeys.map((key) => (
            <li key={key.id} className="flex flex-col gap-2 p-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <p className="text-sm font-medium">{key.name}</p>
                <p className="fi-mono text-xs text-ink-muted">
                  {key.key_prefix}… · {key.last_used_at ? `last used ${new Date(key.last_used_at).toLocaleDateString()}` : 'never used'}
                </p>
              </div>
              <Button type="button" variant="secondary" disabled={revokeKey.isPending} onClick={() => revokeKey.mutate(key.id)}>
                Revoke
              </Button>
            </li>
          ))}
        </ul>
      </section>

      <section className="border-t border-line py-8" aria-labelledby="mcp-heading">
        <div className="flex items-center gap-2"><Bot className="h-4 w-4" /><h2 id="mcp-heading" className="text-lg font-medium">MCP server</h2></div>
        <p className="mt-2 text-sm text-ink-muted">
          Let coding agents and AI assistants read this project&apos;s issues, engineering briefs and weekly insights.
          Access is read-only and uses an API key from above.
        </p>
        <CopyBlock value={mcpConfig} label="MCP configuration" />
      </section>
    </div>
  );
}
