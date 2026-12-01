import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { parseCli, readGlitchtip, runGlitchtip } from '../../../scripts/findings/glitchtip.ts';
import { marker } from '../../../scripts/findings/github.ts';
import type { Gh, GhResult } from '../../../scripts/findings/github.ts';

const TOKEN = 'glitch-secret-token-123';
const BASE = 'http://127.0.0.1:8000';
const H = (c: string) => c.repeat(32); // a 32-char hash id
const JWT = ['eyJ' + 'hbGciOiJub25lIn0', 'eyJzdWIiOiJ4In0', 'c2ln'].join('.'); // built at run time, so scanners see no token

type Route = { status?: number; body?: unknown; raw?: string; link?: string } | 'reject';
/** One shared fetch stub: a map from URL to its reply (or `'reject'`), recording every call. */
function makeFetch(routes: Record<string, Route>) {
  const calls: Array<{ url: string; headers?: Record<string, string>; redirect?: string }> = [];
  const fetch = (url: string, init?: { headers?: Record<string, string>; redirect?: 'error' }) => {
    calls.push({ url, headers: init?.headers, redirect: init?.redirect });
    const route = routes[url];
    if (route === undefined) return Promise.reject(new Error(`no stub route for ${url}`));
    if (route === 'reject') return Promise.reject(new Error(`network is down while calling ${url} with ${TOKEN}`));
    const { status = 200, body = [], raw, link } = route;
    return Promise.resolve(new Response(raw ?? JSON.stringify(body), { status, headers: link ? { Link: link } : {} }));
  };
  return { fetch, calls };
}

const issuesUrl = (root = BASE, suffix = '', org = 'acme', project = 'web') =>
  `${root}/api/0/projects/${org}/${project}/issues/?query=is:unresolved${suffix}`;
const hashesUrl = (id: string, root = BASE, suffix = '', org = 'acme') => `${root}/api/0/organizations/${org}/issues/${id}/hashes/${suffix}`;
const link = (prevResults: string, next?: string, nextResults = 'true') =>
  `<${BASE}/prev>; rel="previous"; results="${prevResults}"` + (next ? `, <${next}>; rel="next"; results="${nextResults}"` : '');
const run = (env: NodeJS.ProcessEnv, fetch: ReturnType<typeof makeFetch>['fetch'], org = 'acme', project = 'web') =>
  readGlitchtip({ org, project }, { fetch, env });
const failure = (p: Promise<unknown>) => p.then(() => expect.unreachable('expected a rejection'), (e: unknown) => e as Error);
const oneIssue = (title: string) =>
  makeFetch({ [issuesUrl()]: { body: [{ id: '1', title }] }, [hashesUrl('1')]: { body: [{ id: H('a') }] } });

