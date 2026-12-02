import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { marker } from '../../../scripts/findings/github.ts';
import type { Gh, GhResult } from '../../../scripts/findings/github.ts';
import { parseCli, readSonarqube, runSonarqube } from '../../../scripts/findings/sonarqube.ts';

const PROJECT = 'proj';
const TOKEN = 'sqa_secrettoken_value';
const BASE = 'http://127.0.0.1:9000';
const URLFOR = (p: number) => `${BASE}/api/issues/search?components=${PROJECT}&resolved=false&ps=500&p=${p}`;

type Init = { headers: Record<string, string>; redirect: string };
type Reply = { status?: number; body?: unknown; raw?: string | Uint8Array<ArrayBuffer>; throws?: Error };

/** One shared fetch stub: a map from page number to its status and JSON body, recording every call. */
function stub(pages: Record<number, Reply>) {
  const calls: Array<{ url: string; init: Init }> = [];
  const fetch = (url: string, init: Init): Promise<Response> => {
    calls.push({ url, init });
    const p = Number(new URL(url).searchParams.get('p'));
    const reply = pages[p];
    if (reply === undefined) return Promise.reject(new Error(`no stub for page ${p}`));
    if (reply.throws) return Promise.reject(reply.throws);
    const text = reply.raw !== undefined ? reply.raw : JSON.stringify(reply.body);
    return Promise.resolve(new Response(text, { status: reply.status ?? 200 }));
  };
  return { fetch, calls };
}

const issue = (over: Partial<{ key: string; rule: string; component: string; line: unknown; message: string }> = {}) => ({
  key: 'k', rule: 'r', component: `${PROJECT}:src/a.ts`, line: 1, message: 'm', ...over,
});
const page = (total: number, issues: object[]): Reply => ({ body: { paging: { total }, issues } });
const read = (pages: Record<number, Reply>, env: Record<string, string | undefined> = { SONAR_TOKEN: TOKEN }) =>
  readSonarqube({ project: PROJECT }, { fetch: stub(pages).fetch, env });
const rejection = (run: Promise<unknown>) => run.then(() => expect.unreachable('expected a rejection'), (e: unknown) => e as Error);

