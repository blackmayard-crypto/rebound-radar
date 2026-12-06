export const plans = Object.freeze({
  'pro-month': { tier: 'pro', name: 'Pro', interval: 'month', cents: 999, variable: 'STRIPE_PRO_MONTH',
    introCents: 500, introCoupon: 'STRIPE_PRO_MONTH_INTRO_COUPON' },
  'pro-year': { tier: 'pro', name: 'Pro', interval: 'year', cents: 9900, variable: 'STRIPE_PRO_YEAR' },
  'premium-month': { tier: 'premium', name: 'Premium', interval: 'month', cents: 1999, variable: 'STRIPE_PREMIUM_MONTH',
    introCents: 1000, introCoupon: 'STRIPE_PREMIUM_MONTH_INTRO_COUPON' },
  'premium-year': { tier: 'premium', name: 'Premium', interval: 'year', cents: 19900, variable: 'STRIPE_PREMIUM_YEAR' },
});

export const holidayPercent = 50;
export const holidayCents = plan => plan.cents * (100 - holidayPercent) / 100;
export const couponIdPattern = /^[A-Za-z0-9_-]{1,80}$/;
export const monthlyIntroMonths = 3;
export const monthlyIntroPlans = Object.values(plans).filter(plan => plan.introCoupon);

export function monthlyIntroOpen(env) {
  const coupons = monthlyIntroPlans.map(plan => env[plan.introCoupon]);
  return env.ENABLE_MONTHLY_INTRO === 'true' && coupons.every(id => couponIdPattern.test(id ?? '')) &&
    new Set(coupons).size === coupons.length;
}

export function activePlanCoupon(plan, env, now) {
  if (plan.interval === 'year') return activeHolidayCoupon(env, now);
  return monthlyIntroOpen(env) ? env[plan.introCoupon] : null;
}

export function activeHolidayCoupon(env, now) {
  const starts = Date.parse(env.HOLIDAY_OFFER_STARTS) / 1000;
  const ends = Date.parse(env.HOLIDAY_OFFER_ENDS) / 1000;
  return couponIdPattern.test(env.STRIPE_HOLIDAY_COUPON ?? '') && now >= starts && now < ends
    ? env.STRIPE_HOLIDAY_COUPON : null;
}

export const subscriptionEvents = [
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed',
  'invoice.paid',
  'invoice.payment_failed',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'charge.refunded',
  'charge.dispute.created',
  'charge.dispute.closed',
  'radar.early_fraud_warning.created',
  'billing_portal.configuration.updated',
];

export const isProduction = env => env.DEPLOYMENT_MODE === 'production';

export function priceMatches(price, plan, env) {
  return Boolean(price && price.livemode === isProduction(env) && price.id === env[plan.variable] &&
    price.currency === 'usd' && price.unit_amount === plan.cents &&
    price.recurring?.interval === plan.interval && price.recurring.interval_count === 1 &&
    price.recurring.usage_type === 'licensed');
}
