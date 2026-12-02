import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { fileBatch, listFiled, marker, planBatch, renderPreview, type Finding, type Gh, type Plan } from './github.ts';

/** SonarQube source for the quality lab (#39): reads one project's unresolved issues and turns each rule
 *  into a public-safe `Finding` for the shared filer. It files nothing; `fetch` is injected. */

/** A real `fetch` satisfies it. */
type FetchLike = (
  url: string,
  init: { headers: Record<string, string>; redirect: 'error' },
) => Promise<{ ok: boolean; status: number; arrayBuffer: () => Promise<ArrayBuffer> }>;

export interface SonarDeps {
  fetch: FetchLike;
  env: Record<string, string | undefined>;
}

const PAGE_SIZE = 500;
const MAX_TOTAL = 10000;
const MESSAGE_CAP = 300;
const BODY_CAP = 60000;

interface Collected {
  rule: string;
  component: string;
  line: number;
  message: string;
}

const isString = (v: unknown): v is string => typeof v === 'string';
// Non-empty, well-formed and on one line, so a location or rule can never forge another in the fingerprint.
const isId = (v: unknown): v is string => isString(v) && v !== '' && !/[\p{Cc}\p{Cs}]/u.test(v);

/** Replaces the token, raw and JSON-escaped, with `***`. */
function redact(text: string, token: string): string {
  if (!token) return text;
  const values = [token, JSON.stringify(token).slice(1, -1)].sort((a, b) => b.length - a.length);
  return values.reduce((out, v) => out.split(v).join('***'), text);
}

/** Rejects, with the token hidden and no `cause`, on any failed, malformed or inconsistent page. */
export function readSonarqube({ project }: { project: string }, { fetch, env }: SonarDeps): Promise<Finding[]> {
  const token = env.SONAR_TOKEN?.trim() ?? '';
  return collect(project, token, fetch, env.SONAR_URL ?? 'http://127.0.0.1:9000')
    .then((collected) => group(collected, project, token))
    .catch((e: unknown) => {
      // A fresh Error without `cause`: a cause would still carry the raw message.
      throw new Error(redact(e instanceof Error ? e.message : String(e), token));
    });
}

async function collect(project: string, token: string, fetch: FetchLike, base: string): Promise<Collected[]> {
  if (!token) throw new Error('SONAR_TOKEN is required');
  if (!/^[\w.:-]+$/.test(project)) throw new Error('the project key must be one SonarQube key');
  const endpoint = new URL(base);
  if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') throw new Error('SONAR_URL must be an http(s) URL');
  if (endpoint.username || endpoint.password) throw new Error('SONAR_URL must not carry credentials');
  const path = endpoint.pathname;
  endpoint.pathname = `${path.endsWith('/') ? path.slice(0, -1) : path}/api/issues/search`; // keeps a web context

  const collected: Collected[] = [];
  const keys = new Set<string>();
  let total: number | undefined;
  for (let p = 1; ; p++) {
    endpoint.search = new URLSearchParams({ components: project, resolved: 'false', ps: String(PAGE_SIZE), p: String(p) }).toString();
    const res = await fetch(endpoint.toString(), { headers: { Authorization: `Bearer ${token}` }, redirect: 'error' });
    if (!res.ok) throw new Error(`SonarQube request failed with status ${res.status}`);

    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await res.arrayBuffer()));
    } catch {
      throw new Error('SonarQube returned a malformed page');
    }
    const data = Object(parsed) as { paging?: unknown; issues?: unknown };
    const pTotal = (Object(data.paging) as { total?: unknown }).total;
    if (!Number.isSafeInteger(pTotal) || (pTotal as number) < 0 || !Array.isArray(data.issues)) {
      throw new Error('SonarQube returned a malformed page');
    }
    if (total === undefined) {
      total = pTotal as number;
      if (total > MAX_TOTAL) throw new Error(`SonarQube reported more than ${MAX_TOTAL} findings`);
    } else if (pTotal !== total) {
      throw new Error('SonarQube changed its total between pages');
    }
    if (data.issues.length === 0 && collected.length < total) throw new Error('SonarQube returned an empty page too early');

    for (const raw of data.issues) {
      const { key, rule, component, message, line } = Object(raw) as Record<string, unknown>;
      const badLine = line !== undefined && !(Number.isSafeInteger(line) && (line as number) >= 0);
      const inProject = component === project || (isString(component) && component.startsWith(`${project}:`));
      if (!isId(key) || !isId(rule) || !isId(component) || !inProject || !isString(message) || badLine) {
        throw new Error('SonarQube returned a malformed issue');
      }
      if (keys.has(key)) throw new Error('SonarQube returned a repeated issue key');
      keys.add(key);
      collected.push({ rule, component, line: (line as number | undefined) ?? 0, message });
    }
    if (collected.length >= total) break;
  }
  if (collected.length !== total) throw new Error('SonarQube returned a count that differs from its total');
  return collected;
}

