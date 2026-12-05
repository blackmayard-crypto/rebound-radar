import assert from 'node:assert/strict';
import { test } from 'node:test';
import { liveStripeKeyIssue, normalizedStripeKey } from '../stripe-key.mjs';
import { stripeClient } from '../stripe.mjs';

test('normalizes surrounding paste whitespace without widening credential permissions', () => {
  assert.equal(normalizedStripeKey(' \nrk_live_fixture\r\n'), 'rk_live_fixture');
  assert.equal(liveStripeKeyIssue(' \nrk_live_fixture\r\n'), null);
  assert.ok(stripeClient(' \nrk_live_fixture\r\n', true));
  for (const key of ['sk_live_fixture', 'rk_test_fixture', 'pk_live_fixture', 're_fixture', 'rk_live_...abcd', 'rk_live_fixt ure']) {
    assert.throws(() => stripeClient(key, true), /restricted live Stripe key/);
  }
});
test('safe diagnostic categories never disclose credential content', () => {
  const cases = [
    ['', 'stripe_key_missing'],
    ['rk_live_...abcd', 'stripe_key_is_shortened_preview'],
    ['rk_live_…abcd', 'stripe_key_is_shortened_preview'],
    ['pk_live_fixture', 'stripe_key_is_publishable_not_server_key'],
    ['re_fixture', 'stripe_key_is_email_service_key'],
    ['rk_test_fixture', 'stripe_key_is_test_mode'],
    ['sk_live_fixture', 'stripe_key_requires_restricted_permissions'],
    ['rk_live_fixt ure', 'stripe_key_has_invalid_format'],
  ];
  for (const [key, expected] of cases) {
    assert.equal(liveStripeKeyIssue(key), expected);
    if (key) assert.equal(expected.includes(key), false);
  }
});
