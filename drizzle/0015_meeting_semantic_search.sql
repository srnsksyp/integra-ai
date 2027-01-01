-- Search index metadata also records successfully indexed empty meetings.
CREATE TABLE IF NOT EXISTS meeting_search_indexes (
  meeting_id text PRIMARY KEY REFERENCES meetings(id) ON DELETE CASCADE,
  source_hash text NOT NULL,
  model text NOT NULL,
  indexed_at timestamp NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS meeting_search_passages (
  meeting_id text NOT NULL REFERENCES meeting_search_indexes(meeting_id) ON DELETE CASCADE,
  ordinal integer NOT NULL,
  kind text NOT NULL,
  excerpt text NOT NULL,
  timestamp_seconds double precision,
  embedding double precision[] NOT NULL,
  PRIMARY KEY (meeting_id, ordinal),
  CONSTRAINT meeting_search_passages_kind CHECK (kind IN ('summary', 'transcript')),
  CONSTRAINT meeting_search_passages_dimension CHECK (cardinality(embedding) = 1536),
  CONSTRAINT meeting_search_passages_timestamp CHECK (
    (kind = 'summary' AND timestamp_seconds IS NULL) OR
    (kind = 'transcript' AND timestamp_seconds IS NOT NULL AND timestamp_seconds >= 0)
  )
);
