/// <reference types="node" />
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callback, login, logout } from './api/community.ts';
import { getQueue, postAction } from './api/editorial.ts';
import { getEdition, getIncident, listIncidents } from './api/public.ts';
import { listTips, submitTip, voteTip } from './api/tips.ts';
import { createContext } from './context.ts';
import type { Env } from './env.ts';
import { runCollection, scheduled } from './jobs/index.ts';
import { caller, createDatabase, defaultDate, limiter, origin } from './testing.ts';
import type { Fetch } from './clients/http.ts';

const now = new Date(defaultDate);
const editorToken = 'test-editor-key-not-used-in-production';
const oauth = { GITHUB_CLIENT_ID: 'test-client-id', GITHUB_CLIENT_SECRET: 'test-client-secret' };

function setup(t: import('node:test').TestContext) {
  const { sqlite, DB } = createDatabase(t);
  const call = caller(DB);
  const insert = sqlite.prepare(`
    INSERT INTO incidents (id, category, title, summary, takeaway, source_url, published_at)
    VALUES (?, ?, ?, 'Summary', 'Mitigation', 'https://example.com/advisory', ?)
  `);
  const json = async (response: Response | Promise<Response>) => (await response).json();
  return {
    sqlite, DB, call, json,
    add: (id: number, title: string, publication: string | null, category = 'outage') => insert.run(id, category, title, publication),
    slot: (year: number, day: number, id: number) => sqlite.prepare('INSERT INTO calendar_entries VALUES (?, ?, ?)').run(year, day, id),
    edition: (query = '', date?: string) => call(getEdition, `/api/edition${query}`, { date }),
    feed: (query = '', date?: string) => call(listIncidents, `/api/incidents${query}`, { date }),
    incident: (id: number, date?: string) => call(getIncident, `/api/incidents/${id}`, { date, params: { id } })
  };
}

test('calendar, feed and detail share the publication and UTC door embargo', async (t) => {
  const { add, slot, edition, feed, incident, json } = setup(t);
  add(1, 'Prior year report', '2025-12-01T00:00:00Z');
  add(2, 'First door', '2026-12-01T00:00:00Z');
  add(3, 'Second door', '2026-11-30T00:00:00Z');
  add(4, 'Unpublished draft', null);
  add(5, 'Timed feed story', '2026-12-01T19:00:00-05:00');
  slot(2025, 1, 1);
  slot(2026, 1, 2);
  slot(2026, 2, 3);
  slot(2026, 3, 4);

  const current = await json(edition());
  assert.deepEqual(current.calendar.map(({ day }: { day: number }) => day), [1]);
  assert.deepEqual(current.years, [2026, 2025]);
  assert.equal(current.timezone, 'UTC');
  assert.deepEqual(current.feed.map(({ id }: { id: number }) => id), [2, 1]);
  assert.deepEqual((await json(feed())).items.map(({ id }: { id: number }) => id), [2, 1]);
  for (const id of [3, 4, 5]) assert.equal((await incident(id)).status, 404);
  const midnight = '2026-12-02T00:00:00Z';
  assert.equal((await incident(3, midnight)).status, 200);
  assert.equal((await incident(5, midnight)).status, 200);
  assert.deepEqual((await json(edition('', midnight))).calendar.map(({ day }: { day: number }) => day), [1, 2]);
  assert.equal((await json(edition('?year=2025'))).calendar[0].id, 1);
  assert.equal((await edition('?year=2027')).status, 404);
  assert.throws(() => slot(2026, 1, 5), /UNIQUE constraint/);
  assert.throws(() => slot(2026, 24, 2), /UNIQUE constraint/);
});

test('feed filters published reports and paginates without repeating entries', async (t) => {
  const { add, feed, json } = setup(t);
  for (let id = 1; id <= 13; id++) add(id, `Router incident ${id}`, '2026-11-25T00:00:00Z');
  add(14, 'Router incident', '2026-11-25T00:00:00Z', 'attack');
  add(15, 'Unrelated outage', '2026-11-25T00:00:00Z');

  const read = (page: number) => json(feed(`?category=outage&q=router&page=${page}`));
  const first = await read(1);
  const second = await read(2);
  assert.equal(first.items.length, 12);
  assert.equal(first.items[0].id, 13);
  assert.equal(first.hasMore, true);
  assert.deepEqual(second.items.map(({ id }: { id: number }) => id), [1]);
  assert.equal(second.hasMore, false);
});

