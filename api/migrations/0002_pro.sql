-- W2.2b (ADR-016): Stripe subscription state per account, and the account coach's cache and daily quota
CREATE TABLE billing (
  user TEXT PRIMARY KEY,
  customer TEXT UNIQUE NOT NULL,   -- Stripe customer id
  sub TEXT,                        -- the subscription that sets the plan
  status TEXT,                     -- Stripe subscription status
  period_end INTEGER,              -- ms
  cancel_end INTEGER NOT NULL DEFAULT 0, -- 1: ends at period_end
  updated INTEGER
);
CREATE TABLE coach_cache (k TEXT PRIMARY KEY, text TEXT NOT NULL, created INTEGER NOT NULL);
CREATE INDEX coach_cache_created ON coach_cache (created);
CREATE TABLE coach_use (user TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (user, day));
