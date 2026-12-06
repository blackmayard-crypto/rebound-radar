CREATE TABLE email_password_attempts (
  token_hash TEXT PRIMARY KEY,
  browser_hash TEXT NOT NULL,
  email_hash TEXT NOT NULL,
  link_member TEXT,
  expires INTEGER NOT NULL
);

CREATE TABLE email_passwords (
  email_hash TEXT PRIMARY KEY REFERENCES email_identities(email_hash),
  salt TEXT NOT NULL CHECK (length(salt) = 32),
  password_digest TEXT NOT NULL CHECK (length(password_digest) = 64)
);

CREATE INDEX email_password_attempts_expires ON email_password_attempts(expires);
CREATE INDEX email_password_attempts_email ON email_password_attempts(email_hash);
CREATE INDEX sessions_member ON sessions(member_id);
