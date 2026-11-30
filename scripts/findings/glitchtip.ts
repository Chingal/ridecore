import type { Finding } from './github.ts';

/**
 * Reader for the quality lab (#38): turns every unresolved GlitchTip issue of one project, with all its
 * hashes, into a public-safe `Finding`. It files nothing (the filer of #37 does). Only the masked title,
 * `level`, `count`, `firstSeen` and `lastSeen` reach a finding (#20; review checklist C1).
 */

export type FetchLike = (
  url: string,
  init?: { headers?: Record<string, string>; redirect?: 'error' },
) => Promise<Response>;

export interface GlitchtipDeps {
  fetch: FetchLike;
  env: NodeJS.ProcessEnv;
}

const DEFAULT_URL = 'http://127.0.0.1:8000';
const HASH_RE = /^[0-9a-f]{32}$/;

interface Row {
  value: unknown;
  page: number;
  row: number;
}

/** The `rel="next"` target of a `Link` header while its `results` is `"true"`, otherwise undefined. */
function nextLink(header: string | null): string | undefined {
  for (const entry of header?.split(/,\s*(?=<)/) ?? []) {
    const m = /^\s*<([^>]*)>(.*)$/s.exec(entry);
    const params = (m?.[2] ?? '').split(';').map((p) => p.replace(/\s+/g, '').toLowerCase());
    if (params.includes('rel="next"') || params.includes('rel=next')) return params.includes('results="true"') ? m![1] : undefined;
  }
  return undefined;
}

const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
/** One line, bounded: a GlitchTip value can never open a new Markdown section. */
const field = (v: unknown): string => text(v).replace(/\s+/g, ' ').trim().slice(0, 40);

/** Bounds the title (C6) without keeping a cut word (C2), makes it one line, masks quoted text (from the
 *  first to the last double quote, or to the end), the value after a credential word, URLs, e-mail
 *  addresses, absolute paths, IP addresses, known token prefixes, long runs mixing letters and digits,
 *  lowercase dotted host names and long digit runs, then cuts it to 120 characters
 *  without splitting a surrogate pair. A heuristic: it over-masks rather than leak. */
