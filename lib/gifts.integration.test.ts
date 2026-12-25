/**
 * Gift lists against a real Postgres: visibility across the page API's service layer, the
 * assistant's resolver, undo and history. Excluded from `npm test`. Needs a throwaway,
 * already-migrated database (it creates and deletes its own families):
 *   TEST_DATABASE_URL=postgresql://... npx vitest run -c vitest.integration.config.ts lib/gifts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { FamilyContext } from "@/lib/authz";
import type { AssistantActor } from "@/lib/assistant/actor";

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url; // never the app's own database
vi.mock("@/lib/auth", () => ({ auth: {} }));

describe.skipIf(!url)("gift lists", () => {
  let prisma: PrismaClient;
  let gifts: typeof import("@/lib/gifts");
  let web: typeof import("@/lib/assistant/web");
  let resolver: typeof import("@/lib/assistant/resolve");
  let confirm: typeof import("@/lib/assistant/confirm");
  let tools: typeof import("@/lib/assistant/tools");
  let interpret: typeof import("@/lib/assistant/interpret");
  let alex: FamilyContext;
  let jo: FamilyContext;
  let stranger: FamilyContext;
  const tag = `gift-test-${Date.now()}`;

  const actor = (ctx: FamilyContext, key = `web:${ctx.user.id}`): AssistantActor => ({
    key,
    channel: key.startsWith("tg:") ? "telegram" : "web",
    name: ctx.user.name,
    familyGroupId: ctx.familyGroupId,
    userId: ctx.user.id,
  });
  const list = async (ctx: FamilyContext, name: string) =>
    (await gifts.listGifts(ctx)).people.find((p) => p.name === name);
  const texts = async (ctx: FamilyContext, name: string) => (await list(ctx, name))?.ideas.map((i) => i.text);
  async function resolve(ctx: FamilyContext, name: string, input: unknown) {
    const call = tools.parseToolCall(name, input);
    expect(call).not.toBeNull();
    return resolver.resolveToolCall({ ctx, timezone: "Europe/London", now: new Date(), senderName: ctx.user.name }, call!);
  }
  async function run(ctx: FamilyContext, name: string, input: unknown, by = actor(ctx)) {
    const { proposals } = await resolve(ctx, name, input);
    const batchId = await confirm.executeBatch(by, ctx, proposals.map((p) => p.op), proposals.map((p) => p.summary));
    return { batchId, summary: proposals.map((p) => p.summary).join() };
  }

  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
    gifts = await import("@/lib/gifts");
    web = await import("@/lib/assistant/web");
    resolver = await import("@/lib/assistant/resolve");
    confirm = await import("@/lib/assistant/confirm");
    tools = await import("@/lib/assistant/tools");
    interpret = await import("@/lib/assistant/interpret");
    const family = async (names: string[], children: string[]) => {
      const group = await prisma.familyGroup.create({ data: { name: tag } });
      const out: FamilyContext[] = [];
      for (const name of names) {
        const user = await prisma.user.create({ data: { id: `${tag}-${name}`, name, email: `${tag}-${name}@example.com` } });
        await prisma.familyMembership.create({ data: { userId: user.id, familyGroupId: group.id } });
        await prisma.familyMember.create({ data: { name, color: "blue", role: "ADULT", linkedUserId: user.id, familyGroupId: group.id } });
        out.push({ user: { id: user.id, name, email: user.email }, familyGroupId: group.id });
      }
      for (const name of children) await prisma.familyMember.create({ data: { name, color: "red", familyGroupId: group.id } });
      return out;
    };
    [alex, jo] = await family(["Alex", "Jo"], ["Sam"]);
    [stranger] = await family(["Zed"], []);
  });

  afterAll(async () => {
    await prisma.actionAudit.deleteMany({ where: { familyGroupId: { in: [alex.familyGroupId, stranger.familyGroupId] } } });
    await prisma.familyGroup.deleteMany({ where: { name: tag } });
    await prisma.user.deleteMany({ where: { id: { startsWith: tag } } });
    await prisma.$disconnect();
  });

  it("gives every family member a list, and adds a new person from the assistant", async () => {
    expect((await gifts.listGifts(alex)).people.map((p) => p.name)).toEqual(["Alex", "Jo", "Sam"]);
    const { summary } = await run(alex, "add_gift_ideas", { person_name: "grandad", ideas: [{ text: "bike gloves" }] });
    expect(summary).toBe("Gift idea for Grandad (new person): Bike gloves");
    expect(await texts(jo, "Grandad")).toEqual(["Bike gloves"]);
    expect(await texts(stranger, "Grandad")).toBeUndefined();
    // Same person next time, and no duplicate.
    const again = await resolve(jo, "add_gift_ideas", { person_name: "my grandad", ideas: [{ text: "Bike glove" }] });
    expect(again).toEqual({ proposals: [], notes: ["Bike glove is already on the list for Grandad."] });
  });

  it("hides ideas for Jo from Jo everywhere", async () => {
    const { summary } = await run(alex, "add_gift_ideas", { person_name: "Jo", ideas: [{ text: "Necklace" }], occasion: "birthday" }, actor(alex, "tg:1"));
    expect(summary).toBe("Gift idea for Jo: Necklace, for Birthday, hidden from Jo");
    expect(await texts(alex, "Jo")).toEqual(["Necklace"]);
    expect(await texts(jo, "Jo")).toEqual([]);
    const id = (await list(alex, "Jo"))!.ideas[0].id;
    await expect(gifts.updateGiftIdea(jo, id, { text: "x" })).rejects.toMatchObject({ status: 404 });
    await expect(gifts.deleteGiftIdea(jo, id)).rejects.toMatchObject({ status: 404 });
    await expect(resolve(jo, "update_gift_idea", { idea_id: id, status: "bought" })).rejects.toThrow("couldn't find");
    // Adding the same thing herself gives nothing away.
    const same = await resolve(jo, "add_gift_ideas", { person_name: "me", ideas: [{ text: "Necklace" }] });
    expect(same.notes).toEqual([]);
    expect(same.proposals[0].summary).toBe("Gift idea for Jo (your own list): Necklace");
    // The prompt and history.
    expect(interpret.describeContext(await interpret.loadAssistantContext(actor(alex)))).toContain("Necklace");
    expect(interpret.describeContext(await interpret.loadAssistantContext(actor(jo)))).not.toContain("Necklace");
    expect(JSON.stringify(await web.listRecentBatches(actor(jo)))).not.toMatch(/necklace|gloves/i);
  });

  it("shows gift history to its author across their linked chats", async () => {
    await prisma.allowedSender.create({ data: { waId: `tg:${tag}`, name: "Alex", familyGroupId: alex.familyGroupId, userId: alex.user.id } });
    await run(alex, "add_gift_ideas", { person_name: "Jo", ideas: [{ text: "Scarf" }] }, actor(alex, `tg:${tag}`));
    expect(JSON.stringify(await web.listRecentBatches(actor(alex)))).toContain("Scarf");
    expect(JSON.stringify(await web.listRecentBatches(actor(jo)))).not.toContain("Scarf");
  });

  it("keeps a private idea, and a person known only from one, to its author", async () => {
    const { summary } = await run(alex, "add_gift_ideas", { person_name: "Dave", ideas: [{ text: "Mug" }], private: true });
    expect(summary).toBe("Gift idea for Dave (new person): Mug, private to you");
    expect(await texts(alex, "Dave")).toEqual(["Mug"]);
    expect(await list(jo, "Dave")).toBeUndefined();
    const dave = (await list(alex, "Dave"))!;
    await expect(gifts.addGiftIdeas(jo, { personId: dave.id }, [{ text: "x" }])).rejects.toMatchObject({ status: 404 });
    // To Jo, Dave is a new person; adding him shares the name but not the mug.
    const mine = await run(jo, "add_gift_ideas", { person_name: "Dave", ideas: [{ text: "Socks" }] });
    expect(mine.summary).toContain("Dave (new person)");
    expect(await texts(jo, "Dave")).toEqual(["Socks"]);
    // Jo removing Dave doesn't lose or reveal Alex's private idea.
    await gifts.deleteGiftPerson(jo, dave.id);
    expect(await list(jo, "Dave")).toBeUndefined();
    expect(await texts(alex, "Dave")).toEqual(["Mug"]);
    // Sharing it shows both.
    await gifts.updateGiftIdea(alex, (await list(alex, "Dave"))!.ideas[0].id, { isPrivate: false });
    expect(await texts(jo, "Dave")).toEqual(["Mug"]);
    // Only the author can make it private again.
    await expect(gifts.updateGiftIdea(jo, (await list(jo, "Dave"))!.ideas[0].id, { isPrivate: true })).rejects.toMatchObject({ status: 403 });
  });

  it("lets others buy from your wish list without you seeing", async () => {
    await run(jo, "add_gift_ideas", { person_name: "me", ideas: [{ text: "Teapot" }] });
    const wish = (await list(alex, "Jo"))!.ideas.find((i) => i.text === "Teapot")!;
    await run(alex, "update_gift_idea", { idea_id: wish.id, status: "bought" });
    expect((await list(alex, "Jo"))!.ideas.find((i) => i.id === wish.id)!.status).toBe("BOUGHT");
    expect((await list(jo, "Jo"))!.ideas.find((i) => i.id === wish.id)!.status).toBe("IDEA");
    await expect(gifts.updateGiftIdea(alex, wish.id, { text: "Kettle" })).rejects.toMatchObject({ status: 403 });
    await expect(gifts.updateGiftIdea(jo, wish.id, { status: "GIVEN" })).rejects.toMatchObject({ status: 403 });
  });

  it("undoes adds, updates and removals", async () => {
    const added = await run(alex, "add_gift_ideas", { person_name: "Mrs Patel", ideas: [{ text: "Candle", price: "£10" }] });
    const id = (await list(alex, "Mrs Patel"))!.ideas[0].id;
    const given = await run(alex, "update_gift_idea", { idea_id: id, status: "given", price: "£12" });
    expect((await list(alex, "Mrs Patel"))!.ideas[0]).toMatchObject({ status: "GIVEN", price: "£12" });
    await web.undoForWeb(actor(alex), alex, given.batchId);
    expect((await list(alex, "Mrs Patel"))!.ideas[0]).toMatchObject({ status: "IDEA", price: "£10", givenOn: null });
    const removed = await run(jo, "remove_gift_idea", { idea_id: id });
    expect(await texts(alex, "Mrs Patel")).toEqual([]);
    await web.undoForWeb(actor(jo), jo, removed.batchId);
    expect((await list(alex, "Mrs Patel"))!.ideas[0]).toMatchObject({ text: "Candle", isMine: true });
    await gifts.deleteGiftIdea(alex, (await list(alex, "Mrs Patel"))!.ideas[0].id);
    await web.undoForWeb(actor(alex), alex, added.batchId);
    expect(await list(alex, "Mrs Patel")).toBeUndefined();
  });

  it("saves, corrects and undoes a birthday, linked by name", async () => {
    const add = await run(alex, "save_birthday", { person_name: "grandad", birth_date: "1950-03-14" });
    expect(add.summary).toBe("Add Grandad's Birthday (born 14 March 1950) to special occasions");
    expect((await list(jo, "Grandad"))!.birthday).toMatchObject({ title: "Grandad's Birthday" });
    const change = await run(alex, "save_birthday", { person_name: "Grandad", birth_date: "1951-03-14" });
    expect(change.summary).toBe("Change Grandad's Birthday to 14 March 1951");
    await web.undoForWeb(actor(alex), alex, change.batchId);
    await web.undoForWeb(actor(alex), alex, add.batchId);
    expect((await list(jo, "Grandad"))!.birthday).toBeNull();
    await expect(resolve(alex, "save_birthday", { person_name: "Grandad", birth_date: "2999-01-01" })).rejects.toThrow("What year");
  });

  it("asks rather than guesses between people, and about 'my <own card>'", async () => {
    await gifts.createGiftPerson(alex, "Uncle Pete");
    await gifts.createGiftPerson(alex, "Uncle Bob");
    await expect(resolve(alex, "add_gift_ideas", { person_name: "uncle", ideas: [{ text: "Book" }] })).rejects.toThrow("Which Uncle");
    await expect(resolve(alex, "add_gift_ideas", { person_name: "my Alex", ideas: [{ text: "Book" }] })).rejects.toThrow("your own card");
    await expect(gifts.createGiftPerson(alex, "sam")).rejects.toMatchObject({ status: 409 });
  });

  it("refuses senders with no linked login, who would otherwise act as another adult", async () => {
    const { contextForSender } = await import("@/lib/assistant/senders");
    const unlinked = await contextForSender({ familyGroupId: alex.familyGroupId, userId: null });
    await expect(gifts.listGifts(unlinked)).rejects.toMatchObject({ status: 403 });
    await expect(resolve(unlinked, "add_gift_ideas", { person_name: "Sam", ideas: [{ text: "Book" }] })).rejects.toThrow("isn't linked");
    const context = await interpret.loadAssistantContext({ ...actor(alex, "tg:9"), userId: null });
    expect(context.gifts).toBeNull();
    expect((await contextForSender({ familyGroupId: alex.familyGroupId, userId: alex.user.id })).identityUnknown).toBeUndefined();
  });

  it("rejects unsafe links", async () => {
    await expect(resolve(alex, "add_gift_ideas", { person_name: "Sam", ideas: [{ text: "x", link: "javascript:alert(1)" }] })).rejects.toThrow("link");
  });
});
