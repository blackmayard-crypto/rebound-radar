CREATE TABLE oauth_attempts (
  state_hash TEXT PRIMARY KEY,
  nonce TEXT NOT NULL,
  verifier TEXT NOT NULL,
  expires INTEGER NOT NULL
);

CREATE TABLE research_editions (
  edition_id TEXT PRIMARY KEY,
  weekday_research TEXT NOT NULL CHECK(length(trim(weekday_research)) > 0),
  premium_research TEXT NOT NULL CHECK(length(trim(premium_research)) > 0),
  publish_at INTEGER NOT NULL
);

CREATE INDEX research_editions_publish_at ON research_editions(publish_at DESC, edition_id DESC);
