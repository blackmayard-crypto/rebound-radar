import Stripe from 'stripe';
import { normalizedStripeKey } from './stripe-key.mjs';
import { activeHolidayCoupon, activePlanCoupon, holidayCents, holidayPercent, isProduction,
  monthlyIntroMonths, monthlyIntroOpen, monthlyIntroPlans, plans, priceMatches, subscriptionEvents } from './catalog.mjs';

const appName = env => isProduction(env) ? 'rebound-radar-billing' : 'rebound-radar-billing-sandbox';
const ENDED = new Set(['canceled', 'incomplete_expired']);
const EVENTS = new Set(subscriptionEvents);
const id = value => typeof value === 'string' ? value : value?.id;

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function stripeClient(key, production = false) {
  key = normalizedStripeKey(key);
  const pattern = production ? /^rk_live_[A-Za-z0-9]+$/ : /^(?:sk|rk)_test_[A-Za-z0-9]+$/;
  if (!pattern.test(key ?? '')) {
    throw new RequestError(503, production ? 'A restricted live Stripe key is required.' : 'A Stripe sandbox key is required.');
  }
  return new Stripe(key, {
    apiVersion: '2026-11-18.endive',
    httpClient: Stripe.createFetchHttpClient(),
    maxNetworkRetries: 1,
    timeout: 8000,
  });
}

async function billingCustomer(stripe, env, member) {
  if (member.stripe_customer) return member.stripe_customer;
  const customer = await stripe.customers.create({
    metadata: { app: appName(env), member: member.member_id },
  }, { idempotencyKey: `rr-${isProduction(env) ? 'production' : 'sandbox'}-customer-${member.member_id}` });
  if (customer.livemode !== isProduction(env)) throw new Error('Unexpected Stripe customer mode');

  const registered = await env.DB.prepare(
    'UPDATE members SET stripe_customer = COALESCE(stripe_customer, ?) WHERE member_id = ? RETURNING stripe_customer',
  ).bind(customer.id, member.member_id).first();
  return registered.stripe_customer;
}

async function subscriptions(stripe, env, customer) {
  const all = await stripe.subscriptions.list({ customer, status: 'all', limit: 100 });
  if (all.has_more || all.data.some(sub => sub.livemode !== isProduction(env) || id(sub.customer) !== customer)) {
    throw new Error('Could not establish Stripe subscription state');
  }
  return all.data.filter(sub => sub.metadata?.app === appName(env));
}

