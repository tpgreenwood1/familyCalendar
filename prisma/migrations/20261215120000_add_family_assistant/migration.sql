-- Family assistant: reminders + WhatsApp inbox (docs/ASSISTANT.md).
-- AlterTable
ALTER TABLE "CalendarEvent" ADD COLUMN     "cancelledAt" TIMESTAMP(3),
ADD COLUMN     "excludedStarts" TIMESTAMP(3)[] DEFAULT ARRAY[]::TIMESTAMP(3)[],
ADD COLUMN     "kitSuggestion" TEXT;

-- CreateTable
CREATE TABLE "allowed_senders" (
    "wa_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'parent',
    "family_group_id" INTEGER NOT NULL,
    "user_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "allowed_senders_pkey" PRIMARY KEY ("wa_id")
);

-- CreateTable
CREATE TABLE "wa_messages" (
    "id" TEXT NOT NULL,
    "wa_id" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "body" TEXT,
    "raw" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wa_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pending_actions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "wa_id" TEXT NOT NULL,
    "family_group_id" INTEGER NOT NULL,
    "summary" TEXT NOT NULL,
    "action" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pending_actions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kit_rules" (
    "id" SERIAL NOT NULL,
    "match" TEXT NOT NULL,
    "items" TEXT[],
    "lead_minutes" INTEGER,

    CONSTRAINT "kit_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "reminder_log" (
    "event_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "sent_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "reminder_log_pkey" PRIMARY KEY ("event_id","kind","channel")
);

-- CreateTable
CREATE TABLE "announcements" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "family_group_id" INTEGER NOT NULL,
    "text" TEXT NOT NULL,
    "speak_at" TIMESTAMP(3) NOT NULL,
    "acked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "announcements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "action_audit" (
    "id" SERIAL NOT NULL,
    "wa_id" TEXT,
    "family_group_id" INTEGER,
    "batch_id" TEXT,
    "tool" TEXT NOT NULL,
    "args" JSONB,
    "result" JSONB,
    "inverse" JSONB,
    "undone_at" TIMESTAMP(3),
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "action_audit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "allowed_senders_family_group_id_idx" ON "allowed_senders"("family_group_id");

-- CreateIndex
CREATE INDEX "wa_messages_wa_id_direction_created_at_idx" ON "wa_messages"("wa_id", "direction", "created_at");

-- CreateIndex
CREATE INDEX "pending_actions_wa_id_status_created_at_idx" ON "pending_actions"("wa_id", "status", "created_at");

-- CreateIndex
CREATE INDEX "announcements_family_group_id_acked_at_speak_at_idx" ON "announcements"("family_group_id", "acked_at", "speak_at");

-- CreateIndex
CREATE INDEX "action_audit_wa_id_at_idx" ON "action_audit"("wa_id", "at");

-- AddForeignKey
ALTER TABLE "allowed_senders" ADD CONSTRAINT "allowed_senders_family_group_id_fkey" FOREIGN KEY ("family_group_id") REFERENCES "FamilyGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "announcements" ADD CONSTRAINT "announcements_family_group_id_fkey" FOREIGN KEY ("family_group_id") REFERENCES "FamilyGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Seed "what to bring" rules (edit freely: Prisma Studio, or SQL).
INSERT INTO "kit_rules" ("match", "items") VALUES
  ('swimming', ARRAY['swimming kit', 'towel', 'goggles']),
  ('football', ARRAY['boots', 'shin pads', 'water bottle']),
  ('pe', ARRAY['PE kit', 'trainers']),
  ('ballet', ARRAY['ballet shoes', 'leotard', 'hair ties']),
  ('school trip', ARRAY['packed lunch', 'coat', 'water bottle']);
