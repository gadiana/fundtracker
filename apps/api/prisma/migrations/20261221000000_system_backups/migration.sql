-- Backups of the whole system: each one is a file in storage, listed here.

-- CreateEnum
CREATE TYPE "backup_kind" AS ENUM ('automatic', 'manual', 'before_restore');

-- CreateTable
CREATE TABLE "system_backups" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "kind" "backup_kind" NOT NULL,
    "storage_driver" VARCHAR(20) NOT NULL,
    "storage_key" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "table_count" INTEGER NOT NULL,
    "row_count" INTEGER NOT NULL,
    "migration" VARCHAR(255) NOT NULL,
    "note" VARCHAR(200),
    "created_by" UUID,
    "created_by_name" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "system_backups_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "system_backups_storage_key_key" ON "system_backups"("storage_key");

-- CreateIndex
CREATE INDEX "system_backups_created_at_idx" ON "system_backups"("created_at");

-- A restore puts back payments exactly as they were recorded, also those of students who have
-- since left or been moved. The "active student" rule applies when a payment is taken, so it is
-- skipped while a restore runs (the restore sets app.restoring for its own transaction only).
CREATE OR REPLACE FUNCTION payments_require_ready_student() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('app.restoring', true) = 'on' THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM students
             WHERE id = NEW.student_id AND (status <> 'active' OR needs_profile_confirmation)) THEN
    RAISE EXCEPTION 'Student must be active with a confirmed course/year/section before payment';
  END IF;
  RETURN NEW;
END $$;
