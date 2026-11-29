import { createHash } from 'node:crypto';
import { marker, type Finding } from './github.ts';

/**
 * SonarQube source for the quality lab (#39): reads the unresolved findings of one project, groups
 * them by rule with a fingerprint of the rule and its location set, and turns each group into a
 * public-safe `Finding` for the shared filer (`./github.ts`). It files nothing and, with `fetch`
 * injected, touches neither SonarQube nor the network by itself. The token never reaches a thrown
 * message.
 */

/** A page response has `ok`/`status` and a `json()` that may reject; a real `Response` satisfies it. */
type FetchLike = (
  url: string,
  init: { headers: Record<string, string>; redirect: 'error' },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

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

/** Replaces the token with `***`, in its raw and JSON-escaped forms, so no thrown message carries it. */
function redact(message: string, token: string): string {
  if (!token) return message;
  const values = [token, JSON.stringify(token).slice(1, -1)];
  return values.sort((a, b) => b.length - a.length).reduce((out, v) => (v ? out.split(v).join('***') : out), message);
}

/** Reads every unresolved issue of `project`, rejecting (with the token hidden and no `cause`) on any
 *  malformed, inconsistent or failed page. */
export function readSonarqube({ project }: { project: string }, { fetch, env }: SonarDeps): Promise<Finding[]> {
  const token = env.SONAR_TOKEN ?? '';
  return (async () => {
    const collected = await collect(project, token, fetch, env.SONAR_URL ?? 'http://127.0.0.1:9000');
    return group(collected, project);
  })().catch((e: unknown) => {
    // A fresh Error with a redacted message and, on purpose, no `cause`: a cause would still carry the raw message.
    throw new Error(redact(e instanceof Error ? e.message : String(e), token));
  });
}

async function collect(project: string, token: string, fetch: FetchLike, base: string): Promise<Collected[]> {
  if (!token) throw new Error('SONAR_TOKEN is required');
  const endpoint = new URL('/api/issues/search', base);
  if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') throw new Error('SONAR_URL must be an http(s) URL');

  const collected: Collected[] = [];
  const keys = new Set<string>();
  let total: number | undefined;
  for (let p = 1; ; p++) {
    const url = new URL(endpoint);
    url.searchParams.set('components', project);
    url.searchParams.set('resolved', 'false');
    url.searchParams.set('ps', String(PAGE_SIZE));
    url.searchParams.set('p', String(p));
    const res = await fetch(url.toString(), { headers: { Authorization: `Bearer ${token}` }, redirect: 'error' });
    if (!res.ok) throw new Error(`SonarQube request failed with status ${res.status}`);

    let parsed: unknown;
    try {
      parsed = await res.json();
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
      if (!isString(key) || !isString(rule) || !isString(component) || !isString(message)) {
        throw new Error('SonarQube returned a malformed issue');
      }
      if (keys.has(key)) throw new Error('SonarQube returned a repeated issue key');
      keys.add(key);
      collected.push({ rule, component, line: Number.isSafeInteger(line) ? (line as number) : 0, message });
    }
    if (collected.length >= total) break;
  }
  if (collected.length !== total) throw new Error('SonarQube returned a count that differs from its total');
  return collected;
}

/** Replaces control characters (which could forge a line or hide text) with spaces, neutralises an
 *  embedded marker open so it is never read back as a filed marker, and trims. */
const clean = (s: string) =>
  [...s]
    .map((c) => ((c.codePointAt(0)! < 0x20 || c.codePointAt(0) === 0x7f) ? ' ' : c))
    .join('')
    .replaceAll('<!--', '<! --')
    .trim();

function locationOf(component: string, line: number, project: string): string {
  if (component === project) return '(project)';
  const prefix = `${project}:`;
  const path = clean(component.startsWith(prefix) ? component.slice(prefix.length) : component);
  return `${path}:${line}`;
}

function group(collected: Collected[], project: string): Finding[] {
  // rule -> location -> its messages (sorted later; duplicates kept, one per issue at that location).
  const rules = new Map<string, Map<string, string[]>>();
  for (const { rule, component, line, message } of collected) {
    const loc = locationOf(component, line, project);
    let locations = rules.get(rule);
    if (!locations) rules.set(rule, (locations = new Map()));
    const msgs = locations.get(loc) ?? [];
    msgs.push(clean(message).slice(0, MESSAGE_CAP));
    locations.set(loc, msgs);
  }
  return [...rules.keys()].sort().map((rule) => buildFinding(rule, rules.get(rule)!));
}

const WHY = 'SonarQube flags this rule as unresolved across the locations below. Each unaddressed finding is debt that every analysis run keeps reporting until the code changes.';
const HOW = '`npm run lint` and `npm run typecheck` pass, and a fresh SonarQube analysis no longer reports this rule at these locations.';
const EVIDENCE = 'Collected from SonarQube `GET /api/issues/search` for this project, unresolved issues only. See the SonarQube dashboard for the full report.';
const EFFORT = 'Scoped by the number of locations above. Waiting leaves the rule firing on every analysis run.';

function assemble(doneLines: string[]): string {
  return [
    '## Why it matters', '', WHY, '',
    '## Done when', '', ...doneLines, '',
    '## How we check', '', HOW, '',
    '## Evidence', '', EVIDENCE, '',
    '## Effort / cost of delay', '', EFFORT,
  ].join('\n');
}

function buildFinding(rule: string, locations: Map<string, string[]>): Finding {
  const sorted = [...locations.keys()].sort();
  const fingerprint = createHash('sha256').update([rule, ...sorted].join('\n')).digest('hex');
  const markerLen = marker('sonarqube', fingerprint).length + 2; // appended after the body as "\n\n<marker>"
  const locLine = (loc: string) => `- ${loc}: ${[...locations.get(loc)!].sort().join('; ')}`;
  const moreLine = (k: number) => `- …and ${k} more location${k === 1 ? '' : 's'}`;
  const fits = (lines: string[]) => assemble(lines).length + markerLen <= BODY_CAP;

  const kept: string[] = [];
  let i = 0;
  for (; i < sorted.length; i++) {
    const remaining = sorted.length - (i + 1);
    const tentative = remaining > 0 ? [...kept, locLine(sorted[i]!), moreLine(remaining)] : [...kept, locLine(sorted[i]!)];
    if (!fits(tentative)) break;
    kept.push(locLine(sorted[i]!));
  }
  if (i < sorted.length) kept.push(moreLine(sorted.length - i));

  return {
    source: 'sonarqube',
    title: `chore: resolve SonarQube ${rule} at ${sorted.length} locations`,
    body: assemble(kept),
    fingerprints: [fingerprint],
  };
}
