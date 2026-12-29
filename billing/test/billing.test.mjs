import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHmac } from 'node:crypto';
import { test, before, after } from 'node:test';
import Stripe from 'stripe';
import { getPlatformProxy } from 'wrangler';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { hash } from '../access.mjs';
import { plans } from '../catalog.mjs';
import { stripeClient } from '../stripe.mjs';
import { createWorker } from '../worker.mjs';
import { derivePasswordResponse } from '../passwords.mjs';
import { exchangeGoogleCode, finishMemberSignIn } from '../member-auth.mjs';

const origin = 'http://localhost:8787';
const secret = 'whsec_local_suite';
const appName = 'rebound-radar-billing-sandbox';
const timestamp = 1820000000;
const tester = 't'.repeat(43);
const otherTester = 'u'.repeat(43);
const sdk = new Stripe('sk_test_fixture');
let platform;

before(async () => {
  platform = await getPlatformProxy({ configPath: 'wrangler.jsonc', persist: false });
  for (const migration of ['0001_sandbox.sql', '0002_holiday_checkout.sql', '0003_production_members.sql', '0004_email_sign_in.sql', '0005_email_passwords.sql', '0006_research_tools.sql']) {
    const schema = await readFile(new URL('../migrations/' + migration, import.meta.url), 'utf8');
    await platform.env.DB.batch(schema.split(';').filter(sql => sql.trim()).map(sql => platform.env.DB.prepare(sql)));
  }
});
after(async () => { await platform?.dispose(); });

function fixture(planKey = 'pro-month', production = false) {
  const baseUrl = production ? 'https://members.example.test' : origin;
  let identity;
  const testApp = production ? 'rebound-radar-billing' : appName;
  const plan = plans[planKey];
  const env = {
    DB: platform.env.DB,
    PUBLIC_ORIGIN: baseUrl,
    ...(production && {
      DEPLOYMENT_MODE: 'production',
      GOOGLE_CLIENT_ID: 'fixture-client-id',
      GOOGLE_CLIENT_SECRET: 'fixture-client-secret',
      STRIPE_LIVE_KEY: 'rk_live_fixture',
    }),
    STRIPE_TEST_KEY: 'sk_test_fixture',
    STRIPE_WEBHOOK_SECRET: secret,
    STRIPE_PORTAL_CONFIGURATION: 'bpc_fixture',
    TESTER_HASHES: '{}',
    ASSETS: { fetch: () => new Response('Billing preview') },
  };
  const catalog = Object.fromEntries(Object.entries(plans).map(([key, entry], i) => {
    const id = `price_${i}`;
    env[entry.variable] = id;
    return [key, {
      id, active: true, livemode: production, currency: 'usd', unit_amount: entry.cents,
      recurring: { interval: entry.interval, interval_count: 1, usage_type: 'licensed' },
    }];
  }));
  const state = {
    customer: 'cus_tester',
    sessions: new Map(),
    subscriptions: [],
    paid: true,
    amountPaid: plan.cents,
    refundCents: 0,
    billingReason: 'subscription_cycle',
    coupon: { id: 'rr_holiday_fixture', livemode: production, valid: true, percent_off: 50, duration: 'once' },
    introCoupons: {},
    discountCoupon: null,
    discountEnd: null,
    failure: false,
    refunded: false,
    disputed: false,
    noCharge: false,
    wrongLine: false,
    portalRequests: [],
    prices: catalog,
  };
  const client = {
    webhooks: sdk.webhooks,
    customers: { create: async ({ metadata }) => ({ livemode: production, id: 'cus_' + metadata.member }) },
    prices: { retrieve: async id => Object.values(catalog).find(price => price.id === id) },
    coupons: { retrieve: async id => state.introCoupons[id] ?? state.coupon },
    checkout: { sessions: { create: async (params, { idempotencyKey }) => {
      if (!state.sessions.has(idempotencyKey)) state.sessions.set(idempotencyKey, params);
      const coupon = params.discounts?.[0]?.coupon;
      const discount = coupon ? (state.introCoupons[coupon]?.amount_off ?? plan.cents / 2) : 0;
      return {
        livemode: production, customer: params.customer, status: 'open', url: 'https://checkout.stripe.com/c/pay/fixture',
        currency: 'usd', amount_total: plan.cents - discount,
        total_details: { amount_discount: discount },
      };
    } } },
    subscriptions: {
      list: async ({ customer }) => {
        if (state.failure) throw Object.assign(new Error('unavailable'), { type: 'FixtureStripeDown' });
        return { has_more: false, data: state.subscriptions.filter(sub => sub.customer === customer) };
      },
      retrieve: async id => state.subscriptions.find(sub => sub.id === id),
    },
    invoices: { retrieve: async invoice => {
      const sub = state.subscriptions.find(sub => sub.latest_invoice === invoice);
      const item = sub.items.data[0];
      const discount = state.discountCoupon && {
        id: 'di_holiday_fixture', customer: sub.customer, subscription: sub.id,
        end: state.discountEnd,
        source: { type: 'coupon', coupon: state.discountCoupon },
      };
      const amountOff = discount ? (state.discountCoupon.amount_off ?? plan.cents / 2) : 0;
      return {
        status: state.paid ? 'paid' : 'open', livemode: production, customer: sub.customer,
        parent: { subscription_details: { subscription: sub.id, metadata: sub.metadata } },
        currency: 'usd', amount_paid: state.amountPaid, subtotal: plan.cents,
        total: plan.cents - amountOff,
        discounts: discount ? [discount] : [],
        total_discount_amounts: discount ? [{ discount: discount.id, amount: amountOff }] : [],
        billing_reason: state.billingReason,
        lines: { has_more: false, data: [{
          parent: { subscription_item_details: { subscription_item: item.id } },
          pricing: { price_details: { price: state.wrongLine ? 'price_other' : item.price.id } },
          period: { start: item.current_period_start, end: item.current_period_end },
        }] },
      };
    } },
    invoicePayments: { list: async ({ invoice }) => ({
      has_more: false,
      data: state.noCharge ? [] : [{
        invoice, livemode: production, status: 'paid', currency: 'usd', amount_paid: state.amountPaid,
        payment: { type: 'payment_intent', payment_intent: 'pi_' + invoice },
      }],
    }) },
    paymentIntents: { retrieve: async () => ({
      livemode: production, customer: state.customer, status: 'succeeded', currency: 'usd', amount_received: state.amountPaid,
      latest_charge: {
        livemode: production, paid: true, captured: true, disputed: state.disputed, refunded: state.refunded,
        amount_captured: state.amountPaid, amount_refunded: state.refunded ? state.amountPaid : state.refundCents,
      },
    }) },
    billingPortal: {
      configurations: { retrieve: async () => ({
        livemode: production, active: true,
        features: { subscription_cancel: { enabled: true, mode: 'at_period_end' }, subscription_update: { enabled: false } },
      }) },
      sessions: { create: async params => {
        state.portalRequests.push(params);
        return { livemode: production, customer: params.customer, url: 'https://billing.stripe.com/p/session/fixture' };
      } },
    },
  };

  let now = timestamp;
  const emailMessages = [];
  const worker = createWorker({
    client: (key, requestedProduction) => {
      assert.equal(requestedProduction, production);
      assert.equal(key, production ? env.STRIPE_LIVE_KEY : env.STRIPE_TEST_KEY);
      return client;
    },
    clock: () => now * 1000,
    exchangeIdentity: async () => identity,
    sendEmail: async (_env, address, token, _origin, purpose) => emailMessages.push({ address, token, purpose }),
  });
  const call = (path, { cookie, body, method = body ? 'POST' : 'GET', headers = {} } = {}) =>
    worker.fetch(new Request(baseUrl + path, {
      method,
      headers: {
        Origin: baseUrl,
        ...(body && { 'Content-Type': 'application/json' }),
        ...(cookie && { Cookie: cookie }),
        ...headers,
      },
      body: typeof body === 'string' ? body : body && JSON.stringify(body),
    }), env);

  const login = async (token, cookie) => {
    const res = await call('/api/login', { body: { token }, cookie });
    assert.equal(res.status, 200);
    const setCookie = res.headers.get('Set-Cookie');
    assert.match(setCookie, /HttpOnly; SameSite=Lax/);
    return setCookie.split(';')[0];
  };

  const hook = async (name, object, eventId, opts = {}) => {
    const payload = JSON.stringify({ livemode: opts.live ?? production, id: eventId, type: name, data: { object: { livemode: production, ...object } } });
    const signedAt = opts.at ?? now;
    const signature = createHmac('sha256', secret).update(`${signedAt}.${payload}`).digest('hex');
    return call('/api/webhook', {
      method: 'POST', body: opts.tamper ? payload + ' ' : payload,
      headers: { 'Stripe-Signature': `t=${signedAt},v1=${signature}` },
    });
  };

  const subscribe = (member, invoice) => {
    const sub = {
      id: 'sub_' + member, livemode: production, customer: 'cus_' + member,
      metadata: { app: testApp, member },
      latest_invoice: invoice,
      status: 'active',
      items: { data: [{ id: 'si_' + member, price: catalog[planKey], quantity: 1, current_period_end: now + 3600 }] },
    };
    state.customer = sub.customer;
    state.subscriptions.push(sub);
    return sub;
  };

  return { env, state, call, login, hook, subscribe, emailMessages,
    setIdentity: value => { identity = value; }, advance: seconds => { now += seconds; } };
}