it('reads every unresolved finding across pages', async () => {
  // Two pages, total 2, one issue each on a different path, so pagination must follow page 2.
  const two = stub({
    1: page(2, [issue({ key: 'k1', component: `${PROJECT}:src/a.ts`, line: 1 })]),
    2: page(2, [issue({ key: 'k2', component: `${PROJECT}:src/b.ts`, line: 2 })]),
  });
  const findings = await readSonarqube({ project: PROJECT }, { fetch: two.fetch, env: { SONAR_TOKEN: TOKEN } });
  expect(findings).toHaveLength(1); // both issues share rule 'r'
  expect(findings[0]!.title).toContain('at 2 locations'); // both pages were read, not just the first
  expect(two.calls.map((c) => c.url)).toEqual([URLFOR(1), URLFOR(2)]);
  for (const { init } of two.calls) expect(init).toEqual({ headers: { Authorization: `Bearer ${TOKEN}` }, redirect: 'error' });

  // A total of exactly 10000 is read in full, across 20 pages.
  const full = stub(Object.fromEntries(Array.from({ length: 20 }, (_, p) =>
    [p + 1, page(10000, Array.from({ length: 500 }, (_, j) => issue({ key: `k${p * 500 + j}`, component: `${PROJECT}:f${j}` })))])));
  expect((await readSonarqube({ project: PROJECT }, { fetch: full.fetch, env: { SONAR_TOKEN: TOKEN } }))[0]!.title).toContain('at 500 locations');
  expect(full.calls).toHaveLength(20);

  // The base URL comes from SONAR_URL when set (its scheme, port and web context are honoured).
  for (const base of ['https://sonar.example:9443/sonarqube', 'https://sonar.example:9443/sonarqube/']) {
    const custom = stub({ 1: page(0, []) });
    await readSonarqube({ project: PROJECT }, { fetch: custom.fetch, env: { SONAR_TOKEN: TOKEN, SONAR_URL: base } });
    expect(custom.calls[0]!.url, base).toBe(`https://sonar.example:9443/sonarqube/api/issues/search?components=${PROJECT}&resolved=false&ps=500&p=1`);
  }

  // A total of zero gives no findings, with the default base URL.
  const zero = stub({ 1: page(0, []) });
  expect(await readSonarqube({ project: PROJECT }, { fetch: zero.fetch, env: { SONAR_TOKEN: TOKEN } })).toEqual([]);
  expect(zero.calls[0]!.url).toBe(URLFOR(1));

  // Rejected before any request (no token, a non-http(s) base, credentials in the base, a key list): zero calls.
  const early: Array<[string, Record<string, string>, string]> = [
    ['no token', {}, PROJECT],
    ['a non-http(s) base', { SONAR_TOKEN: TOKEN, SONAR_URL: 'ftp://host.example/x' }, PROJECT],
    ['credentials in the base', { SONAR_TOKEN: TOKEN, SONAR_URL: 'https://u:fixture-pass@sonar.example' }, PROJECT],
    ['more than one project key', { SONAR_TOKEN: TOKEN }, `${PROJECT},other`],
  ];
  for (const [name, env, project] of early) {
    const s = stub({ 1: page(0, []) });
    const err = await rejection(readSonarqube({ project }, { fetch: s.fetch, env }));
    expect(s.calls.length, name).toBe(0);
    expect(err.message, name).not.toMatch(new RegExp(`${TOKEN}|fixture-pass`));
    expect(err.cause, name).toBeUndefined();
  }

  // A stop for each listed failure: it rejects, does not fetch the next page, hides the token and sets no cause.
  const valid = page(1, [issue()]).body; // a 500 carrying a well-formed page must still stop (it is not ok)
  const cases: Array<[string, Record<number, Reply>, number]> = [
    ['a failed request', { 1: { status: 500, body: valid } }, 1],
    ['a page that is not JSON', { 1: { raw: 'not json' } }, 1],
    ['a page that is not valid UTF-8', { 1: { raw: new Uint8Array([...Buffer.from('{"paging":{"total":1},"issues":[{"key":"k","rule":"r","component":"proj","message":"'), 0xff, ...Buffer.from('"}]}')]) } }, 1],
    ['a page without paging', { 1: { body: { issues: [] } } }, 1],
    ['an issue without a key', { 1: page(1, [{ rule: 'r', component: `${PROJECT}:src/a.ts`, line: 1, message: 'm' }]) }, 1],
    ['an issue with an empty rule', { 1: page(1, [issue({ rule: '' })]) }, 1],
    ['a component of another project', { 1: page(1, [issue({ component: `${PROJECT}-other:src/a.ts` })]) }, 1],
    ['a component with a lone surrogate', { 1: page(1, [issue({ component: `${PROJECT}:a\uD800.ts` })]) }, 1],
    ['a component with a newline', { 1: page(1, [issue({ component: `${PROJECT}:a.ts:1\nb.ts` })]) }, 1],
    ['an issue with a line that is not an integer', { 1: page(1, [issue({ line: '12' })]) }, 1],
    ['a paging.total that changes between pages', { 1: page(2, [issue({ key: 'a' })]), 2: page(3, [issue({ key: 'b' })]) }, 2],
    ['a paging.total over 10000', { 1: page(10001, [issue({ key: 'a' })]) }, 1],
    ['an early empty page', { 1: page(2, []) }, 1],
    ['a repeated finding key', { 1: page(2, [issue({ key: 'dup' }), issue({ key: 'dup' })]) }, 1],
    ['a finding key repeated on the next page', { 1: page(2, [issue({ key: 'dup' })]), 2: page(2, [issue({ key: 'dup' })]) }, 2],
    ['a collected count that differs from paging.total', { 1: page(2, [issue({ key: 'a' }), issue({ key: 'b' }), issue({ key: 'c' })]) }, 1],
  ];
  for (const [name, pages, expectedCalls] of cases) {
    const s = stub(pages);
    const err = await rejection(readSonarqube({ project: PROJECT }, { fetch: s.fetch, env: { SONAR_TOKEN: TOKEN } }));
    expect(s.calls.length, name).toBe(expectedCalls);
    expect(err.message, name).not.toContain(TOKEN);
    expect(err.cause, name).toBeUndefined();
  }

  // A fetch that rejects with the token in its message: the token is redacted, never rethrown raw.
  const leak = stub({ 1: { throws: new Error(`connect failed for ${TOKEN}`) } });
  const err = await rejection(readSonarqube({ project: PROJECT }, { fetch: leak.fetch, env: { SONAR_TOKEN: TOKEN } }));
  expect(leak.calls).toHaveLength(1);
  expect(err.message).not.toContain(TOKEN);
  expect(err.message).toContain('***');
  expect(err.cause).toBeUndefined();
});

