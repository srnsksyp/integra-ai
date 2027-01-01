# Meeting semantic search

Apply `drizzle/0015_meeting_semantic_search.sql` before deploying the search API and Inngest functions (both tables are also defined in the Drizzle schema for fresh databases). A database that has already installed the unmerged prototype migration must remove its prototype passage table before applying 0015; its old format contains no usable index metadata.

Completed meetings enqueue `meetings/search.index` after summary persistence. The separate worker retries three times, serializes by meeting ID, and writes only after all embedding batches succeed. It reads the current source rather than accepting transcript/summary text from events. A 30-minute sweep removes stale/ineligible indexes and queues up to 20 missing indexes, including existing completed meetings. Invalid or expired transcripts can delay indexing; retry jobs require a reachable source and valid OpenAI credentials. Successful empty sources are recorded in metadata.

Search is authenticated and scoped to the meeting owner (the current personal-tenant model; no workspace membership schema exists yet). It excludes incomplete, redacted, transcript-purged, revoked, transcript-disabled and deletion-pending sources. Access and source hash are rechecked when reading search results, including after the query embedding request. The conservative policy excludes both summary and transcript in those cases. Policy updates and transcript redaction clear derived passages; deleting a meeting cascades to both tables. The periodic sweep also cleans stale records after source/model changes.

OpenAI text-embedding-3-small uses normalized 1536-dimensional vectors. Common PII patterns are redacted from queries and passages before embedding. This is pattern-based, not a guarantee of anonymization. The provider is server-side and failures produce a retryable message, never raw provider errors. Each source is bounded to 64 passages, each passage to roughly 220 words / 4,000 characters; long meetings may be partially indexed. Search scores up to the latest 512 eligible passages in PostgreSQL and returns at most 30 matches without transferring vectors. The displayed cosine similarity is not a calibrated probability. Larger deployments should consider a vector index and a wider retrieval strategy.

Use the meeting library's Search meeting content form. Summary hits link to the summary tab; timestamped transcript hits link to the transcript tab and select/scroll to the source segment. Normal meeting authorization remains in effect.

Run the focused tests:
```sh
node --import tsx --test src/modules/meetings/server/__tests__/semantic-*.test.ts
```
The SQL integration test uses in-memory PostgreSQL (PGlite), real migration and ranking queries, without external credentials. Index service tests use deterministic embeddings and simulated failures. A deployed Inngest workflow, real provider calls, real database migration, and authenticated browser validation require configured services; local tests do not establish those results.
