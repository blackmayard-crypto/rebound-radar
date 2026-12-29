import { randomBytes, timingSafeEqual } from "node:crypto";

const TEST_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const MEMBER = /^[a-z0-9_-]{1,40}$/;
const HASH = /^[a-f0-9]{64}$/;
const SANDBOX_COOKIE = 'rr_sandbox_session';
const PRODUCTION_COOKIE = '__Host-rr_session';
const SESSION_SECONDS = 8 * 60 * 60;
const encoder = new TextEncoder();

export async function hash(token) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(token));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function sandboxOrigin(value) {
  const url = new URL(value);
  if (url.href !== url.origin + '/' || (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))) {
    throw new Error('Configure a fixed HTTPS origin or local loopback origin');
  }
  return url.origin;
}

export function sessionToken(request, production = false) {
  const name = production ? PRODUCTION_COOKIE : SANDBOX_COOKIE;
  const entry = request.headers.get('Cookie')?.split(/; */).find(part => part.startsWith(name + '='));
  const token = entry?.slice(name.length + 1);
  return TEST_TOKEN.test(token ?? '') ? token : null;
}

export function cookie(token, origin, production = false) {
  const name = production ? PRODUCTION_COOKIE : SANDBOX_COOKIE;
  const secure = origin.startsWith('https:') ? '; Secure' : '';
  return `${name}=${token ?? ''}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${token ? SESSION_SECONDS : 0}${secure}`;
}

export async function signIn(db, testerHashes, token, now) {
  if (typeof token !== 'string' || !TEST_TOKEN.test(token)) return null;
  const digest = await hash(token);
  const entries = Object.entries(JSON.parse(testerHashes ?? '{}'));
  const match = entries.find(([member, expected]) => MEMBER.test(member) && HASH.test(expected) &&
    timingSafeEqual(encoder.encode(digest), encoder.encode(expected)));
  if (!match) return null;

  return createMemberSession(db, match[0], now);
}

export async function createMemberSession(db, member, now, credential = null) {
  const session = randomBytes(32).toString('base64url');
  const sessionHash = await hash(session);
  const insert = credential
    ? db.prepare(`INSERT INTO sessions SELECT ?, member_id, ? FROM email_identities
        JOIN email_passwords USING (email_hash) WHERE member_id = ? AND email_hash = ? AND password_digest = ?`)
      .bind(sessionHash, now + SESSION_SECONDS, member, credential.emailHash, credential.digest)
    : db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').bind(sessionHash, member, now + SESSION_SECONDS);
  const [, , result] = await db.batch([
    db.prepare('INSERT OR IGNORE INTO members (member_id) VALUES (?)').bind(member),
    db.prepare('DELETE FROM sessions WHERE expires <= ?').bind(now),
    insert,
  ]);
  return result.meta.changes === 1 ? session : null;
}

export async function getMember(db, testerHashes, token, now, production = false) {
  if (!token) return null;
  const member = await db.prepare(
    'SELECT members.* FROM sessions JOIN members USING (member_id) WHERE token_hash = ? AND expires > ?',
  ).bind(await hash(token), now).first();
  if (production) return member && HASH.test(member.member_id) ? member : null;
  const testers = JSON.parse(testerHashes ?? '{}');
  return member && Object.hasOwn(testers, member.member_id) && HASH.test(testers[member.member_id]) ? member : null;
}