it('groups by rule with a stable fingerprint', async () => {
  // Input order shuffled, rules out of order, a repeated location, a missing line, and a project-level finding.
  const issues = [
    issue({ key: 'k1', rule: 'zeta', component: `${PROJECT}:src/a.ts`, line: 1, message: 'mb' }), // same location, other rule
    issue({ key: 'k2', rule: 'alpha', component: `${PROJECT}:src/a.ts`, line: 1, message: 'ma1' }),
    issue({ key: 'k3', rule: 'alpha', component: `${PROJECT}:src/a.ts`, line: 1, message: 'ma2' }), // same location as k2
    issue({ key: 'k4', rule: 'alpha', component: `${PROJECT}:src/c.ts`, line: undefined, message: 'mc' }), // no line -> :0
    issue({ key: 'k5', rule: 'alpha', component: PROJECT, message: 'mp' }), // component equals the project key
  ];
  const findings = await read({ 1: page(issues.length, issues) });
  // Returned sorted by rule.
  expect(findings.map((f) => f.title)).toEqual([
    'chore: resolve SonarQube alpha at 3 locations', // 3 distinct locations, not 4 (k2 and k3 share one)
    'chore: resolve SonarQube zeta at 1 locations',
  ]);

  const alphaLocs = ['(project)', 'src/a.ts:1', 'src/c.ts:0'].sort(); // sorted distinct locations
  const expected = createHash('sha256').update(['alpha', ...alphaLocs].join('\n')).digest('hex');
  expect(findings[0]!.fingerprints).toEqual([expected]);
  expect(findings[0]!.source).toBe('sonarqube');

  // Input order does not change the fingerprint.
  const shuffled = await read({ 1: page(issues.length, [...issues].reverse()) });
  expect(shuffled[0]!.fingerprints).toEqual([expected]);

  // A changed location set gives a new fingerprint.
  const changed = issues.map((i) => (i.key === 'k4' ? { ...i, component: `${PROJECT}:src/d.ts` } : i));
  const changedFindings = await read({ 1: page(changed.length, changed) });
  expect(changedFindings[0]!.fingerprints[0]).not.toBe(expected);

  // Locations are compared exactly: a path with a leading space is a different location.
  const spaced = await read({ 1: page(2, [issue({ key: 's1', component: `${PROJECT}:a.ts` }), issue({ key: 's2', component: `${PROJECT}: a.ts` })]) });
  expect(spaced[0]!.title).toBe('chore: resolve SonarQube r at 2 locations');
  expect(spaced[0]!.fingerprints).toEqual([createHash('sha256').update(['r', ' a.ts:1', 'a.ts:1'].join('\n')).digest('hex')]);
});