export async function startCheckout(stripe, env, member, planKey, origin, now, quotedCents) {
  if (!Object.hasOwn(plans, planKey)) throw new RequestError(400, 'Choose a valid plan.');
  const plan = plans[planKey];
  if (!/^price_[a-zA-Z0-9]+$/.test(env[plan.variable] ?? '')) {
    throw new RequestError(503, 'This Stripe price has not been configured.');
  }
  const price = await stripe.prices.retrieve(env[plan.variable]);
  if (!priceMatches(price, plan, env) || !price.active) throw new RequestError(503, 'Stripe price mismatch.');

  if (isProduction(env)) await portalConfiguration(stripe, env);
  const customer = await billingCustomer(stripe, env, member);
  const history = await subscriptions(stripe, env, customer);
  if (history.some(sub => !ENDED.has(sub.status))) {
    throw new RequestError(409, 'Manage your existing subscription in the billing portal.');
  }

  const coupon = history.length === 0 ? activePlanCoupon(plan, env, now) : null;
  const pending = await env.DB.prepare(`SELECT checkout_plan, checkout_coupon FROM members
    WHERE member_id = ? AND checkout_expires > ?`).bind(member.member_id, now).first();
  const expectedCoupon = pending && pending.checkout_plan === planKey ? pending.checkout_coupon : coupon;
  const firstPayment = expectedCoupon ? (plan.introCents ?? holidayCents(plan)) : plan.cents;
  if ((quotedCents !== undefined || expectedCoupon) && quotedCents !== firstPayment) {
    throw new RequestError(409, 'Your checkout price changed. Refresh your account to review the current terms.');
  }

  if (expectedCoupon) {
    const discount = await stripe.coupons.retrieve(expectedCoupon);
    const valid = plan.introCoupon ? validMonthlyIntroCoupon(discount, expectedCoupon, plan, env) :
      validHolidayCoupon(discount, expectedCoupon, env);
    if (!valid || !discount.valid ||
        (discount.applies_to && !discount.applies_to.products?.includes(id(price.product)))) {
      throw new RequestError(503, 'The promotional checkout is temporarily unavailable.');
    }
  }

  // Pin the plan and coupon to the same Stripe idempotency key.
  const reserved = await env.DB.prepare(`UPDATE members
    SET checkout_key = CASE WHEN COALESCE(checkout_expires, 0) <= ? THEN ? ELSE checkout_key END,
        checkout_plan = CASE WHEN COALESCE(checkout_expires, 0) <= ? THEN ? ELSE checkout_plan END,
        checkout_coupon = CASE WHEN COALESCE(checkout_expires, 0) <= ? THEN ? ELSE checkout_coupon END,
        checkout_expires = CASE WHEN COALESCE(checkout_expires, 0) <= ? THEN ? ELSE checkout_expires END
    WHERE member_id = ? RETURNING checkout_key, checkout_plan, checkout_coupon, checkout_expires`
  ).bind(now, crypto.randomUUID(), now, planKey, now, coupon, now, now + 35 * 60, member.member_id).first();

  if (reserved.checkout_plan !== planKey || reserved.checkout_coupon !== expectedCoupon) {
    throw new RequestError(409, 'Another checkout is in progress. Refresh to review the reserved plan and price.');
  }

  const metadata = { app: appName(env), member: member.member_id };
  const renewal = `$${(plan.cents / 100).toFixed(2)} per ${plan.interval}`;
  const terms = plan.introCoupon
    ? `$${(firstPayment / 100).toFixed(2)} per month for the first ${monthlyIntroMonths} months, then ${renewal} automatically unless canceled before renewal.`
    : `50% off your first year. Renews automatically at ${renewal} unless you cancel before renewal in the billing portal.`;
  const offer = expectedCoupon ? {
    discounts: [{ coupon: expectedCoupon }],
    custom_text: { submit: { message: terms } },
  } : {};
  const session = await stripe.checkout.sessions.create({
    mode: 'subscription',
    customer,
    line_items: [{ price: price.id, quantity: 1 }],
    client_reference_id: member.member_id,
    metadata,
    subscription_data: { metadata: expectedCoupon ? {
      ...metadata, [plan.introCoupon ? 'monthly_intro_coupon' : 'holiday_coupon']: expectedCoupon,
    } : metadata },
    ...offer,
    success_url: origin + '/?checkout=returned',
    cancel_url: origin + '/?checkout=abandoned',
    expires_at: reserved.checkout_expires,
    adaptive_pricing: { enabled: false },
    integration_identifier: isProduction(env) ? 'rebound_radar_live_aqmxndrv' : 'rebound_radar_sandbox_qkmyrdvc',
  }, { idempotencyKey: `rr-checkout-${reserved.checkout_key}` });

  if (session.livemode !== isProduction(env) || id(session.customer) !== customer ||
      session.status !== 'open' || !session.url || new URL(session.url).origin !== 'https://checkout.stripe.com') {
    throw new RequestError(409, 'This Checkout Session is no longer available. Refresh your account status.');
  }
  if ((expectedCoupon || isProduction(env)) && (session.currency !== 'usd' || session.amount_total !== firstPayment ||
      session.total_details?.amount_discount !== plan.cents - firstPayment)) {
    throw new RequestError(503, 'Stripe could not confirm the checkout price.');
  }
  return { url: session.url };
}

async function portalConfiguration(stripe, env) {
  const configId = env.STRIPE_PORTAL_CONFIGURATION;
  if (!/^bpc_[a-zA-Z0-9]+$/.test(configId ?? '')) throw new RequestError(503, 'Billing portal is not configured.');
  const config = await stripe.billingPortal.configurations.retrieve(configId);
  if (config.livemode !== isProduction(env) || !config.active ||
      !config.features?.subscription_cancel?.enabled ||
      config.features.subscription_cancel.mode !== 'at_period_end' ||
      config.features.subscription_update?.enabled) {
    throw new RequestError(503, 'Billing portal cancellation settings need review.');
  }
  return configId;
}

