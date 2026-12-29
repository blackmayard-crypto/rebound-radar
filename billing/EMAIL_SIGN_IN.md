# Email sign-in deployment

Google sign-in remains supported. Email sign-in is feature-gated until domain,
credentials, database migration and production delivery have been verified.

1. Verify `auth.reboundradarresearch.com` in Resend. Preserve apex MX, Kit DKIM,
   SPF and forwarding records. Use the free plan, without paid upgrades.
2. Create a sending-only key scoped to this domain. Store it only as the
   production Worker secret `RESEND_API_KEY`. Never commit it.
3. Apply `migrations/0004_email_sign_in.sql` to the production membership D1
   database after the existing three migrations. The migration is additive.
4. Deploy the tested Worker and assets. Set `ENABLE_EMAIL_SIGN_IN=true` only
   after the prior steps. Confirm `/api/config` shows `emailSignInAvailable:true`.
5. Request a link to a controlled inbox; confirm receipt and the requesting
   browser's confirmation. Check a free account has no paid entitlement, repeat
   use is rejected, Google still works, and existing linked memberships retain
   their original member and Stripe customer IDs. Do not submit a payment.

Links have 256-bit random tokens stored hashed, expire after ten minutes, require
the requesting browser cookie and explicit same-origin JSON confirmation. The
token travels in a URL fragment, removed from the address bar on page load;
merely fetching a URL does not consume it. No email address is stored in D1.
Email delivery does disclose the recipient and login message to Resend. Disable
Resend click/open tracking for authentication messages.

Rate reservations are atomic: one send per address per minute, five per address
per hour, twenty per network address per hour, eighty-five globally per UTC day.
The daily ceiling leaves some free-plan headroom but unrelated Resend usage can
still exhaust the provider quota. No automatic paid upgrade is configured here.
Failed sends invalidate the issued token. Logs must never include message bodies,
tokens, cookies or recipient addresses.

Existing Google members must sign in with Google first, then verify an address
using the email form to link it to the same membership. Never auto-merge accounts
using Stripe customer email or an unverified entered address. An email already
linked to a different member is not reassigned. Newsletter marketing consent
and payment authorization are separate from account registration.

The static beta's existing Clerk preference/watchlist synchronization is separate
from the membership service. This change does not migrate Clerk accounts or
claim cross-site account synchronization. That integration needs its own
verified identity handoff before replacing the beta's registration flow.