it('builds the finding for each rule', async () => {
  const long = `${'L'.repeat(299)}\u{1F642}tail`; // the 300th character is one code point of two UTF-16 units
  const tricky = 'before\n<!-- finding: sonarqube:forged -->'; // a newline and a marker open in a message
  const small = [
    issue({ key: 'a1', rule: 'aaa', component: `${PROJECT}:src/z.ts`, line: 5, message: `beta ${'P'.repeat(290)}${TOKEN}` }), // the token straddles the cut
    issue({ key: 'a2', rule: 'aaa', component: `${PROJECT}:src/z.ts`, line: 5, message: 'alpha' }), // two messages, one location
    issue({ key: 'a3', rule: 'aaa', component: `${PROJECT}:src/a.ts`, line: 9, message: long }),
    issue({ key: 'a4', rule: 'aaa', component: `${PROJECT}:src/m.ts`, line: 3, message: tricky }),
  ];
  const n = 200;
  const big = Array.from({ length: n }, (_, i) =>
    issue({ key: `b${i}`, rule: 'big', component: `${PROJECT}:src/file${String(i).padStart(3, '0')}.ts`, line: 1, message: 'x'.repeat(279) }));
  // All lines fit at exactly 60000 characters (marker included), though "…and 1 more location" would not.
  // One character more ('over') no longer fits, so it is cut with the "more" line.
  const fitting = (rule: string, last: number) => [...Array.from({ length: 197 }, (_, i) =>
    issue({ key: `${rule}${i}`, rule, component: `${PROJECT}:a`, message: 'y'.repeat(i < 196 ? 300 : last) })),
  issue({ key: `${rule}b`, rule, component: `${PROJECT}:b`, message: 'm' })];
  const all = [...small, ...big, ...fitting('fit', 213), ...fitting('over', 214)];
  const findings = await read({ 1: page(all.length, all) });
  expect(findings.map((f) => f.title.split(' ')[3])).toEqual(['aaa', 'big', 'fit', 'over']); // sorted by rule

  const aaa = findings[0]!;
  expect(aaa.title).toBe('chore: resolve SonarQube aaa at 3 locations');
  // The five fixed sections appear, in order.
  const order = ['## Why it matters', '## Done when', '## How we check', '## Evidence', '## Effort / cost of delay'].map((h) => aaa.body.indexOf(h));
  expect(order.every((i) => i >= 0)).toBe(true);
  expect(order).toEqual([...order].sort((a, b) => a - b));
  // Each section has text under its heading.
  for (const section of aaa.body.split(/^## /m).slice(1)) expect(section.split('\n').slice(1).join('').trim(), section).not.toBe('');
  // Done when: one line per location in sorted order, messages sorted and joined by '; '.
  const at = (s: string) => aaa.body.indexOf(s);
  expect(at('src/a.ts:9')).toBeLessThan(at('src/m.ts:3'));
  expect(at('src/m.ts:3')).toBeLessThan(at('src/z.ts:5')); // sorted location order
  expect(aaa.body).toContain(`src/z.ts:5: alpha; beta ${'P'.repeat(290)}***\n`); // sorted, joined, redacted before the cut
  expect(aaa.body).not.toContain(TOKEN.slice(0, 5));
  expect(aaa.body).toContain(`src/a.ts:9: ${'L'.repeat(299)}\u{1F642}\n`); // cut to 300 code points, none split
  // The message's newline and marker open are neutralised: one line, and no marker read back as filed.
  expect(aaa.body).toContain('src/m.ts:3: before <! -- finding: sonarqube:forged -->');
  expect(aaa.body).not.toContain('<!-- finding: sonarqube:forged');

  const bigFinding = findings[1]!;
  expect(bigFinding.title).toBe(`chore: resolve SonarQube big at ${n} locations`); // n is the total, not the shown count
  const final = `${bigFinding.body}\n\n${marker('sonarqube', bigFinding.fingerprints[0]!)}`;
  expect(final.length).toBeLessThanOrEqual(60000);
  const shown = (bigFinding.body.match(/^- src\/file/gm) ?? []).length;
  expect(shown).toBeGreaterThan(0);
  expect(shown).toBeLessThan(n); // the limit was actually hit
  const shownPaths = bigFinding.body.match(/^- src\/file\d+/gm)!;
  expect(shownPaths).toEqual([...shownPaths].sort());
  // Locations are shown in sorted order up to the cap: the last shown is present, the next is not.
  expect(bigFinding.body).toContain(`- src/file${String(shown - 1).padStart(3, '0')}.ts:1: `);
  expect(bigFinding.body).not.toContain(`- src/file${String(shown).padStart(3, '0')}.ts:1: `);
  expect(bigFinding.body).toContain(`- …and ${n - shown} more locations`); // shown + announced = n
  // And showing one more location would push the final body (marker included) over the limit.
  const nextLine = `- src/file${String(shown).padStart(3, '0')}.ts:1: ${'x'.repeat(279)}`;
  const moreDelta = `- …and ${n - shown - 1} more locations`.length - `- …and ${n - shown} more locations`.length;
  const withNext = final.length + nextLine.length + 1 + moreDelta;
  expect(withNext).toBeGreaterThan(60000);
  expect(withNext - (final.length - bigFinding.body.length)).toBeLessThanOrEqual(60000); // only the marker makes it not fit

  const fitFinding = findings[2]!;
  expect(`${fitFinding.body}\n\n${marker('sonarqube', fitFinding.fingerprints[0]!)}`).toHaveLength(60000);
  expect(fitFinding.body).toContain('\n- b:1: m\n');
  expect(fitFinding.body).not.toContain('more location');
  const over = findings[3]!;
  expect(`${over.body}\n\n${marker('sonarqube', over.fingerprints[0]!)}`.length).toBeLessThanOrEqual(60000);
  expect(over.body).toContain('- …and 2 more locations');
});

// The command: real reader, planner and filer; a fetch stub and a recording fake `gh`. No network.

const REPO = 'owner/repo';
const ghUrl = (n: number) => `https://github.com/owner/repo/issues/${n}`;

function makeGh(reply: (argv: string[], n: number) => Partial<GhResult> = () => ({})) {
  const calls: Array<{ argv: string[]; stdin?: string }> = [];
  const gh: Gh = (argv, stdin) => {
    calls.push({ argv, stdin });
    return { stdout: '', stderr: '', code: 0, ...reply(argv, calls.length) };
  };
  return { gh, calls };
}
const createCalls = <C extends { argv: string[] }>(calls: C[]) => calls.filter((c) => c.argv[0] === 'issue');
const apiPages = (items: Array<{ body: string; state?: string }>) =>
  JSON.stringify([items.map((it, i) => ({ number: i + 1, state: it.state ?? 'open', body: it.body }))]);
const okGh = (filed: Array<{ body: string; state?: string }> = []) =>
  makeGh((argv, n) => (argv[0] === 'api' ? { stdout: apiPages(filed) } : { stdout: ghUrl(n) }));

/** The reader fingerprint of a single-location rule (component `PROJECT:src/<rule>.ts`, line 1). */
const fpOf = (rule: string) => createHash('sha256').update([rule, `src/${rule}.ts:1`].join('\n')).digest('hex');
/** One SonarQube page, one issue per rule at `src/<rule>.ts:1`, in the given input order. `extra` is merged. */
const rulesFetch = (names: string[], project = PROJECT, extra: object = {}) =>
  stub({ 1: page(names.length, names.map((rule, i) => ({ ...issue({ key: `k${i}`, rule, component: `${project}:src/${rule}.ts` }), ...extra }))) });

type CmdOpts = { token?: string; project?: string; repo?: string; confirm?: string };
const runCmd = (fetch: ReturnType<typeof stub>['fetch'], gh: Gh, { token = TOKEN, project = PROJECT, repo = REPO, confirm }: CmdOpts = {}) =>
  runSonarqube({ project, repo, confirm }, { fetch, env: { SONAR_TOKEN: token }, gh });

/** Runs `fn` with every console sink captured, returning the output and the result or error. */
async function captured<T>(fn: () => Promise<T>): Promise<{ output: string; result?: T; error?: Error }> {
  const printed: string[] = [];
  const sink = (...a: unknown[]) => void printed.push(a.map(String).join(' '));
  const spies = [vi.spyOn(console, 'log').mockImplementation(sink), vi.spyOn(console, 'error').mockImplementation(sink)];
  const done = (r: { result?: T; error?: Error }) => ({ output: printed.join('\n'), ...r });
  try {
    return done({ result: await fn() });
  } catch (e) {
    return done({ error: e as Error });
  } finally {
    for (const s of spies) s.mockRestore();
  }
}
const idOf = (output: string) => output.match(/batch id: ([0-9a-f]{12})/)?.[1] ?? '';
const ruleOf = (title: string) => title.split(' ')[3];

// Criterion 1
it('previews by default and files only the confirmed batch', async () => {
  // 12 rules out of order, one filed as a closed issue: the preview keeps 10 in rule order, 1 overflows.
  const twelve = Array.from({ length: 12 }, (_, i) => `r${String(i).padStart(2, '0')}`);
  const shuffled = [...twelve].reverse();
  {
    const { gh, calls } = okGh([{ body: marker('sonarqube', fpOf('r00')), state: 'closed' }]);
    const { output, result } = await captured(() => runCmd(rulesFetch(shuffled).fetch, gh));
    expect(result?.plan.toFile.map((f) => ruleOf(f.title))).toEqual(twelve.slice(1, 11)); // r01..r10, sorted
    expect(result?.plan.overflow.map((f) => ruleOf(f.title))).toEqual(['r11']);
    expect(result?.plan.duplicates.map((f) => ruleOf(f.title))).toEqual(['r00']); // the closed issue counts as filed
    expect(calls.map((c) => c.argv[0])).toEqual(['api']); // listFiled only, no create without --confirm
    expect(calls[0]!.argv.join(' ')).toContain('state=all'); // open and closed issues are listed
    expect(output).toContain(`10 to file in ${REPO}`); // 10 kept
    expect(output).toContain('labels source:sonarqube, kind:debt');
    expect(output).toMatch(/batch id: [0-9a-f]{12}/);
  }

  // Preview the same 12-rule batch (r00 filed) to get the reviewed id and its replay command.
  const filed12 = [{ body: marker('sonarqube', fpOf('r00')) }];
  const preview = await captured(() => runCmd(rulesFetch(shuffled).fetch, okGh(filed12).gh));
  const goodId = idOf(preview.output);
  expect(goodId).toMatch(/^[0-9a-f]{12}$/);
  expect(preview.output).toContain(marker('sonarqube', fpOf('r01'))); // the first kept rule's marker
  expect(preview.output).toContain(
    `to file: node --import ./scripts/load-env.ts scripts/findings/sonarqube.ts --project ${PROJECT} --repo ${REPO} --confirm ${goodId}`,
  );

  // The confirmed id files exactly r01..r10 in rule order, with both labels; not r11 nor the filed r00.
  {
    const { gh, calls } = okGh(filed12);
    const { output, result } = await captured(() => runCmd(rulesFetch(shuffled).fetch, gh, { confirm: goodId }));
    const creates = createCalls(calls);
    expect(creates).toHaveLength(10);
    for (const [i, c] of creates.entries()) {
      const rule = twelve[i + 1]!; // r01..r10
      expect(c.stdin).toContain(marker('sonarqube', fpOf(rule))); // body carries the dedup marker
      expect(c.argv).toEqual(['issue', 'create', '-R', REPO, '--title', `chore: resolve SonarQube ${rule} at 1 locations`,
        '--body-file', '-', '--label', 'source:sonarqube', '--label', 'kind:debt']);
    }
    expect(result?.urls).toEqual(creates.map((_, i) => ghUrl(i + 2))); // one URL per create, printed
    for (const url of result!.urls) expect(output).toContain(url);
  }

  // A wrong id files nothing.
  {
    const { gh, calls } = okGh(filed12);
    const { error } = await captured(() => runCmd(rulesFetch(shuffled).fetch, gh, { confirm: 'deadbeef0000' }));
    expect(error?.message).toMatch(/not confirmed/);
    expect(createCalls(calls)).toHaveLength(0);
  }

  // An id made stale by a new rule 'aaa' that sorts first (so r10 drops out of the kept ten) files nothing.
  {
    const { gh, calls } = okGh(filed12);
    const { error } = await captured(() => runCmd(rulesFetch(['aaa', ...shuffled]).fetch, gh, { confirm: goodId }));
    expect(error?.message).toMatch(/not confirmed/);
    expect(createCalls(calls)).toHaveLength(0);
  }

  // The CLI forwards every flag, --confirm included, and refuses a repeated, unknown or stray value.
  const args = ['--project', PROJECT, '--repo', REPO];
  expect(parseCli([...args, '--confirm', 'abc'])).toEqual({ project: PROJECT, repo: REPO, confirm: 'abc' });
  for (const bad of [[...args, '--project', `p-${TOKEN}`], [...args, 'extra'], [...args, '--confirm'], [...args, '--confirm', ''], [...args, '--x', '1'], args.slice(2)]) {
    expect(parseCli(bad), bad.join(' ')).toBeUndefined();
  }

  // The token never reaches a thrown message or the console. Each case asserts its own structure.
  const spaced = 'sqa secret value'; // a token with spaces: redaction misses a tab-separated copy
  const tokenCases: Array<() => Promise<{ output: string; error?: Error; noGh?: boolean; calls: Array<{ argv: string[] }>; token?: string }>> = [
    // a fake gh echoing the token in an error: the filer redacts it because it is passed as a secret.
    async () => {
      const { gh, calls } = makeGh((argv) => (argv[0] === 'api' ? { code: 1, stderr: `gh denied for ${TOKEN}` } : {}));
      const { output, error } = await captured(() => runCmd(rulesFetch(['r']).fetch, gh));
      expect(error?.message).toContain('***'); // fails if the filer gets secrets: {}
      return { output, error, calls };
    },
    // a fetch that rejects with the token in its message: the reported reader error omits it, no gh call.
    async () => {
      const { gh, calls } = okGh();
      const { output, error } = await captured(() => runCmd(stub({ 1: { throws: new Error(`connect failed for ${TOKEN}`) } }).fetch, gh));
      expect(error?.message).toContain('***');
      return { output, error, noGh: true, calls };
    },
    // a reader error carrying the URL-encoded token: the reader redacts only the raw and JSON forms, so the
    // command's own mask is what hides it (fails if runSonarqube drops its .catch(mask)).
    async () => {
      const { gh, calls } = okGh();
      const fetch = stub({ 1: { throws: new Error('connect failed for fixture%2Btoken') } }).fetch;
      const { output, error } = await captured(() => runCmd(fetch, gh, { token: 'fixture+token' }));
      expect(error?.message).toContain('***');
      return { output, error, noGh: true, calls, token: 'fixture+token' };
    },
    // a reader finding whose body carries the raw token: the reader redacts the token but not its
    // tab-separated copy, which the control-character cleanup then turns back into the raw token.
    async () => {
      const { gh, calls } = okGh();
      const fetch = rulesFetch(['r'], PROJECT, { message: spaced.replaceAll(' ', '\t') }).fetch;
      const { output, error } = await captured(() => runCmd(fetch, gh, { token: spaced }));
      expect(error?.message).toMatch(/a finding contains/);
      return { output, error, noGh: true, calls, token: spaced };
    },
    // a rule carrying the URL-encoded token, which the reader does not redact: only the title shows it.
    async () => {
      const { gh, calls } = okGh();
      const fetch = rulesFetch(['r-fixture%2Btoken'], PROJECT, { component: `${PROJECT}:src/a.ts` }).fetch;
      const { output, error } = await captured(() => runCmd(fetch, gh, { token: 'fixture+token' }));
      expect(error?.message).toMatch(/a finding contains/);
      return { output, error, noGh: true, calls, token: 'fixture+token' };
    },
    // a token equal to the finding fingerprint: it never appears in the title or body, but the filer would
    // print and post it in the marker, so the run stops before planning.
    async () => {
      const { gh, calls } = okGh();
      const { output, error } = await captured(() => runCmd(rulesFetch(['r']).fetch, gh, { token: fpOf('r') }));
      expect(error?.message).toMatch(/a finding contains/);
      return { output, error, noGh: true, calls, token: fpOf('r') };
    },
    // a --project or --repo value that contains the token stops the run before any gh call. The routes are
    // healthy for that project, so without the guard the run would reach listFiled and the preview.
    ...(['project', 'repo'] as const).map((key) => async () => {
      const project = key === 'project' ? `${PROJECT}-${TOKEN}` : PROJECT;
      const repo = key === 'repo' ? `owner/${TOKEN}` : REPO;
      const { gh, calls } = okGh();
      const { output, error } = await captured(() => runCmd(rulesFetch(['r'], project).fetch, gh, { project, repo }));
      expect(error?.message, key).toMatch(/--project or --repo/);
      return { output, error, noGh: true, calls };
    }),
    // a whitespace-padded SONAR_TOKEN: the reader redacts the trimmed token and the filer hides it in gh errors.
    async () => {
      const { gh, calls } = makeGh((argv) => (argv[0] === 'api' ? { code: 1, stderr: `gh denied for ${TOKEN}` } : {}));
      const { output, error } = await captured(() => runCmd(rulesFetch(['r'], PROJECT, { message: `key=${TOKEN}` }).fetch, gh, { token: ` ${TOKEN}\n` }));
      expect(error?.message).toMatch(/gh .*denied for \*\*\*/);
      return { output, error, calls };
    },
    // a successful preview whose raw reader input carries the token in a field the finding never copies.
    async () => {
      const { gh, calls } = okGh();
      const { output, error } = await captured(() => runCmd(rulesFetch(['r'], PROJECT, { key: TOKEN }).fetch, gh));
      expect(error).toBeUndefined();
      expect(output).toContain('batch id:');
      return { output, error, calls };
    },
    // a successful create whose URL contains the token, raw and percent-encoded: printed with *** in place.
    async () => {
      const id = idOf((await captured(() => runCmd(rulesFetch(['r']).fetch, okGh().gh))).output);
      const { gh, calls } = makeGh((argv, n) =>
        argv[0] === 'api' ? { stdout: apiPages([]) } : { stdout: `https://github.com/${TOKEN}/x/issues/${n}` });
      const { output, result } = await captured(() => runCmd(rulesFetch(['r']).fetch, gh, { confirm: id }));
      expect(result?.urls).toEqual(['https://github.com/***/x/issues/2']);
      expect(output).toContain('https://github.com/***/x/issues/2');
      const plus = makeGh((argv, n) => (argv[0] === 'api' ? { stdout: apiPages([]) } : { stdout: `https://github.com/fixture%2Btoken/x/issues/${n}` }));
      const encoded = await captured(() => runCmd(rulesFetch(['r']).fetch, plus.gh, { token: 'fixture+token', confirm: id }));
      expect(encoded.result?.urls).toEqual(['https://github.com/***/x/issues/2']);
      expect(encoded.output).not.toMatch(/fixture(\+|%2B)token/);
      return { output: output + encoded.output, calls };
    },
    // a failing create after one created URL: the error lists that URL and echoes stderr, both redacted.
    async () => {
      const id = idOf((await captured(() => runCmd(rulesFetch(['a1', 'a2']).fetch, okGh().gh))).output);
      const { gh, calls } = makeGh((argv, n) => argv[0] === 'api' ? { stdout: apiPages([]) }
        : n === 2 ? { stdout: 'https://github.com/fixture%2btoken/x/issues/2' } : { code: 1, stderr: 'denied for fixture+token' });
      const { output, error } = await captured(() => runCmd(rulesFetch(['a1', 'a2']).fetch, gh, { token: 'fixture+token', confirm: id }));
      expect(error?.message).toBe('gh issue create failed (exit 1): denied for ***; created so far: https://github.com/***/x/issues/2');
      return { output, error, calls, token: 'fixture+token' };
    },
  ];
  for (const scenario of tokenCases) {
    const { output, error, noGh, calls, token = TOKEN } = await scenario();
    for (const t of [error?.message ?? '', output]) {
      expect(t).not.toContain(token);
      expect(t).not.toContain(encodeURIComponent(token));
    }
    if (noGh) {
      expect(error).toBeDefined();
      expect(calls).toHaveLength(0);
    }
  }
});

// Criterion 2
it('a failed read makes no gh call', async () => {
  const valid = page(1, [issue()]).body;
  const cases: Array<{ name: string; pages: Record<number, Reply>; re: RegExp }> = [
    { name: 'a failed request', pages: { 1: { status: 500, body: valid } }, re: /request failed with status 500/ },
    { name: 'a changed paging.total', pages: { 1: page(2, [issue({ key: 'a' })]), 2: page(3, [issue({ key: 'b' })]) }, re: /changed its total between pages/ },
  ];
  for (const c of cases) {
    const { gh, calls } = okGh();
    const { error } = await captured(() => runCmd(stub(c.pages).fetch, gh));
    expect(error?.message, c.name).toMatch(c.re);
    expect(calls, c.name).toHaveLength(0); // the read stops before the first gh call
  }
});

// Criterion 3
it('make target and docs', () => {
  const root = resolve(import.meta.dirname, '../../..');
  const makeOut = (extra: string[]) =>
    execFileSync('make', ['-n', 'sonar-issues', 'PROJECT=proj', 'REPO=owner/repo', ...extra], {
      cwd: root,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '' }, // a clean env: no inherited PROJECT/CONFIRM/MAKEFLAGS
    });
  const base = /node --import \.\/scripts\/load-env\.ts scripts\/findings\/sonarqube\.ts --project 'proj' --repo 'owner\/repo'(\s|$)/;
  for (const c of [{ name: 'preview', extra: [] as string[], confirm: false }, { name: 'confirm', extra: ['CONFIRM=abc123def456'], confirm: true }]) {
    const out = makeOut(c.extra);
    expect(out, c.name).toMatch(base);
    if (c.confirm) expect(out, c.name).toContain("--confirm 'abc123def456'");
    else expect(out, c.name).not.toContain('--confirm');
  }

  const full = readFileSync(resolve(root, 'docs/quality-lab.md'), 'utf8');
  const start = full.indexOf('## SonarQube');
  expect(start).toBeGreaterThanOrEqual(0); // the section exists
  const docs = full.slice(start); // only the SonarQube section, so GlitchTip's bullets do not satisfy these
  for (const needle of [
    'sonar-issues', 'PROJECT=<key>', 'REPO=<owner/name>', 'CONFIRM=<batch id>', // target and variables
    'in `SONAR_TOKEN`', 'An authenticated `gh`', // the prerequisites
    'The labels `source:sonarqube` and `kind:debt` in `REPO`',
    'not part of this repository', 'analysed', // a separate SonarQube with the project analysed
    'SonarQube project per GitHub repository', 'no two filing runs at once',
  ]) {
    expect(docs, needle).toContain(needle);
  }
});
