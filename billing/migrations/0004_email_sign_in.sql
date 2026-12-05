CREATE TABLE email_identities (
  email_hash TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(member_id)
);
CREATE TABLE email_attempts (
  token_hash TEXT PRIMARY KEY,
  browser_hash TEXT NOT NULL,
  email_hash TEXT NOT NULL,
  link_member TEXT,
  expires INTEGER NOT NULL
);
CREATE INDEX email_attempt_expiry ON email_attempts(expires);
CREATE TABLE email_rate_limits (
  bucket TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  expires INTEGER NOT NULL
);