/** Display only, never identity: control characters (which could forge a line) become spaces, and an
 *  embedded marker open is broken so it is never read back as a filed marker. */
const clean = (s: string, token: string) =>
  [...redact(s, token)].map((c) => (c < ' ' || c === '\u007f' ? ' ' : c)).join('').replaceAll('<!--', '<! --');

function locationOf(component: string, line: number, project: string): string {
  if (component === project) return '(project)';
  return `${component.slice(project.length + 1)}:${line}`;
}

function group(collected: Collected[], project: string, token: string): Finding[] {
  // rule -> exact location -> one message per issue, redacted before the cut, cut by code point.
  const rules = new Map<string, Map<string, string[]>>();
  for (const { rule, component, line, message } of collected) {
    const loc = locationOf(component, line, project);
    let locations = rules.get(rule);
    if (!locations) rules.set(rule, (locations = new Map()));
    const cut = [...clean(message, token).trim()].slice(0, MESSAGE_CAP).join('');
    locations.set(loc, [...(locations.get(loc) ?? []), cut]);
  }
  return [...rules.keys()].sort().map((rule) => buildFinding(rule, rules.get(rule)!, token));
}

const WHY = 'SonarQube reports this rule as unresolved at the locations below on every analysis run, until the code changes.';
const HOW = '`npm run lint` and `npm run typecheck` pass, and a fresh SonarQube analysis no longer reports this rule at these locations.';
const EVIDENCE = 'Unresolved issues of this project from SonarQube `GET /api/issues/search`.';
const EFFORT = 'Scoped by the number of locations. Waiting leaves the rule firing on every run.';

function assemble(doneLines: string[]): string {
  return [
    '## Why it matters', '', WHY, '',
    '## Done when', '', ...doneLines, '',
    '## How we check', '', HOW, '',
    '## Evidence', '', EVIDENCE, '',
    '## Effort / cost of delay', '', EFFORT,
  ].join('\n');
}

function buildFinding(rule: string, locations: Map<string, string[]>, token: string): Finding {
  const sorted = [...locations.keys()].sort();
  const fingerprint = createHash('sha256').update([rule, ...sorted].join('\n')).digest('hex');
  const lines = sorted.map((loc) => `- ${clean(loc, token)}: ${locations.get(loc)!.sort().join('; ')}`);
  // Each Done-when line costs its length plus a newline; the filer appends "\n\n<marker>" to the body.
  const room = BODY_CAP - assemble([]).length - marker('sonarqube', fingerprint).length - 2;
  const cost = (s: string) => s.length + 1;
  const moreLine = (k: number) => `- …and ${k} more location${k === 1 ? '' : 's'}`;

  let kept = lines;
  if (lines.reduce((sum, l) => sum + cost(l), 0) > room) {
    let used = 0;
    let k = 0;
    while (used + cost(lines[k]!) + cost(moreLine(lines.length - k - 1)) <= room) used += cost(lines[k++]!);
    kept = [...lines.slice(0, k), moreLine(lines.length - k)];
  }
  return {
    source: 'sonarqube',
    title: `chore: resolve SonarQube ${clean(rule, token)} at ${sorted.length} locations`,
    body: assemble(kept),
    fingerprints: [fingerprint],
  };
}

