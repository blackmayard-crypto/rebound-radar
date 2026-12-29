import { randomBytes } from 'node:crypto';
import { hash } from './access.mjs';
import { normalizeEmail } from './email-auth.mjs';
import { RequestError } from './stripe.mjs';

const MAX_FOLLOWS = 30;
const RECENT_EDITION_SECONDS = 12 * 60 * 60;
const RETRY_SECONDS = 15 * 60;
const MAX_ATTEMPTS = 3;
const ALERT_BATCH_SIZE = 15;
const SYMBOL = /^[A-Z][A-Z0-9.-]{0,11}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export function researchDeliveryEnabled(env) {
  return env.ENABLE_RESEARCH_TOOLS === 'true' &&
    env.ENABLE_RESEARCH_ALERT_DELIVERY === 'true' &&
    /^re_[A-Za-z0-9_-]+$/.test(env.RESEND_API_KEY ?? '');
}

function normalizedSymbol(value) {
  const symbol = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (!SYMBOL.test(symbol)) throw new RequestError(400, 'Choose a valid ticker.');
  return symbol;
}

function httpsLink(value) {
  return URL.canParse(value) && new URL(value).protocol === 'https:' ? value : null;
}

export async function readResearchTools(env, member, selectedSymbol, now) {
  const [catalog, alert] = await Promise.all([
    env.DB.prepare(`
      SELECT s.symbol, s.company_name AS name, s.price_source_name AS sourceName,
        s.price_source_url AS sourceUrl, s.external_chart_url AS externalChartUrl,
        w.member_id IS NOT NULL AS followed
      FROM research_symbols s
      LEFT JOIN research_watchlist w ON w.symbol = s.symbol AND w.member_id = ?
      ORDER BY s.symbol
    `).bind(member.member_id).all(),
    env.DB.prepare('SELECT email FROM research_alert_opt_ins WHERE member_id = ?').bind(member.member_id).first(),
  ]);
  const companies = catalog.results;
  const symbol = selectedSymbol === null ? null : normalizedSymbol(selectedSymbol);
  const company = symbol === null ? companies[0] : companies.find(item => item.symbol === symbol);
  if (selectedSymbol !== null && !company) throw new RequestError(404, 'This ticker is not covered yet.');
  let chart = null;
  if (company) {
    const [prices, editions] = await Promise.all([
      env.DB.prepare(`SELECT trading_day AS day, close_cents AS closeCents
        FROM research_daily_closes WHERE symbol = ? AND trading_day <= ?
        ORDER BY trading_day DESC LIMIT 120`).bind(company.symbol, new Date(now * 1000).toISOString().slice(0, 10)).all(),
      env.DB.prepare(`SELECT c.catalyst_day AS day, c.headline, c.source_url AS sourceUrl, e.edition_id AS edition
        FROM research_edition_companies c JOIN research_editions e USING (edition_id)
        WHERE c.symbol = ? AND e.publish_at <= ?
        ORDER BY c.catalyst_day DESC, e.publish_at DESC, e.edition_id DESC LIMIT 20`).bind(company.symbol, now).all(),
    ]);
    chart = {
      ...company, sourceUrl: httpsLink(company.sourceUrl), externalChartUrl: httpsLink(company.externalChartUrl),
      prices: company.sourceName && httpsLink(company.sourceUrl) ? prices.results.reverse() : [],
      events: editions.results.map(event => ({ ...event, sourceUrl: httpsLink(event.sourceUrl) })),
    };
  }
  return {
    companies: companies.map(({ symbol, name, followed }) => ({ symbol, name, followed: Boolean(followed) })),
    chart,
    alerts: { enabled: Boolean(alert), email: alert?.email ?? '', deliveryAvailable: researchDeliveryEnabled(env) },
  };
}

export async function updateResearchWatchlist(db, member, body, now) {
  const symbol = normalizedSymbol(body.symbol);
  if (typeof body.follow !== 'boolean') throw new RequestError(400, 'Choose whether to follow this ticker.');
  if (!body.follow) {
    await db.prepare('DELETE FROM research_watchlist WHERE member_id = ? AND symbol = ?')
      .bind(member.member_id, symbol).run();
    return;
  }
  const added = await db.prepare(`
    INSERT OR IGNORE INTO research_watchlist (member_id, symbol, followed_at)
    SELECT ?, symbol, ? FROM research_symbols WHERE symbol = ?
      AND (SELECT count(*) FROM research_watchlist WHERE member_id = ?) < ?
  `).bind(member.member_id, now, symbol, member.member_id, MAX_FOLLOWS).run();
  if (added.meta.changes) return;
  const existing = await db.prepare(`SELECT w.member_id FROM research_symbols s
    LEFT JOIN research_watchlist w ON s.symbol = w.symbol AND w.member_id = ? WHERE s.symbol = ?`)
    .bind(member.member_id, symbol).first();
  if (!existing) throw new RequestError(404, 'This ticker is not covered yet.');
  if (!existing.member_id) throw new RequestError(409, 'You can follow up to 30 tickers.');
}

