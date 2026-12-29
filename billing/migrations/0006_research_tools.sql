CREATE TABLE research_symbols (
  symbol TEXT PRIMARY KEY,
  company_name TEXT NOT NULL,
  price_source_name TEXT,
  price_source_url TEXT CHECK (price_source_url LIKE 'https://%'),
  external_chart_url TEXT CHECK (external_chart_url LIKE 'https://%'),
  CHECK ((price_source_name IS NULL) = (price_source_url IS NULL))
);

CREATE TABLE research_daily_closes (
  symbol TEXT NOT NULL REFERENCES research_symbols(symbol),
  trading_day TEXT NOT NULL CHECK (length(trading_day) = 10),
  close_cents INTEGER NOT NULL CHECK (typeof(close_cents) = 'integer' AND close_cents > 0),
  PRIMARY KEY (symbol, trading_day)
);

CREATE TABLE research_edition_companies (
  edition_id TEXT NOT NULL REFERENCES research_editions(edition_id) ON DELETE CASCADE,
  symbol TEXT NOT NULL REFERENCES research_symbols(symbol),
  catalyst_day TEXT NOT NULL CHECK (length(catalyst_day) = 10),
  headline TEXT NOT NULL,
  source_url TEXT NOT NULL CHECK (source_url LIKE 'https://%'),
  PRIMARY KEY (edition_id, symbol)
);
CREATE INDEX research_company_timeline ON research_edition_companies(symbol, catalyst_day DESC);

CREATE TABLE research_watchlist (
  member_id TEXT NOT NULL REFERENCES members(member_id) ON DELETE CASCADE,
  symbol TEXT NOT NULL REFERENCES research_symbols(symbol),
  followed_at INTEGER NOT NULL,
  PRIMARY KEY (member_id, symbol)
);
CREATE INDEX research_watchlist_symbol ON research_watchlist(symbol, followed_at, member_id);

CREATE TABLE research_alert_opt_ins (
  member_id TEXT PRIMARY KEY REFERENCES members(member_id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  opted_in_at INTEGER NOT NULL,
  opt_out_token TEXT NOT NULL UNIQUE
);

CREATE TABLE research_alert_deliveries (
  member_id TEXT NOT NULL REFERENCES members(member_id) ON DELETE CASCADE,
  edition_id TEXT NOT NULL REFERENCES research_editions(edition_id) ON DELETE CASCADE,
  attempts INTEGER NOT NULL,
  retry_at INTEGER NOT NULL,
  sent_at INTEGER,
  PRIMARY KEY (member_id, edition_id)
);