export async function openPortal(stripe, env, member, origin) {
  if (!member.stripe_customer) throw new RequestError(409, 'Complete checkout before opening billing.');
  const configId = await portalConfiguration(stripe, env);
  const session = await stripe.billingPortal.sessions.create({
    customer: member.stripe_customer,
    configuration: configId,
    return_url: origin + '/',
  });
  if (session.livemode !== isProduction(env) || session.customer !== member.stripe_customer ||
      new URL(session.url).origin !== 'https://billing.stripe.com') {
    throw new Error('Unexpected Stripe billing portal session');
  }
  return { url: session.url };
}

function subscriptionPlan(sub, env, member, now) {
  if (sub.livemode !== isProduction(env) || id(sub.customer) !== member.stripe_customer ||
      sub.metadata?.app !== appName(env) || sub.metadata?.member !== member.member_id ||
      sub.status !== 'active' || sub.pause_collection) return null;
  const item = sub.items?.data?.[0];
  if (!item || sub.items.data.length !== 1 || sub.items.has_more || item.quantity !== 1 ||
      !Number.isSafeInteger(item.current_period_end) || item.current_period_end <= now ||
      (sub.cancel_at && sub.cancel_at <= now)) return null;
  const plan = Object.values(plans).find(candidate => priceMatches(item.price, candidate, env));
  return plan ? {
    plan,
    item,
    ends: Math.min(item.current_period_end, sub.cancel_at ?? item.current_period_end),
    cancels: Boolean(sub.cancel_at_period_end || sub.cancel_at),
  } : null;
}

function validHolidayCoupon(coupon, expectedId, env) {
  return coupon?.id === expectedId && coupon.livemode === isProduction(env) &&
    coupon.percent_off === holidayPercent && coupon.duration === 'once';
}

function validMonthlyIntroCoupon(coupon, expectedId, plan, env) {
  return expectedId === env[plan.introCoupon] && coupon?.id === expectedId &&
    coupon.livemode === isProduction(env) && coupon.duration === 'repeating' &&
    coupon.duration_in_months === monthlyIntroMonths && coupon.currency === 'usd' &&
    coupon.amount_off === plan.cents - plan.introCents;
}

function invoicePrice(invoice, sub, plan, env, periodStart) {
  const metadata = invoice.parent?.subscription_details?.metadata;
  const discounts = invoice.total_discount_amounts ?? [];
  const firstInvoice = invoice.billing_reason === 'subscription_create';
  const expectedCoupon = plan.introCoupon ? ((firstInvoice || discounts.length > 0) && metadata?.monthly_intro_coupon) :
    (firstInvoice && metadata?.holiday_coupon);
  if (!expectedCoupon) return discounts.length === 0 ? plan.cents : null;

  const due = plan.introCents ?? holidayCents(plan);
  const discount = invoice.discounts?.[0];
  const coupon = discount?.source?.coupon;
  const valid = plan.introCoupon
    ? validMonthlyIntroCoupon(coupon, expectedCoupon, plan, env) &&
      Number.isSafeInteger(discount?.end) && Number.isSafeInteger(periodStart) && periodStart < discount.end
    : validHolidayCoupon(coupon, expectedCoupon, env);
  if (!valid || metadata.app !== appName(env) || metadata.member !== sub.metadata.member ||
      invoice.discounts?.length !== 1 || discount?.source?.type !== 'coupon' || discount.promotion_code ||
      id(discount.subscription) !== sub.id || id(discount.customer) !== id(sub.customer) ||
      discounts.length !== 1 || id(discounts[0].discount) !== discount.id ||
      discounts[0].amount !== plan.cents - due ||
      invoice.subtotal !== plan.cents || invoice.total !== due ||
      invoice.amount_paid !== due) return null;
  return due;
}

