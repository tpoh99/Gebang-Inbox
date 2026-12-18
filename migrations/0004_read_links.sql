-- Link baca per alamat: key acak hanya disimpan sebagai hash SHA-256.
-- Link tidak kedaluwarsa (expires_at selalu NULL), hanya mati kalau dicabut manual.
CREATE TABLE IF NOT EXISTS read_links (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  expires_at TEXT,
  revoked_at TEXT,
  last_used_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_read_links_email ON read_links (email, created_at DESC);
