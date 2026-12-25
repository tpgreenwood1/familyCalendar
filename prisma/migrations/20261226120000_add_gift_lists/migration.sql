-- CreateEnum
CREATE TYPE "GiftOccasion" AS ENUM ('ANY', 'CHRISTMAS', 'BIRTHDAY');

-- CreateEnum
CREATE TYPE "GiftStatus" AS ENUM ('IDEA', 'BOUGHT', 'GIVEN');

-- CreateTable
CREATE TABLE "gift_people" (
    "id" SERIAL NOT NULL,
    "family_group_id" INTEGER NOT NULL,
    "family_member_id" INTEGER,
    "name" TEXT,
    "listed" BOOLEAN NOT NULL DEFAULT true,
    "birthday_occasion_id" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "gift_people_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gift_ideas" (
    "id" SERIAL NOT NULL,
    "person_id" INTEGER NOT NULL,
    "text" TEXT NOT NULL,
    "notes" TEXT,
    "link" TEXT,
    "price" TEXT,
    "occasion" "GiftOccasion" NOT NULL DEFAULT 'ANY',
    "status" "GiftStatus" NOT NULL DEFAULT 'IDEA',
    "given_on" TIMESTAMP(3),
    "is_private" BOOLEAN NOT NULL DEFAULT false,
    "added_by_user_id" TEXT NOT NULL,
    "source" "AssistantSource" NOT NULL DEFAULT 'MANUAL',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "gift_ideas_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "gift_people_family_member_id_key" ON "gift_people"("family_member_id");

-- CreateIndex
CREATE UNIQUE INDEX "gift_people_family_group_id_name_key" ON "gift_people"("family_group_id", "name");

-- CreateIndex
CREATE INDEX "gift_ideas_person_id_idx" ON "gift_ideas"("person_id");

-- AddForeignKey
ALTER TABLE "gift_people" ADD CONSTRAINT "gift_people_family_group_id_fkey" FOREIGN KEY ("family_group_id") REFERENCES "FamilyGroup"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gift_people" ADD CONSTRAINT "gift_people_family_member_id_fkey" FOREIGN KEY ("family_member_id") REFERENCES "FamilyMember"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gift_people" ADD CONSTRAINT "gift_people_birthday_occasion_id_fkey" FOREIGN KEY ("birthday_occasion_id") REFERENCES "SpecialOccasion"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gift_ideas" ADD CONSTRAINT "gift_ideas_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "gift_people"("id") ON DELETE CASCADE ON UPDATE CASCADE;

