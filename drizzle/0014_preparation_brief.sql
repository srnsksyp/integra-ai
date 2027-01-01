ALTER TABLE meetings
  ADD COLUMN IF NOT EXISTS preparation_brief text,
  ADD COLUMN IF NOT EXISTS preparation_context_hash text,
  ADD COLUMN IF NOT EXISTS preparation_request_id text;
