import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileBatch, listFiled, planBatch, renderPreview } from './github.ts';
import type { Finding, Gh, Plan } from './github.ts';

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
/** Only characters of levels, counts and ISO dates, bounded: no Markdown, mention or new section. */
const field = (v: unknown): string => text(v).replace(/[^\w.:+-]/g, '').slice(0, 40);

/** Error words a title may keep; any other word of the free-text GlitchTip title is dropped (C1). */
const VOCABULARY = new Set(
  (
    'a access already an and array at be body by call can cannot check closed conditional connect connection ' +
    'denied empty error exceeded exist expected failed failure for forbidden found from function in internal ' +
    'invalid is item json key large length limit maximum missing network no not null number object of on or ' +
    'out parse properties property range rate read reading received refused request required reset response ' +
    'server size socket stack string the timed timeout to too type unauthorized undefined unexpected unknown ' +
    'value was with write'
  ).split(' '),
);
const ERROR_TYPE = /^[A-Z][A-Za-z]{0,40}(?:Error|Exception)$/;

/** An allowlist, not a mask: the title keeps only a leading exception type name (`TypeError`) and the words of
 *  `VOCABULARY`, each with at most one trailing `:,.;!?`. Every other run of words becomes one `…`, so
 *  quoted text, URLs, e-mail addresses, digits, hosts, paths and tokens never reach the finding. The
 *  input is bounded first (C6) and the result cut to 120 characters. */
function maskTitle(raw: string): string {
  const words = raw.slice(0, 2000).split(/\s+/).filter(Boolean);
  const kept = words.map((word, i) => {
    const m = /^([A-Za-z]+)([:,.;!?]?)$/.exec(word);
    return m && ((i === 0 && ERROR_TYPE.test(m[1]!)) || VOCABULARY.has(m[1]!.toLowerCase())) ? word : '…';
  });
  return kept.filter((w, i) => w !== '…' || kept[i - 1] !== '…').join(' ').slice(0, 120).trimEnd() || '…';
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

/** The two labels of every filed issue; the filer checks `source:glitchtip`. */
const LABELS = ['source:glitchtip', 'kind:bug'];

export interface RunDeps extends GlitchtipDeps {
  gh: Gh;
}

/** The command (#46): previews the batch of unfiled findings, or files it when `confirm` is its id. */
export async function runGlitchtip(
  { org, project, repo, confirm }: { org: string; project: string; repo: string; confirm?: string },
  { fetch, env, gh }: RunDeps,
): Promise<{ plan: Plan; urls: string[] }> {
  const token = env.GLITCHTIP_TOKEN?.trim() ?? '';
  const enc = encodeURIComponent(token); // and with lowercase escapes, which a URL may also carry
  const forms = token ? [...new Set([token, enc, enc.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase())])] : [];
  const mask = (s: string) => forms.reduce((out, t) => out.split(t).join('***'), s);
  const carries = (s: string) => forms.some((t) => s.includes(t));

  // The preview prints the repository, the replay command and the finding text without redacting them.
  if ([org, project, repo].some(carries)) {
    throw new Error('refusing to run: an --org, --project or --repo value contains the GlitchTip token');
  }
  // A fresh Error without `cause`, which would still carry the raw message.
  const findings = await readGlitchtip({ org, project }, { fetch, env }).catch((e: unknown) => {
    throw new Error(mask(e instanceof Error ? e.message : String(e)));
  });
  const cut = field(token); // what the reader keeps of a token copied into a level, count or date
  const shows = (s: string) => carries(s) || (cut.length >= 8 && s.includes(cut));
  if (findings.some((f) => [f.title, f.body, ...f.fingerprints].some(shows))) {
    throw new Error('refusing to run: a finding contains the GlitchTip token');
  }

  // The filer redacts its secrets raw and JSON-escaped; the URL-encoded forms are added for issue URLs.
  const secrets = Object.fromEntries(forms.map((form, i) => [`GLITCHTIP_TOKEN_${i}`, form]));
  const plan = planBatch(findings, await listFiled(repo, 'glitchtip', { gh, secrets }));
  if (confirm === undefined) {
    const command = `node --import ./scripts/load-env.ts scripts/findings/glitchtip.ts --org ${org} --project ${project} --repo ${repo}`;
    renderPreview(plan, { repo, labels: LABELS, command });
    return { plan, urls: [] };
  }
  const urls = (await fileBatch(plan, { repo, labels: LABELS, confirm, gh, secrets })).map(mask);
  for (const url of urls) console.log(url);
  return { plan, urls };
}

/** The command's arguments, or undefined when one is missing, repeated or unknown, or a stray word is left
 *  (e.g. a Make variable with a space), so no value is silently dropped. */
export function parseCli(args: string[]): { org: string; project: string; repo: string; confirm?: string } | undefined {
  const opt = { type: 'string', multiple: true } as const;
  try {
    const { values: v } = parseArgs({ args, options: { org: opt, project: opt, repo: opt, confirm: opt }, strict: true });
    const one = (x?: string[]) => (x?.length === 1 && x[0] ? x[0] : undefined);
    const [org, project, repo, confirm] = [one(v.org), one(v.project), one(v.repo), one(v.confirm)];
    if (!org || !project || !repo || (v.confirm && !confirm)) return undefined;
    return { org, project, repo, confirm };
  } catch {
    return undefined;
  }
}

if (import.meta.main) {
  const cli = parseCli(process.argv.slice(2));
  if (!cli) {
    console.error('Usage: node scripts/findings/glitchtip.ts --org <org> --project <project> --repo <owner/name> [--confirm <batch id>]');
    process.exit(1);
  }
  // `gh api --paginate --slurp` returns every issue of the repository: more than the 1 MiB default buffer.
  const gh: Gh = (args, stdin) => {
    const r = spawnSync('gh', args, { input: stdin, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (r.error) throw r.error;
    return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', code: r.status ?? 1 };
  };
  try {
    await runGlitchtip(cli, { fetch: (url, init) => globalThis.fetch(url, init), env: process.env, gh });
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