async function register(f, first, second = 'other') {
  f.env.TESTER_HASHES = JSON.stringify({ [first]: await hash(tester), [second]: await hash(otherTester) });
  return f.login(tester);
}

function invoiceEvent(sub) {
  return { id: sub.latest_invoice, parent: { subscription_details: { subscription: sub.id } } };
}

test('rejects live keys before creating the Stripe client', () => {
  assert.throws(() => stripeClient('sk_live_fixture'), /sandbox key/);
  assert.throws(() => stripeClient('rk_live_fixture'), /sandbox key/);
  assert.ok(stripeClient('rk_test_fixture'));
});

test('private routes require a valid session and reject cross-origin writes', async () => {
  const f = fixture();
  assert.equal((await f.call('/api/research')).status, 401);
  assert.equal((await f.call('/api/checkout', { body: { plan: 'pro-month' }, headers: { Origin: 'https://example.org' } })).status, 403);
  assert.equal((await f.call('/api/login', { body: { token: 'bad' } })).status, 401);
  const cookie = await register(f, 'access');
  assert.equal((await f.call('/api/research', { cookie })).status, 403);
  const status = await f.call('/api/status', { cookie });
  assert.equal(status.headers.get('Cache-Control'), 'no-store');
  assert.equal((await status.json()).tier, 'free');
  assert.equal((await f.call('/api/logout', { cookie, body: {} })).status, 200);
  assert.equal((await f.call('/api/status', { cookie })).status, 401);
  const renewed = await f.login(tester);
  f.advance(8 * 3600 + 1);
  assert.equal((await f.call('/api/status', { cookie: renewed })).status, 401);
});

