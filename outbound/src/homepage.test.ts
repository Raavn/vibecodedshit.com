import { describe, expect, it } from 'vitest';
import {
  cleanEmail,
  enrichContact,
  mailtoEmails,
  pageFetcher,
  probeHomepage,
  scriptUrls,
  securityTxtEmail,
  siteEmail,
  usersSignals,
  type FetchPage,
  type Page,
} from './homepage.js';

const html = (text: string, url = 'https://acme.io/'): Page => ({ url, status: 200, contentType: 'text/html; charset=utf-8', text });
const site = (pages: Record<string, Page>): FetchPage => async (url) => pages[url] ?? null;

describe('usersSignals', () => {
  it('finds login, pricing and payments in HTML or a bundle', () => {
    expect(usersSignals(['<a href="/login">Log in</a>'])).toEqual(['login']);
    expect(usersSignals(['x={path:"/pricing",element:P}'])).toEqual(['pricing']);
    expect(usersSignals(['<script src="https://js.stripe.com/v3"></script>'])).toEqual(['payments']);
    expect(usersSignals(['children:"Sign up"', '<a href="#pricing">'])).toEqual(['login', 'pricing']);
  });
  it('finds nothing on a plain landing page', () => {
    expect(usersSignals(['<div id="root"></div>', 'fetch(`${this.url}/signup`)'])).toEqual([]);
  });
});

describe('scriptUrls', () => {
  it('keeps same-origin scripts only', () => {
    const page = '<script type="module" src="/assets/index-abc.js"></script><script src="https://cdn.example.net/x.js"></script>';
    expect(scriptUrls(page, 'https://acme.io/')).toEqual(['https://acme.io/assets/index-abc.js']);
  });
});

describe('emails', () => {
  it('drops placeholders and no-reply boxes', () => {
    expect(cleanEmail('Hello%40Acme.io')).toBe('hello@acme.io');
    expect(cleanEmail('you@example.com')).toBeNull();
    expect(cleanEmail('noreply@acme.io')).toBeNull();
    expect(cleanEmail('not-an-email')).toBeNull();
  });
  it('puts addresses on the site domain first', () => {
    expect(mailtoEmails(['<a href="mailto:dev@gmail.com">', '"mailto:hi@acme.io?subject=x"'], 'https://www.acme.io/')).toEqual(['hi@acme.io', 'dev@gmail.com']);
  });
  it('reads Contact: mailto from security.txt, not from an HTML fallback', () => {
    expect(securityTxtEmail('Contact: https://acme.io/sec\nContact: mailto:security@acme.io\nExpires: 2027-01-01T00:00:00Z')).toBe('security@acme.io');
    expect(securityTxtEmail('<!doctype html><html>Contact: mailto:a@acme.io</html>')).toBeNull();
  });
});

describe('probeHomepage and siteEmail', () => {
  it('reads the HTML and its bundle, and finds no mailto there before trying /contact then security.txt', async () => {
    const fetchPage = site({
      'https://acme.io': html('<div id="root"></div><script src="/assets/app.js"></script>'),
      'https://acme.io/assets/app.js': { url: 'https://acme.io/assets/app.js', status: 200, contentType: 'text/javascript', text: 'r({path:"/login"})' },
      'https://acme.io/contact': html('<div id="root"></div><script src="/assets/app.js"></script>'),
      'https://acme.io/.well-known/security.txt': { url: 'https://acme.io/.well-known/security.txt', status: 200, contentType: 'text/plain', text: 'Contact: mailto:sec@acme.io' },
    });
    const probe = await probeHomepage('acme.io', fetchPage);
    expect(probe).toMatchObject({ loads: true, usersSignals: ['login'] });
    expect(await siteEmail(probe, fetchPage)).toEqual({ contactEmail: 'sec@acme.io', contactSource: 'security_txt' });
  });
  it('prefers a mailto on the homepage, then the contact page', async () => {
    const home = site({ 'https://acme.io': html('<a href="mailto:hi@acme.io">') });
    expect(await siteEmail(await probeHomepage('https://acme.io', home), home)).toEqual({ contactEmail: 'hi@acme.io', contactSource: 'homepage' });
    const contact = site({ 'https://acme.io': html('<p>hi</p>'), 'https://acme.io/contact': html('<a href="mailto:team@acme.io">', 'https://acme.io/contact') });
    expect(await siteEmail(await probeHomepage('https://acme.io', contact), contact)).toEqual({ contactEmail: 'team@acme.io', contactSource: 'contact_page' });
  });
  it('reports a homepage that does not answer with HTML as not loading', async () => {
    expect((await probeHomepage('https://acme.io', site({}))).loads).toBe(false);
    expect((await probeHomepage('https://acme.io', site({ 'https://acme.io': { ...html(''), status: 500 } }))).loads).toBe(false);
  });
});

describe('enrichContact', () => {
  const probe = { loads: true, url: 'https://acme.io/', texts: ['<a href="mailto:hi@acme.io">'], usersSignals: [] };
  it('uses the GitHub profile email first', async () => {
    const c = await enrichContact(async () => JSON.stringify({ email: 'owner@acme.io', blog: 'acme.io', twitter_username: null }), 'o', probe, site({}));
    expect(c).toEqual({ contactEmail: 'owner@acme.io', contactSource: 'github_profile', contactBlog: 'acme.io', contactTwitter: null });
  });
  it('falls back to the site and keeps profile fields', async () => {
    const c = await enrichContact(async () => JSON.stringify({ email: null, blog: null, twitter_username: 'acme' }), 'o', probe, site({}));
    expect(c).toEqual({ contactEmail: 'hi@acme.io', contactSource: 'homepage', contactBlog: null, contactTwitter: 'acme' });
  });
});

describe('pageFetcher', () => {
  it('follows a redirect on a public host and refuses one to a private host', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: URL) => {
      calls.push(url.href);
      if (url.href === 'https://acme.io/') return new Response(null, { status: 301, headers: { location: 'https://www.acme.io/' } });
      if (url.href === 'https://www.acme.io/') return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/admin' } });
      return new Response('ok', { status: 200 });
    }) as unknown as typeof fetch;
    expect(await pageFetcher(fetchImpl)('https://acme.io/')).toBeNull();
    expect(calls).toEqual(['https://acme.io/', 'https://www.acme.io/']);
  });
  it('never fetches localhost or an IP literal', async () => {
    const fetchImpl = (async () => {
      throw new Error('fetched');
    }) as unknown as typeof fetch;
    expect(await pageFetcher(fetchImpl)('http://localhost:3000')).toBeNull();
    expect(await pageFetcher(fetchImpl)('http://10.0.0.1/')).toBeNull();
  });
  it('returns the page text and content type', async () => {
    const fetchImpl = (async () => new Response('<html>hi</html>', { status: 200, headers: { 'content-type': 'text/html' } })) as unknown as typeof fetch;
    expect(await pageFetcher(fetchImpl)('https://acme.io/')).toEqual({ url: 'https://acme.io/', status: 200, contentType: 'text/html', text: '<html>hi</html>' });
  });
});
