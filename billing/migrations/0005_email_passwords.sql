ALTER TABLE email_attempts ADD COLUMN purpose TEXT NOT NULL DEFAULT 'signin' CHECK (purpose IN ('signin', 'password'));

CREATE TABLE email_passwords (
  email_hash TEXT PRIMARY KEY REFERENCES email_identities(email_hash),
  salt TEXT NOT NULL CHECK (length(salt) = 32),
  password_digest TEXT NOT NULL CHECK (length(password_digest) = 64)
);

CREATE INDEX email_attempts_email ON email_attempts(email_hash);
CREATE INDEX sessions_member ON sessions(member_id);
