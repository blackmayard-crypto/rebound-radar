// Never return the credential, its suffix, or its length in diagnostics.
export const normalizedStripeKey = value => typeof value === 'string' ? value.trim() : '';

export function liveStripeKeyIssue(value) {
  const key = normalizedStripeKey(value);
  if (!key) return 'stripe_key_missing';
  if (key.includes('...') || key.includes('…')) return 'stripe_key_is_shortened_preview';
  if (/^pk_/.test(key)) return 'stripe_key_is_publishable_not_server_key';
  if (/^re_/.test(key)) return 'stripe_key_is_email_service_key';
  if (/^(sk|rk)_test_/.test(key)) return 'stripe_key_is_test_mode';
  if (/^sk_/.test(key)) return 'stripe_key_requires_restricted_permissions';
  if (!/^rk_live_[A-Za-z0-9]+$/.test(key)) return 'stripe_key_has_invalid_format';
  return null;
}
