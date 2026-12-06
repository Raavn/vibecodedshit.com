export const MIN_COMMITS = 20;
export const MAX_PUSH_AGE_DAYS = 30;
/** Free hosting and preview subdomains: a homepage on one of these is not read as a live product. */
export const HOSTED_SUFFIXES = [
  'github.io',
  'gitlab.io',
  'vercel.app',
  'lovable.app',
  'lovableproject.com',
  'netlify.app',
  'pages.dev',
  'workers.dev',
  'web.app',
  'firebaseapp.com',
  'onrender.com',
  'replit.app',
  'replit.dev',
  'repl.co',
  'bolt.host',
  'stackblitz.io',
  'herokuapp.com',
  'fly.dev',
  'railway.app',
  'glitch.me',
  'surge.sh',
  'amplifyapp.com',
  'azurestaticapps.net',
  'framer.app',
  'framer.website',
  'webflow.io',
  'wixsite.com',
  'carrd.co',
];

const PRIVATE_TLDS = ['local', 'localhost', 'internal', 'lan', 'home', 'test', 'invalid', 'example'];

/** A public DNS name: not an IP literal, not localhost or a private-use TLD. Guards every fetch of a homepage. */
export function isPublicHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  if (!h.includes('.') || h.includes(':') || /^[\d.]+$/.test(h)) return false;
  return !PRIVATE_TLDS.includes(h.split('.').pop() ?? '');
}

/** Homepage on a custom domain: a valid http(s) URL on a public host that is not a free-tier hosting subdomain. */
export function hasCustomDomain(homepage: string | null | undefined): boolean {
  if (!homepage) return false;
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(homepage) ? homepage : `https://${homepage}`);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (!isPublicHost(host)) return false;
  return !HOSTED_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));
}

export function pushedRecently(pushedAt: string, now: Date, days = MAX_PUSH_AGE_DAYS): boolean {
  const pushed = Date.parse(pushedAt);
  if (Number.isNaN(pushed)) return false;
  return now.getTime() - pushed <= days * 86_400_000;
}

const DEP_PATTERNS = [/^stripe$/, /^@stripe\//, /^@supabase\/supabase-js$/, /^@supabase\/auth-/, /^next-auth$/, /^@clerk\//];

/** Payments or auth: a known dependency in any package.json, or a file or route named `pricing`. */
export function hasPaymentsOrAuth(packageJsons: string[], paths: string[]): boolean {
  for (const raw of packageJsons) {
    let pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    try {
      pkg = JSON.parse(raw) as typeof pkg;
    } catch {
      continue;
    }
    const names = [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})];
    if (names.some((n) => DEP_PATTERNS.some((re) => re.test(n)))) return true;
  }
  return paths.some((p) => p.split('/').some((segment) => /^pricing(\.[a-z]+)?$/i.test(segment)));
}

/** The template word opens or closes the name (`vite-react-template`, `boilerplate-app`), not `resume-template-builder`. */
const TEMPLATE_NAME = /^(template|boilerplate|starter|scaffold)([-_.]|$)|(^|[-_.])(template|boilerplate|starter|starter-kit|scaffold)$/i;
const TEMPLATE_DESCRIPTION = /\b(boilerplate|starter (kit|template)|template (repo|repository|project))\b/i;

/** A boilerplate or template repo: GitHub's template flag, a template name, or a description that says so. */
export function isTemplateRepo(repo: { name: string; isTemplate?: boolean; description?: string | null }): boolean {
  if (repo.isTemplate) return true;
  const name = repo.name.split('/').pop() ?? repo.name;
  return TEMPLATE_NAME.test(name) || TEMPLATE_DESCRIPTION.test(repo.description ?? '');
}
