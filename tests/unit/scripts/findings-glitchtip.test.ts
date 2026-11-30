import { expect, it } from 'vitest';
import { readGlitchtip } from '../../../scripts/findings/glitchtip.ts';

const TOKEN = 'glitch-secret-token-123';
const BASE = 'http://127.0.0.1:8000';
const H = (c: string) => c.repeat(32); // a 32-char hash id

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
    lastSeen: 'L9\n\n## Injected',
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
  const masked = 'Error "…" at <url> for <email> n <n>';
  expect(f?.source).toBe('glitchtip');
  expect(f?.fingerprints).toEqual([H('a'), H('b')]);
  expect(f?.title).toBe(`fix: ${masked}`);
  const sections = ['Why it matters', 'Done when', 'How we check', 'Evidence', 'Effort / cost of delay'];
  expect(f?.body.match(/^## .*$/gm)).toEqual(sections.map((s) => `## ${s}`)); // exactly these five
  for (const value of [`\`${masked}\``, '`warning`', 'Seen 7 time(s); first F0, last L9 ## Injected.']) {
    expect(f?.body, value).toContain(value);
  }
  expect(`${f?.title}${f?.body}`).not.toContain(SENTINEL);
  expect(f?.body).not.toMatch(/a@b\.co|a\.co\/1|123456|"x"|42/); // nor the raw title, nor the issue id

  // A quote closing past character 120 is masked before the cut; each further title is one masked kind.
  const titleCases: Array<[string, string]> = [
    [`open quote text "${'z'.repeat(130)}" end`, 'open quote text "…" end'],
    ['bad "secret value', 'bad "…"'],
    ['Error "user \\"private-value\\" rejected" end', 'Error "…" end'],
    ['Cannot open "C:\\dir\\private value\\', 'Cannot open "…"'],
    ['Cannot open "C:\\dir\\" for "private value"', 'Cannot open "…"'],
    ['Request failed: data:text/plain,private-value', 'Request failed: <url>'],
    [`jwt ${['eyJ' + 'hbGciOiJub25lIn0', 'eyJzdWIiOiJ4In0', 'c2ln'].join('.')} gh ${'gh' + 'p_' + 'A1b2'.repeat(9)}`, 'jwt <secret> gh <secret>'],
    [`aws ${'AKIA' + 'Q'.repeat(16)} slack ${'xox' + 'b-' + '1234-abcd'} raw ${'q7Zp'.repeat(6)}`, 'aws <secret> slack <secret> raw <secret>'],
    ['Upstream rejected Authorization: Basic dXNlcjpwYXNz', 'Upstream rejected Authorization: <secret>'],
    ['Error "key: abc\\"private value" end', 'Error "…" end'],
    ['bad session=abc1 and Cookie: sid ok', 'bad session=<secret> and Cookie: <secret> ok'],
    ['bad pwd=hunter2 passwd: x pin 12 ok', 'bad pwd=<secret> passwd: <secret> pin <secret> ok'],
    ['ENOENT /home/maria/notes.txt and C:\\Users\\maria\\x.doc', 'ENOENT <path> and <path>'],
    ['connect 10.0.0.12:5432 or [fe80::1] failed', 'connect <ip>:<n> or [<ip>] failed'],
    ['lookup db.internal.example failed; JSON.parse ok', 'lookup <host> failed; JSON.parse ok'],
    ["Can't open 'private value'", 'Can\'t open "…"'],
    ['redis://cache.internal/queue down', '<url> down'],
    ['Request with Bearer fixture_key_ALPHA failed', 'Request with Bearer <secret> failed'],
    ['Failure\n\n## Extra section', 'Failure ## Extra section'],
    ['y'.repeat(200), 'y'.repeat(120)],
    ['a'.repeat(119) + '🚗🚗', 'a'.repeat(119) + '🚗'],
    ['a'.repeat(200_000), 'a'.repeat(120)],
  ];
  for (const [raw, expected] of titleCases) {
    const [g] = await run({ GLITCHTIP_TOKEN: TOKEN }, oneIssue(raw).fetch);
    expect(g?.title, raw.slice(0, 24)).toBe(`fix: ${expected}`);
    expect(g?.body.match(/^## /gm), raw.slice(0, 24)).toHaveLength(5);
    expect(g?.body, raw.slice(0, 24)).toContain(`The error \`${expected}\` no longer occurs.`);
  }
});
