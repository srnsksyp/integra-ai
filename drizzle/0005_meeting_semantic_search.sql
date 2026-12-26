BEGIN;
CREATE TABLE meeting_search_passages (
 meeting_id text NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
 ordinal integer NOT NULL,
 excerpt text NOT NULL,
 timestamp_seconds double precision,
 source_hash text NOT NULL,
 model text NOT NULL,
 embedding double precision[] NOT NULL,
 PRIMARY KEY(meeting_id, ordinal),
 CHECK (cardinality(embedding) > 0)
);
COMMIT;
