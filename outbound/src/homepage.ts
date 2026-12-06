import { isPublicHost } from './filter.js';
import { ownerContact, type Gh, type OwnerContact } from './github.js';

/**
 * A fetched page as text. Pages are only read as text: nothing from a homepage is executed, and every hop (redirects
 * included) must stay on a public host.
 */
export interface Page {
  url: string;
  status: number;
  contentType: string;
  text: string;
}

export type FetchPage = (url: string) => Promise<Page | null>;

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 10_000;
const USER_AGENT = 'Mozilla/5.0 (compatible; outbound-lead-finder/0.1)';

function publicUrl(raw: string, base?: string): URL | null {
  try {
    const url = new URL(raw, base);
    return (url.protocol === 'https:' || url.protocol === 'http:') && isPublicHost(url.hostname) ? url : null;
  } catch {
    return null;
  }
}

async function readCapped(res: Response, max: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done || !value) break;
    chunks.push(value);
    size += value.byteLength;
    if (size >= max) {
      await reader.cancel();
      break;
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** GET with a timeout, a size cap and redirects followed by hand so each hop is checked. Null on any failure. */
export function pageFetcher(fetchImpl: typeof fetch = fetch): FetchPage {
  return async (raw) => {
    let url = publicUrl(raw);
    for (let hop = 0; url && hop <= MAX_REDIRECTS; hop++) {
      let res: Response;
      try {
        res = await fetchImpl(url, { redirect: 'manual', headers: { 'user-agent': USER_AGENT, accept: 'text/html,text/plain,*/*' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      } catch {
        return null;
      }
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        await res.body?.cancel();
        url = location ? publicUrl(location, url.href) : null;
        continue;
      }
      try {
        return { url: url.href, status: res.status, contentType: res.headers.get('content-type') ?? '', text: await readCapped(res, MAX_BYTES) };
      } catch {
        return null;
      }
    }
    return null;
  };
}

export type UsersSignal = 'login' | 'pricing' | 'payments';

const LOGIN = [
  /["'`]\/(?:login|log-in|signin|sign-in|signup|sign-up|register)(?:["'`/?#])/i,
  /["'`>]\s*(?:log ?in|sign ?in|sign ?up|create (?:an )?account)\s*["'`<]/i,
];
const PRICING = [/["'`]\/pricing(?:["'`/?#])/i, /["'`>]\s*pricing\s*["'`<]/i, /href=["']#pricing["']/i];
const PAYMENTS = [/js\.stripe\.com|checkout\.stripe\.com|buy\.stripe\.com|billing\.stripe\.com|\bpk_live_[A-Za-z0-9]/, /cdn\.paddle\.com|lemonsqueezy\.com/i];

/**
 * Signs that a live product has users, read from the homepage HTML and its own scripts (a Lovable or v0 app renders its
 * links from JavaScript, so the HTML shell alone shows nothing): a login or signup link, a pricing page, payments.
 */
export function usersSignals(texts: string[]): UsersSignal[] {
  const any = (patterns: RegExp[]): boolean => texts.some((t) => patterns.some((re) => re.test(t)));
  const found: UsersSignal[] = [];
  if (any(LOGIN)) found.push('login');
  if (any(PRICING)) found.push('pricing');
  if (any(PAYMENTS)) found.push('payments');
  return found;
}

/** Same-origin `<script src>` URLs of a page, in document order. */
export function scriptUrls(html: string, pageUrl: string, max = 3): string[] {
  const origin = new URL(pageUrl).origin;
  const urls: string[] = [];
  for (const m of html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/gi)) {
    const url = publicUrl(m[1] ?? '', pageUrl);
    if (url && url.origin === origin && !urls.includes(url.href)) urls.push(url.href);
    if (urls.length >= max) break;
  }
  return urls;
}

export interface HomepageProbe {
  /** The homepage answered 2xx with HTML. */
  loads: boolean;
  /** Final URL after redirects. */
  url: string;
  /** The HTML and its same-origin scripts. */
  texts: string[];
  usersSignals: UsersSignal[];
}

const isHtml = (page: Page): boolean => page.status >= 200 && page.status < 300 && /html/i.test(page.contentType || 'text/html');

/** `acme.io` -> `https://acme.io`: GitHub's homepage field often has no scheme. */
export const homepageUrl = (homepage: string): string => (/^https?:\/\//i.test(homepage) ? homepage : `https://${homepage}`);

export async function probeHomepage(homepage: string, fetchPage: FetchPage): Promise<HomepageProbe> {
  const page = await fetchPage(homepageUrl(homepage));
  if (!page || !isHtml(page)) return { loads: false, url: homepage, texts: [], usersSignals: [] };
  const texts = [page.text];
  for (const src of scriptUrls(page.text, page.url)) {
    const script = await fetchPage(src);
    if (script && script.status >= 200 && script.status < 300) texts.push(script.text);
  }
  return { loads: true, url: page.url, texts, usersSignals: usersSignals(texts) };
}

const EMAIL = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;
const JUNK = /(^|\.)(example\.(com|org|net)|domain\.com|yourdomain\.[a-z]+|email\.com|company\.com|sentry\.io|wixpress\.com)$/i;
const JUNK_LOCAL = /^(no-?reply|do-?not-?reply|you|your-?email|name|email|user|test)$/i;

/** A usable address, lowercased, or null for placeholders and no-reply boxes. */
export function cleanEmail(raw: string): string | null {
  let email: string;
  try {
    email = decodeURIComponent(raw).trim().toLowerCase();
  } catch {
    return null;
  }
  if (!EMAIL.test(email)) return null;
  const [local = '', domain = ''] = email.split('@');
  return JUNK.test(domain) || JUNK_LOCAL.test(local) ? null : email;
}

const registrable = (host: string): string => host.toLowerCase().split('.').slice(-2).join('.');

/** `mailto:` addresses in the texts, the ones on the site's own domain first. */
export function mailtoEmails(texts: string[], siteUrl: string): string[] {
  const found: string[] = [];
  for (const text of texts) {
    for (const m of text.matchAll(/mailto:([^"'`?\s<>)\\]+)/gi)) {
      const email = cleanEmail(m[1] ?? '');
      if (email && !found.includes(email)) found.push(email);
    }
  }
  let site = '';
  try {
    site = registrable(new URL(siteUrl).hostname);
  } catch {
    // keep document order
  }
  return [...found.filter((e) => registrable(e.split('@')[1] ?? '') === site), ...found.filter((e) => registrable(e.split('@')[1] ?? '') !== site)];
}

/** The first `Contact: mailto:` of a security.txt (RFC 9116). An HTML page (an SPA fallback) is not a security.txt. */
export function securityTxtEmail(text: string): string | null {
  if (/^\s*</.test(text)) return null;
  for (const m of text.matchAll(/^\s*contact:\s*mailto:(\S+)\s*$/gim)) {
    const email = cleanEmail(m[1] ?? '');
    if (email) return email;
  }
  return null;
}

export type ContactSource = 'github_profile' | 'homepage' | 'contact_page' | 'security_txt';

export interface FoundEmail {
  contactEmail: string;
  contactSource: ContactSource;
}

/**
 * A contact address from the live site, in order: a `mailto:` on the homepage (HTML and its scripts), on its `/contact`
 * page, then a security.txt. Commit emails are never read.
 */
export async function siteEmail(probe: HomepageProbe, fetchPage: FetchPage): Promise<FoundEmail | null> {
  if (!probe.loads) return null;
  const onHome = mailtoEmails(probe.texts, probe.url)[0];
  if (onHome) return { contactEmail: onHome, contactSource: 'homepage' };
  const origin = new URL(probe.url).origin;
  const contact = await fetchPage(`${origin}/contact`);
  if (contact && isHtml(contact) && !probe.texts.includes(contact.text)) {
    const onContact = mailtoEmails([contact.text], probe.url)[0];
    if (onContact) return { contactEmail: onContact, contactSource: 'contact_page' };
  }
  for (const file of ['/.well-known/security.txt', '/security.txt']) {
    const page = await fetchPage(`${origin}${file}`);
    if (!page || page.status < 200 || page.status >= 300) continue;
    const email = securityTxtEmail(page.text);
    if (email) return { contactEmail: email, contactSource: 'security_txt' };
  }
  return null;
}

export interface Contact extends OwnerContact {
  contactSource: ContactSource | null;
}

/** The owner's public GitHub profile first (email, blog, Twitter), then an address from the live site. */
export async function enrichContact(gh: Gh, owner: string, probe: HomepageProbe, fetchPage: FetchPage): Promise<Contact> {
  const profile = await ownerContact(gh, owner);
  if (profile.contactEmail) return { ...profile, contactSource: 'github_profile' };
  const site = await siteEmail(probe, fetchPage);
  return site ? { ...profile, ...site } : { ...profile, contactSource: null };
}