// Criterion 1
it('reads issues and hashes across pages', async () => {
  // Two pages on both endpoints; the first page's `previous` has results="false"; the last `next` stops,
  // also when an extension parameter named `x-results` says "true". The custom base uses relative links.
  const cases = [
    { label: 'default base', custom: undefined, org: 'acme', project: 'web', rel: false },
    { label: 'custom base', custom: 'https://glitch.example.com', org: 'demo-org', project: 'api-2', rel: true },
  ];
  for (const { label, custom, org, project, rel } of cases) {
    const root = custom ?? BASE;
    const i1 = issuesUrl(root, '', org, project);
    const i2 = issuesUrl(root, '&cursor=p2', org, project);
    const h1 = hashesUrl('1', root, '', org);
    const h1b = hashesUrl('1', root, '?cursor=h2', org);
    const issue = (id: string) => ({ id, title: `boom ${id}`, level: 'error', count: '2', firstSeen: 'T0', lastSeen: 'T1' });
    const stop = `, <${i1}&cursor=end>; rel="next"; x-results="true"; results="false"`;
    const next2 = rel ? '<?query=is:unresolved&cursor=p2>; rel = "next"; results = "true"' : `<${i2}>; rel="next"; results="true"`;
    const { fetch, calls } = makeFetch({
      [i1]: { body: [issue('1')], link: `${link('false')}, ${next2}` },
      [i2]: { body: [issue('2')], link: link('true') + stop },
      [h1]: { body: [{ id: H('a') }], link: link('false', rel ? '?cursor=h2' : h1b) },
      [h1b]: { body: [{ id: H('b') }], link: link('true', `${h1}?cursor=end`, 'false') },
      [hashesUrl('2', root, '', org)]: { body: [{ id: H('c') }] },
    });
    const env = custom ? { GLITCHTIP_TOKEN: TOKEN, GLITCHTIP_URL: `${custom}/` } : { GLITCHTIP_TOKEN: TOKEN };
    const findings = await run(env, fetch, org, project);
    expect(findings.map((f) => f.fingerprints), label).toEqual([[H('a'), H('b')], [H('c')]]);
    expect(calls.map((c) => c.url), label).toEqual([i1, i2, h1, h1b, hashesUrl('2', root, '', org)]);
    expect(calls.every((c) => c.headers?.authorization === `Bearer ${TOKEN}` && c.redirect === 'error'), label).toBe(true);
  }

  // A next link to another host, port or scheme is an error, and the token never leaves the origin.
  for (const other of ['http://evil.example.com/x', 'http://127.0.0.1:8001/x', 'https://127.0.0.1:8000/x', 'blob:http://127.0.0.1:8000/x']) {
    const { fetch, calls } = makeFetch({ [issuesUrl()]: { body: [], link: link('false', other) }, [other]: { body: [] } });
    await expect(run({ GLITCHTIP_TOKEN: TOKEN }, fetch), other).rejects.toThrow(/page 2: next link points to another origin/);
    expect(calls.map((c) => c.url), other).toEqual([issuesUrl()]);
  }

  // A missing token stops the read before any request.
  for (const env of [{}, { GLITCHTIP_TOKEN: ' ' }]) {
    const noToken = makeFetch({});
    await expect(run(env, noToken.fetch)).rejects.toThrow(/GLITCHTIP_TOKEN/);
    expect(noToken.calls).toEqual([]);
  }
});

// Criterion 2
it('bad input stops the read with no findings', async () => {
  const issues2 = issuesUrl(BASE, '&cursor=p2');
  const hashes2 = hashesUrl('7', BASE, '?cursor=h2');
  const one = (hashes: Route) => ({ [issuesUrl()]: { body: [{ id: '7', title: 'x' }] }, [hashesUrl('7')]: hashes });
  const cases: Array<{ name: string; routes: Record<string, Route>; re: RegExp; env?: NodeJS.ProcessEnv }> = [
    {
      name: 'a non-string id in a later page and row',
      routes: {
        [issuesUrl()]: { body: [{ id: '5' }], link: link('false', issues2) },
        [issues2]: { body: [{ id: '6' }, { id: 42 }] },
        [hashesUrl('5')]: { body: [{ id: H('a') }] },
        [hashesUrl('6')]: { body: [{ id: H('b') }] },
      },
      re: /issues\/ page 2 row 2: issue id is not a string/,
    },
    { name: 'missing hashes', routes: one({ body: [] }), re: /issue 7: no hashes/ },
    { name: 'a hash row without an id', routes: one({ body: [{}] }), re: /issue 7: .*32 lowercase hex/ },
    { name: 'an empty hash', routes: one({ body: [{ id: '' }] }), re: /issue 7: .*32 lowercase hex/ },
    { name: 'an uppercase hash', routes: one({ body: [{ id: H('A') }] }), re: /issue 7: .*32 lowercase hex/ },
    { name: 'a non-hex lowercase hash', routes: one({ body: [{ id: 'g' + '0'.repeat(31) }] }), re: /issue 7: .*32 lowercase hex/ },
    { name: 'a 31-character hash', routes: one({ body: [{ id: H('a').slice(1) }] }), re: /issue 7: .*32 lowercase hex/ },
    {
      name: 'a bad hash on a later page',
      routes: { ...one({ body: [{ id: H('a') }], link: link('false', hashes2) }), [hashes2]: { body: [{ id: 'ZZZZ' }] } },
      re: /issue 7: .*32 lowercase hex/,
    },
    {
      name: 'a failed request on a later page',
      routes: { ...one({ body: [{ id: H('a') }], link: link('false', hashes2) }), [hashes2]: { status: 500 } },
      re: /issues\/7\/hashes\/ page 2: request failed with status 500/,
    },
    {
      name: 'an issue id equal to the token',
      env: { GLITCHTIP_TOKEN: 'fixture+token' },
      routes: { [issuesUrl()]: { body: [{ id: 'fixture+token' }] }, [hashesUrl('fixture%2Btoken')]: { body: [] } },
      re: /issue \*\*\*: no hashes/,
    },
    {
      name: 'a percent-encoded token in a failed endpoint',
      env: { GLITCHTIP_TOKEN: 'fixture+token' },
      routes: { [issuesUrl()]: { body: [{ id: 'fixture+token' }] }, [hashesUrl('fixture%2Btoken')]: { status: 404 } },
      re: /issues\/\*\*\*\/hashes\/ page 1: request failed with status 404/,
    },
    { name: 'a non-JSON body', routes: { [issuesUrl()]: { raw: `sorry, ${TOKEN} is invalid` } }, re: /web\/issues\/ page 1: response is not an array/ },
    { name: 'a fetch that rejects with the token', routes: { [issuesUrl()]: 'reject' }, re: /web\/issues\/ page 1: request failed$/ },
  ];

  for (const c of cases) {
    const env = c.env ?? { GLITCHTIP_TOKEN: TOKEN };
    const err = await failure(run(env, makeFetch(c.routes).fetch));
    expect(err.message, c.name).toMatch(c.re);
    for (const t of [env.GLITCHTIP_TOKEN!, encodeURIComponent(env.GLITCHTIP_TOKEN!)]) expect(err.message, c.name).not.toContain(t);
    expect(err.cause, c.name).toBeUndefined(); // a cause would carry the raw, token-bearing message
  }
});

