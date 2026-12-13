import { createPrivateKey, sign, type KeyObject } from "node:crypto";

export interface GitHubDeps {
  apiUrl: string;
  appId: string;
  // The App's private key, PEM. GitHub issues PKCS#1, which WebCrypto cannot
  // import.
  key: string;
  now: () => Date;
}

// What one installation token may do, such as issues write.
export type Permissions = Record<string, "read" | "write">;

export interface GitHubApp {
  // One call on a repository, owner/name, with path below /repos/<repo>.
  call: (repo: string, permissions: Permissions, method: string, path: string, body?: unknown) => Promise<Response>;
}

const TIMEOUT_MS = 20_000;
// A token is replaced this long before GitHub says it expires.
const TOKEN_MARGIN_MS = 5 * 60_000;

// Talks to GitHub as the App. Each installation token is scoped down to the
// one repository and the permissions its call names, whatever else the App
// holds.
export function githubApp(d: GitHubDeps): GitHubApp {
  const key: KeyObject = createPrivateKey(d.key);
  // Keyed by owner/name.
  const installations = new Map<string, number>();
  // Keyed by owner/name and the permissions.
  const tokens = new Map<string, { value: string; expiresAt: number }>();

  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  // GitHub allows at most 10 minutes, and backdating covers clock drift.
  const jwt = () => {
    const iat = Math.floor(d.now().getTime() / 1000) - 60;
    const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iat, exp: iat + 540, iss: d.appId })}`;
    return `${unsigned}.${sign("sha256", Buffer.from(unsigned), key).toString("base64url")}`;
  };

  const request = (method: string, path: string, auth: string, body?: unknown) =>
    fetch(`${d.apiUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${auth}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "ops-agent",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

  // A failure here is the App's configuration or an outage, retried either way.
  const appCall = async (method: string, path: string, body?: unknown) => {
    const res = await request(method, path, jwt(), body);
    if (!res.ok) throw new Error(`GitHub ${method} ${path} answered ${res.status}: ${(await res.text()).slice(0, 500)}`);
    return res.json();
  };

  const installationToken = async (repo: string, permissions: Permissions, cacheKey: string) => {
    const cached = tokens.get(cacheKey);
    if (cached && cached.expiresAt - TOKEN_MARGIN_MS > d.now().getTime()) return cached.value;
    let installation = installations.get(repo);
    if (installation === undefined) {
      installation = ((await appCall("GET", `/repos/${repo}/installation`)) as { id: number }).id;
      installations.set(repo, installation);
    }
    const t = (await appCall("POST", `/app/installations/${installation}/access_tokens`, {
      repositories: [repo.split("/")[1]!],
      permissions,
    })) as { token: string; expires_at: string };
    tokens.set(cacheKey, { value: t.token, expiresAt: Date.parse(t.expires_at) });
    return t.token;
  };

  return {
    call: async (repo, permissions, method, path, body) => {
      const cacheKey = `${repo} ${JSON.stringify(permissions)}`;
      const res = await request(method, `/repos/${repo}${path}`, await installationToken(repo, permissions, cacheKey), body);
      if (res.status === 401) tokens.delete(cacheKey);
      return res;
    },
  };
}