test('collection normalizes every source, deduplicates by provider and never publishes by itself', async (t) => {
  const { sqlite, DB, feed, json } = setup(t);
  const collect = (fetch: Fetch, date: string, env: Partial<Env> = {}) =>
    runCollection(createContext({ DB, GITHUB_API_TOKEN: 'test-github-token', ...env } as Env, { now: new Date(date), fetch }));
  const first = '2026-11-19T10:00:00.000Z';
  const second = '2026-11-19T11:00:00.000Z';
  const cisa = () => Response.json({ vulnerabilities: [
    { cveID: 'CVE-2026-1234', vulnerabilityName: 'Sample advisory', dateAdded: '2026-11-18',
      shortDescription: 'Sample product has a flaw.', requiredAction: 'Apply the vendor update.' },
    { cveID: 'CVE-2020-0001', vulnerabilityName: 'Too old', dateAdded: '2026-10-01', shortDescription: 'Old.' }
  ] });
  const advisory = {
    ghsa_id: 'GHSA-abcd-1234-efgh', cve_id: 'CVE-2026-5555', summary: 'Sample package trusts unsigned input',
    description: 'Long text with steps that is never stored', published_at: '2026-11-18T09:00:00Z', updated_at: '2026-11-18T10:00:00Z',
    cvss: { score: 9.8 }, vulnerabilities: [{ package: { ecosystem: 'npm', name: 'sample' } }]
  };
  const item = (title: string, link: string, description: string) => `<item><title>${title}</title><link>${link}</link>
    <pubDate>Wed, 18 Nov 2026 13:25:28 -0500</pubDate><description>${description}</description></item>`;
  const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title>
    ${item('Retailer confirms breach &amp; resets passwords', 'https://www.bleepingcomputer.com/news/security/retailer-breach/',
      '<![CDATA[<p>A retailer said <b>customer</b> records were copied. [...]</p>]]>')}
    ${item('Offsite link', 'https://evil.test/news/security/elsewhere/', 'Ignored')}
    ${item('Not a security story', 'https://www.bleepingcomputer.com/offer/deals/sale/', 'Ignored')}
    ${item('Escaped markup', 'https://www.bleepingcomputer.com/news/security/escaped/', '&lt;p&gt;Vendor &amp;amp; partner notice&lt;/p&gt;')}
  </channel></rss>`;
  const respond: Fetch = async (url, options) => {
    assert.equal(options?.redirect, 'manual');
    if (url.startsWith('https://www.cisa.gov/sites/')) return cisa();
    if (url.startsWith('https://api.github.com/advisories?')) assert.equal((options?.headers as Record<string, string>).Authorization, 'Bearer test-github-token');
    if (url.startsWith('https://api.github.com/advisories?')) return Response.json([advisory, advisory, { ...advisory, ghsa_id: '../invalid' }]);
    if (url === 'https://www.bleepingcomputer.com/feed/') return new Response(rss);
    if (url === 'https://krebsonsecurity.com/feed/') return new Response('<html>not a feed</html>');
    return new Response('Unavailable', { status: 503 });
  };
  const results = await collect(respond, first);
  assert.deepEqual(results, [
    { provider: 'cisa', count: 1 }, { provider: 'ghsa', count: 1 }, { provider: 'cisa_advisories', error: 'HTTP 503' },
    { provider: 'hackernews', error: 'HTTP 503' }, { provider: 'krebs', error: 'Invalid source feed' },
    { provider: 'helpnetsecurity', error: 'HTTP 503' }, { provider: 'therecord', error: 'HTTP 503' }, { provider: 'bleepingcomputer', count: 2 }
  ]);
  const lead = (provider: string, id: string) =>
    sqlite.prepare('SELECT * FROM editorial_candidates WHERE provider = ? AND external_id = ?').get(provider, id)!;
  const kev = lead('cisa', 'CVE-2026-1234');
  assert.equal(kev.source_url, 'https://www.cve.org/CVERecord?id=CVE-2026-1234');
  assert.match(kev.detail as string, /Sample product has a flaw\. Required action: Apply the vendor update\./);
  const ghsa = lead('ghsa', 'GHSA-abcd-1234-efgh');
  assert.deepEqual([ghsa.title, ghsa.source_url, ghsa.cvss, ghsa.category], ['CVE-2026-5555: Sample package trusts unsigned input',
    'https://github.com/advisories/GHSA-abcd-1234-efgh', 9.8, 'vulnerability']);
  assert.match(ghsa.detail as string, /Affected packages: npm sample\./);
  assert.doesNotMatch(ghsa.detail as string, /never stored/);
  const news = lead('bleepingcomputer', '/news/security/retailer-breach/');
  assert.deepEqual([news.title, news.detail, news.occurred_at, news.source_url], ['Retailer confirms breach & resets passwords',
    'A retailer said customer records were copied. [...]', '2026-11-18T18:25:28.000Z', 'https://www.bleepingcomputer.com/news/security/retailer-breach/']);
  assert.equal(lead('bleepingcomputer', '/news/security/escaped/').detail, 'Vendor & partner notice');

  // A later run keeps an editor's decision and the first-seen time, and records recovery per source.
  sqlite.exec("UPDATE editorial_candidates SET review_status = 'dismissed' WHERE provider = 'ghsa'");
  await collect(async (url, options) => url.startsWith('https://api.github.com/')
    ? Response.json([{ ...advisory, summary: 'Updated summary', updated_at: '2026-11-18T12:00:00Z' }]) : respond(url, options), second);
  const again = lead('ghsa', 'GHSA-abcd-1234-efgh');
  assert.deepEqual([again.title, again.review_status, again.first_seen_at], ['CVE-2026-5555: Updated summary', 'dismissed', first]);
  const state = sqlite.prepare("SELECT * FROM editorial_source_state WHERE provider = 'krebs'").get()!;
  assert.deepEqual([state.succeeded_at, state.attempted_at, state.last_error], [null, second, 'Invalid source feed']);
  assert.equal(sqlite.prepare("SELECT succeeded_at FROM editorial_source_state WHERE provider = 'cisa'").get()!.succeeded_at, second);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM editorial_candidates').get()!.n, 4);
  assert.deepEqual((await json(feed())).items, []);

  // COLLECTOR_SOURCES limits which collectors run.
  const requested: string[] = [];
  const only = await collect(async (url) => { requested.push(url); return cisa(); }, second, { COLLECTOR_SOURCES: 'cisa' });
  assert.deepEqual(only, [{ provider: 'cisa', count: 1 }]);
  assert.equal(requested.length, 1);
});

test('editor authentication, explicit scheduling, UTC reveal and withdrawal', async (t) => {
  const { call, incident, json } = setup(t);
  const env = { EDITOR_TOKEN: editorToken };
  const headers = { Authorization: `Bearer ${editorToken}`, 'Content-Type': 'application/json' };
  const admin = (body?: unknown, extra: Record<string, string> = {}) => body
    ? call(postAction, '/api/editorial', { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body), env })
    : call(getQueue, '/api/editorial', { headers, env });
  assert.equal((await call(getQueue, '/api/editorial')).status, 503);
  const denied = await call(getQueue, '/api/editorial', { env });
  assert.equal(denied.status, 401);
  assert.equal((await denied.json()).auth, 'token');
  const report = { category: 'outage', title: 'Reviewed outage', summary: 'Service disruption', takeaway: 'Test failover',
    sourceUrl: 'https://example.com/status', occurredAt: '2021-12-01', historical: true };
  assert.equal((await admin({ action: 'save', report }, { Origin: 'https://unrelated.test' })).status, 403);
  assert.equal((await admin({ action: 'save', report: { ...report, occurredAt: '2021-02-29' } })).status, 400);
  const created = await admin({ action: 'save', report });
  assert.equal(created.status, 201);
  const { id } = await created.json();
  assert.equal((await incident(id)).status, 404);
  const door = { year: 2026, day: 2 };
  assert.equal((await admin({ action: 'publish', id, door })).status, 200);
  const other = await json(admin({ action: 'save', report: { ...report, title: 'Another report' } }));
  assert.equal((await admin({ action: 'publish', id: other.id, door })).status, 409);
  assert.equal((await incident(other.id, '2026-12-02T00:00:00Z')).status, 404);
  assert.equal((await incident(id)).status, 404);
  assert.equal((await incident(id, '2026-12-02T00:00:00Z')).status, 200);
  assert.equal((await admin({ action: 'withdraw', id })).status, 200);
  assert.equal((await incident(id, '2026-12-02T00:00:00Z')).status, 404);
  const queue = await json(admin());
  assert.equal(queue.editor, 'shared editor key');
  // Triggers log each change; the desk API adds a row naming the editor who made it.
  assert.deepEqual(queue.audit.map((event: { action: string }) => event.action), [
    'desk_withdraw', 'publication_removed', 'desk_save', 'report_created', 'desk_publish', 'publication_set', 'door_assigned',
    'desk_save', 'report_created'
  ]);
  assert.deepEqual(queue.audit.filter((event: { actor: string | null }) => event.actor)
    .map((event: { actor: string; incident_id: number; detail: string | null }) => [event.actor, event.incident_id, event.detail]), [
    ['shared editor key', id, null], ['shared editor key', other.id, null], ['shared editor key', id, 'door 2026-12-02'],
    ['shared editor key', id, null]
  ]);
});

test('doors open at midnight in the configured edition time zone', async (t) => {
  const { call, json, sqlite } = setup(t);
  const env = { EDITOR_TOKEN: editorToken, EDITION_TIMEZONE: 'Europe/Oslo' };
  const headers = { Authorization: `Bearer ${editorToken}`, 'Content-Type': 'application/json' };
  const post = (body: unknown, date?: string) =>
    call(postAction, '/api/editorial', { method: 'POST', headers, body: JSON.stringify(body), env, date });
  const report = { category: 'outage', title: 'Oslo door', summary: 'Summary', takeaway: 'Takeaway',
    sourceUrl: 'https://example.com/status', historical: false };
  const { id } = await json(post({ action: 'save', report }));
  // 23:30 UTC on Dec 1 is already Dec 2 in Oslo (UTC+1), so door 2 is "today" and may be scheduled.
  assert.equal((await post({ action: 'publish', id, door: { year: 2026, day: 1 } }, '2026-12-01T23:30:00Z')).status, 400);
  assert.equal((await post({ action: 'publish', id, door: { year: 2026, day: 3 } }, '2026-12-01T23:30:00Z')).status, 200);
  assert.equal(sqlite.prepare('SELECT published_at FROM incidents WHERE id = ?').get(id)!.published_at, '2026-12-02T23:00:00.000Z');

  const detail = (date: string) => call(getIncident, `/api/incidents/${id}`, { date, env, params: { id } });
  assert.equal((await detail('2026-12-02T22:59:59Z')).status, 404);
  assert.equal((await detail('2026-12-02T23:00:00Z')).status, 200);
  const edition = await json(call(getEdition, '/api/edition', { date: '2026-12-02T23:00:00Z', env }));
  assert.deepEqual([edition.today, edition.timezone, edition.calendar.length], ['2026-12-03', 'Europe/Oslo', 1]);
});

async function signIn(call: ReturnType<typeof caller>, env: Partial<Env>, identity: unknown, stateOverride?: string) {
  const start = await call(login, '/api/community/login', { env });
  const authorization = new URL(start.headers.get('Location')!);
  const [flow] = start.headers.getSetCookie();
  const [, verifier] = flow!.split(';')[0]!.split('.');
  assert.match(flow!, /Secure; HttpOnly; SameSite=Lax/);
  assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authorization.searchParams.get('code_challenge'),
    Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))).toString('base64url'));
  const params = new URLSearchParams({ code: 'test-code', state: stateOverride ?? authorization.searchParams.get('state')! });
  let calls = 0;
  const result = await call(callback, `/api/community/callback?${params}`, {
    env, headers: { Cookie: flow!.split(';')[0]! },
    fetch: async (url, options) => {
      calls++;
      if (url === 'https://github.com/login/oauth/access_token') {
        assert.equal((options!.body as URLSearchParams).get('code_verifier'), verifier);
        assert.equal((options!.body as URLSearchParams).get('redirect_uri'), `${origin}/api/community/callback`);
        return Response.json({ access_token: 'test-provider-token' });
      }
      assert.equal(url, 'https://api.github.com/user');
      assert.equal((options!.headers as Record<string, string>).Authorization, 'Bearer test-provider-token');
      return Response.json(identity);
    }
  });
  assert.equal(calls, stateOverride ? 0 : 2);
  return result;
}

test('GitHub sign-in validates state and issues a revocable, expiring session', async (t) => {
  const { sqlite, call } = setup(t);
  const identity = { id: 501, login: 'test-viewer' };
  const rejected = await signIn(call, oauth, identity, 'forged');
  assert.equal(rejected.headers.get('Location'), '/submit?signin=failed');
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM community_sessions').get()!.n, 0);
  const accepted = await signIn(call, oauth, identity);
  assert.equal(accepted.headers.get('Location'), '/submit');
  const session = accepted.headers.getSetCookie().find((value) => value.startsWith('__Host-cyberxmas-session='))!;
  assert.match(session, /Secure; HttpOnly; SameSite=Lax/);
  const headers = { Cookie: session.split(';')[0]! };
  assert.notEqual(sqlite.prepare('SELECT token_hash FROM community_sessions').get()!.token_hash, headers.Cookie.split('=')[1]);
  const viewer = async (date?: string, cookies = headers) =>
    (await (await call(listTips, '/api/tips', { headers: cookies, env: oauth, date })).json()).viewer;
  assert.equal(await viewer(), identity.login);
  assert.equal(await viewer('2027-01-01T00:00:00Z'), null);
  assert.equal((await call(logout, '/api/community/logout', { method: 'POST', headers, env: oauth })).status, 403);
  assert.equal((await call(logout, '/api/community/logout', { method: 'POST', headers: { ...headers, Origin: origin }, env: oauth })).status, 200);
  assert.equal(await viewer(), null);
});

const seedLeads = `INSERT INTO community_tips (category, title, summary, source_url, submitter_github_id, review_status, submitted_at)
    VALUES ('outage', 'Public outage', 'Tip summary text', 'https://www.githubstatus.com/incidents/abc', 10, 'pending', '2026-12-04T09:00:00.000Z'),
           ('outage', 'Legacy private tip', 'Private', 'https://example.com/legacy', NULL, 'pending', '2026-12-04T09:00:00.000Z'),
           ('outage', 'Dismissed tip', 'Removed', 'https://www.githubstatus.com/incidents/xyz', 20, 'dismissed', '2026-12-04T09:00:00.000Z');
    INSERT INTO community_tip_likes VALUES (1, 21);
    INSERT INTO editorial_candidates (provider, external_id, title, source_url, impact, provider_status,
      occurred_at, provider_updated_at, first_seen_at, category, detail)
    VALUES ('cisa', 'CVE-2025-12345', 'CVE-2025-12345: Vendor advisory', 'https://www.cve.org/CVERecord?id=CVE-2025-12345',
      'none', 'cataloged', '2026-12-03T00:00:00.000Z', '2026-12-03T00:00:00.000Z', '2026-12-01', 'vulnerability', 'Vendor product flaw. Required action: update.'),
     ('bleepingcomputer', '/news/security/retailer/', 'Retailer breach', 'https://www.bleepingcomputer.com/news/security/retailer/',
      'none', 'published', '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z', '2026-12-01', 'attack', 'A retailer said records were copied.'),
     ('hackernews', '/2026/11/earlier.html', 'Day before story', 'https://thehackernews.com/2026/11/earlier.html',
      'none', 'published', '2026-11-30T10:00:00.000Z', '2026-11-30T10:00:00.000Z', '2026-12-01', 'attack', 'An earlier event.'),
     ('cisa', 'CVE-2025-00001', 'No description yet', 'https://www.cve.org/CVERecord?id=CVE-2025-00001',
      'none', 'cataloged', '2026-12-03T00:00:00.000Z', '2026-12-03T00:00:00.000Z', '2026-12-01', 'vulnerability', '')`;

test('AI review ranks public tips and described leads from metadata and, without auto-publish, only suggests', async (t) => {
  const { DB, sqlite, call, feed, json } = setup(t);
  sqlite.exec(seedLeads);
  const controller = { cron: '5 * * * *', scheduledTime: now.getTime() };
  const env = { DB, EDITOR_TOKEN: editorToken, AI_REVIEW_ENABLED: 'true' } as Env;
  let calls = 0;
  const AI = { run: async (_model: string, { messages }: Record<string, unknown>) => {
    calls++;
    const content = (messages as { content: string }[])[1]!.content;
    const input = JSON.parse(content);
    assert.deepEqual(input.map(({ title }: { title: string }) => title), ['Public outage', 'CVE-2025-12345: Vendor advisory', 'Retailer breach', 'Day before story']);
    assert.equal(input[0].likes, 1);
    assert.equal(input[0].source, 'www.githubstatus.com');
    assert.equal(input[1].date, '2026-12-03');
    assert.doesNotMatch(content, /Tip summary text|\/incidents\/abc|submitter|records were copied/);
    return { response: { recommendations: [
      { id: 1, reason: 'broad impact', sourceUrl: 'https://invented.test' },
      { id: 1, reason: 'broad impact' },
      { id: 999, reason: 'broad impact' },
      { id: 2, reason: 'invented text' }
    ] } };
  } };
  await scheduled(controller, { ...env, AI, AI_REVIEW_ENABLED: 'false' });
  assert.equal(calls, 0);
  await scheduled(controller, { ...env, AI });
  await scheduled(controller, { ...env, AI });
  assert.equal(calls, 1);
  assert.equal((await call(getQueue, '/api/editorial', { env })).status, 401);
  const editorial = async () => (await json(call(getQueue, '/api/editorial', {
    headers: { Authorization: `Bearer ${editorToken}` }, env
  }))).aiReview.digest;
  const digest = await editorial();
  assert.deepEqual(digest.shortlist, [{ title: 'Public outage', sourceUrl: 'https://www.githubstatus.com/incidents/abc',
    kind: 'community tip', reason: 'broad impact' }]);
  assert.deepEqual([digest.tipCount, digest.candidateCount], [1, 3]);
  const publicQueue = await json(call(listTips, '/api/tips'));
  assert.deepEqual(publicQueue.items.map((row: { title: string; likes: number }) => [row.title, row.likes]), [['Public outage', 1]]);
  assert.equal(Object.hasOwn(publicQueue, 'aiReview'), false);
  assert.deepEqual((await json(feed())).items, []);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM incidents').get()!.n, 0);

  const later = { ...controller, scheduledTime: now.getTime() + 86400000 };
  await assert.rejects(scheduled(later, { ...env, AI: { run: async () => ({ response: 'not JSON' }) } }), /AI review failed/);
  assert.equal((await editorial()).status, 'failed');
  await assert.rejects(scheduled({ ...controller, cron: '*/5 * * * *' }, env), /No job is configured/);

  // A run that is still marked running blocks a rerun until it is old enough to be considered dead.
  const quiet = { run: async () => ({ response: { recommendations: [] } }) };
  const rerun = () => call(postAction, '/api/editorial', {
    method: 'POST', headers: { Authorization: `Bearer ${editorToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'run_job', job: 'ai_review' }), env: { ...env, AI: quiet }
  });
  const stall = sqlite.prepare("UPDATE editorial_ai_digests SET status = 'running', started_at = ? WHERE day = '2026-12-01'");
  stall.run(new Date(now.getTime() - 60000).toISOString());
  assert.equal((await rerun()).status, 409);
  stall.run(new Date(now.getTime() - 3600000).toISOString());
  assert.equal((await rerun()).status, 200);
  assert.equal(sqlite.prepare("SELECT status FROM editorial_ai_digests WHERE day = '2026-12-01'").get()!.status, 'ready');

  // The desk's auto-publish button fills the empty doors on that run although AI_AUTO_PUBLISH is off.
  const writer = { run: async (_model: string, { messages }: Record<string, unknown>) =>
    Array.isArray(JSON.parse((messages as { content: string }[])[1]!.content))
      ? { response: { recommendations: [{ id: 1, reason: 'broad impact' }] } }
      : { response: { summary: 'Written by the model.', takeaway: 'Apply the update.', category: 'attack' } } };
  const auto = await call(postAction, '/api/editorial', {
    method: 'POST', headers: { Authorization: `Bearer ${editorToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'run_job', job: 'ai_review', publish: true }), env: { ...env, AI: writer }, date: '2026-12-01T12:00:00Z'
  });
  assert.deepEqual(await auto.json(), { ok: true, published: 1 });
  assert.deepEqual((await json(feed('', '2026-12-01T12:00:00Z'))).items.map((row: { title: string; summary: string }) => [row.title, row.summary]),
    [['Retailer breach', 'Written by the model.']]);
  assert.equal(sqlite.prepare("SELECT detail FROM editorial_events WHERE action = 'desk_run_job' ORDER BY id DESC").get()!.detail, 'ai_review auto-publish');
});

test('AI auto-publish fills each open empty door with a story from that door\'s date, fields taken from the source', async (t) => {
  const { DB, sqlite, add, slot, edition, incident, json } = setup(t);
  sqlite.exec(seedLeads);
  add(50, 'Editor story', '2026-12-02T00:00:00Z');
  slot(2026, 2, 50);
  const env = { DB, AI_REVIEW_ENABLED: 'true', AI_AUTO_PUBLISH: 'true' } as Env;
  const ranked: string[][] = [];
  let failWriting = true;
  const AI = { run: async (_model: string, { messages }: Record<string, unknown>) => {
    const [system, user] = messages as { content: string }[];
    const input = JSON.parse(user!.content);
    if (Array.isArray(input)) {
      assert.match(system!.content, /published without human review as the calendar story for 2026-12-0\d/);
      ranked.push(input.map(({ title }: { title: string }) => title));
      return { response: { recommendations: input.map(({ id }: { id: number }) => ({ id, reason: 'broad impact' })) } };
    }
    assert.match(system!.content, /Never include exploit code/);
    if (input.headline === 'Retailer breach') {
      if (failWriting) return { response: { summary: '', takeaway: 'x', category: 'breach' } };
      assert.deepEqual(input, { headline: 'Retailer breach', category: 'attack', source: 'www.bleepingcomputer.com',
        date: '2026-12-01', facts: 'A retailer said records were copied.' });
      return { response: { summary: 'A retailer reported copied records.', takeaway: 'Reset reused passwords.', category: 'breach' } };
    }
    return { response: { summary: `Summary of ${input.headline}`, takeaway: 'Apply the update.', category: 'research' } };
  } };
  const cve: Fetch = async (url) => {
    assert.equal(url, 'https://cveawg.mitre.org/api/cve/CVE-2025-12345');
    return Response.json({ cveMetadata: { cveId: 'CVE-2025-12345', state: 'PUBLISHED' },
      containers: { cna: { metrics: [{ other: {} }] }, adp: [{ metrics: [{ cvssV3_1: { baseScore: 8.8 } }] }] } });
  };
  const run = (when: string) => scheduled({ cron: '5 * * * *', scheduledTime: new Date(when).getTime() }, { ...env, AI }, { fetch: cve });
  const doors = async (date: string) => (await json(edition('', date))).calendar.map((row: { day: number; title: string }) => [row.day, row.title]);

  // Doors 3 and 1 are open and empty. Each is offered only its own date's leads: door 1 has a story
  // from 1 December, so the one from the day before is not considered. Its text is unusable this time.
  const date = '2026-12-03T00:05:00Z';
  await run(date);
  assert.deepEqual(ranked, [['CVE-2025-12345: Vendor advisory'], ['Retailer breach']]);
  assert.deepEqual(await doors(date), [[2, 'Editor story'], [3, 'CVE-2025-12345: Vendor advisory']]);
  const advisory = sqlite.prepare("SELECT * FROM incidents WHERE title LIKE 'CVE-2025-12345%'").get()!;
  assert.deepEqual([advisory.category, advisory.summary, advisory.takeaway, advisory.source_url, advisory.occurred_at, advisory.cvss, advisory.published_at],
    ['vulnerability', 'Summary of CVE-2025-12345: Vendor advisory', 'Apply the update.', 'https://www.cve.org/CVERecord?id=CVE-2025-12345',
      '2026-12-03', 8.8, '2026-12-03T00:00:00.000Z']);
  assert.equal((await incident(advisory.id as number, date)).status, 200);
  assert.equal(sqlite.prepare("SELECT review_status FROM editorial_candidates WHERE provider = 'bleepingcomputer'").get()!.review_status, 'pending');

  // The next hourly run retries the door that is still empty and backfills it.
  failWriting = false;
  await run('2026-12-03T01:05:00Z');
  const news = sqlite.prepare("SELECT i.*, c.day FROM incidents i JOIN calendar_entries c ON c.incident_id = i.id WHERE title = 'Retailer breach'").get()!;
  assert.deepEqual([news.day, news.category, news.summary, news.occurred_at, news.cvss, news.source_url, news.published_at],
    [1, 'breach', 'A retailer reported copied records.', '2026-12-01', null, 'https://www.bleepingcomputer.com/news/security/retailer/', '2026-12-01T00:00:00.000Z']);
  const digest = JSON.parse(sqlite.prepare("SELECT shortlist FROM editorial_ai_digests WHERE day = '2026-12-03'").get()!.shortlist as string);
  assert.deepEqual(digest.map((row: { title: string; door?: string }) => [row.title, row.door]), [['Retailer breach', '2026-12-01']]);

  // With every open door filled the hourly run asks the model nothing more that day.
  await run('2026-12-03T02:05:00Z');
  assert.equal(ranked.length, 3);

  // Door 4 has no lead from its date at midnight, so it waits; a tip sent that day then fills it.
  const hold = sqlite.prepare('UPDATE community_tips SET submitted_at = ? WHERE id = 1');
  hold.run('2026-12-02T09:00:00.000Z');
  await run('2026-12-04T00:05:00Z');
  assert.equal(ranked.length, 3);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM calendar_entries').get()!.n, 3);
  hold.run('2026-12-04T09:00:00.000Z');
  await run('2026-12-04T10:05:00Z');
  assert.deepEqual((await doors('2026-12-04T10:05:00Z')).at(-1), [4, 'Public outage']);
  const tip = sqlite.prepare("SELECT * FROM incidents WHERE title = 'Public outage'").get()!;
  assert.deepEqual([tip.category, tip.occurred_at, tip.cvss, tip.summary], ['outage', null, null, 'Summary of Public outage']);
  assert.equal(sqlite.prepare('SELECT review_status FROM community_tips WHERE id = 1').get()!.review_status, 'reviewed');
  assert.deepEqual(sqlite.prepare("SELECT actor, detail FROM editorial_events WHERE action = 'ai_publish' ORDER BY id").all()
    .map((row) => [row.actor, row.detail]), [['AI editor', 'door 2026-12-03'], ['AI editor', 'door 2026-12-01'], ['AI editor', 'door 2026-12-04']]);
});

test('verified tips enter ranked public review while only moderators can publish or schedule', async (t) => {
  const { sqlite, call, edition, feed, incident, json } = setup(t);
  const env: Partial<Env> = {
    ...oauth, TURNSTILE_SITE_KEY: 'test-site-key', TURNSTILE_SECRET: 'test-only', TIP_LIMIT: limiter(true), REVIEW_LIMIT: limiter(true),
    EDITOR_TOKEN: editorToken
  };
  async function session(id: number) {
    const response = await signIn(call, env, { id, login: `reviewer-${id}` });
    return response.headers.getSetCookie().find((value) => value.startsWith('__Host-cyberxmas-session='))!.split(';')[0]!;
  }
  const author = await session(1);
  const reviewer = await session(2);
  sqlite.exec(`INSERT INTO community_tips (category, title, summary, source_url)
    VALUES ('outage', 'Legacy private tip', 'Private intake', 'https://example.com/legacy')`);
  const body = { title: 'Reader outage tip', summary: 'The service stopped responding.', category: 'outage',
    sourceUrl: 'https://cloudflarestatus.com/incidents/abc123/?utm_source=spam#update', token: 'test-challenge' };
  const verified = { success: true, hostname: 'calendar.test', action: 'incident_tip' };
  const submit = ({ data = body as Record<string, unknown>, auth = author, verification = verified, bindings = env, state = 'PUBLISHED' } = {}) =>
    call(submitTip, '/api/tips', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, 'CF-Connecting-IP': '192.0.2.1', Cookie: auth },
      body: JSON.stringify(data), env: bindings,
      fetch: async (url, options) => {
        if (url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
          assert.equal((options!.body as URLSearchParams).get('remoteip'), '192.0.2.1');
          return Response.json(verification);
        }
        assert.equal(url, 'https://cveawg.mitre.org/api/cve/CVE-2025-12345');
        return Response.json({ cveMetadata: { cveId: 'CVE-2025-12345', state } });
      }
    });
  const list = async (Cookie = '') => (await json(call(listTips, '/api/tips', { headers: { Cookie }, env }))).items;
  const like = (tip: number, liked: boolean, Cookie = reviewer, Origin = origin) => call(voteTip, `/api/tips/${tip}/like`, {
    method: 'PUT', headers: { Origin, Cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ liked }), env, params: { id: tip }
  });
  assert.equal((await submit({ auth: '' })).status, 401);
  assert.equal((await submit({ verification: { ...verified, action: 'wrong' } })).status, 400);
  assert.equal((await submit({ bindings: { ...env, TIP_LIMIT: limiter(false) } })).status, 429);
  for (const sourceUrl of ['https://example.com/status', 'https://www.cloudflarestatus.com.evil.test/incidents/1234',
    'https://www.cloudflarestatus.com/', 'https://github.com/octo/team/issues/1', 'https://www.cloudflarestatus.com:8080/incidents/123']) {
    assert.equal((await submit({ data: { ...body, sourceUrl } })).status, 400);
  }
  assert.deepEqual(await list(), []);
  const posted = await submit();
  assert.equal(posted.status, 201);
  const { id } = await posted.json();
  assert.equal((await submit({ data: { ...body, sourceUrl: 'https://www.cloudflarestatus.com/incidents/abc123' } })).status, 409);
  assert.equal((await list())[0].sourceUrl, 'https://www.cloudflarestatus.com/incidents/abc123');
  const cve = { ...body, title: 'CVE report', sourceUrl: '', cve: 'cve-2025-12345' };
  assert.equal((await submit({ data: cve, state: 'REJECTED' })).status, 422);
  const publishedCve = await submit({ data: cve });
  assert.equal(publishedCve.status, 201);
  const { id: cveId } = await publishedCve.json();
  assert.equal((await submit({ data: { ...body, sourceUrl: 'https://nvd.nist.gov/vuln/detail/CVE-2025-12345' } })).status, 409);
  assert.deepEqual((await list()).map((tip: { id: number }) => tip.id), [cveId, id]);
  assert.equal(Object.hasOwn((await list())[0], 'submitter_github_id'), false);
  assert.equal((await like(id, true, '')).status, 401);
  assert.equal((await like(id, true, reviewer, 'https://elsewhere.test')).status, 403);
  assert.equal((await like(id, true, author)).status, 403);
  assert.equal((await like(id, true)).status, 200);
  assert.equal((await like(id, true)).status, 200);
  assert.deepEqual((await list(reviewer)).map((tip: { id: number; likes: number; liked: number }) => [tip.id, tip.likes, tip.liked]),
    [[id, 1, 1], [cveId, 0, 0]]);
  assert.equal((await like(id, false)).status, 200);
  assert.equal((await list())[0].id, cveId);
  await like(id, true);
  assert.deepEqual((await json(feed())).items, []);
  assert.deepEqual((await json(edition())).calendar, []);
  assert.equal((await call(getQueue, '/api/editorial', { headers: { Cookie: reviewer }, env })).status, 401);
  const headers = { Authorization: `Bearer ${editorToken}`, 'Content-Type': 'application/json' };
  const admin = (data?: unknown) => data
    ? call(postAction, '/api/editorial', { method: 'POST', headers, body: JSON.stringify(data), env })
    : call(getQueue, '/api/editorial', { headers, env });
  assert.equal((await json(admin())).tips[0].likes, 1);
  const convert = { action: 'save', tipId: id, report: { ...body, historical: false, takeaway: 'Test failover.' } };
  const drafted = await admin(convert);
  assert.equal(drafted.status, 201);
  assert.equal((await admin(convert)).status, 409);
  const { id: reportId } = await drafted.json();
  assert.equal((await incident(reportId)).status, 404);
  assert.equal((await like(id, true)).status, 404);
  assert.equal((await admin({ action: 'dismiss_tip', tipId: cveId })).status, 200);
  assert.deepEqual(await list(), []);
  assert.equal((await admin({ action: 'publish', id: reportId, door: { year: 2026, day: 2 } })).status, 200);
  assert.equal((await incident(reportId)).status, 404);
  assert.equal((await incident(reportId, '2026-12-02T00:00:00Z')).status, 200);

  // A dismissed tip does not hold its source: another account can send it again, without the old likes.
  sqlite.prepare('INSERT INTO community_tip_likes VALUES (?, 3)').run(cveId);
  const again = await submit({ data: cve, auth: reviewer });
  assert.equal(again.status, 201);
  assert.equal((await again.json()).id, cveId);
  assert.deepEqual((await list()).map((tip: { id: number; likes: number }) => [tip.id, tip.likes]), [[cveId, 0]]);
  // A source that became a report stays taken.
  assert.equal((await submit({ auth: reviewer })).status, 409);

  // The desk sees who sent a tip and can block that account.
  const pending = (await json(admin())).tips[0];
  assert.deepEqual([pending.submitter_github_id, pending.submitter_login], [2, 'reviewer-2']);
  assert.equal((await admin({ action: 'block_submitter', tipId: cveId })).status, 200);
  assert.deepEqual(await list(), []);
  assert.equal((await json(call(listTips, '/api/tips', { headers: { Cookie: reviewer }, env }))).viewer, null);
  assert.equal((await submit({ data: cve, auth: reviewer })).status, 401);
  assert.equal((await signIn(call, env, { id: 2, login: 'reviewer-2' })).headers.get('Location'), '/submit?signin=failed');
  assert.deepEqual((await json(admin())).blocks.map((row: { github_id: number; login: string }) => [row.github_id, row.login]), [[2, 'reviewer-2']]);
  assert.equal((await admin({ action: 'unblock', githubId: 2 })).status, 200);
  assert.equal((await admin({ action: 'unblock', githubId: 2 })).status, 409);
  assert.equal((await signIn(call, env, { id: 2, login: 'reviewer-2' })).headers.get('Location'), '/submit');

  // One account can send only so many tips in 24 hours.
  const filler = sqlite.prepare(`INSERT INTO community_tips (category, title, summary, source_url, submitter_github_id, submitted_at)
    VALUES ('outage', 'Filler', 'Filler', ?, 1, '2026-12-01T12:00:00.000Z')`);
  for (let n = 0; n < 10; n++) filler.run(`https://www.githubstatus.com/incidents/filler${n}`);
  const fresh = { ...body, sourceUrl: 'https://www.githubstatus.com/incidents/fresh1' };
  assert.equal((await submit({ data: fresh })).status, 429);
  sqlite.exec("UPDATE community_tips SET submitted_at = '2026-11-29T12:00:00.000Z' WHERE title = 'Filler'");
  assert.equal((await submit({ data: fresh })).status, 201);
});