async function stripePayment(stripe, env, sub, { plan, item }) {
  const invoiceId = id(sub.latest_invoice);
  if (!invoiceId) return null;
  const invoice = await stripe.invoices.retrieve(invoiceId, { expand: ['discounts', 'discounts.source.coupon'] });
  const line = invoice.lines?.data?.find(line =>
    id(line.parent?.subscription_item_details?.subscription_item) === item.id &&
    id(line.pricing?.price_details?.price) === item.price.id && line.period?.end === item.current_period_end);
  if (invoice.livemode !== isProduction(env) || invoice.status !== 'paid' ||
      id(invoice.customer) !== id(sub.customer) ||
      id(invoice.parent?.subscription_details?.subscription) !== sub.id ||
      invoice.currency !== 'usd' ||
      !['subscription_create', 'subscription_cycle'].includes(invoice.billing_reason) ||
      invoice.lines?.has_more || !line) return null;

  const required = invoicePrice(invoice, sub, plan, env, line.period.start);
  if (required === null || invoice.amount_paid < required) return null;

  const payments = await stripe.invoicePayments.list({ invoice: invoiceId, limit: 100 });
  if (payments.has_more) return null;
  const settled = payments.data.find(payment => payment.livemode === isProduction(env) &&
    id(payment.invoice) === invoiceId && payment.status === 'paid' && payment.currency === 'usd' &&
    payment.amount_paid >= required && payment.payment?.type === 'payment_intent');
  const paymentId = id(settled?.payment.payment_intent);
  if (!paymentId) return null;
  const hold = await env.DB.prepare('SELECT event_id FROM stripe_events WHERE event_id = ?')
    .bind('rr_risk_hold:' + paymentId).first();
  if (hold) return null;
  const intent = await stripe.paymentIntents.retrieve(paymentId, { expand: ['latest_charge'] });
  const charge = intent.latest_charge;
  if (intent.livemode !== isProduction(env) || id(intent.customer) !== id(sub.customer) ||
      intent.status !== 'succeeded' || intent.currency !== 'usd' ||
      intent.amount_received < required || charge?.livemode !== isProduction(env) || !charge.paid ||
      !charge.captured || charge.disputed || charge.refunded ||
      charge.amount_captured - charge.amount_refunded < required) return null;

  return { invoiceId, paymentId };
}

export async function entitlement(stripe, env, member, now) {
  const result = { tier: 'free', status: 'none', accessUntil: null, cancelAtPeriodEnd: false };
  if (!member.stripe_customer) return result;
  const all = await subscriptions(stripe, env, member.stripe_customer);
  if (all.length) {
    result.status = all.find(sub => !ENDED.has(sub.status))?.status ?? all[0].status;
  }
  for (const sub of all) {
    const access = subscriptionPlan(sub, env, member, now);
    if (!access || (access.plan.tier === 'pro' && result.tier === 'premium')) continue;
    const verified = await env.DB.prepare(`SELECT payment_intent_id FROM verified_invoices
      WHERE invoice_id = ? AND subscription_id = ? AND customer_id = ?`
    ).bind(id(sub.latest_invoice) ?? '', sub.id, member.stripe_customer).first();
    if (!verified) continue;
    const payment = await stripePayment(stripe, env, sub, access);
    if (payment?.paymentId !== verified.payment_intent_id) continue;
    Object.assign(result, {
      tier: access.plan.tier,
      status: sub.status,
      accessUntil: new Date(access.ends * 1000).toISOString(),
      cancelAtPeriodEnd: access.cancels,
    });
  }
  return result;
}

function eventSubscription(event, env) {
  const object = event.data.object;
  if (event.type.startsWith('checkout.session.') && object.mode === 'subscription' &&
      object.metadata?.app === appName(env) && object.payment_status === 'paid') return id(object.subscription);
  if (event.type === 'customer.subscription.updated' && object.status === 'active') return object.id;
  if (event.type === 'invoice.paid') return id(object.parent?.subscription_details?.subscription);
  return null;
}

