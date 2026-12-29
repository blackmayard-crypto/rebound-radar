import { loadResearchTools, resetResearchTools } from './research-tools.js';

const $ = id => document.getElementById(id);
const status = $('status');
const login = $('login');
const account = $('account');
const params = new URLSearchParams(location.search);
const linkedEdition = params.get('edition');
const pendingEditionKey = 'rebound-radar-research-edition';
try {
  if (linkedEdition && linkedEdition.length <= 128) sessionStorage.setItem(pendingEditionKey, linkedEdition);
} catch {
  // Opening the edition still works directly if storage is unavailable.
}
const emailLink = new URLSearchParams(location.hash.slice(1));
let emailToken = emailLink.get('email_token');
const passwordLink = emailToken && emailLink.get('purpose') === 'password';
if (emailToken) history.replaceState(null, '', '/');
const checkoutReturn = params.get('checkout');
const signInFailed = params.get('sign_in') === 'failed';
const signInMessages = {
  client_rejected: 'Google rejected the app credentials. The site owner needs to verify the client ID and secret. Reference: client_rejected.',
  code_rejected: 'Google rejected this sign-in attempt. Start a fresh sign-in. Reference: code_rejected.',
  exchange_failed: 'The server could not complete Google sign-in. Reference: exchange_failed.',
  identity_invalid: 'The Google identity response could not be verified. Reference: identity_invalid.',
  state_invalid: 'This sign-in link is invalid. Start a fresh sign-in. Reference: state_invalid.',
  cookie_missing: 'The sign-in cookie was missing or did not match. Start and finish sign-in in the same browser. Reference: cookie_missing.',
  attempt_expired: 'This sign-in attempt expired or was already used. Start a fresh sign-in. Reference: attempt_expired.',
  google_denied: 'Google sign-in was not completed. Reference: google_denied.',
};
const signInMessage = Object.hasOwn(signInMessages, params.get('reason'))
  ? signInMessages[params.get('reason')] : 'Sign-in failed. Try again.';
if (checkoutReturn || signInFailed) history.replaceState(null, '', '/');
let config;
let busy = false;
let openedEdition = false;

async function api(route, data) {
  const response = await fetch('/api/' + route, data === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  const payload = await response.json();
  if (!response.ok) throw Object.assign(new Error(payload.error), { status: response.status });
  return payload;
}

function card(plan, canSubscribe) {
  const element = document.createElement('article');
  element.className = 'card';
  const name = document.createElement('h2');
  name.textContent = plan.name;
  const price = document.createElement('p');
  const money = cents => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cents / 100);
  if (plan.introMonthlyCents != null) {
    price.textContent = `${money(plan.introMonthlyCents)}/month for the first three months, then ${money(plan.cents)}/month automatically unless canceled before renewal.`;
  } else if (plan.firstYearCents != null) {
    price.textContent = `${money(plan.firstYearCents)} for the first year (50% off). Renews automatically at ${money(plan.cents)} per year unless you cancel before renewal in the billing portal.`;
  } else {
    price.textContent = `${money(plan.cents)} / ${plan.interval}`;
  }
  const button = document.createElement('button');
  button.className = 'btn primary';
  button.textContent = plan.configured ? `${config.production ? 'Subscribe to' : 'Test'} ${plan.name} ${plan.interval === 'month' ? 'monthly' : 'annual'}` :
    'Price pending';
  button.disabled = !plan.configured || !canSubscribe;
  button.addEventListener('click', () => action(async () => {
    location.assign((await api('checkout', { plan: plan.key, quotedCents: plan.introMonthlyCents ?? plan.firstYearCents ?? plan.cents })).url);
  }));
  element.append(name, price, button);
  return element;
}