test('validates all four recurring prices and pins the plan, customer, and redirect server-side', async () => {
  for (const [index, [key, plan]] of Object.entries(plans).entries()) {
    const f = fixture(key);
    const cookie = await register(f, 'catalog' + index);
    const res = await f.call('/api/checkout', {
      cookie, body: { plan: key, price: 'price_intruder', return_url: 'https://example.org', customer: 'cus_intruder' },
    });
    assert.equal(res.status, 200);
    const [params] = f.state.sessions.values();
    assert.equal(params.mode, 'subscription');
    assert.equal(params.customer, 'cus_catalog' + index);
    assert.deepEqual(params.line_items, [{ price: f.env[plan.variable], quantity: 1 }]);
    assert.equal(params.success_url, origin + '/?checkout=returned');
    assert.equal(params.adaptive_pricing.enabled, false);
  }
  const f = fixture();
  const cookie = await register(f, 'forgedprice');
  assert.equal((await f.call('/api/checkout', { cookie, body: { plan: 'constructor' } })).status, 400);
  f.state.prices['pro-month'].unit_amount = 1;
  assert.equal((await f.call('/api/checkout', { cookie, body: { plan: 'pro-month' } })).status, 503);
  delete f.env.STRIPE_PREMIUM_MONTH;
  assert.equal((await f.call('/api/checkout', { cookie, body: { plan: 'premium-month' } })).status, 503);
});

test('coalesces parallel checkouts and rejects a second subscription or session with a different plan', async () => {
  const f = fixture();
  const cookie = await register(f, 'parallel');
  const submit = plan => f.call('/api/checkout', { cookie, body: { plan } });
  const [one, two] = await Promise.all([submit('pro-month'), submit('pro-month')]);
  assert.deepEqual([one.status, two.status], [200, 200]);
  assert.equal(f.state.sessions.size, 1);
  assert.equal((await submit('premium-year')).status, 409);
  f.subscribe('parallel', 'in_parallel');
  assert.equal((await submit('pro-month')).status, 409);
  f.advance(35 * 60 + 1);
  assert.equal((await submit('premium-year')).status, 409);
});

test('an unpaid redirect and unsigned, stale, tampered, or live webhook cannot enable a tier', async () => {
  const f = fixture();
  const cookie = await register(f, 'signed');
  await f.call('/api/checkout', { cookie, body: { plan: 'pro-month' } });
  const sub = f.subscribe('signed', 'in_signed');
  assert.equal((await f.call('/api/research?checkout=returned', { cookie })).status, 403);
  assert.equal((await f.call('/api/webhook', { body: '{}' })).status, 400);
  for (const options of [{ live: true }, { tamper: true }, { at: timestamp - 301 }]) {
    assert.equal((await f.hook('invoice.paid', invoiceEvent(sub), 'evt_invalid', options)).status, 400);
  }
  f.state.paid = false;
  const session = { mode: 'subscription', metadata: { app: appName }, subscription: sub.id, payment_status: 'unpaid' };
  assert.equal((await f.hook('checkout.session.completed', session, 'evt_unpaid')).status, 200);
  assert.equal((await f.call('/api/research', { cookie })).status, 403);
  f.state.paid = true;
  assert.equal((await f.hook('checkout.session.async_payment_succeeded',
    { ...session, payment_status: 'paid' }, 'evt_asyncpaid')).status, 200);
  const access = await (await f.call('/api/research', { cookie })).json();
  assert.equal(access.tier, 'pro');
  assert.equal(access.aiResearch, null);
});

test('links paid invoices to the authenticated owner and verifies every renewal', async () => {
  const f = fixture('premium-year');
  const cookie = await register(f, 'premium', 'isolated');
  const other = await f.login(otherTester);
  await f.call('/api/checkout', { cookie, body: { plan: 'premium-year' } });
  const sub = f.subscribe('premium', 'in_premium');
  for (let i = 0; i < 2; i++) {
    assert.equal((await f.hook('invoice.paid', invoiceEvent(sub), 'evt_premium')).status, 200);
  }
  const record = await f.env.DB.prepare('SELECT count(*) AS count FROM stripe_events WHERE event_id = ?').bind('evt_premium').first();
  assert.equal(record.count, 1);
  assert.equal((await f.call('/api/research', { cookie: other })).status, 403);
  const access = await (await f.call('/api/research', { cookie })).json();
  assert.equal(access.tier, 'premium');
  assert.match(access.aiResearch, /Premium/);

  sub.latest_invoice = 'in_premium_renewal';
  assert.equal((await f.call('/api/research', { cookie })).status, 403);
  await f.hook('invoice.paid', invoiceEvent(sub), 'evt_renewal');
  await f.hook('invoice.payment_failed', { id: 'in_premium' }, 'evt_delayedfailure');
  assert.equal((await f.call('/api/research', { cookie })).status, 200);
  sub.status = 'past_due';
  assert.equal((await f.call('/api/research', { cookie })).status, 403);
  f.state.failure = true;
  assert.equal((await f.call('/api/research', { cookie })).status, 503);
});