export async function handleWebhook(stripe, env, rawBody, signature, now) {
  if (!env.STRIPE_WEBHOOK_SECRET?.startsWith('whsec_')) {
    throw new RequestError(503, 'Webhook signing secret is missing.');
  }

  let event;
  try {
    event = await stripe.webhooks.constructEventAsync(rawBody, signature, env.STRIPE_WEBHOOK_SECRET,
      300, Stripe.createSubtleCryptoProvider(), now * 1000);
  } catch {
    throw new RequestError(400, 'Invalid Stripe signature.');
  }
  if (event.livemode !== isProduction(env) || event.data?.object?.livemode !== isProduction(env)) {
    throw new RequestError(400, 'Stripe event mode does not match this endpoint.');
  }
  if (!EVENTS.has(event.type)) return;
  const duplicate = await env.DB.prepare('SELECT event_id FROM stripe_events WHERE event_id = ?').bind(event.id).first();
  if (duplicate) return;

  if (event.type === 'billing_portal.configuration.updated') {
    if (event.data.object.id !== env.STRIPE_PORTAL_CONFIGURATION) return;
    // A signed portal change is also a non-financial runtime readiness check.
    // Use the Worker's own restricted key; never return Stripe data or secrets.
    await portalConfiguration(stripe, env);
    for (const plan of Object.values(plans)) {
      const price = await stripe.prices.retrieve(env[plan.variable]);
      if (!price?.active || !priceMatches(price, plan, env)) throw new Error('Configured price is not ready');
    }
    const coupon = activeHolidayCoupon(env, now);
    if (coupon) {
      const discount = await stripe.coupons.retrieve(coupon);
      if (!discount.valid || !validHolidayCoupon(discount, coupon, env)) throw new Error('Configured holiday coupon is not ready');
    }
    if (monthlyIntroOpen(env)) {
      for (const plan of monthlyIntroPlans) {
        const expected = env[plan.introCoupon];
        const discount = await stripe.coupons.retrieve(expected);
        if (!discount.valid || !validMonthlyIntroCoupon(discount, expected, plan, env)) {
          throw new Error('Configured monthly introductory coupon is not ready');
        }
      }
    }
  }

  const statements = [];
  if (event.type === 'radar.early_fraud_warning.created') {
    const warning = event.data.object;
    let paymentId = id(warning.payment_intent);
    if (!paymentId) {
      const chargeId = id(warning.charge);
      if (!chargeId) throw new Error('Fraud warning has no payment reference');
      const charge = await stripe.charges.retrieve(chargeId);
      if (charge.livemode !== isProduction(env)) throw new Error('Fraud warning charge mode mismatch');
      paymentId = id(charge.payment_intent);
    }
    if (!paymentId?.startsWith('pi_')) throw new Error('Fraud warning payment reference unavailable');
    // Persistent payment-specific hold: later lifecycle events cannot silently
    // restore access. Review the warning separately; never refund automatically.
    statements.push(env.DB.prepare('INSERT OR IGNORE INTO stripe_events VALUES (?, ?, ?)')
      .bind('rr_risk_hold:' + paymentId, 'rr.payment_risk_hold', now));
  }
  const subId = eventSubscription(event, env);
  // Other lifecycle events are recorded. Every protected read evaluates current Stripe state,
  // so retries and out-of-order failures, cancellations and risk events cannot restore access.
  if (subId) {
    const sub = await stripe.subscriptions.retrieve(subId);
    const member = await env.DB.prepare('SELECT * FROM members WHERE stripe_customer = ?')
      .bind(id(sub.customer)).first();
    const access = member && subscriptionPlan(sub, env, member, now);
    if (access) {
      const payment = await stripePayment(stripe, env, sub, access);
      if (payment) {
        statements.push(env.DB.prepare('INSERT OR IGNORE INTO verified_invoices VALUES (?, ?, ?, ?)')
          .bind(payment.invoiceId, member.stripe_customer, sub.id, payment.paymentId));
      }
    }
  }
  statements.push(env.DB.prepare('INSERT OR IGNORE INTO stripe_events VALUES (?, ?, ?)')
    .bind(event.id, event.type, now));
  await env.DB.batch(statements);
}
