import { randomBytes } from 'node:crypto';
import { hash, createMemberSession } from './access.mjs';
import { replaceMemberPassword } from './passwords.mjs';

const TTL = 600;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const browserCookie = '__Host-rr_email';
const randomToken = () => randomBytes(32).toString('base64url');
export const emailCookie = token => `${browserCookie}=${token ?? ''}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${token ? TTL : 0}`;

export function normalizeEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  // ASCII mailbox addresses, including plus addressing; never strip dots or plus tags.
  if (email.length > 254 || !/^[a-z0-9!#$%&'*+\/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+\/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(email)) return null;
  return email;
}

export function emailConfigured(env) {
  return env.ENABLE_EMAIL_SIGN_IN === 'true' && /^re_[A-Za-z0-9_-]+$/.test(env.RESEND_API_KEY ?? '');
}

export async function sendLoginEmail(env, email, token, origin, purpose, linkExistingMember) {
  const isPassword = purpose === 'password';
  const link = `${origin}/#email_token=${token}${isPassword ? '&purpose=password' : ''}`;
  const instruction = isPassword && !linkExistingMember ? 'Confirm the email address you used to request the link.' : 'Open it in the browser where you requested it.';
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json', 'Idempotency-Key': 'login-' + await hash(token) },
    body: JSON.stringify({
      from: 'Rebound Radar <signin@auth.reboundradarresearch.com>', to: [email],
      subject: isPassword ? 'Set or reset your Rebound Radar password' : 'Your secure Rebound Radar sign-in link',
      text: `Confirm your Rebound Radar ${isPassword ? 'password request' : 'registration or sign-in'}:\n\n${link}\n\nThis one-time link expires in 10 minutes. ${instruction} If you did not request it, ignore this email. Registration is free. A subscription requires a separate checkout confirmation.`,
    }),
  });
  if (!response.ok || typeof (await response.json()).id !== 'string') throw new Error('Email delivery unavailable');
}

export async function requestEmailSignIn(request, env, origin, now, email, linkMember = null, send = sendLoginEmail, purpose = 'signin') {
  if (!emailConfigured(env) || !origin.startsWith('https://')) throw new Error('Email sign-in unavailable');
  const address = normalizeEmail(email);
  if (!address) return { invalid: true };
  const emailHash = await hash('email:' + address);
  const table = purpose === 'password' ? 'email_password_attempts' : 'email_attempts';
  const ipHash = await hash('ip:' + (request.headers.get('CF-Connecting-IP') ?? 'unknown'));
  const limits = [[`email:${emailHash}:${Math.floor(now / 60)}`, 1],
    [`email-hour:${emailHash}:${Math.floor(now / 3600)}`, 5],
    [`ip:${ipHash}:${Math.floor(now / 3600)}`, 20], [`day:${Math.floor(now / 86400)}`, 85]];
  // D1 batch executes atomically. Each reservation returns its own post-increment count.
  const results = await env.DB.batch([
    env.DB.prepare('DELETE FROM email_rate_limits WHERE expires <= ?').bind(now),
    env.DB.prepare(`DELETE FROM ${table} WHERE expires <= ?`).bind(now),
    ...limits.map(([bucket]) => env.DB.prepare('INSERT INTO email_rate_limits VALUES (?, 1, ?) ON CONFLICT(bucket) DO UPDATE SET count = count + 1 RETURNING count').bind(bucket, now + 172800)),
  ]);
  if (limits.some(([, maximum], i) => results[i + 2].results[0].count > maximum)) return { accepted: true };
  const token = randomToken();
  const browser = randomToken();
  const tokenHash = await hash(token);
  await env.DB.prepare(`INSERT INTO ${table} (token_hash, browser_hash, email_hash, link_member, expires) VALUES (?, ?, ?, ?, ?)`)
    .bind(tokenHash, await hash(browser), emailHash, linkMember, now + TTL).run();
  try { await send(env, address, token, origin, purpose, Boolean(linkMember)); }
  catch {
    await env.DB.prepare(`DELETE FROM ${table} WHERE token_hash = ?`).bind(tokenHash).run();
    throw new Error('Email delivery unavailable');
  }
  return { accepted: true, cookie: emailCookie(browser) };
}

export async function confirmEmailSignIn(request, env, token, now, currentMember = null, password = null, email = undefined) {
  if (!emailConfigured(env) || !TOKEN.test(token ?? '')) return null;
  const browser = request.headers.get('Cookie')?.split(/; */).find(part => part.startsWith(browserCookie + '='))?.slice(browserCookie.length + 1);
  const address = normalizeEmail(email);
  if (password && email !== undefined && !address) return null;
  const browserHash = TOKEN.test(browser ?? '') ? await hash(browser) : null;
  const emailHash = password && address ? await hash('email:' + address) : null;
  if (!browserHash && !emailHash) return null;
  const tokenHash = await hash(token);
  const attempt = password ? await env.DB.prepare(`SELECT email_hash, link_member FROM email_password_attempts
      WHERE token_hash = ? AND expires > ?
        AND (browser_hash = ? OR (link_member IS NULL AND email_hash = ?))
        AND (? IS NULL OR email_hash = ?)`)
    .bind(tokenHash, now, browserHash, emailHash, emailHash, emailHash).first()
    : await env.DB.prepare(`DELETE FROM email_attempts WHERE token_hash = ? AND browser_hash = ?
      AND expires > ? RETURNING email_hash, link_member`)
      .bind(tokenHash, browserHash, now).first();
  if (!attempt || (attempt.link_member && attempt.link_member !== currentMember)) return null;
  const member = attempt.link_member ?? attempt.email_hash;
  await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO members (member_id) VALUES (?)').bind(member),
    env.DB.prepare('INSERT OR IGNORE INTO email_identities VALUES (?, ?)').bind(attempt.email_hash, member),
  ]);
  const identity = await env.DB.prepare('SELECT member_id FROM email_identities WHERE email_hash = ?').bind(attempt.email_hash).first();
  // Never merge or replace an existing identity based only on an entered email address.
  if (!identity || (attempt.link_member && identity.member_id !== attempt.link_member)) return null;
  if (!password) return createMemberSession(env.DB, identity.member_id, now);
  const digest = await replaceMemberPassword(env, attempt.email_hash, identity.member_id, password, tokenHash);
  return digest && createMemberSession(env.DB, identity.member_id, now, { emailHash: attempt.email_hash, digest });
}