function maskTitle(raw: string): string {
  const bounded = raw.length > 2000 ? raw.slice(0, 2000).replace(/\s\S*$/, '') : raw;
  const masked = bounded
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/".*"|"[^"]*$|`[^`]*(?:`|$)|(?<!\w)'.*?(?:'(?!\w)|$)/g, '"…"')
    .replace(/(bearer|basic|token|secret|pass\w*|pwd|pin|key|auth\w*|credentials?|session\w*|cookie)\b([\s:=]+)(?:(?:bearer|basic)\s+)?[^\s"'`\\]+/gi, '$1$2<secret>')
    .replace(/\b(?:[a-z][a-z0-9+.-]*:\/\/|data:)\S+/gi, '<url>')
    .replace(/\S+/g, (word) => (word.includes('@') ? '<email>' : word))
    .replace(/(?<![\w:/])\/[^\s"'`]+|\b[a-z]:\\[^\s"'`]*/gi, '<path>')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b|(?<![\w:])(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?![\w:])/gi, '<ip>')
    .replace(/\b(?:gh[pousr]_|github_pat_|[spr]k_|xox[a-z]-|AKIA|ASIA|eyJ)[\w+/=.-]{8,}/g, '<secret>')
    .replace(/[\w+/=.-]{20,}/g, (run) => (/\d/.test(run) && /[a-z]/i.test(run) ? '<secret>' : run))
    .replace(/\b(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*\b/g, '<host>')
    .replace(/\d{4,}/g, '<n>');
  return Array.from(masked).slice(0, 120).join('');
}

function buildFinding(issue: Record<string, unknown>, fingerprints: string[]): Finding {
  const title = maskTitle(text(issue.title));
  const body = [
    '## Why it matters',
    '',
    'A runtime error the quality lab observed in GlitchTip is reaching requests.',
    '',
    '## Done when',
    '',
    `The error \`${title}\` no longer occurs.`,
    '',
    '## How we check',
    '',
    `Its GlitchTip issue (level \`${field(issue.level)}\`) records no new events.`,
    '',
    '## Evidence',
    '',
    `Seen ${field(issue.count)} time(s); first ${field(issue.firstSeen)}, last ${field(issue.lastSeen)}.`,
    '',
    '## Effort / cost of delay',
    '',
    'Unknown until triaged; while unfixed, the affected requests keep failing.',
  ].join('\n');
  return { source: 'glitchtip', title: `fix: ${title}`, body, fingerprints };
}

/**
 * Reads every unresolved issue of `project` and every hash of each, following `rel="next"` links while
 * `results` is `"true"`. Everything is read and validated before any finding is returned. Errors carry
 * fixed text plus an endpoint, page, row, id or status, with the token replaced by `***`, and no cause.
 */
export async function readGlitchtip(
  { org, project }: { org: string; project: string },
  { fetch, env }: GlitchtipDeps,
): Promise<Finding[]> {
  const token = env.GLITCHTIP_TOKEN?.trim();
  if (!token) throw new Error('GLITCHTIP_TOKEN is required to read GlitchTip');
  const fail = (message: string) =>
    new Error(message.split(token).join('***').split(encodeURIComponent(token)).join('***'));

  const base = env.GLITCHTIP_URL?.trim() || DEFAULT_URL;
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    throw fail('GLITCHTIP_URL is not a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw fail('GLITCHTIP_URL must be an http(s) URL');
  const root = base.replace(/\/$/, '');

  async function readPages(first: string, endpoint: string): Promise<Row[]> {
    const rows: Row[] = [];
    let target: string | undefined = first;
    let current = first;
    for (let page = 1; target !== undefined; page++) {
      let url: URL;
      try {
        url = new URL(target, current); // a relative next link resolves against the page that sent it
      } catch {
        throw fail(`${endpoint} page ${page}: invalid next link`);
      }
      // The bearer header goes only to the configured origin and scheme (C3), never to e.g. `blob:`.
      if (url.protocol !== parsed.protocol || url.host !== parsed.host) {
        throw fail(`${endpoint} page ${page}: next link points to another origin`);
      }
      current = url.href;
      let res: Response;
      try {
        res = await fetch(current, { headers: { authorization: `Bearer ${token}` }, redirect: 'error' });
      } catch {
        throw fail(`${endpoint} page ${page}: request failed`);
      }
      if (!res.ok) throw fail(`${endpoint} page ${page}: request failed with status ${res.status}`);
      const body: unknown = await res.json().catch(() => undefined);
      if (!Array.isArray(body)) throw fail(`${endpoint} page ${page}: response is not an array`);
      rows.push(...body.map((value, row) => ({ value, page, row })));
      target = nextLink(res.headers.get('link'));
    }
    return rows;
  }

  const issuesPath = `/api/0/projects/${encodeURIComponent(org)}/${encodeURIComponent(project)}/issues/`;
  const issueRows = await readPages(`${root}${issuesPath}?query=is:unresolved`, issuesPath);

  const findings: Finding[] = [];
  for (const { value, page, row } of issueRows) {
    const issue = Object(value) as Record<string, unknown>;
    if (typeof issue.id !== 'string') throw fail(`${issuesPath} page ${page} row ${row + 1}: issue id is not a string`);
    const id = issue.id;
    const hashesPath = `/api/0/organizations/${encodeURIComponent(org)}/issues/${encodeURIComponent(id)}/hashes/`;
    const hashRows = await readPages(`${root}${hashesPath}`, hashesPath);
    const fingerprints = hashRows.map((h) => (Object(h.value) as Record<string, unknown>).id);
    if (fingerprints.length === 0) throw fail(`issue ${id}: no hashes`);
    if (!fingerprints.every((h): h is string => typeof h === 'string' && HASH_RE.test(h))) {
      throw fail(`issue ${id}: a hash is missing, empty or not 32 lowercase hex characters`);
    }
    findings.push(buildFinding(issue, fingerprints));
  }
  return findings;
}