/** The two labels of every filed issue; the filer checks `source:sonarqube`. */
const LABELS = ['source:sonarqube', 'kind:debt'];

export interface RunDeps extends SonarDeps {
  gh: Gh;
}

/** The command (#48): previews the batch of unfiled findings, or files it when `confirm` is its id. */
export async function runSonarqube(
  { project, repo, confirm }: { project: string; repo: string; confirm?: string },
  { fetch, env, gh }: RunDeps,
): Promise<{ plan: Plan; urls: string[] }> {
  const token = env.SONAR_TOKEN?.trim() ?? '';
  const enc = encodeURIComponent(token); // and with lowercase escapes, which a URL may also carry
  const forms = token ? [...new Set([token, enc, enc.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase())])] : [];
  const mask = (s: string) => forms.reduce((out, t) => out.split(t).join('***'), s);
  const carries = (s: string) => forms.some((t) => s.includes(t));

  // The preview prints the repository and the replay command without redacting them.
  if ([project, repo].some(carries)) {
    throw new Error('refusing to run: a --project or --repo value contains the SonarQube token');
  }
  // A fresh Error without `cause`, which would still carry the raw message.
  const findings = await readSonarqube({ project }, { fetch, env }).catch((e: unknown) => {
    throw new Error(mask(e instanceof Error ? e.message : String(e)));
  });
  // The preview and the filed marker print the finding text and fingerprints raw.
  if (findings.some((f) => [f.title, f.body, ...f.fingerprints].some(carries))) {
    throw new Error('refusing to run: a finding contains the SonarQube token');
  }

  // The filer redacts its secrets raw and JSON-escaped; the URL-encoded forms are added for issue URLs.
  const secrets = Object.fromEntries(forms.map((form, i) => [`SONAR_TOKEN_${i}`, form]));
  const plan = planBatch(findings, await listFiled(repo, 'sonarqube', { gh, secrets }));
  if (confirm === undefined) {
    const command = `node --import ./scripts/load-env.ts scripts/findings/sonarqube.ts --project ${project} --repo ${repo}`;
    renderPreview(plan, { repo, labels: LABELS, command });
    return { plan, urls: [] };
  }
  const urls = (await fileBatch(plan, { repo, labels: LABELS, confirm, gh, secrets })).map(mask);
  for (const url of urls) console.log(url);
  return { plan, urls };
}

/** The command's arguments, or undefined when one is missing, repeated or unknown, or a stray word is left
 *  (e.g. a Make variable with a space), so no value is silently dropped. */
export function parseCli(args: string[]): { project: string; repo: string; confirm?: string } | undefined {
  const opt = { type: 'string', multiple: true } as const;
  try {
    const { values: v } = parseArgs({ args, options: { project: opt, repo: opt, confirm: opt }, strict: true });
    const one = (x?: string[]) => (x?.length === 1 && x[0] ? x[0] : undefined);
    const [project, repo, confirm] = [one(v.project), one(v.repo), one(v.confirm)];
    if (!project || !repo || (v.confirm && !confirm)) return undefined;
    return { project, repo, confirm };
  } catch {
    return undefined;
  }
}

if (import.meta.main) {
  const cli = parseCli(process.argv.slice(2));
  if (!cli) {
    console.error('Usage: node scripts/findings/sonarqube.ts --project <key> --repo <owner/name> [--confirm <batch id>]');
    process.exit(1);
  }
  // `gh api --paginate --slurp` returns every issue of the repository: more than the 1 MiB default buffer.
  const gh: Gh = (args, stdin) => {
    const r = spawnSync('gh', args, { input: stdin, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (r.error) throw r.error;
    return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', code: r.status ?? 1 };
  };
  try {
    await runSonarqube(cli, { fetch: (url, init) => globalThis.fetch(url, init), env: process.env, gh });
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
