import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { hash, createMemberSession } from './access.mjs';

const googleKeys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
const oauthCookie = '__Host-rr_oauth';
const codePattern = /^[A-Za-z0-9_-]{43}$/;
const oauthSeconds = 10 * 60;
const newToken = () => randomBytes(32).toString('base64url');

export function oauthConfigured(env) {
  return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
}

function requireOAuth(env, origin) {
  if (!oauthConfigured(env)) {
    const code = !env.GOOGLE_CLIENT_ID && !env.GOOGLE_CLIENT_SECRET
      ? 'oauth_client_bindings_missing'
      : !env.GOOGLE_CLIENT_ID ? 'oauth_client_id_missing' : 'oauth_client_secret_missing';
    throw Object.assign(new Error('Production sign-in is not configured'), { code });
  }
  if (!origin.startsWith('https://')) {
    throw Object.assign(new Error('Production sign-in requires HTTPS'), { code: 'oauth_origin_not_https' });
  }
}

function stateCookie(state = '') {
  return `${oauthCookie}=${state}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${state ? oauthSeconds : 0}`;
}

function redirect(url, cookie) {
  return new Response(null, {
    status: 303,
    headers: { Location: url, 'Set-Cookie': cookie, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
  });
}

export async function startMemberSignIn(env, origin, now) {
  requireOAuth(env, origin);
  const state = newToken();
  const nonce = newToken();
  const verifier = newToken();
  const challenge = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))).toString('base64url');
  await env.DB.batch([
    env.DB.prepare('DELETE FROM oauth_attempts WHERE expires <= ?').bind(now),
    env.DB.prepare('INSERT INTO oauth_attempts VALUES (?, ?, ?, ?)').bind(await hash(state), nonce, verifier, now + oauthSeconds),
  ]);
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID, redirect_uri: origin + '/api/auth/callback',
    response_type: 'code', scope: 'openid', state, nonce, code_challenge: challenge, code_challenge_method: 'S256',
  });
  return redirect(url.href, stateCookie(state));
}

export async function exchangeGoogleCode(env, origin, code, verifier) {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code', code, code_verifier: verifier, client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: origin + '/api/auth/callback',
    }),
    // Older Workers runtimes reject redirect:"error" before sending the request.
    // Manual never follows redirects; the !response.ok check below rejects them.
    redirect: 'manual',
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) {
    // Never reflect Google's raw response: it can contain sensitive request data.
    const body = await response.json().catch(() => ({}));
    const reason = body.error === 'invalid_client' ? 'client_rejected'
      : body.error === 'invalid_grant' ? 'code_rejected' : 'exchange_failed';
    throw Object.assign(new Error('Google rejected the authorization code'), { oauthReason: reason });
  }
  const body = await response.json();
  const { payload } = await jwtVerify(body.id_token, googleKeys, {
    issuer: ['https://accounts.google.com', 'accounts.google.com'],
    audience: env.GOOGLE_CLIENT_ID,
    algorithms: ['RS256'],
    requiredClaims: ['sub', 'exp', 'iat', 'nonce'],
  });
  if ((payload.azp || (Array.isArray(payload.aud) && payload.aud.length > 1)) &&
      payload.azp !== env.GOOGLE_CLIENT_ID) throw new Error('Unexpected token presenter');
  return payload;
}

export async function finishMemberSignIn(request, env, origin, now, exchange = exchangeGoogleCode) {
  requireOAuth(env, origin);
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const cookie = request.headers.get('Cookie')?.split(/; */).find(part => part.startsWith(oauthCookie + '='));
  const safeReasons = new Set(['client_rejected', 'code_rejected', 'exchange_failed', 'identity_invalid', 'state_invalid', 'cookie_missing', 'attempt_expired', 'google_denied']);
  const failed = (reason = 'exchange_failed') => redirect('/?sign_in=failed&reason=' +
    (safeReasons.has(reason) ? reason : 'exchange_failed'), stateCookie());
  if (url.searchParams.has('error')) return failed('google_denied');
  if (!code || !codePattern.test(state ?? '')) return failed('state_invalid');
  if (cookie !== oauthCookie + '=' + state) return failed('cookie_missing');
  const attempt = await env.DB.prepare('DELETE FROM oauth_attempts WHERE state_hash = ? AND expires > ? RETURNING nonce, verifier')
    .bind(await hash(state), now).first();
  if (!attempt) return failed('attempt_expired');

  let identity;
  try {
    identity = await exchange(env, origin, code, attempt.verifier);
  } catch (error) {
    return failed(error?.oauthReason ?? (error?.code?.startsWith('ERR_JWT') || error?.code?.startsWith('ERR_JWS') ? 'identity_invalid' : 'exchange_failed'));
  }
  if (!identity || identity.nonce !== attempt.nonce || typeof identity.sub !== 'string' || !identity.sub) return failed('identity_invalid');
  const member = await hash('google:' + identity.sub);
  const session = await createMemberSession(env.DB, member, now);
  return { session, clearedState: stateCookie() };
}
