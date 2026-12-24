-- Packing lists and assistant memory (docs/ASSISTANT_WEB.md §5).
-- ActionAudit.waId/PendingAction.waId were renamed to actorKey in Prisma only (still @map("wa_id")), so they need no DDL here.
-- CreateEnum
CREATE TYPE "PackingTrigger" AS ENUM ('EVENT', 'WEEKDAYS');

-- CreateEnum
CREATE TYPE "PackingItemKind" AS ENUM ('BRING', 'WEAR', 'DO');

-- CreateEnum
CREATE TYPE "AssistantSource" AS ENUM ('MANUAL', 'ASSISTANT');

-- CreateEnum
CREATE TYPE "MemoryCategory" AS ENUM ('PERSON', 'PLACE', 'PANTRY', 'PREFERENCE', 'GENERAL');

-- AlterTable
ALTER TABLE "Todo" ADD COLUMN     "dueDate" TIMESTAMP(3),
ADD COLUMN     "shareGroupId" TEXT;

-- CreateTable
CREATE TABLE "packing_rules" (
    "id" SERIAL NOT NULL,
    "family_group_id" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "trigger" "PackingTrigger" NOT NULL,
    "match_keywords" TEXT[],
    "days_of_week" INTEGER[],
    "active_during_holiday" BOOLEAN NOT NULL DEFAULT false,
    "reminder_lead_minutes" INTEGER,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "source" "AssistantSource" NOT NULL DEFAULT 'MANUAL',
    "created_by_user_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "packing_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "packing_rule_items" (
    "id" SERIAL NOT NULL,
    "rule_id" INTEGER NOT NULL,
    "text" TEXT NOT NULL,
    "kind" "PackingItemKind" NOT NULL,
    "order" INTEGER NOT NULL,

    CONSTRAINT "packing_rule_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "packing_rule_members" (
    "rule_id" INTEGER NOT NULL,
    "family_member_id" INTEGER NOT NULL,

    CONSTRAINT "packing_rule_members_pkey" PRIMARY KEY ("rule_id","family_member_id")
);

-- CreateTable
CREATE TABLE "packing_extras" (
    "id" SERIAL NOT NULL,
    "family_group_id" INTEGER NOT NULL,
    "family_member_id" INTEGER NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "text" TEXT NOT NULL,
    "kind" "PackingItemKind" NOT NULL,
    "event_id" INTEGER,
    "source" "AssistantSource" NOT NULL DEFAULT 'MANUAL',
    "created_by_user_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "packing_extras_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assistant_memories" (
    "id" SERIAL NOT NULL,
    "family_group_id" INTEGER NOT NULL,
    "family_member_id" INTEGER,
    "category" "MemoryCategory" NOT NULL DEFAULT 'GENERAL',
    "text" TEXT NOT NULL,
    "source" "AssistantSource" NOT NULL DEFAULT 'MANUAL',
    "created_by_user_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "assistant_memories_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "packing_rules_family_group_id_idx" ON "packing_rules"("family_group_id");

-- CreateIndex
CREATE UNIQUE INDEX "packing_rules_family_group_id_name_key" ON "packing_rules"("family_group_id", "name");

-- CreateIndex
CREATE INDEX "packing_rule_items_rule_id_idx" ON "packing_rule_items"("rule_id");

-- CreateIndex
CREATE INDEX "packing_extras_family_group_id_date_idx" ON "packing_extras"("family_group_id", "date");

-- CreateIndex
CREATE INDEX "assistant_memories_family_group_id_idx" ON "assistant_memories"("family_group_id");

-- CreateIndex
CREATE INDEX "Todo_shareGroupId_idx" ON "Todo"("shareGroupId");

-- AddForeignKey
ALTER TABLE "packing_rules" ADD CONSTRAINT "packing_rules_family_group_id_fkey" FOREIGN KEY ("family_group_id") REFERENCES "FamilyGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "packing_rule_items" ADD CONSTRAINT "packing_rule_items_rule_id_fkey" FOREIGN KEY ("rule_id") REFERENCES "packing_rules"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "packing_rule_members" ADD CONSTRAINT "packing_rule_members_rule_id_fkey" FOREIGN KEY ("rule_id") REFERENCES "packing_rules"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "packing_rule_members" ADD CONSTRAINT "packing_rule_members_family_member_id_fkey" FOREIGN KEY ("family_member_id") REFERENCES "FamilyMember"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "packing_extras" ADD CONSTRAINT "packing_extras_family_group_id_fkey" FOREIGN KEY ("family_group_id") REFERENCES "FamilyGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "packing_extras" ADD CONSTRAINT "packing_extras_family_member_id_fkey" FOREIGN KEY ("family_member_id") REFERENCES "FamilyMember"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_memories" ADD CONSTRAINT "assistant_memories_family_group_id_fkey" FOREIGN KEY ("family_group_id") REFERENCES "FamilyGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_memories" ADD CONSTRAINT "assistant_memories_family_member_id_fkey" FOREIGN KEY ("family_member_id") REFERENCES "FamilyMember"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Data: copy the global kit_rules into family-scoped packing_rules (docs/ASSISTANT_WEB.md D9/§5.4).
-- Each kit rule becomes an EVENT rule for every existing family: its keyword is the old `match`,
-- its items become BRING items in their original order, lead_minutes -> reminder_lead_minutes,
-- and it has no members ("whoever the matched event is for"). The name is the keyword title-cased
-- ("school trip" -> "School Trip", short keywords like "pe" -> "PE"). Two kit rules that would get
-- the same name in one family keep only the first (lowest id): ON CONFLICT DO NOTHING on the
-- (family_group_id, name) unique index, and the items step below reads the same first row.
-- kit_rules itself is left in place and dropped by a follow-up migration.
WITH kit AS (
    SELECT "id",
           btrim("match") AS keyword,
           CASE WHEN length(btrim("match")) <= 2 THEN upper(btrim("match")) ELSE initcap(btrim("match")) END AS name,
           "lead_minutes"
    FROM "kit_rules"
    WHERE btrim("match") <> ''
)
INSERT INTO "packing_rules" ("family_group_id", "name", "trigger", "match_keywords", "days_of_week", "reminder_lead_minutes", "source", "updated_at")
SELECT fg."id", kit.name, 'EVENT'::"PackingTrigger", ARRAY[kit.keyword], ARRAY[]::INTEGER[], kit."lead_minutes", 'MANUAL'::"AssistantSource", CURRENT_TIMESTAMP
FROM "FamilyGroup" fg
CROSS JOIN kit
ORDER BY fg."id", kit."id"
ON CONFLICT ("family_group_id", "name") DO NOTHING;

WITH kit AS (
    SELECT "id",
           "items",
           CASE WHEN length(btrim("match")) <= 2 THEN upper(btrim("match")) ELSE initcap(btrim("match")) END AS name
    FROM "kit_rules"
    WHERE btrim("match") <> ''
),
first_kit AS (
    SELECT DISTINCT ON (name) name, "items" FROM kit ORDER BY name, "id"
)
INSERT INTO "packing_rule_items" ("rule_id", "text", "kind", "order")
SELECT pr."id", btrim(item.text), 'BRING'::"PackingItemKind", (item.ord - 1)::INTEGER
FROM "packing_rules" pr
JOIN first_kit ON first_kit.name = pr."name"
CROSS JOIN LATERAL unnest(first_kit."items") WITH ORDINALITY AS item(text, ord)
WHERE btrim(item.text) <> ''
ORDER BY pr."id", item.ord;
