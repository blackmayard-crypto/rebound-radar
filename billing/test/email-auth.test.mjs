import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test, before, after } from 'node:test';
import { getPlatformProxy } from 'wrangler';
import { hash, getMember } from '../access.mjs';
import { normalizeEmail, requestEmailSignIn, confirmEmailSignIn } from '../email-auth.mjs';
import { createWorker } from '../worker.mjs';

let platform, env;
const now = 1796439600;
const origin = 'https://members.example.test';
before(async () => {
  platform = await getPlatformProxy({ configPath: 'wrangler.jsonc', persist: false });
  for (const migration of ['0001_sandbox.sql', '0002_holiday_checkout.sql', '0003_production_members.sql', '0004_email_sign_in.sql']) {
    const schema = await readFile(new URL('../migrations/' + migration, import.meta.url), 'utf8');
    await platform.env.DB.batch(schema.split(';').filter(x => x.trim()).map(x => platform.env.DB.prepare(x)));
  }
  env = { DB: platform.env.DB, ENABLE_EMAIL_SIGN_IN: 'true', RESEND_API_KEY: 're_fixture' };
});
after(async () => { await platform?.dispose(); });
const req = (cookie = '', ip = '192.0.2.1') => new Request(origin, { headers: { Cookie: cookie, 'CF-Connecting-IP': ip } });
async function start(email, time = now, member = null, ip) {
  let delivered;
  const result = await requestEmailSignIn(req('', ip), env, origin, time, email, member, async (_, to, token) => { delivered = { to, token }; });
  return { ...result, ...delivered };
}

