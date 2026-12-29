import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { createMemberSession, hash } from './access.mjs';

const SALT = /^[a-f0-9]{32}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const DUMMY_SALT = '0'.repeat(32);
const DUMMY_DIGEST = '0'.repeat(64);

export function normalizedPassword(value) {
  if (typeof value !== 'string' || value.length > 256) return null;
  const password = value.normalize('NFC');
  const length = [...password].length;
  return length >= 15 && length <= 128 ? password : null;
}

export async function derivePasswordResponse(request) {
  const { password, salt } = await request.json();
  if (!normalizedPassword(password) || !SALT.test(salt ?? '')) return new Response(null, { status: 400 });
  const digest = scryptSync(password, Buffer.from(salt, 'hex'), 32,
    { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 });
  return Response.json({ digest: digest.toString('hex') });
}

async function derive(env, password, salt) {
  const hasher = env.PASSWORD_HASHER.get(env.PASSWORD_HASHER.idFromName(salt[0]));
  const response = await hasher.fetch('https://password-hasher.internal/derive', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password, salt }),
  });
  if (!response.ok) throw new Error('Password derivation failed');
  const { digest } = await response.json();
  if (!DIGEST.test(digest ?? '')) throw new Error('Invalid password digest');
  return digest;
}

export async function replaceMemberPassword(env, emailHash, member, password, tokenHash) {
  const salt = randomBytes(16).toString('hex');
  const digest = await derive(env, password, salt);
  // Claim the verified request and revoke sessions in one transaction. If a
  // concurrent reset already finished, its deletion of old requests wins.
  const [written] = await env.DB.batch([
    env.DB.prepare(`INSERT INTO email_passwords (email_hash, salt, password_digest)
      SELECT email_hash, ?, ? FROM email_password_attempts WHERE token_hash = ?
      ON CONFLICT(email_hash) DO UPDATE SET salt = excluded.salt, password_digest = excluded.password_digest`)
      .bind(salt, digest, tokenHash),
    env.DB.prepare(`DELETE FROM sessions WHERE member_id = ? AND EXISTS
      (SELECT 1 FROM email_passwords WHERE email_hash = ? AND password_digest = ?)`)
      .bind(member, emailHash, digest),
    env.DB.prepare(`DELETE FROM email_password_attempts WHERE email_hash = ? AND EXISTS
      (SELECT 1 FROM email_passwords WHERE email_hash = ? AND password_digest = ?)`)
      .bind(emailHash, emailHash, digest),
    env.DB.prepare(`DELETE FROM email_attempts WHERE email_hash = ? AND EXISTS
      (SELECT 1 FROM email_passwords WHERE email_hash = ? AND password_digest = ?)`)
      .bind(emailHash, emailHash, digest),
  ]);
  return written.meta.changes === 1 ? digest : null;
}

export async function signInWithPassword(request, env, address, password, now) {
  const [emailHash, ipHash] = await Promise.all([
    hash('email:' + address), hash('ip:' + (request.headers.get('CF-Connecting-IP') ?? 'unknown')),
  ]);
  const window = Math.floor(now / 900);
  const limits = [[`password-address:${emailHash}:${window}`, 8], [`password-ip:${ipHash}:${window}`, 40]];
  const counts = await env.DB.batch([
    env.DB.prepare('DELETE FROM email_rate_limits WHERE expires <= ?').bind(now),
    ...limits.map(([bucket]) => env.DB.prepare(`INSERT INTO email_rate_limits VALUES (?, 1, ?)
      ON CONFLICT(bucket) DO UPDATE SET count = count + 1 RETURNING count`).bind(bucket, (window + 1) * 900)),
  ]);
  if (limits.some(([, maximum], index) => counts[index + 1].results[0].count > maximum)) return { limited: true };
  const credential = await env.DB.prepare(`SELECT member_id, salt, password_digest FROM email_passwords
    JOIN email_identities USING (email_hash) WHERE email_hash = ?`).bind(emailHash).first();
  const digest = await derive(env, password, credential?.salt ?? DUMMY_SALT);
  const matches = timingSafeEqual(Buffer.from(digest, 'hex'), Buffer.from(credential?.password_digest ?? DUMMY_DIGEST, 'hex'));
  if (!matches || !credential) return {};
  const session = await createMemberSession(env.DB, credential.member_id, now, { emailHash, digest });
  return { session };
}