async function refresh(returnState = null) {
  openedEdition = false;
  $('research').hidden = true;
  $('edition-note').hidden = true;
  resetResearchTools();
  try {
    const current = await api('status');
    login.hidden = true;
    $('member-login').hidden = true;
    $('password-login').hidden = true;
    $('plan-preview').hidden = true;
    account.hidden = false;
    $('email-link-note').hidden = false;
    $('holiday-cta').href = '#plans';
    $('holiday-cta').textContent = 'Choose an annual plan';
    $('manage').hidden = !current.hasBillingAccount;
    const canSubscribe = current.checkoutOpen && ['none', 'canceled', 'incomplete_expired'].includes(current.status);
    $('plans').replaceChildren(...current.plans.map(plan => card(plan, canSubscribe)));
    if (current.tier !== 'free') {
      let requestedEdition = current.researchTools ? linkedEdition : null;
      if (current.researchTools && !requestedEdition) {
        try { requestedEdition = sessionStorage.getItem(pendingEditionKey); } catch { /* Optional continuation. */ }
      }
      const research = await api(requestedEdition ? 'research?' + new URLSearchParams({ edition: requestedEdition }) : 'research')
        .catch(error => {
          if (!requestedEdition || error.status !== 404) throw error;
          $('edition-note').textContent = 'That edition is unavailable. Showing the latest published research.';
          $('edition-note').hidden = false;
          return api('research');
        });
      $('weekday').textContent = research.weekdayResearch;
      $('ai').textContent = research.aiResearch ?? '';
      $('ai').hidden = !research.aiResearch;
      $('research').hidden = false;
      if (requestedEdition) {
        try { sessionStorage.removeItem(pendingEditionKey); } catch { /* Optional continuation. */ }
        if (!$('edition-note').hidden) requestedEdition = null;
        if (requestedEdition) {
          openedEdition = true;
          history.replaceState(null, '', '/?' + new URLSearchParams({ edition: requestedEdition }) + '#research');
          $('research').scrollIntoView();
        }
      }
      const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(current.accessUntil));
      status.textContent = current.cancelAtPeriodEnd ? `Cancellation scheduled. Access through ${date}.` :
        `${current.tier === 'pro' ? 'Pro' : 'Premium'} access verified through ${date}.`;
      if (current.researchTools) await loadResearchTools(api);
    } else if (returnState === 'returned' || current.status === 'active' || current.status === 'incomplete') {
      status.textContent = 'Waiting for Stripe payment verification. Refresh status in a moment.';
    } else if (returnState === 'abandoned') {
      status.textContent = 'Checkout closed. You can resume the same plan.';
    } else {
      status.textContent = current.checkoutOpen ? 'Choose a plan or manage your existing billing.' : 'New subscriptions are not available yet.';
    }
  } catch (error) {
    if (error.status !== 401) throw error;
    account.hidden = true;
    $('plan-preview').hidden = !config.production || !config.checkoutOpen;
    $('email-link-note').hidden = true;
    $('holiday-cta').href = config.emailSignInAvailable ? '#email-access' : '/api/auth/start';
    $('holiday-cta').textContent = 'Sign in to get 50% off';
    login.hidden = config.production;
    $('password-login').hidden = !config.passwordSignInAvailable || Boolean(emailToken);
    $('member-login').hidden = !config.production || !config.signInAvailable;
    status.textContent = config.production
      ? (signInFailed ? signInMessage : config.signInAvailable || config.emailSignInAvailable
        ? config.checkoutOpen ? 'Paid editorial subscriptions are open. Sign in to choose a plan.' : 'Sign in to your membership. New subscriptions are not available yet.'
        : 'Member sign-in is not available yet.')
      : 'Sign in with your sandbox access code.';
  }
}

async function action(task) {
  if (busy) return;
  busy = true;
  try {
    await task();
  } catch (error) {
    status.textContent = error.message;
  } finally {
    busy = false;
  }
}

