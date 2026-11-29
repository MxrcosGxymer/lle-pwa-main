-- Migration number: 0024
-- Persist digital acta (Acta Digital de Baloncesto) state directly inside lle-pwa D1.

CREATE TABLE IF NOT EXISTS acta_league (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS acta_games (
  id TEXT PRIMARY KEY,
  token TEXT UNIQUE,
  match_id INTEGER REFERENCES matches(id) ON DELETE SET NULL,
  state TEXT NOT NULL,
  summary TEXT NOT NULL,
  locked INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_acta_games_token ON acta_games(token);
CREATE INDEX IF NOT EXISTS idx_acta_games_match_id ON acta_games(match_id);

CREATE TABLE IF NOT EXISTS acta_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  game_id TEXT NOT NULL,
  username TEXT NOT NULL,
  action TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
