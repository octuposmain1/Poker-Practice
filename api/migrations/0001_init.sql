-- Accounts, passkeys, sessions and synced data (ADR-015)
CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL, created INTEGER NOT NULL, plan TEXT NOT NULL DEFAULT 'free');
CREATE TABLE creds (id TEXT PRIMARY KEY, user TEXT NOT NULL, pubkey TEXT NOT NULL, counter INTEGER NOT NULL, transports TEXT, rp TEXT NOT NULL, created INTEGER NOT NULL, used INTEGER);
CREATE INDEX creds_user ON creds(user);
-- nonce: SHA-256 of a value only the starting tab holds (Google login is bound to it); ret: the page path to return to
CREATE TABLE challenges (id TEXT PRIMARY KEY, challenge TEXT NOT NULL, kind TEXT NOT NULL, user TEXT, name TEXT, rp TEXT NOT NULL, origin TEXT NOT NULL, exp INTEGER NOT NULL, nonce TEXT, ret TEXT);
CREATE TABLE sessions (hash TEXT PRIMARY KEY, user TEXT NOT NULL, created INTEGER NOT NULL, exp INTEGER NOT NULL);
CREATE INDEX sessions_user ON sessions(user);
CREATE INDEX sessions_exp ON sessions(exp);
CREATE INDEX challenges_exp ON challenges(exp);
CREATE INDEX challenges_user ON challenges(user);
-- hands and runs; seq orders changes per user so a device pulls only what is new; del marks a delete
-- stamp: which copy is newer (index.js stampOf); an older save never replaces a newer one
CREATE TABLE docs (user TEXT NOT NULL, id TEXT NOT NULL, typ TEXT, t INTEGER, data TEXT, del INTEGER NOT NULL DEFAULT 0, seq INTEGER NOT NULL, stamp TEXT, roll INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user, id)); -- roll: a live unstarred hand, first to go when the account is full
CREATE INDEX docs_seq ON docs(user, seq);
CREATE INDEX docs_roll ON docs(user, roll, t);
CREATE INDEX docs_del_seq ON docs(user, del, seq); -- live counts and tombstone pruning without reading the data
CREATE TABLE counters (user TEXT PRIMARY KEY, seq INTEGER NOT NULL, pruned INTEGER NOT NULL DEFAULT 0, live INTEGER NOT NULL DEFAULT 0); -- pruned: tombstones up to this seq are gone; live: docs with del = 0
CREATE TRIGGER docs_live_ins AFTER INSERT ON docs WHEN NEW.del = 0 BEGIN UPDATE counters SET live = live + 1 WHERE user = NEW.user; END;
CREATE TRIGGER docs_live_upd AFTER UPDATE OF del ON docs WHEN OLD.del != NEW.del BEGIN UPDATE counters SET live = live + OLD.del - NEW.del WHERE user = NEW.user; END;
CREATE TRIGGER docs_live_del AFTER DELETE ON docs WHEN OLD.del = 0 BEGIN UPDATE counters SET live = live - 1 WHERE user = OLD.user; END;
-- the Elo, ladder and Daily Cup ledgers, one versioned value each; clients merge on a version conflict
CREATE TABLE meta (user TEXT NOT NULL, k TEXT NOT NULL, v TEXT NOT NULL, ver INTEGER NOT NULL, PRIMARY KEY (user, k));
-- outside sign-ins (Google): provider + its stable subject id; no email or profile is kept
CREATE TABLE idents (provider TEXT NOT NULL, sub TEXT NOT NULL, user TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY (provider, sub));
CREATE INDEX idents_user ON idents(user);
-- never holds a row: a write batch inserts NULL here to fail itself when a check inside it breaks (index.js guarded)
CREATE TABLE guard (cap INTEGER NOT NULL, usr INTEGER NOT NULL);
