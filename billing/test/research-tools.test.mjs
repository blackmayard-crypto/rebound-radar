import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { getPlatformProxy } from 'wrangler';
import { createMemberSession, hash } from '../access.mjs';
import {
  deliverResearchAlerts, readResearchTools, stopResearchAlerts, updateResearchAlerts, updateResearchWatchlist,
} from '../research-tools.mjs';
import { createWorker } from '../worker.mjs';

const timestamp = 1798549200;
const origin = 'https://members.example.test';
const member = { member_id: 'a'.repeat(64) };
const other = { member_id: 'b'.repeat(64) };
const email = 'member@example.test';
const inheritedAddress = 'other@example.test';
const paid = async () => ({ tier: 'pro' });
const verifiedEmail = address => hash('email:' + address);
let platform;
let env;
const rows = (sql, ...args) => env.DB.prepare(sql).bind(...args).all().then(result => result.results);
const write = (sql, ...args) => env.DB.prepare(sql).bind(...args).run();

before(async () => {
  platform = await getPlatformProxy({ configPath: 'wrangler.jsonc', persist: false });
  env = {
    DB: platform.env.DB, PUBLIC_ORIGIN: origin, DEPLOYMENT_MODE: 'production',
    ENABLE_RESEARCH_TOOLS: 'true', ENABLE_RESEARCH_ALERT_DELIVERY: 'true', RESEND_API_KEY: 're_fixture',
  };
  const dir = new URL('../migrations/', import.meta.url);
  for (const migration of (await readdir(dir)).filter(name => name.endsWith('.sql')).sort()) {
    const schema = await readFile(new URL(migration, dir), 'utf8');
    await env.DB.batch(schema.split(';').filter(sql => sql.trim()).map(sql => env.DB.prepare(sql)));
  }
});
after(async () => { await platform?.dispose(); });

beforeEach(async () => {
  for (const table of ['research_alert_deliveries', 'research_alert_opt_ins', 'research_watchlist', 'research_edition_companies',
    'research_daily_closes', 'research_symbols', 'research_editions', 'email_identities', 'sessions', 'members']) {
    await write('DELETE FROM ' + table);
  }
  await write('INSERT INTO members (member_id, stripe_customer) VALUES (?, ?), (?, NULL)', member.member_id, 'cus_fixture', other.member_id);
  await write('INSERT INTO email_identities VALUES (?, ?), (?, ?)', await verifiedEmail(email), member.member_id,
    await verifiedEmail(inheritedAddress), other.member_id);
  await write(`INSERT INTO research_symbols (symbol, company_name, price_source_name, price_source_url, external_chart_url)
    VALUES (?, ?, ?, ?, NULL), (?, ?, NULL, NULL, ?)`,
    'EXAM', 'Example Company', 'Example source', 'https://example.test/prices',
    'TEST', 'Test Company', 'https://example.test/market-chart');
  await write('INSERT INTO research_daily_closes VALUES (?, ?, ?), (?, ?, ?), (?, ?, ?)',
    'EXAM', '2026-12-28', 2100, 'EXAM', '2026-12-29', 2300, 'EXAM', '2027-01-02', 2500);
  await write('INSERT INTO research_editions VALUES (?, ?, ?, ?), (?, ?, ?, ?), (?, ?, ?, ?)',
    'release', 'Pro edition', 'Premium edition', timestamp - 20,
    'later', 'Scheduled', 'Scheduled Premium', timestamp + 20,
    'older', 'Old edition', 'Old Premium', timestamp - 200);
  await write('INSERT INTO research_edition_companies VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?), (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)',
    'release', 'EXAM', '2026-12-29', 'Earnings released', 'https://example.test/earnings',
    'release', 'TEST', '2026-12-29', 'Second company', 'https://example.test/earnings-test',
    'later', 'EXAM', '2026-12-29', 'Unpublished', 'https://example.test/unpublished',
    'older', 'EXAM', '2026-12-29', 'Earlier edition', 'https://example.test/earlier');
});

async function subscribeAndFollow() {
  await updateResearchWatchlist(env.DB, member, { symbol: ' exam ', follow: true }, timestamp - 60);
  await updateResearchWatchlist(env.DB, member, { symbol: 'TEST', follow: true }, timestamp - 60);
  await updateResearchAlerts(env.DB, member, { enabled: true, email }, timestamp - 50);
}

test('historical chart uses chronological closes and hides future prices and unpublished editions', async () => {
  await subscribeAndFollow();
  const a = await readResearchTools(env, member, null, timestamp);
  assert.deepEqual(a.chart.prices.map(day => day.closeCents), [2100, 2300]);
  assert.deepEqual(a.chart.events.map(event => event.edition), ['release', 'older']);
  assert.equal(a.chart.sourceUrl, 'https://example.test/prices');
  assert.equal(a.alerts.email, email);
  assert.equal(a.companies[0].followed, true);
  const b = await readResearchTools(env, other, 'EXAM', timestamp);
  assert.equal(b.companies[0].followed, false);
  assert.equal(b.alerts.enabled, false);
  const external = await readResearchTools(env, member, 'TEST', timestamp);
  assert.deepEqual(external.chart.prices, []);
  assert.equal(external.chart.externalChartUrl, 'https://example.test/market-chart');
  await assert.rejects(readResearchTools(env, member, 'OTHER', timestamp), { status: 404 });
});