login.addEventListener('submit', event => {
  event.preventDefault();
  action(async () => {
    await api('login', { token: $('token').value.trim() });
    login.reset();
    await refresh();
  });
});
$('manage').addEventListener('click', () => action(async () => {
  location.assign((await api('portal', {})).url);
}));
$('logout').addEventListener('click', () => action(async () => {
  await api('logout', {});
  await refresh();
}));
$('refresh').addEventListener('click', () => action(() => refresh()));
for (const toggle of document.querySelectorAll('[data-password-label]')) {
  const input = $(toggle.getAttribute('aria-controls'));
  const setVisible = visible => {
    input.type = visible ? 'text' : 'password';
    toggle.textContent = visible ? 'Hide' : 'Show';
    toggle.setAttribute('aria-label', `${toggle.textContent} ${toggle.dataset.passwordLabel}`);
  };
  toggle.addEventListener('click', () => setVisible(input.type === 'password'));
  input.form.addEventListener('submit', () => setVisible(false));
  input.form.addEventListener('reset', () => setVisible(false));
}
$('password-login').addEventListener('submit', event => {
  event.preventDefault();
  action(async () => {
    try {
      await api('password/login', { email: $('password-email').value, password: $('member-password').value });
    } catch (error) {
      $('email-message').textContent = error.message;
      $('member-password').focus();
      return;
    }
    $('password-login').reset();
    $('email-message').textContent = '';
    await openPlans();
  });
});
$('show-password-email').addEventListener('click', () => {
  const form = $('email-login');
  form.hidden = !form.hidden;
  $('show-password-email').setAttribute('aria-expanded', String(!form.hidden));
  if (!form.hidden) {
    $('email-address').value = $('password-email').value;
    $('email-address').focus();
  }
});
$('email-login').addEventListener('submit', event => {
  event.preventDefault();
  action(async () => {
    const result = await api('email/start', { email: $('email-address').value });
    $('email-message').textContent = result.message;
    $('email-login').reset();
  });
});
$('restart-password-reset').addEventListener('click', () => {
  const address = $('confirm-reset-email').value;
  emailToken = null;
  $('email-confirm').reset();
  $('email-confirm').hidden = true;
  $('email-title').textContent = 'Sign in with email and password';
  $('password-setup').hidden = false;
  $('password-login').hidden = !account.hidden;
  $('show-password-email').setAttribute('aria-expanded', 'true');
  $('email-login').hidden = false;
  $('email-message').textContent = '';
  $('email-address').value = address;
  $('email-address').focus();
});
async function openPlans() {
  await refresh();
  if (!account.hidden && !openedEdition) {
    history.replaceState(null, '', '#plans');
    $('plans').focus();
  }
}
$('email-confirm').addEventListener('submit', event => {
  event.preventDefault();
  action(async () => {
    const password = passwordLink ? $('new-password').value : undefined;
    if (passwordLink && password !== $('repeat-password').value) {
      $('email-message').textContent = 'The passwords do not match.';
      $('repeat-password').focus();
      return;
    }
    try {
      await api('email/confirm', { token: emailToken, password,
        email: passwordLink ? $('confirm-reset-email').value : undefined });
    } catch (error) {
      $('email-message').textContent = error.message;
      return;
    }
    emailToken = null;
    $('email-confirm').reset();
    $('email-confirm').hidden = true;
    $('password-setup').hidden = !config.passwordSignInAvailable;
    $('email-title').textContent = passwordLink ? 'Email and password' : 'Register or sign in with any email';
    $('email-message').textContent = passwordLink ? 'Password saved. You’re signed in.' : 'Email verified. You’re signed in.';
    await openPlans();
  });
});
action(async () => {
  config = await api('config');
  $('monthly-intro').hidden = !config.production || !config.monthlyIntroOpen;
  $('email-access').hidden = !config.emailSignInAvailable;
  $('email-confirm').hidden = !emailToken || !config.emailSignInAvailable;
  $('magic-intro').hidden = Boolean(config.passwordSignInAvailable || emailToken);
  $('password-setup').hidden = !config.passwordSignInAvailable || Boolean(emailToken);
  $('email-login').hidden = Boolean(config.passwordSignInAvailable || emailToken);
  if (config.passwordSignInAvailable) {
    $('email-title').textContent = passwordLink ? 'Set your Rebound Radar password' : 'Sign in with email and password';
    $('send-email-link').textContent = 'Send password setup link';
  }
  if (passwordLink) {
    $('new-password-fields').hidden = false;
    $('confirm-email-note').textContent = 'Confirm your email address and choose a password to open your subscription plans.';
    $('confirm-reset-email').required = $('new-password').required = $('repeat-password').required = true;
    $('confirm-email').textContent = 'Save password and view plans';
    $('restart-password-reset').hidden = false;
  }
  const offerNow = Date.now();
  $('holiday-offer').hidden = !config.production || !config.checkoutOpen ||
    offerNow < Date.parse('2026-12-01T00:00:00-05:00') || offerNow >= Date.parse('2027-01-01T00:00:00-05:00');
  $('sandbox-label').hidden = config.production;
  $('sandbox-note').hidden = config.production;
  await refresh(checkoutReturn);
  if (!$('email-confirm').hidden) $(passwordLink ? 'confirm-reset-email' : 'confirm-email').focus();
  else if (location.hash === '#plans' && !account.hidden) $('plans').focus();
});
