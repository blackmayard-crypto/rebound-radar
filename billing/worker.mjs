import { cookie, getMember, hash, sandboxOrigin, sessionToken, signIn } from './access.mjs';
import { activePlanCoupon, holidayCents, isProduction, monthlyIntroOpen, plans } from './catalog.mjs';
import { finishMemberSignIn, oauthConfigured, startMemberSignIn } from './member-auth.mjs';
import { emailConfigured, emailCookie, normalizeEmail, requestEmailSignIn, confirmEmailSignIn } from './email-auth.mjs';
import { normalizedPassword, signInWithPassword } from './passwords.mjs';
import { liveStripeKeyIssue } from './stripe-key.mjs';
import { entitlement, handleWebhook, openPortal, RequestError, startCheckout, stripeClient } from './stripe.mjs';
import {
  deliverResearchAlerts, readResearchTools, stopResearchAlerts,
  updateResearchAlerts, updateResearchWatchlist,
} from './research-tools.mjs';

const NO_CACHE = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const API = {
  '/api/config': 'GET',
  '/api/auth/start': 'GET',
  '/api/auth/callback': 'GET',
  '/api/login': 'POST',
  '/api/password/login': 'POST',
  '/api/email/start': 'POST',
  '/api/email/confirm': 'POST',
  '/api/logout': 'POST',
  '/api/status': 'GET',
  '/api/checkout': 'POST',
  '/api/portal': 'POST',
  '/api/research': 'GET',
  '/api/research-tools': 'GET',
  '/api/research-watchlist': 'POST',
  '/api/research-alerts': 'POST',
  '/api/research-alerts/unsubscribe': 'POST',
  '/api/webhook': 'POST',
};

function json(data, status = 200, headers = {}) {
  return Response.json(data, { status, headers: { ...NO_CACHE, ...headers } });
}

async function readBody(request, maxBytes) {
  if (Number(request.headers.get('Content-Length')) > maxBytes) throw new RequestError(413, 'Request is too large.');
  const reader = request.body?.getReader();
  if (!reader) throw new RequestError(400, 'Missing request body.');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let body = '';
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return body + decoder.decode();
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new RequestError(413, 'Request is too large.');
    }
    body += decoder.decode(value, { stream: true });
  }
}

async function readJson(request) {
  if (request.headers.get('Content-Type')?.split(';')[0] !== 'application/json') {
    throw new RequestError(415, 'Expected a JSON request.');
  }
  const raw = await readBody(request, 2048);
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed;
  } catch {
    throw new RequestError(400, 'Invalid JSON.');
  }
}

async function latestEdition(env, now) {
  return env.DB.prepare(`
    SELECT weekday_research, premium_research FROM research_editions
    WHERE publish_at <= ? ORDER BY publish_at DESC, edition_id DESC LIMIT 1
  `).bind(now).first();
}

function checkoutConfigurationIssues(env) {
  return [
    env.ENABLE_LIVE_CHECKOUT !== 'true' && 'live_checkout_disabled',
    !oauthConfigured(env) && !emailConfigured(env) && 'member_sign_in_unconfigured',
    liveStripeKeyIssue(env.STRIPE_LIVE_KEY) && 'restricted_live_stripe_key_required',
    liveStripeKeyIssue(env.STRIPE_LIVE_KEY),
    !/^whsec_[A-Za-z0-9_]+$/.test(env.STRIPE_WEBHOOK_SECRET ?? '') && 'webhook_signing_secret_required',
    !/^bpc_[A-Za-z0-9]+$/.test(env.STRIPE_PORTAL_CONFIGURATION ?? '') && 'billing_portal_unconfigured',
    !Object.values(plans).every(plan => /^price_[A-Za-z0-9]+$/.test(env[plan.variable] ?? '')) && 'subscription_prices_unconfigured',
  ].filter(Boolean);
}

async function liveCheckoutOpen(env, now) {
  return checkoutConfigurationIssues(env).length === 0 && Boolean(await latestEdition(env, now));
}

