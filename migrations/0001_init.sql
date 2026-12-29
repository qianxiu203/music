CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, password TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','member')), enabled INTEGER NOT NULL DEFAULT 1);
CREATE UNIQUE INDEX single_admin ON users(role) WHERE role = 'admin';
CREATE TABLE sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires INTEGER NOT NULL);
CREATE INDEX sessions_user ON sessions(user_id);
CREATE TABLE playlists (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), title TEXT NOT NULL, source_id TEXT, UNIQUE(user_id, source_id));
CREATE INDEX playlists_owner ON playlists(user_id);
CREATE TABLE favorites (user_id TEXT NOT NULL REFERENCES users(id), track_key TEXT NOT NULL, track TEXT NOT NULL, PRIMARY KEY(user_id, track_key));
CREATE TABLE playlist_tracks (playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE, track_key TEXT NOT NULL, track TEXT NOT NULL, PRIMARY KEY(playlist_id, track_key));