test('opt-in requires a matching verified identity and repeat requests keep the original opt-in', async () => {
  await assert.rejects(updateResearchAlerts(env.DB, member, { enabled: true, email: inheritedAddress }, timestamp), { status: 400 });
  await updateResearchAlerts(env.DB, member, { enabled: true, email }, timestamp - 50);
  const [initial] = await rows('SELECT * FROM research_alert_opt_ins');
  await updateResearchAlerts(env.DB, member, { enabled: true, email }, timestamp);
  assert.deepEqual(await rows('SELECT * FROM research_alert_opt_ins'), [initial]);
  await stopResearchAlerts(env.DB, initial.opt_out_token);
  await stopResearchAlerts(env.DB, initial.opt_out_token);
  assert.deepEqual(await rows('SELECT * FROM research_alert_opt_ins'), []);
});

test('alerts deliver once per paid member and edition, including concurrent runs and multiple followed companies', async () => {
  await subscribeAndFollow();
  const sent = [];
  const send = async (_env, _origin, candidate, key) => sent.push([candidate.email, candidate.edition_id, key]);
  await Promise.all([
    deliverResearchAlerts(env, origin, timestamp, paid, send),
    deliverResearchAlerts(env, origin, timestamp, paid, send),
  ]);
  await deliverResearchAlerts(env, origin, timestamp + 1, paid, send);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].slice(0, 2), [email, 'release']);
  assert.equal((await rows('SELECT edition_id, sent_at FROM research_alert_deliveries'))[0].sent_at, timestamp);
});

test('sending stays off when disabled, skips free members and stops after opt-out', async () => {
  await subscribeAndFollow();
  const sent = [];
  const send = async (_env, _origin, candidate) => sent.push(candidate.edition_id);
  await deliverResearchAlerts({ ...env, ENABLE_RESEARCH_ALERT_DELIVERY: undefined }, origin, timestamp, paid, send);
  assert.deepEqual(await rows('SELECT * FROM research_alert_deliveries'), []);
  await deliverResearchAlerts(env, origin, timestamp, async () => ({ tier: 'free' }), send);
  const [optIn] = await rows('SELECT opt_out_token FROM research_alert_opt_ins');
  await stopResearchAlerts(env.DB, optIn.opt_out_token);
  await deliverResearchAlerts(env, origin, timestamp + 901, paid, send);
  assert.deepEqual(sent, []);
});

test('a retry after an uncertain delivery uses the same provider key', async () => {
  await subscribeAndFollow();
  const attempts = [];
  const send = async (_env, _origin, candidate, key) => {
    if (candidate.edition_id !== 'release') return;
    attempts.push(key);
    if (attempts.length === 1) throw new Error('Fixture timeout');
  };
  await deliverResearchAlerts(env, origin, timestamp, paid, send);
  await deliverResearchAlerts(env, origin, timestamp + 1, paid, send);
  assert.equal(attempts.length, 1);
  await deliverResearchAlerts(env, origin, timestamp + 901, paid, send);
  assert.deepEqual(attempts, [attempts[0], attempts[0]]);
});

test('worker gates research tools and accepts same-origin email opt-out without a login', async () => {
  const worker = createWorker({ clock: () => timestamp * 1000 });
  const session = await createMemberSession(env.DB, other.member_id, timestamp);
  const headers = { Origin: origin, 'Content-Type': 'application/json', Cookie: '__Host-rr_session=' + session };
  const call = (path, options, overrides = {}) =>
    worker.fetch(new Request(origin + '/api/' + path, options), { ...env, ...overrides });
  assert.equal((await call('research-tools')).status, 401);
  assert.equal((await call('research-tools', { headers })).status, 403);
  assert.equal((await call('research-tools', { headers }, { ENABLE_RESEARCH_TOOLS: undefined })).status, 404);
  await subscribeAndFollow();
  const [optIn] = await rows('SELECT opt_out_token FROM research_alert_opt_ins');
  const body = JSON.stringify({ token: optIn.opt_out_token });
  assert.equal((await call('research-alerts/unsubscribe', { method: 'POST', body, headers: {
    Origin: 'https://other.example.test', 'Content-Type': 'application/json',
  } })).status, 403);
  assert.equal((await call('research-alerts/unsubscribe', { method: 'POST', body,
    headers: { Origin: origin, 'Content-Type': 'application/json' },
  }, { ENABLE_RESEARCH_TOOLS: undefined })).status, 200);
  assert.deepEqual(await rows('SELECT * FROM research_alert_opt_ins'), []);
});
