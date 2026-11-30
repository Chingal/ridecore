import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { marker } from '../../../scripts/findings/github.ts';
import { readSonarqube } from '../../../scripts/findings/sonarqube.ts';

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