test('blocks paid-out-of-band, wrong invoice periods or prices, disputes and refunds', async () => {
  const f = fixture();
  const cookie = await register(f, 'risk');
  await f.call('/api/checkout', { cookie, body: { plan: 'pro-month' } });
  const sub = f.subscribe('risk', 'in_risk');
  f.state.noCharge = true;
  await f.hook('invoice.paid', invoiceEvent(sub), 'evt_oob');
  assert.equal((await f.call('/api/research', { cookie })).status, 403);
  f.state.noCharge = false;
  f.state.wrongLine = true;
  await f.hook('invoice.paid', invoiceEvent(sub), 'evt_wrongline');
  assert.equal((await f.call('/api/research', { cookie })).status, 403);
  f.state.wrongLine = false;
  await f.hook('invoice.paid', invoiceEvent(sub), 'evt_goodrisk');
  assert.equal((await f.call('/api/research', { cookie })).status, 200);
  f.state.disputed = true;
  await f.hook('charge.dispute.created', { id: 'dp_fixture' }, 'evt_dispute');
  assert.equal((await f.call('/api/research', { cookie })).status, 403);
  f.state.disputed = false;
  f.state.refunded = true;
  await f.hook('charge.refunded', { id: 'ch_fixture' }, 'evt_refund');
  assert.equal((await f.call('/api/research', { cookie })).status, 403);
});

test('portal uses only the signed-in customer and cancellation retains access until the paid period ends', async () => {
  const f = fixture();
  const cookie = await register(f, 'cancel');
  await f.call('/api/checkout', { cookie, body: { plan: 'pro-month' } });
  const sub = f.subscribe('cancel', 'in_cancel');
  await f.hook('invoice.paid', invoiceEvent(sub), 'evt_paid_cancel');
  const portal = await f.call('/api/portal', { cookie, body: { customer: 'cus_intruder' } });
  assert.equal(portal.status, 200);
  assert.equal(f.state.portalRequests[0].customer, 'cus_cancel');
  sub.cancel_at_period_end = true;
  sub.cancel_at = timestamp + 3600;
  await f.hook('customer.subscription.updated', sub, 'evt_schedule_cancel');
  const scheduled = await (await f.call('/api/status', { cookie })).json();
  assert.equal(scheduled.tier, 'pro');
  assert.equal(scheduled.cancelAtPeriodEnd, true);
  assert.equal(scheduled.accessUntil, new Date((timestamp + 3600) * 1000).toISOString());
  f.advance(3600);
  assert.equal((await f.call('/api/research', { cookie })).status, 403);
  sub.status = 'canceled';
  await f.hook('customer.subscription.deleted', sub, 'evt_ended');
  await f.hook('invoice.paid', invoiceEvent(sub), 'evt_stale_paid');
  assert.equal((await f.call('/api/research', { cookie })).status, 403);
});


function enableHoliday(f) {
  f.env.STRIPE_HOLIDAY_COUPON = f.state.coupon.id;
  f.env.HOLIDAY_OFFER_STARTS = new Date((timestamp - 60) * 1000).toISOString();
  f.env.HOLIDAY_OFFER_ENDS = new Date((timestamp + 60) * 1000).toISOString();
}

test('reserves only server-approved annual holiday prices and preserves a quote across cutoff and retries', async () => {
  const f = fixture('pro-year');
  enableHoliday(f);
  const cookie = await register(f, 'holiday_quote', 'holiday_late');
  const status = async currentCookie => (await f.call('/api/status', { cookie: currentCookie })).json();
  const plans = (await status(cookie)).plans;
  assert.equal(plans.find(plan => plan.key === 'pro-year').firstYearCents, 4950);
  assert.equal(plans.find(plan => plan.key === 'premium-year').firstYearCents, 9950);
  assert.equal(plans.find(plan => plan.key === 'pro-month').firstYearCents, null);

  const checkout = (key, quotedCents, currentCookie = cookie) => f.call('/api/checkout', {
    cookie: currentCookie, body: { plan: key, quotedCents, coupon: 'arbitrary', discounts: [{ coupon: 'arbitrary' }] },
  });
  assert.equal((await checkout('pro-month', 499)).status, 409);
  assert.equal((await checkout('pro-year', 9900)).status, 409);
  f.state.coupon.duration = 'forever';
  assert.equal((await checkout('pro-year', 4950)).status, 503);
  f.state.coupon.duration = 'once';
  const responses = await Promise.all([checkout('pro-year', 4950), checkout('pro-year', 4950)]);
  assert.deepEqual(responses.map(response => response.status), [200, 200]);
  const [request] = f.state.sessions.values();
  assert.deepEqual(request.discounts, [{ coupon: f.state.coupon.id }]);
  assert.equal(request.allow_promotion_codes, undefined);
  assert.equal(request.subscription_data.metadata.holiday_coupon, f.state.coupon.id);
  assert.match(request.custom_text.submit.message, /renews automatically at \$99\.00/i);

  f.advance(60);
  assert.equal((await status(cookie)).plans.find(plan => plan.key === 'pro-year').firstYearCents, 4950);
  assert.equal((await checkout('pro-year', 4950)).status, 200);
  assert.equal(f.state.sessions.size, 1);
  const late = await f.login(otherTester);
  assert.equal((await checkout('pro-year', 4950, late)).status, 409);
  assert.equal((await checkout('pro-year', 9900, late)).status, 200);
  assert.equal([...f.state.sessions.values()][1].discounts, undefined);
});

