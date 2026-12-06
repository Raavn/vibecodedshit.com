import { BRANCH_PREFIX } from './config.js';

const API = 'https://api.github.com';

export interface RepoInfo {
  fullName: string;
  private: boolean;
  defaultBranch: string;
  /** The bot can push branches to the repository itself (a collaborator). */
  canPush: boolean;
}

export interface GitHub {
  login(): Promise<string>;
  repo(fullName: string): Promise<RepoInfo>;
  /** Any pull request, open or closed, the bot opened from a `vcs-tier1/` branch: the lead was fixed before. */
  hasFixerPr(fullName: string, botLogin: string): Promise<boolean>;
  /** The bot's fork, created when missing. Returns its full name once GitHub serves it. */
  fork(fullName: string): Promise<string>;
  openPr(fullName: string, pr: { title: string; head: string; base: string; body: string }): Promise<string>;
}

export function createGitHub(token: string, fetchImpl: typeof fetch = fetch, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): GitHub {
  async function call<T>(method: string, route: string, body?: unknown): Promise<T> {
    const res = await fetchImpl(`${API}${route}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
        'user-agent': 'vcs-fixer',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok) throw new Error(`GitHub ${method} ${route.split('?')[0]} ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return (await res.json()) as T;
  }

  return {
    async login() {
      return (await call<{ login: string }>('GET', '/user')).login;
    },
    async repo(fullName) {
      const r = await call<{ full_name: string; private: boolean; default_branch: string; permissions?: { push?: boolean } }>('GET', `/repos/${fullName}`);
      return { fullName: r.full_name, private: r.private, defaultBranch: r.default_branch, canPush: r.permissions?.push === true };
    },
    async hasFixerPr(fullName, botLogin) {
      const prs = await call<{ user: { login: string } | null; head: { ref: string } }[]>('GET', `/repos/${fullName}/pulls?state=all&per_page=100`);
      return prs.some((pr) => pr.user?.login === botLogin && pr.head.ref.startsWith(BRANCH_PREFIX));
    },
    async fork(fullName) {
      const created = await call<{ full_name: string }>('POST', `/repos/${fullName}/forks`, { default_branch_only: true });
      for (let i = 0; i < 30; i++) {
        try {
          await call('GET', `/repos/${created.full_name}`);
          return created.full_name;
        } catch {
          await sleep(2000);
        }
      }
      throw new Error(`fork ${created.full_name} did not become available`);
    },
    async openPr(fullName, pr) {
      const r = await call<{ html_url: string }>('POST', `/repos/${fullName}/pulls`, { ...pr, maintainer_can_modify: true });
      return r.html_url;
    },
  };
}

/** git environment that authenticates to github.com with the token, without the token in argv or a remote URL. */
export function gitAuthEnv(token: string): Record<string, string> {
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
  };
}
