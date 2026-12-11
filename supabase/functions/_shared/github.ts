// Minimal GitHub REST client for creating issues from engineering briefs. Uses a
// fine-grained personal access token the owner supplies (Issues: read and write on one repo).
// No GitHub App, webhooks or paid service is required.

export const GITHUB_API = "https://api.github.com";
export const REPO_PATTERN = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

function headers(token: string): HeadersInit {
  return {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "vensaos",
    "content-type": "application/json",
  };
}

export class GitHubError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** Confirms the token can see the repository and that issues are enabled. */
export async function verifyRepository(fetcher: FetchLike, token: string, repo: string): Promise<{ fullName: string; htmlUrl: string }> {
  if (!REPO_PATTERN.test(repo)) throw new GitHubError(400, "Repository must look like owner/name");
  const response = await fetcher(`${GITHUB_API}/repos/${repo}`, { headers: headers(token) });
  if (response.status === 401) throw new GitHubError(400, "GitHub rejected the token");
  if (response.status === 404) throw new GitHubError(400, "Repository not found or the token cannot access it");
  if (!response.ok) throw new GitHubError(502, "GitHub is not responding. Try again in a moment.");
  const body = await response.json();
  if (body.has_issues === false) throw new GitHubError(400, "Issues are disabled for this repository");
  return { fullName: body.full_name, htmlUrl: body.html_url };
}

export async function createGitHubIssue(fetcher: FetchLike, token: string, repo: string, issue: { title: string; body: string; labels?: string[] }): Promise<{ number: number; htmlUrl: string }> {
  const response = await fetcher(`${GITHUB_API}/repos/${repo}/issues`, {
    method: "POST", headers: headers(token),
    body: JSON.stringify({ title: issue.title.slice(0, 250), body: issue.body.slice(0, 60000), labels: issue.labels }),
  });
  if (response.status === 401 || response.status === 403) throw new GitHubError(400, "GitHub rejected the token. Reconnect the integration.");
  if (response.status === 404 || response.status === 410) throw new GitHubError(400, "Repository not found or issues are disabled");
  if (response.status === 422) throw new GitHubError(400, "GitHub rejected the issue content");
  if (!response.ok) throw new GitHubError(502, "GitHub is not responding. Try again in a moment.");
  const body = await response.json();
  return { number: body.number, htmlUrl: body.html_url };
}
