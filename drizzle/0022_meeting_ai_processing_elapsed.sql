ALTER TABLE "meetings"
  ADD COLUMN "ai_processing_elapsed_ms" bigint
    CHECK ("ai_processing_elapsed_ms" >= 0);