test('monthly introductory checkouts verify three discounted invoices and the regular fourth payment', async () => {
  const month = 30 * 86400;
  for (const key of ['pro-month', 'premium-month']) {
    const f = fixture(key);
    const plan = plans[key];
    const member = `intro-${key}`;
    let cookie = await register(f, member);
    for (const monthly of [plans['pro-month'], plans['premium-month']]) {
      const id = `rr-intro-${monthly.tier}`;
      f.env[monthly.introCoupon] = id;
      f.state.introCoupons[id] = { id, livemode: false, valid: true, currency: 'usd', duration: 'repeating',
        duration_in_months: 3, amount_off: monthly.cents - monthly.introCents };
    }
    f.env.STRIPE_HOLIDAY_COUPON = f.state.coupon.id;
    f.env.HOLIDAY_OFFER_STARTS = new Date((timestamp - 60) * 1000).toISOString();
    f.env.HOLIDAY_OFFER_ENDS = new Date((timestamp + 60) * 1000).toISOString();
    const status = async () => (await f.call('/api/status', { cookie })).json();
    const checkout = quotedCents => f.call('/api/checkout', { cookie, body: { plan: key, quotedCents } });
    assert.equal((await status()).plans.find(p => p.key === key).introMonthlyCents, undefined);
    f.env.ENABLE_MONTHLY_INTRO = 'true';
    assert.equal((await status()).plans.find(p => p.key === key).introMonthlyCents, plan.introCents);
    assert.equal((await status()).plans.find(p => p.key === 'pro-year').firstYearCents, 4950);
    assert.equal((await checkout(plan.cents)).status, 409);
    const couponId = f.env[plan.introCoupon];
    const coupon = f.state.introCoupons[couponId];
    coupon.duration_in_months = 2;
    assert.equal((await checkout(plan.introCents)).status, 503);
    coupon.duration_in_months = 3;
    assert.equal((await checkout(plan.introCents)).status, 200);
    const [request] = f.state.sessions.values();
    assert.deepEqual(request.discounts, [{ coupon: couponId }]);
    assert.match(request.custom_text.submit.message, /first 3 months, then \$\d+\.99 per month/);
    assert.equal(request.subscription_data.metadata.monthly_intro_coupon, couponId);

    const sub = f.subscribe(member, `in_intro-${key}-1`);
    Object.assign(sub.metadata, request.subscription_data.metadata);
    f.state.discountEnd = timestamp + 3 * month;
    for (let cycle = 1; cycle <= 4; cycle++) {
      const introPeriod = cycle <= 3;
      sub.items.data[0].current_period_start = timestamp + (cycle - 1) * month;
      sub.items.data[0].current_period_end = timestamp + cycle * month;
      sub.latest_invoice = `in_intro-${key}-${cycle}`;
      f.state.billingReason = cycle === 1 ? 'subscription_create' : 'subscription_cycle';
      f.state.discountCoupon = introPeriod ? coupon : null;
      f.state.amountPaid = introPeriod ? plan.introCents : plan.cents;
      assert.equal((await status()).tier, 'free');
      if (cycle === 4) {
        f.state.discountCoupon = coupon;
        f.state.amountPaid = plan.introCents;
        await f.hook('invoice.paid', invoiceEvent(sub), `evt_intro-${key}-expired`);
        assert.equal((await status()).tier, 'free');
        f.state.discountCoupon = null;
        f.state.amountPaid = plan.cents;
      }
      assert.equal((await f.hook('invoice.paid', invoiceEvent(sub), `evt_intro-${key}-${cycle}`)).status, 200);
      assert.equal((await status()).tier, plan.tier);
      // Prior introductory subscriptions retain access if the offer closes to new members.
      f.env.ENABLE_MONTHLY_INTRO = 'false';
      f.advance(month);
      cookie = await f.login(tester);
    }
    sub.status = 'canceled';
    f.env.ENABLE_MONTHLY_INTRO = 'true';
    assert.equal((await status()).plans.find(p => p.key === key).introMonthlyCents, undefined);
    assert.equal((await checkout(plan.introCents)).status, 409);
    assert.equal((await checkout(plan.cents)).status, 200);
  }
});

test('a settled annual holiday payment unlocks each tier and rejects unauthorized discounts', async () => {
  for (const [tier, firstPayment] of [['pro', 4950], ['premium', 9950]]) {
    const plan = tier + '-year';
    const f = fixture(plan);
    const member = 'holiday_' + tier;
    enableHoliday(f);
    const cookie = await register(f, member);
    assert.equal((await f.call('/api/checkout', { cookie, body: { plan, quotedCents: firstPayment } })).status, 200);
    const sub = f.subscribe(member, 'in_' + member);
    f.state.billingReason = 'subscription_create';
    f.state.amountPaid = firstPayment;
    f.state.discountCoupon = f.state.coupon;
    const research = () => f.call('/api/research', { cookie });
    const paid = suffix => f.hook('invoice.paid', invoiceEvent(sub), 'evt_' + member + suffix);
    await paid('_missing_authorization');
    assert.equal((await research()).status, 403);
    sub.metadata = [...f.state.sessions.values()][0].subscription_data.metadata;
    f.state.discountCoupon = { ...f.state.coupon, id: 'unexpected_coupon' };
    await paid('_wrong_coupon');
    assert.equal((await research()).status, 403);
    f.state.discountCoupon = f.state.coupon;
    f.state.amountPaid -= 1;
    await paid('_short_payment');
    assert.equal((await research()).status, 403);
    f.state.amountPaid = firstPayment;
    f.advance(61);
    delete f.env.STRIPE_HOLIDAY_COUPON;
    await paid('_verified');
    assert.equal((await (await research()).json()).tier, tier);

    f.state.refundCents = 1;
    await f.hook('charge.refunded', { id: 'ch_' + member }, 'evt_' + member + '_partial_refund');
    assert.equal((await research()).status, 403);
    f.state.refundCents = 0;

    sub.latest_invoice += '_renewal';
    f.state.billingReason = 'subscription_cycle';
    await paid('_discounted_renewal');
    assert.equal((await research()).status, 403);
    f.state.discountCoupon = null;
    f.state.amountPaid = firstPayment * 2;
    await paid('_regular_renewal');
    assert.equal((await research()).status, 200);
    sub.cancel_at_period_end = true;
    sub.cancel_at = sub.items.data[0].current_period_end;
    await f.hook('customer.subscription.updated', sub, 'evt_' + member + '_cancel');
    const current = await (await f.call('/api/status', { cookie })).json();
    assert.equal(current.tier, tier);
    assert.equal(current.cancelAtPeriodEnd, true);
    f.advance(3600);
    assert.equal((await research()).status, 403);
  }
});