export async function updateResearchAlerts(db, member, body, now) {
  if (body.enabled === false) {
    await db.prepare('DELETE FROM research_alert_opt_ins WHERE member_id = ?').bind(member.member_id).run();
    return;
  }
  if (body.enabled !== true) throw new RequestError(400, 'Choose whether to receive watchlist email.');
  const email = normalizeEmail(body.email);
  if (!email) throw new RequestError(400, 'Enter a valid email address.');
  const emailHash = await hash('email:' + email);
  const outcome = await db.prepare(`
    INSERT INTO research_alert_opt_ins (member_id, email, opted_in_at, opt_out_token)
    SELECT member_id, ?, ?, ? FROM email_identities WHERE email_hash = ? AND member_id = ?
    ON CONFLICT(member_id) DO UPDATE SET email = excluded.email,
      opted_in_at = excluded.opted_in_at, opt_out_token = excluded.opt_out_token
    WHERE research_alert_opt_ins.email <> excluded.email
  `).bind(email, now, randomBytes(32).toString('base64url'), emailHash, member.member_id).run();
  if (outcome.meta.changes) return;
  const identity = await db.prepare('SELECT member_id FROM email_identities WHERE email_hash = ? AND member_id = ?')
    .bind(emailHash, member.member_id).first();
  if (!identity) throw new RequestError(400, 'Use an email address already verified on this membership account.');
}

export async function stopResearchAlerts(db, token) {
  if (typeof token !== 'string' || !TOKEN.test(token)) throw new RequestError(400, 'This opt-out link is invalid.');
  await db.prepare('DELETE FROM research_alert_opt_ins WHERE opt_out_token = ?').bind(token).run();
}

export async function sendResearchAlert(env, origin, candidate, idempotencyKey) {
  const editionUrl = new URL('/', origin);
  editionUrl.searchParams.set('edition', candidate.edition_id);
  editionUrl.hash = 'research';
  const stopUrl = new URL('/unsubscribe.html', origin);
  stopUrl.hash = candidate.opt_out_token;
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json',
      'Idempotency-Key': idempotencyKey },
    body: JSON.stringify({
      from: 'Rebound Radar <signin@auth.reboundradarresearch.com>',
      to: [candidate.email],
      subject: 'New Rebound Radar research on your watchlist',
      text: `A new research edition covers a company you follow.\n\nRead the edition: ${editionUrl}\n\nStop watchlist emails: ${stopUrl}`,
    }),
  });
  if (!response.ok || typeof (await response.json()).id !== 'string') throw new Error('Research alert delivery failed');
}

export async function deliverResearchAlerts(env, origin, now, subscriptionAccess, send = sendResearchAlert) {
  if (!researchDeliveryEnabled(env)) return;
  const { results } = await env.DB.prepare(`
    SELECT a.member_id, a.email, a.opt_out_token, m.stripe_customer, e.edition_id
    FROM research_editions e
    JOIN research_edition_companies c USING (edition_id)
    JOIN research_watchlist w USING (symbol)
    JOIN research_alert_opt_ins a ON a.member_id = w.member_id
    JOIN members m ON m.member_id = a.member_id
    LEFT JOIN research_alert_deliveries d ON d.member_id = a.member_id AND d.edition_id = e.edition_id
    WHERE e.publish_at BETWEEN ? AND ? AND e.publish_at > a.opted_in_at AND e.publish_at > w.followed_at
      AND m.stripe_customer IS NOT NULL AND d.sent_at IS NULL
      AND (d.attempts IS NULL OR (d.attempts < ? AND d.retry_at <= ?))
    GROUP BY a.member_id, e.edition_id
    ORDER BY e.publish_at ASC, a.member_id ASC, e.edition_id ASC LIMIT ?
  `).bind(now - RECENT_EDITION_SECONDS, now, MAX_ATTEMPTS, now, ALERT_BATCH_SIZE).all();

  for (const candidate of results) {
    const { member_id: memberId, edition_id: edition, opt_out_token: token } = candidate;
    const claim = await env.DB.prepare(`
      INSERT INTO research_alert_deliveries (member_id, edition_id, attempts, retry_at)
      SELECT a.member_id, e.edition_id, 1, ?
      FROM research_alert_opt_ins a
      JOIN research_watchlist w ON w.member_id = a.member_id
      JOIN research_edition_companies c USING (symbol)
      JOIN research_editions e USING (edition_id)
      WHERE a.member_id = ? AND a.opt_out_token = ? AND e.edition_id = ?
        AND e.publish_at > a.opted_in_at AND e.publish_at > w.followed_at
      GROUP BY a.member_id, e.edition_id
      ON CONFLICT(member_id, edition_id) DO UPDATE SET
        attempts = research_alert_deliveries.attempts + 1, retry_at = excluded.retry_at
      WHERE research_alert_deliveries.sent_at IS NULL AND research_alert_deliveries.attempts < ?
        AND research_alert_deliveries.retry_at <= ?
    `).bind(now + RETRY_SECONDS, memberId, token, edition, MAX_ATTEMPTS, now).run();
    if (!claim.meta.changes) continue;
    try {
      if ((await subscriptionAccess(candidate)).tier === 'free') continue;
      const stillOptedIn = await env.DB.prepare('SELECT 1 FROM research_alert_opt_ins WHERE member_id = ? AND opt_out_token = ?')
        .bind(memberId, token).first();
      if (!stillOptedIn) continue;
      await send(env, origin, candidate, 'research-' + await hash(JSON.stringify([memberId, edition])));
      await env.DB.prepare('UPDATE research_alert_deliveries SET sent_at = ? WHERE member_id = ? AND edition_id = ?')
        .bind(now, memberId, edition).run();
    } catch (error) {
      console.error('Research alert processing failed', error.name);
    }
  }
}