test('accepts diverse mailbox providers and plus addresses, rejects injection', () => {
  for (const address of ['name@yahoo.com', 'name@outlook.com', 'first.last+tag@custom.example']) assert.equal(normalizeEmail(address), address);
  assert.equal(normalizeEmail(' USER@Yahoo.COM '), 'user@yahoo.com');
  for (const address of ['a@localhost', 'a\r\nBcc:x@example.com', 'a..b@example.com', 'a@bad-.com', null]) assert.equal(normalizeEmail(address), null);
});
test('new email signup verifies once, creates free account and preserves hashed-only storage', async () => {
  const entry = await start('new@yahoo.com');
  assert.equal(entry.to, 'new@yahoo.com');
  const stored = await env.DB.prepare('SELECT * FROM email_attempts WHERE token_hash = ?').bind(await hash(entry.token)).first();
  assert.equal(stored.email_hash, await hash('email:new@yahoo.com'));
  assert.equal(JSON.stringify(stored).includes(entry.token), false);
  assert.equal(await confirmEmailSignIn(req(), env, entry.token, now), null);
  const session = await confirmEmailSignIn(req(entry.cookie), env, entry.token, now);
  assert.ok(session);
  const member = await getMember(env.DB, '{}', session, now, true);
  assert.equal(member.member_id, stored.email_hash);
  assert.equal(member.stripe_customer, null);
  assert.equal(await confirmEmailSignIn(req(entry.cookie), env, entry.token, now), null);
});
test('expired and tampered tokens cannot sign in', async () => {
  const entry = await start('expired@outlook.com');
  assert.equal(await confirmEmailSignIn(req(entry.cookie), env, 'x'.repeat(43), now), null);
  assert.equal(await confirmEmailSignIn(req(entry.cookie), env, entry.token, now + 600), null);
});
test('existing Google member links verified email without changing member or Stripe account', async () => {
  const member = await hash('google:existing');
  await env.DB.prepare('INSERT INTO members(member_id, stripe_customer) VALUES (?, ?)').bind(member, 'cus_existing').run();
  const entry = await start('member@company.example', now, member);
  const session = await confirmEmailSignIn(req(entry.cookie), env, entry.token, now, member);
  assert.equal((await getMember(env.DB, '{}', session, now, true)).stripe_customer, 'cus_existing');
  const repeat = await start('member@company.example', now + 61);
  const next = await confirmEmailSignIn(req(repeat.cookie), env, repeat.token, now + 61);
  assert.equal((await getMember(env.DB, '{}', next, now + 61, true)).member_id, member);
});
test('email already linked to another member cannot be rebound; link requires original account', async () => {
  const member = await hash('google:other');
  const conflict = await start('member@company.example', now + 122, member);
  assert.equal(await confirmEmailSignIn(req(conflict.cookie), env, conflict.token, now + 122, member), null);
  const mismatch = await start('mismatch@example.com', now, member);
  assert.equal(await confirmEmailSignIn(req(mismatch.cookie), env, mismatch.token, now), null);
});
test('cooldown is nondisclosing and does not send twice', async () => {
  const first = await start('limited@custom.example');
  const next = await start('limited@custom.example');
  assert.ok(first.token);
  assert.equal(next.accepted, true);
  assert.equal(next.token, undefined);
  assert.equal(next.cookie, undefined);
});
test('failed delivery invalidates its token and never grants a session', async () => {
  let token;
  await assert.rejects(requestEmailSignIn(req(), env, origin, now, 'failed@example.com', null, async (_, __, value) => { token = value; throw new Error('provider'); }));
  assert.equal(await env.DB.prepare('SELECT * FROM email_attempts WHERE token_hash = ?').bind(await hash(token)).first(), null);
});
test('HTTP endpoints require same-origin JSON POST; feature remains disabled without configuration', async () => {
  const worker = createWorker({ clock: () => now * 1000 });
  const runtime = { ...env, PUBLIC_ORIGIN: origin, DEPLOYMENT_MODE: 'production' };
  const crossSite = new Request(origin + '/api/email/start', { method: 'POST', headers: { Origin: 'https://attacker.example', 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'x@example.com' }) });
  assert.equal((await worker.fetch(crossSite, runtime)).status, 403);
  assert.equal((await worker.fetch(new Request(origin + '/api/email/start'), runtime)).status, 405);
  const disabled = { ...runtime, ENABLE_EMAIL_SIGN_IN: 'false' };
  const config = await (await worker.fetch(new Request(origin + '/api/config'), disabled)).json();
  assert.equal(config.emailSignInAvailable, false);
  assert.ok(config.checkoutConfigurationIssues.includes('restricted_live_stripe_key_required'));
  assert.equal(JSON.stringify(config).includes(env.RESEND_API_KEY), false);
});
test('network and daily caps fail closed without sending more messages', async () => {
  const day = now + 86400;
  const ip = '192.0.2.50';
  const bucket = `ip:${await hash('ip:' + ip)}:${Math.floor(day / 3600)}`;
  await env.DB.prepare('INSERT INTO email_rate_limits VALUES (?, 20, ?)').bind(bucket, day + 7200).run();
  assert.equal((await start('network@example.com', day, null, ip)).token, undefined);
  await env.DB.prepare('INSERT INTO email_rate_limits VALUES (?, 85, ?) ON CONFLICT(bucket) DO UPDATE SET count=85').bind(`day:${Math.floor(day / 86400)}`, day + 86400).run();
  assert.equal((await start('daily@example.com', day, null, '192.0.2.51')).token, undefined);
});
test('API flow creates only a free session and consumes a link exactly once', async () => {
  let token;
  const worker = createWorker({ clock: () => (now + 172800) * 1000, sendEmail: async (_, __, value) => { token = value; } });
  const runtime = { ...env, PUBLIC_ORIGIN: origin, DEPLOYMENT_MODE: 'production' };
  const post = (route, body, cookies='') => new Request(origin + route, { method: 'POST', headers: { Origin: origin, Cookie: cookies, 'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.60' }, body: JSON.stringify(body) });
  const startResponse = await worker.fetch(post('/api/email/start', { email: 'api@outlook.com' }), runtime);
  assert.equal(startResponse.status, 200);
  const browser = startResponse.headers.get('Set-Cookie');
  assert.ok(token);
  const finish = await worker.fetch(post('/api/email/confirm', { token }, browser), runtime);
  assert.equal(finish.status, 200);
  assert.match(finish.headers.get('Set-Cookie'), /__Host-rr_session=/);
  assert.equal((await worker.fetch(post('/api/email/confirm', { token }, browser), runtime)).status, 400);
});