test('production rejects sandbox credentials, authorization codes cannot be replayed, and checkout defaults to closed', async () => {
  assert.throws(() => stripeClient('rk_test_fixture', true), /restricted live Stripe key/);
  assert.throws(() => stripeClient('sk_live_fixture', true), /restricted live Stripe key/);
  assert.ok(stripeClient('rk_live_fixture', true));

  const f = fixture('pro-month', true);
  assert.equal((await f.call('/api/login', { body: { token: tester } })).status, 404);
  assert.equal((await f.hook('invoice.paid', { id: 'in_wrong_mode', livemode: false }, 'event_wrong_mode', { live: false })).status, 400);
  const cookie = await productionLogin(f, 'production-closed', true);
  assert.equal((await f.call('/api/status', { cookie })).status, 200);
  assert.equal((await f.call('/api/checkout', { cookie, body: { plan: 'pro-month' } })).status, 503);
  assert.equal((await f.call('/api/research', { cookie })).status, 403);
});

async function productionLogin(f, subject, checkReplay = false) {
  const start = await f.call('/api/auth/start');
  assert.equal(start.status, 303);
  const authUrl = new URL(start.headers.get('Location'));
  assert.equal(authUrl.origin, 'https://accounts.google.com');
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
  const state = authUrl.searchParams.get('state');
  const stateCookie = start.headers.get('Set-Cookie').split(';')[0];
  const callbackPath = '/api/auth/callback?code=fixture-code&state=' + state;
  f.setIdentity({ sub: subject, nonce: authUrl.searchParams.get('nonce') });
  assert.equal((await f.call(callbackPath)).headers.get('Location'), '/?sign_in=failed&reason=cookie_missing');
  const callback = await f.call(callbackPath, { cookie: stateCookie });
  assert.equal(callback.headers.get('Location'), '/#plans');
  const session = callback.headers.getSetCookie().find(value => value.startsWith('__Host-rr_session='));
  assert.match(session, /HttpOnly; SameSite=Lax;.*; Secure/);
  if (checkReplay) assert.equal((await f.call(callbackPath, { cookie: stateCookie })).headers.get('Location'), '/?sign_in=failed&reason=attempt_expired');
  return session.split(';')[0];
}

test('email and password login preserves the existing member and reset revokes prior sessions', async () => {
  const f = fixture('pro-month', true);
  Object.assign(f.env, {
    ENABLE_EMAIL_SIGN_IN: 'true', RESEND_API_KEY: 're_fixture',
    PASSWORD_HASHER: {
      idFromName: name => name,
      get: () => ({ fetch: (url, init) => derivePasswordResponse(new Request(url, init)) }),
    },
  });
  const address = 'verify-password@example.test';
  const password = 'Original passphrase example 2026';
  const replacement = 'Replacement passphrase example 2026';
  const googleCookie = await productionLogin(f, 'restore-same-member');
  const memberId = await hash('google:restore-same-member');
  const emailHash = await hash('email:' + address);
  assert.equal((await (await f.call('/api/config')).json()).passwordSignInAvailable, true);
  assert.equal((await f.call('/api/password/login', { body: { email: address, password }, headers: { Origin: 'https://untrusted.example.test' } })).status, 403);

  const firstLink = await f.call('/api/email/start', { cookie: googleCookie, body: { email: address } });
  assert.equal(firstLink.status, 200);
  const firstBrowser = firstLink.headers.get('Set-Cookie').split(';')[0];
  const [first] = f.emailMessages;
  assert.equal(first.purpose, 'password');
  const confirm = (token, pw, cookie, email) => f.call('/api/email/confirm', { cookie, body: { token, password: pw, email } });
  assert.equal((await confirm(first.token, password, googleCookie)).status, 400);
  assert.equal((await confirm(first.token, password, googleCookie, address)).status, 400);
  assert.equal((await confirm(first.token, password, firstBrowser, address)).status, 400);
  assert.equal((await confirm(first.token, undefined, `${googleCookie}; ${firstBrowser}`)).status, 400);
  assert.equal((await confirm(first.token, 'too short', `${googleCookie}; ${firstBrowser}`)).status, 400);
  const setup = await confirm(first.token, password, `${googleCookie}; ${firstBrowser}`);
  assert.equal(setup.status, 200);
  assert.equal((await confirm(first.token, password, `${googleCookie}; ${firstBrowser}`)).status, 400);
  const setupCookie = setup.headers.getSetCookie()[0].split(';')[0];
  assert.equal((await f.call('/api/status', { cookie: setupCookie })).status, 200);
  assert.equal((await f.env.DB.prepare('SELECT member_id FROM email_identities WHERE email_hash = ?').bind(emailHash).first()).member_id, memberId);

  const login = pw => f.call('/api/password/login', { body: { email: address.toUpperCase(), password: pw } });
  assert.equal((await login(replacement)).status, 401);
  const loggedIn = await login(password);
  assert.equal(loggedIn.status, 200);
  const loginCookie = loggedIn.headers.get('Set-Cookie').split(';')[0];
  f.advance(61);
  const nextLink = await f.call('/api/email/start', { body: { email: address } });
  const nextToken = f.emailMessages[1].token;
  const nextBrowser = nextLink.headers.get('Set-Cookie').split(';')[0];
  assert.equal((await confirm(nextToken, replacement, undefined, 'wrong-address@example.test')).status, 400);
  assert.equal((await confirm(nextToken, replacement, nextBrowser, 'wrong-address@example.test')).status, 400);
  assert.equal((await confirm(nextToken, replacement)).status, 400);
  const reset = await confirm(nextToken, replacement, undefined, address.toUpperCase());
  assert.equal(reset.status, 200);
  assert.equal((await confirm(nextToken, replacement, undefined, address)).status, 400);
  assert.equal((await f.call('/api/status', { cookie: loginCookie })).status, 401);
  assert.equal((await f.call('/api/status', { cookie: setupCookie })).status, 401);
  assert.equal((await login(password)).status, 401);
  assert.equal((await login(replacement)).status, 200);
  const stored = await f.env.DB.prepare('SELECT salt, password_digest FROM email_passwords WHERE email_hash = ?').bind(emailHash).first();
  assert.match(stored.salt, /^[a-f0-9]{32}$/);
  assert.match(stored.password_digest, /^[a-f0-9]{64}$/);
  for (let i = 0; i < 4; i++) assert.equal((await login(password)).status, 401);
  assert.equal((await login(replacement)).status, 429);
});

