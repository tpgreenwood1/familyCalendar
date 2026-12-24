/**
 * Adds (or updates) a parent on the WhatsApp allowlist (docs/ASSISTANT.md).
 *
 *   npx ts-node scripts/add-allowed-sender.ts <wa_id> <name> <login email>
 *   e.g. npx ts-node scripts/add-allowed-sender.ts 447700900123 Tom tom@example.com
 *        npx ts-node scripts/add-allowed-sender.ts tg:123456789 Tom tom@example.com
 *
 * <wa_id> is a WhatsApp international number, digits only (no +, spaces or leading 0), or a
 * Telegram id as "tg:<user id>" (the bot tells you yours when you press Start). The login
 * email ties the number to that parent's account and family. Runs outside Next.js, so it
 * uses its own PrismaClient and relative imports (see CLAUDE.md).
 */
import { PrismaClient } from "@prisma/client";

async function main() {
  const [waIdArg, name, email] = process.argv.slice(2);
  if (!waIdArg || !name || !email) {
    console.error("Usage: npx ts-node scripts/add-allowed-sender.ts <wa_id> <name> <login email>");
    process.exit(1);
  }
  const telegram = /^tg:/i.test(waIdArg.trim());
  const waId = telegram ? `tg:${waIdArg.replace(/\D/g, "")}` : waIdArg.replace(/\D/g, "");
  if (waId.replace(/\D/g, "").length < 5) throw new Error(`That doesn't look like a valid id: ${waIdArg}`);

  const prisma = new PrismaClient();
  try {
    const user = await prisma.user.findUnique({
      where: { email: email.toLowerCase() },
      include: { familyMembership: true },
    });
    if (!user?.familyMembership) {
      throw new Error(`No user with a family found for ${email}`);
    }
    const sender = await prisma.allowedSender.upsert({
      where: { waId },
      create: { waId, name, familyGroupId: user.familyMembership.familyGroupId, userId: user.id },
      update: { name, familyGroupId: user.familyMembership.familyGroupId, userId: user.id },
    });
    console.log(`Allowed ${sender.name} (${sender.waId}) for family ${sender.familyGroupId}`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