function publicPlans(env, member, status, now) {
  const pending = member.checkout_expires > now;

  return Object.entries(plans).map(([key, plan]) => {
    const coupon = pending && member.checkout_plan === key ? member.checkout_coupon :
      status === 'none' ? activePlanCoupon(plan, env, now) : null;
    return {
      key, name: plan.name, interval: plan.interval, cents: plan.cents,
      firstYearCents: coupon && plan.interval === 'year' ? holidayCents(plan) : null,
      ...(coupon && plan.introCoupon && { introMonthlyCents: plan.introCents }),
      configured: /^price_[a-zA-Z0-9]+$/.test(env[plan.variable] ?? ''),
    };
  });
}

export function createWorker({ client = stripeClient, clock = () => Date.now(), exchangeIdentity, sendEmail, sendAlert } = {}) {
  return {
    async scheduled(_event, env) {
      if (!isProduction(env)) return;
      const now = Math.floor(clock() / 1000);
      await deliverResearchAlerts(env, sandboxOrigin(env.PUBLIC_ORIGIN), now,
        member => entitlement(client(env.STRIPE_LIVE_KEY, true), env, member, now), sendAlert);
    },
    async fetch(request, env) {
      const url = new URL(request.url);
      try {
        const production = isProduction(env);
        const passwordAvailable = production && emailConfigured(env) && Boolean(env.PASSWORD_HASHER);
        const origin = sandboxOrigin(env.PUBLIC_ORIGIN);
        if (production && !origin.startsWith('https://')) throw new Error('Production requires an HTTPS origin');
        const billingClient = () => client(production ? env.STRIPE_LIVE_KEY : env.STRIPE_TEST_KEY, production);
        if (url.origin !== origin) return json({ error: 'Unexpected origin.' }, 421);
        if (!url.pathname.startsWith('/api/')) return assetResponse(request, env);
        if (!Object.hasOwn(API, url.pathname)) return json({ error: 'Unknown route.' }, 404);
        const method = API[url.pathname];
        if (request.method !== method) return json({ error: 'Method not allowed.' }, 405, { Allow: method });
        const now = Math.floor(clock() / 1000);

        if (url.pathname === '/api/config') {
          const checkoutOpen = !production || await liveCheckoutOpen(env, now);
          const issues = production && !checkoutOpen ? checkoutConfigurationIssues(env) : [];
          return json({
            production,
            signInAvailable: !production || oauthConfigured(env),
            emailSignInAvailable: production && emailConfigured(env),
            ...(passwordAvailable && { passwordSignInAvailable: true }),
            ...(checkoutOpen && monthlyIntroOpen(env) && { monthlyIntroOpen: true }),
            checkoutOpen,
            ...(!checkoutOpen && { checkoutConfigurationIssues: issues.length ? issues : ['research_edition_unavailable'] }),
          });
        }
        if (url.pathname === '/api/auth/start' || url.pathname === '/api/auth/callback') {
          if (!production) throw new RequestError(404, 'Unknown route.');
          if (url.pathname === '/api/auth/start') {
            if (request.headers.get('Sec-Fetch-Site') === 'cross-site') throw new RequestError(403, 'Unexpected sign-in origin.');
            return await startMemberSignIn(env, origin, now);
          }
          const result = await finishMemberSignIn(request, env, origin, now, exchangeIdentity);
          if (result instanceof Response) return result;
          const headers = new Headers({ ...NO_CACHE, Location: '/#plans', 'Referrer-Policy': 'no-referrer' });
          headers.append('Set-Cookie', result.clearedState);
          headers.append('Set-Cookie', cookie(result.session, origin, true));
          const prior = sessionToken(request, true);
          if (prior) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await hash(prior)).run();
          return new Response(null, { status: 303, headers });
        }
        if (url.pathname === '/api/webhook') {
          const raw = await readBody(request, 1024 * 1024);
          await handleWebhook(billingClient(), env, raw, request.headers.get('Stripe-Signature'), now);
          return json({ received: true });
        }
        if (method === 'POST' && request.headers.get('Origin') !== origin) {
          throw new RequestError(403, 'Unexpected origin.');
        }
        if (url.pathname === '/api/research-alerts/unsubscribe') {
          if (!production) throw new RequestError(404, 'Unknown route.');
          await stopResearchAlerts(env.DB, (await readJson(request)).token);
          return json({ enabled: false });
        }

        const session = sessionToken(request, production);
        if (url.pathname === '/api/password/login') {
          if (!passwordAvailable) throw new RequestError(404, 'Email and password sign-in is unavailable.');
          const body = await readJson(request);
          const address = normalizeEmail(body.email);
          const password = normalizedPassword(body.password);
          const result = address && password ? await signInWithPassword(request, env, address, password, now) : {};
          if (result.limited) throw new RequestError(429, 'Too many sign-in attempts. Wait a few minutes and try again.');
          if (!result.session) throw new RequestError(401, 'The email or password is incorrect.');
          if (session) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await hash(session)).run();
          return json({ signedIn: true }, 200, { 'Set-Cookie': cookie(result.session, origin, true) });
        }
        if (url.pathname === '/api/email/start' || url.pathname === '/api/email/confirm') {
          if (!production || !emailConfigured(env)) throw new RequestError(503, 'Email sign-in is not available yet. Please use Google.');
          const current = await getMember(env.DB, env.TESTER_HASHES, session, now, true);
          const body = await readJson(request);
          if (url.pathname === '/api/email/start') {
            const purpose = passwordAvailable ? 'password' : 'signin';
            const result = await requestEmailSignIn(request, env, origin, now, body.email, current?.member_id ?? null, sendEmail, purpose);
            if (result.invalid) throw new RequestError(400, 'Enter a valid email address.');
            const link = passwordAvailable ? 'password setup link' : 'sign-in link';
            const instruction = passwordAvailable && !current ? 'Open the link within 10 minutes and confirm your email address.' : 'Open the link in this browser within 10 minutes.';
            return json({ message: `If delivery is available, a ${link} will arrive shortly. Check spam too. ${instruction}` }, 200, result.cookie ? { 'Set-Cookie': result.cookie } : {});
          }
          const password = body.password === undefined ? null : normalizedPassword(body.password);
          if (body.password !== undefined && (!passwordAvailable || !password)) {
            throw new RequestError(400, 'Use a password with 15 to 128 characters.');
          }
          const next = await confirmEmailSignIn(request, env, body.token, now, current?.member_id ?? null, password, body.email);
          if (!next) throw new RequestError(400, password
            ? 'This link could not verify your email. Check the address you entered or request a new link. If you requested the link while signed in with Google, open it in that signed-in browser.'
            : 'This link is invalid, expired, already used, or opened in a different browser. Request a new link.');
          if (session) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await hash(session)).run();
          const headers = new Headers(NO_CACHE);
          headers.append('Set-Cookie', cookie(next, origin, true));
          headers.append('Set-Cookie', emailCookie(null));
          headers.set('Content-Type', 'application/json');
          return new Response(JSON.stringify({ signedIn: true }), { headers });
        }
        if (url.pathname === '/api/login') {
          if (production) throw new RequestError(404, 'Unknown route.');
          const { token } = await readJson(request);
          const newSession = await signIn(env.DB, env.TESTER_HASHES, token, now);
          if (!newSession) throw new RequestError(401, 'Sandbox access code is invalid.');
          if (session) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await hash(session)).run();
          return json({ signedIn: true }, 200, { 'Set-Cookie': cookie(newSession, origin) });
        }
        if (url.pathname === '/api/logout') {
          if (session) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await hash(session)).run();
          return json({ signedIn: false }, 200, { 'Set-Cookie': cookie(null, origin, production) });
        }

        const member = await getMember(env.DB, env.TESTER_HASHES, session, now, production);
        if (!member) throw new RequestError(401, 'Sign in to access billing.');
        const researchTools = production && env.ENABLE_RESEARCH_TOOLS === 'true';

        switch (url.pathname) {
          case '/api/checkout': {
            if (production && !await liveCheckoutOpen(env, now)) {
              throw new RequestError(503, 'New subscriptions are not available yet.');
            }
            const { plan, quotedCents } = await readJson(request);
            if (typeof plan !== 'string') throw new RequestError(400, 'Choose a valid plan.');
            return json(await startCheckout(billingClient(), env, member, plan, origin, now, quotedCents));
          }
          case '/api/portal':
            return json(await openPortal(billingClient(), env, member, origin));
          case '/api/research-tools':
          case '/api/research-watchlist':
          case '/api/research-alerts': {
            if (!researchTools) throw new RequestError(404, 'Research tools are unavailable.');
            const access = await entitlement(member.stripe_customer ? billingClient() : null, env, member, now);
            if (access.tier === 'free') throw new RequestError(403, 'A verified subscription is required.');
            if (url.pathname === '/api/research-tools') {
              return json(await readResearchTools(env, member, url.searchParams.get('symbol'), now));
            }
            const body = await readJson(request);
            if (url.pathname === '/api/research-watchlist') await updateResearchWatchlist(env.DB, member, body, now);
            else await updateResearchAlerts(env.DB, member, body, now);
            return json({ saved: true });
          }
          case '/api/status':
          case '/api/research': {
            const access = await entitlement(member.stripe_customer ? billingClient() : null, env, member, now);
            if (url.pathname === '/api/status') {
              return json({
                ...access,
                hasBillingAccount: Boolean(member.stripe_customer),
                plans: publicPlans(env, member, access.status, now),
                ...(researchTools && access.tier !== 'free' && { researchTools: true }),
                checkoutOpen: !production || await liveCheckoutOpen(env, now),
              });
            }
            if (access.tier === 'free') throw new RequestError(403, 'A verified subscription is required.');
            if (production) {
              const selectedEdition = researchTools ? url.searchParams.get('edition') : null;
              if (selectedEdition !== null && (!selectedEdition || selectedEdition.length > 128)) {
                throw new RequestError(400, 'Choose a valid research edition.');
              }
              const edition = selectedEdition === null ? await latestEdition(env, now) : await env.DB.prepare(`
                SELECT weekday_research, premium_research FROM research_editions
                WHERE edition_id = ? AND publish_at <= ?
              `).bind(selectedEdition, now).first();
              if (!edition) throw new RequestError(selectedEdition === null ? 503 : 404, 'No research edition is available.');
              return json({
                tier: access.tier,
                weekdayResearch: edition.weekday_research,
                aiResearch: access.tier === 'premium' ? edition.premium_research : null,
              });
            }
            return json({
              tier: access.tier,
              weekdayResearch: 'Weekday research access verified in the sandbox.',
              aiResearch: access.tier === 'premium' ? 'Premium AI-company research access verified in the sandbox.' : null,
            });
          }
        }
      } catch (error) {
        if (error instanceof RequestError) return json({ error: error.message }, error.status);
        console.error('Billing request failed', url.pathname, error.type ?? error.name, error.code ?? '');
        return json({ error: 'Billing is temporarily unavailable. Please try again.' }, 503);
      }
    },
  };
}

async function assetResponse(request, env) {
  const pathname = new URL(request.url).pathname;
  if (pathname === '/beta') {
    const beta = new URL(env.BETA_URL ?? 'https://blackmayard-crypto.github.io/rebound-radar/');
    if (beta.protocol !== 'https:') throw new Error('Beta URL must use HTTPS');
    return Response.redirect(beta, 302);
  }
  const response = await env.ASSETS.fetch(request);
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(NO_CACHE)) headers.set(key, value);
  headers.set('Content-Security-Policy',
    "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'self'");
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Robots-Tag', 'noindex, nofollow');
  return new Response(response.body, { status: response.status, headers });
}

export default createWorker();