test('the password migration leaves the prior Worker email writes compatible', async () => {
  const f = fixture('pro-month', true);
  const columns = await f.env.DB.prepare('PRAGMA table_info(email_attempts)').all();
  assert.deepEqual(columns.results.map(column => column.name), ['token_hash', 'browser_hash', 'email_hash', 'link_member', 'expires']);
  const result = await f.env.DB.prepare('INSERT INTO email_attempts VALUES (?, ?, ?, ?, ?)')
    .bind('legacy-attempt', 'fixture-browser', 'fixture-identity', null, timestamp + 600).run();
  assert.equal(result.meta.changes, 1);
});

test('Google exchange errors expose only allowlisted categories, never raw response data', async t => {
  const env = { GOOGLE_CLIENT_ID: 'fixture-client-id', GOOGLE_CLIENT_SECRET: 'fixture-secret' };
  for (const [googleError, expected] of [['invalid_client', 'client_rejected'], ['invalid_grant', 'code_rejected'], ['private-data', 'exchange_failed']]) {
    const mock = t.mock.method(globalThis, 'fetch', async () => Response.json({ error: googleError, error_description: 'private-token-and-secret' }, { status: 400 }));
    await assert.rejects(exchangeGoogleCode(env, 'https://members.example.test', 'private-code', 'private-verifier'), error => {
      assert.equal(error.oauthReason, expected);
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
    mock.mock.restore();
  }
});

test('Google token exchange uses Workers-compatible manual redirects and rejects every redirect', async t => {
  const env = { GOOGLE_CLIENT_ID: 'fixture-client-id', GOOGLE_CLIENT_SECRET: 'fixture-secret' };
  for (const status of [301, 302, 303, 307, 308]) {
    let requests = 0;
    const mock = t.mock.method(globalThis, 'fetch', async (url, options) => {
      requests++;
      assert.equal(url, 'https://oauth2.googleapis.com/token');
      assert.equal(options.redirect, 'manual');
      return new Response(null, { status, headers: { Location: 'https://untrusted.example.test/' } });
    });
    await assert.rejects(exchangeGoogleCode(env, 'https://members.example.test', 'private-code', 'private-verifier'), error => error.oauthReason === 'exchange_failed');
    assert.equal(requests, 1);
    mock.mock.restore();
  }
});

test('the deployed Workers compatibility date accepts manual redirect mode', async () => {
  const runtime = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    compatibilityDate: '2026-11-25',
    script: `export default { fetch() {
      let unsupportedModeRejected = false;
      try { new Request('https://oauth2.googleapis.com/token', { redirect: 'error' }); }
      catch { unsupportedModeRejected = true; }
      const request = new Request('https://oauth2.googleapis.com/token', { redirect: 'manual' });
      return Response.json({ unsupportedModeRejected, mode: request.redirect });
    } };`,
  }));
  try {
    assert.deepEqual(await (await runtime.dispatchFetch('https://unit.test/')).json(), {
      unsupportedModeRejected: true, mode: 'manual',
    });
  } finally {
    await runtime.dispose();
  }
});

test('failed callbacks remain closed and never reflect arbitrary exception content', async () => {
  for (const [category, expected] of [['client_rejected', 'client_rejected'], ['secret-in-error', 'exchange_failed']]) {
    const f = fixture('pro-month', true);
    const start = await f.call('/api/auth/start');
    const authUrl = new URL(start.headers.get('Location'));
    const stateCookie = start.headers.get('Set-Cookie').split(';')[0];
    const request = new Request('https://members.example.test/api/auth/callback?code=private-code&state=' + authUrl.searchParams.get('state'), { headers: { Cookie: stateCookie } });
    const response = await finishMemberSignIn(request, f.env, 'https://members.example.test', timestamp, async () => {
      throw Object.assign(new Error('private-secret'), { oauthReason: category });
    });
    assert.equal(response.headers.get('Location'), '/?sign_in=failed&reason=' + expected);
    assert.match(response.headers.get('Set-Cookie'), /Max-Age=0/);
    assert.equal((await f.call('/api/status')).status, 401);
  }
});

