CREATE TABLE refused_edits (
  room_id TEXT NOT NULL REFERENCES room_records(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  code TEXT NOT NULL,
  message TEXT NOT NULL,
  PRIMARY KEY(room_id, user_id, id)
);
INSERT INTO schema_migrations(version) VALUES(9);