// Criterion 3
it('builds public findings', async () => {
  const SENTINEL = 'PRIVATE-SENTINEL-value';
  const issue = {
    id: '42',
    title: 'Error "x" at https://a.co/1 for a@b.co n 123456',
    level: 'warning',
    count: 7,
    firstSeen: 'F0',
    lastSeen: 'L9\n\n## `@user` Injected',
    culprit: SENTINEL,
    shortId: SENTINEL,
    permalink: SENTINEL,
    metadata: { value: SENTINEL },
  };
  const { fetch } = makeFetch({
    [issuesUrl()]: { body: [issue] },
    [hashesUrl('42')]: { body: [{ id: H('a'), latestEvent: { message: SENTINEL } }, { id: H('b') }] },
  });
  const [f] = await run({ GLITCHTIP_TOKEN: TOKEN }, fetch);
  const masked = 'Error … at … for …';
  expect(f?.source).toBe('glitchtip');
  expect(f?.fingerprints).toEqual([H('a'), H('b')]);
  expect(f?.title).toBe(`fix: ${masked}`);
  const sections = ['Why it matters', 'Done when', 'How we check', 'Evidence', 'Effort / cost of delay'];
  expect(f?.body.match(/^## .*$/gm)).toEqual(sections.map((s) => `## ${s}`)); // exactly these five
  for (const value of [`\`${masked}\``, '`warning`', 'Seen 7 time(s); first F0, last L9userInjected.']) {
    expect(f?.body, value).toContain(value);
  }
  expect(`${f?.title}${f?.body}`).not.toContain(SENTINEL);
  expect(f?.body).not.toMatch(/a@b\.co|a\.co|123456|"x"|42|\bn\b/); // nor the raw title, nor the issue id

  // The title is an allowlist: exception types and fixed error words stay, any other run becomes one `…`.
  const leaky = `TypeError: cannot connect to DB.INTERNAL.EXAMPLE \u201cprivate value\u201d maria@example.test 10.0.0.12 ${JWT}`;
  const titleCases: Array<[string, string]> = [
    [leaky, 'TypeError: cannot connect to …'],
    ["Cannot read properties of undefined (reading 'x')", 'Cannot read properties of undefined …'],
    ['ValidationException: Invalid value "secret" at /home/maria, key: abc1 found', 'ValidationException: Invalid value … at … key: … found'],
    ['mariaError: Bearer abc123 timed out', '… timed out'],
    ['NotFoundError: rider SecretValueError missing', 'NotFoundError: … missing'],
    ['  ', '…'],
    ['Failure\n\n## Extra section', 'Failure …'],
    [`${'error '.repeat(30)}`, 'error '.repeat(20).trimEnd()],
    [`error "${'z'.repeat(300)}" ${'a'.repeat(200_000)}`, 'error …'],
  ];
  for (const [raw, expected] of titleCases) {
    const [g] = await run({ GLITCHTIP_TOKEN: TOKEN }, oneIssue(raw).fetch);
    expect(g?.title, raw.slice(0, 24)).toBe(`fix: ${expected}`);
    expect(g?.body.match(/^## /gm), raw.slice(0, 24)).toHaveLength(5);
    expect(g?.body, raw.slice(0, 24)).toContain(`The error \`${expected}\` no longer occurs.`);
  }
  for (const secret of ['DB.INTERNAL', 'INTERNAL.EXAMPLE', 'private value', 'maria', '10.0.0.12', JWT]) {
    const [g] = await run({ GLITCHTIP_TOKEN: TOKEN }, oneIssue(leaky).fetch);
    expect(`${g?.title}${g?.body}`, secret).not.toContain(secret);
  }
});

// The command (#46): the real planner and filer of github.ts, with one fake `gh` that records every call.

const REPO = 'owner/repo';
const ghUrl = (n: number) => `https://github.com/owner/repo/issues/${n}`;
const hex = (n: number) => n.toString(16).padStart(32, '0'); // a valid 32-char lowercase hex hash id

/** Fake `gh`: records argv and stdin, answers with `reply(argv, callNumber)` over the defaults. */
function makeGh(reply: (argv: string[], n: number) => Partial<GhResult> = () => ({})) {
  const calls: Array<{ argv: string[]; stdin?: string }> = [];
  const gh: Gh = (argv, stdin) => {
    calls.push({ argv, stdin });
    return { stdout: '', stderr: '', code: 0, ...reply(argv, calls.length) };
  };
  return { gh, calls };
}
const createCalls = <C extends { argv: string[] }>(calls: C[]) => calls.filter((c) => c.argv[0] === 'issue');
/** A `gh api --slurp` page carrying the already-filed marker bodies; `gh issue create` returns an issue URL. */
const apiPages = (filed: string[]) => JSON.stringify([filed.map((body, i) => ({ number: i + 1, body }))]);
const okGh = (filed: string[] = []) =>
  makeGh((argv, n) => (argv[0] === 'api' ? { stdout: apiPages(filed) } : { stdout: ghUrl(n) }));

const gIssue = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, title: 'boom', level: 'error', count: '1', firstSeen: 'T0', lastSeen: 'T1', ...extra });
/** A fetch stub serving GlitchTip issues and their hashes, one finding per issue. */
const glitchFetch = (issues: Array<{ id: string; hashes: string[]; extra?: Record<string, unknown> }>) => {
  const routes: Record<string, Route> = { [issuesUrl()]: { body: issues.map((is) => gIssue(is.id, is.extra)) } };
  for (const is of issues) routes[hashesUrl(is.id)] = { body: is.hashes.map((h) => ({ id: h })) };
  return makeFetch(routes);
};
/** One healthy issue served for a given org/project, so a bad-arg case reaches `gh` without the guard. */
const argFetch = (org: string, project: string) =>
  makeFetch({ [issuesUrl(BASE, '', org, project)]: { body: [gIssue('1')] }, [hashesUrl('1', BASE, '', org)]: { body: [{ id: hex(1) }] } });

const runCmd = (
  fetch: ReturnType<typeof makeFetch>['fetch'],
  gh: Gh,
  { token = TOKEN, org = 'acme', project = 'web', repo = REPO, confirm }:
    { token?: string; org?: string; project?: string; repo?: string; confirm?: string } = {},
) => runGlitchtip({ org, project, repo, confirm }, { fetch, env: { GLITCHTIP_TOKEN: token }, gh });

/** Runs `fn` with every console sink and stderr captured, returning the output and the result or error. */
async function captured<T>(fn: () => Promise<T>): Promise<{ output: string; result?: T; error?: Error }> {
  const printed: string[] = [];
  const sink = (...a: unknown[]) => void printed.push(a.map(String).join(' '));
  const spies = [vi.spyOn(console, 'log').mockImplementation(sink), vi.spyOn(console, 'error').mockImplementation(sink)];
  let result: T | undefined;
  let error: Error | undefined;
  try {
    result = await fn();
  } catch (e) {
    error = e as Error;
  } finally {
    for (const s of spies) s.mockRestore();
  }
  return { output: printed.join('\n'), result, error };
}
const idOf = (output: string) => output.match(/batch id: ([0-9a-f]{12})/)?.[1] ?? '';

// Criterion 1
it('previews by default and files only the confirmed batch', async () => {
  // 11 new findings: the preview keeps 10, shows one as overflow, and files nothing (only the listing gh call).
  {
    const eleven = Array.from({ length: 11 }, (_, i) => ({ id: String(i + 1), hashes: [hex(i + 1)] }));
    const { gh, calls } = okGh();
    const { output, result } = await captured(() => runCmd(glitchFetch(eleven).fetch, gh));
    expect(result?.plan.toFile).toHaveLength(10);
    expect(result?.plan.overflow).toHaveLength(1);
    expect(calls.map((c) => c.argv[0])).toEqual(['api']); // listFiled only
    expect(createCalls(calls)).toHaveLength(0); // no create without --confirm
    expect(output).toContain('overflow:');
    expect(output).toMatch(/batch id: [0-9a-f]{12}/);
  }

  // The confirmed id files one issue per finding, each with both labels in a fixed order.
  const two = [{ id: '1', hashes: [hex(1)] }, { id: '2', hashes: [hex(2)] }];
  const preview = await captured(() => runCmd(glitchFetch(two).fetch, okGh().gh));
  const goodId = idOf(preview.output);
  expect(goodId).toMatch(/^[0-9a-f]{12}$/);
  // The preview carries the reader's finding text plus the repository, labels, id and replay command.
  expect(preview.output).toContain('2 to file in owner/repo with labels source:glitchtip, kind:bug');
  expect(preview.output).toContain('### fix: …');
  expect(preview.output).toContain(marker('glitchtip', hex(1)));
  expect(preview.output).toContain(`to file: node --import ./scripts/load-env.ts scripts/findings/glitchtip.ts --org acme --project web --repo owner/repo --confirm ${goodId}`);
  {
    const { gh, calls } = okGh();
    const { output, result } = await captured(() => runCmd(glitchFetch(two).fetch, gh, { confirm: goodId }));
    const creates = createCalls(calls);
    expect(creates).toHaveLength(2);
    for (const [i, c] of creates.entries()) {
      expect(c.stdin).toContain(marker('glitchtip', hex(i + 1))); // the body carries the dedup marker
      expect(c.argv).toEqual(['issue', 'create', '-R', REPO, '--title', 'fix: …', '--body-file', '-', '--label', 'source:glitchtip', '--label', 'kind:bug']);
    }
    expect(result?.urls).toEqual([ghUrl(2), ghUrl(3)]);
    expect(output).toContain(ghUrl(2)); // the created issue URLs are printed
    expect(output).toContain(ghUrl(3));
  }

  // A wrong id files nothing.
  {
    const { gh, calls } = okGh();
    const { error } = await captured(() => runCmd(glitchFetch(two).fetch, gh, { confirm: 'deadbeef0000' }));
    expect(error?.message).toMatch(/not confirmed/);
    expect(createCalls(calls)).toHaveLength(0);
  }

  // An id made stale by a new finding placed before the kept ones (the kept set changes) files nothing.
  {
    const stale = [{ id: '0', hashes: [hex(99)] }, ...two];
    const { gh, calls } = okGh();
    const { error } = await captured(() => runCmd(glitchFetch(stale).fetch, gh, { confirm: goodId }));
    expect(error?.message).toMatch(/not confirmed/);
    expect(createCalls(calls)).toHaveLength(0);
  }

  // A finding is skipped when ANY of its hashes is already filed (here the second hash).
  {
    const issues = [{ id: '1', hashes: [hex(1), hex(2)] }, { id: '2', hashes: [hex(3)] }];
    const { gh } = okGh([marker('glitchtip', hex(2))]);
    const { result } = await captured(() => runCmd(glitchFetch(issues).fetch, gh));
    expect(result?.plan.toFile.map((f) => f.fingerprints)).toEqual([[hex(3)]]);
    expect(result?.plan.duplicates.map((f) => f.fingerprints)).toEqual([[hex(1), hex(2)]]);
  }

  // The CLI forwards every flag, --confirm included, and refuses a repeated, unknown or stray value.
  const args = ['--org', 'acme', '--project', 'web', '--repo', REPO];
  expect(parseCli([...args, '--confirm', 'abc'])).toEqual({ org: 'acme', project: 'web', repo: REPO, confirm: 'abc' });
  for (const bad of [[...args, '--org', `acme-${TOKEN}`], [...args, 'extra'], [...args, '--confirm'], [...args, '--confirm', ''], [...args, '--x', '1'], args.slice(2)]) {
    expect(parseCli(bad), bad.join(' ')).toBeUndefined();
  }

  // The token never reaches a thrown message or the console. Each case asserts its own structure.
  const benign = [{ id: '1', hashes: [hex(1)] }];
  const tokenCases: Array<() => Promise<{ output: string; error?: Error; noGh?: boolean; calls: Array<{ argv: string[] }>; token?: string }>> = [
    // a fake gh echoing the token in an error: the filer redacts it because it is passed as a secret.
    async () => {
      const { gh, calls } = makeGh((argv) => (argv[0] === 'api' ? { code: 1, stderr: `gh denied for ${TOKEN}` } : {}));
      const { output, error } = await captured(() => runCmd(glitchFetch(benign).fetch, gh));
      expect(error?.message).toContain('***'); // fails if the filer gets secrets: {}
      return { output, error, calls };
    },
    // a fetch that rejects with the token in its message: the reported reader error omits it.
    async () => {
      const { gh, calls } = okGh();
      const { output, error } = await captured(() => runCmd(makeFetch({ [issuesUrl()]: 'reject' }).fetch, gh));
      return { output, error, noGh: true, calls };
    },
    // a reader finding whose body carries the token (a displayed level equal to it) stops the run, also when
    // the reader keeps only a part of it (characters outside [\w.:+-] dropped, cut to 40).
    ...[TOKEN, `${'k'.repeat(30)}/${'m'.repeat(30)}`].map((token) => async () => {
      const { gh, calls } = okGh();
      const { output, error } = await captured(() => runCmd(glitchFetch([{ id: '1', hashes: [hex(1)], extra: { level: token } }]).fetch, gh, { token }));
      return { output, error, noGh: true, calls, token };
    }),
    // a hash equal to a (hex) token: the marker would print and post it, so the run stops too.
    async () => {
      const { gh, calls } = okGh();
      const { output, error } = await captured(() => runCmd(glitchFetch(benign).fetch, gh, { token: hex(1) }));
      expect(error?.message).toMatch(/a finding contains/);
      return { output, error, noGh: true, calls, token: hex(1) };
    },
    // an --org, --project or --repo value that contains the token stops the run before any gh call (the
    // routes are healthy, so without the guard the run would reach listFiled).
    ...(['org', 'project', 'repo'] as const).map((key) => async () => {
      const v = { org: 'acme', project: 'web', repo: REPO, [key]: key === 'repo' ? `owner/${TOKEN}` : `x-${TOKEN}` };
      const { gh, calls } = okGh();
      const { output, error } = await captured(() => runCmd(argFetch(v.org, v.project).fetch, gh, v));
      expect(error?.message, key).toMatch(/--org, --project or --repo/);
      return { output, error, noGh: true, calls };
    }),
    // a successful preview whose raw reader input carries the token in fields the finding never copies.
    async () => {
      const { gh, calls } = okGh();
      const { output, error } = await captured(() =>
        runCmd(glitchFetch([{ id: '1', hashes: [hex(1)], extra: { culprit: TOKEN, metadata: { value: TOKEN } } }]).fetch, gh));
      expect(error).toBeUndefined();
      expect(output).toContain('batch id:');
      return { output, error, calls };
    },
    // a successful create whose URL contains the token, raw and percent-encoded: printed with *** in its place.
    async () => {
      const id = idOf((await captured(() => runCmd(glitchFetch(benign).fetch, okGh().gh))).output);
      const { gh, calls } = makeGh((argv, n) =>
        argv[0] === 'api' ? { stdout: apiPages([]) } : { stdout: `https://github.com/${TOKEN}/x/issues/${n}` });
      const { output, result } = await captured(() => runCmd(glitchFetch(benign).fetch, gh, { confirm: id }));
      expect(result?.urls).toEqual(['https://github.com/***/x/issues/2']);
      expect(output).toContain('https://github.com/***/x/issues/2');
      const plus = makeGh((argv, n) => (argv[0] === 'api' ? { stdout: apiPages([]) } : { stdout: `https://github.com/fixture%2Btoken/x/issues/${n}` }));
      const encoded = await captured(() => runCmd(glitchFetch(benign).fetch, plus.gh, { token: 'fixture+token', confirm: id }));
      expect(encoded.result?.urls).toEqual(['https://github.com/***/x/issues/2']);
      expect(encoded.output).not.toMatch(/fixture(\+|%2B)token/);
      return { output: output + encoded.output, calls };
    },
    // a failing create after one created URL: the error lists that URL and echoes stderr, both redacted.
    async () => {
      const id = idOf((await captured(() => runCmd(glitchFetch(two).fetch, okGh().gh))).output);
      const { gh, calls } = makeGh((argv, n) => argv[0] === 'api' ? { stdout: apiPages([]) }
        : n === 2 ? { stdout: 'https://github.com/fixture%2btoken/x/issues/2' } : { code: 1, stderr: 'denied for fixture+token' });
      const { output, error } = await captured(() => runCmd(glitchFetch(two).fetch, gh, { token: 'fixture+token', confirm: id }));
      expect(error?.message).toBe('gh issue create failed (exit 1): denied for ***; created so far: https://github.com/***/x/issues/2');
      return { output, error, calls, token: 'fixture+token' };
    },
  ];
  for (const scenario of tokenCases) {
    const { output, error, noGh, calls, token = TOKEN } = await scenario();
    for (const text of [error?.message ?? '', output]) {
      expect(text).not.toContain(token);
      expect(text).not.toContain(encodeURIComponent(token));
    }
    if (noGh) {
      expect(error).toBeDefined();
      expect(calls).toHaveLength(0);
    }
  }
});

// Criterion 2
it('a failed read makes no gh call', async () => {
  const cases: Array<{ name: string; fetch: ReturnType<typeof makeFetch>['fetch']; re: RegExp }> = [
    { name: 'a failed request', fetch: makeFetch({ [issuesUrl()]: { status: 500 } }).fetch, re: /request failed with status 500/ },
    { name: 'a bad hash', fetch: glitchFetch([{ id: '1', hashes: ['ZZZZ'] }]).fetch, re: /32 lowercase hex/ },
  ];
  for (const c of cases) {
    const { gh, calls } = okGh();
    const { error } = await captured(() => runCmd(c.fetch, gh));
    expect(error?.message, c.name).toMatch(c.re);
    expect(calls, c.name).toHaveLength(0); // the read stops before the first gh call
  }
});

// Criterion 3
it('make target and docs', () => {
  const root = resolve(import.meta.dirname, '../../..');
  const makeOut = (extra: string[]) =>
    execFileSync('make', ['-n', 'glitchtip-issues', 'ORG=acme', 'PROJECT=web', 'REPO=owner/repo', ...extra], {
      cwd: root,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '' }, // a clean env: no inherited ORG/CONFIRM/MAKEFLAGS
    });
  const base = /node --import \.\/scripts\/load-env\.ts scripts\/findings\/glitchtip\.ts --org 'acme' --project 'web' --repo 'owner\/repo'(\s|$)/;
  const cases: Array<{ name: string; extra: string[]; confirm: boolean }> = [
    { name: 'preview', extra: [], confirm: false },
    { name: 'confirm', extra: ['CONFIRM=abc123def456'], confirm: true },
  ];
  for (const c of cases) {
    const out = makeOut(c.extra);
    expect(out, c.name).toMatch(base);
    if (c.confirm) expect(out, c.name).toContain("--confirm 'abc123def456'");
    else expect(out, c.name).not.toContain('--confirm');
  }

  const docs = readFileSync(resolve(root, 'docs/quality-lab.md'), 'utf8');
  for (const needle of [
    'glitchtip-issues', 'ORG=<org>', 'PROJECT=<project>', 'REPO=<owner/name>', 'CONFIRM=<batch id>', // target and variables
    'token with `event:read` on the project, in `GLITCHTIP_TOKEN`', 'An authenticated `gh`', // the prerequisites
    'The labels `source:glitchtip` and `kind:bug` in `REPO`',
    'not part of this repository', 'no two filing runs at once', // a separate GlitchTip; one run at a time
  ]) {
    expect(docs, needle).toContain(needle);
  }
});