test('verified production payments unlock the appropriate edition for both tiers and only for the buyer', async () => {
  for (const key of ['pro-year', 'premium-year']) {
    const f = fixture(key, true);
    const plan = plans[key];
    const subject = 'paying-' + key;
    const member = await hash('google:' + subject);
    const cookie = await productionLogin(f, subject);
    const other = await productionLogin(f, 'observer-' + key);
    f.env.ENABLE_LIVE_CHECKOUT = 'true';
    f.env.ENABLE_RESEARCH_TOOLS = 'true';
    const edition = f.env.DB.prepare('INSERT OR IGNORE INTO research_editions VALUES (?, ?, ?, ?)');
    await edition.bind('archived-test', 'Earlier weekday edition', 'Earlier Premium edition', timestamp - 1000).run();
    await edition.bind('production-test', 'Weekday edition', 'Premium edition', timestamp).run();
    await edition.bind('future-test', 'Future weekday edition', 'Future Premium edition', timestamp + 1000).run();
    f.env.STRIPE_HOLIDAY_COUPON = f.state.coupon.id;
    f.env.HOLIDAY_OFFER_STARTS = new Date((timestamp - 3600) * 1000).toISOString();
    f.env.HOLIDAY_OFFER_ENDS = new Date((timestamp + 3600) * 1000).toISOString();
    const response = await f.call('/api/checkout', { cookie, body: { plan: key, quotedCents: plan.cents / 2 } });
    assert.equal(response.status, 200);
    const config = await (await f.call('/api/config')).json();
    assert.deepEqual(config, { production: true, signInAvailable: true, emailSignInAvailable: false, checkoutOpen: true });
    const [request] = f.state.sessions.values();
    assert.equal(request.subscription_data.metadata.app, 'rebound-radar-billing');
    assert.deepEqual(request.discounts, [{ coupon: f.state.coupon.id }]);
    const sub = f.subscribe(member, 'in_prod_' + key);
    Object.assign(sub.metadata, request.subscription_data.metadata);
    f.state.billingReason = 'subscription_create';
    f.state.discountCoupon = f.state.coupon;
    f.state.amountPaid = plan.cents / 2;
    assert.equal((await f.call('/api/research', { cookie })).status, 403);
    assert.equal((await f.hook('invoice.paid', invoiceEvent(sub), 'event_prod_' + key)).status, 200);
    assert.deepEqual(await (await f.call('/api/research', { cookie })).json(), {
      tier: plan.tier,
      weekdayResearch: 'Weekday edition',
      aiResearch: plan.tier === 'premium' ? 'Premium edition' : null,
    });
    assert.equal((await f.call('/api/research', { cookie: other })).status, 403);
    assert.equal((await f.call('/api/research?edition=future-test', { cookie })).status, 404);
    assert.deepEqual(await (await f.call('/api/research?edition=archived-test', { cookie })).json(), {
      tier: plan.tier,
      weekdayResearch: 'Earlier weekday edition',
      aiResearch: plan.tier === 'premium' ? 'Earlier Premium edition' : null,
    });
    assert.equal((await f.call('/api/research-tools', { cookie })).status, 200);
    assert.equal((await f.call('/api/research-tools', { cookie: other })).status, 403);
  }
});

test('signed early fraud warnings hold only the affected payment and lifecycle replay cannot restore it', async () => {
  const f = fixture();
  const cookie = await register(f, 'fraud-warning-owner');
  await f.call('/api/checkout', { cookie, body: { plan: 'pro-month' } });
  const sub = f.subscribe('fraud-warning-owner', 'in_fraud_warning_check');
  assert.equal((await f.hook('invoice.paid', invoiceEvent(sub), 'evt_fraud_paid')).status, 200);
  assert.equal((await (await f.call('/api/status', { cookie })).json()).tier, 'pro');
  const warning = { id: 'issfr_fixture', payment_intent: 'pi_in_fraud_warning_check', charge: 'ch_fixture' };
  assert.equal((await f.hook('radar.early_fraud_warning.created', warning, 'evt_fraud_warning', { tamper: true })).status, 400);
  assert.equal((await (await f.call('/api/status', { cookie })).json()).tier, 'pro');
  assert.equal((await f.hook('radar.early_fraud_warning.created', warning, 'evt_fraud_warning')).status, 200);
  assert.equal((await f.hook('radar.early_fraud_warning.created', warning, 'evt_fraud_warning')).status, 200);
  assert.equal((await (await f.call('/api/status', { cookie })).json()).tier, 'free');
  assert.equal((await f.hook('customer.subscription.updated', sub, 'evt_fraud_later_update')).status, 200);
  assert.equal((await (await f.call('/api/status', { cookie })).json()).tier, 'free');
});

test('portal configuration delivery verifies its signature, records once, and never grants paid access', async () => {
  const f = fixture();
  const cookie = await register(f, 'portal-delivery-check');
  const event = { id: 'bpc_fixture', object: 'billing_portal.configuration' };
  assert.equal((await f.hook('billing_portal.configuration.updated', event, 'evt_portal_delivery', { tamper: true })).status, 400);
  f.state.prices['premium-year'].active = false;
  assert.equal((await f.hook('billing_portal.configuration.updated', event, 'evt_portal_delivery')).status, 503);
  f.state.prices['premium-year'].active = true;
  assert.equal((await f.hook('billing_portal.configuration.updated', event, 'evt_portal_delivery')).status, 200);
  assert.equal((await f.hook('billing_portal.configuration.updated', event, 'evt_portal_delivery')).status, 200);
  const recorded = await f.env.DB.prepare('SELECT count(*) AS total FROM stripe_events WHERE event_id = ?')
    .bind('evt_portal_delivery').first();
  assert.equal(recorded.total, 1);
  assert.equal((await (await f.call('/api/status', { cookie })).json()).tier, 'free');
});
