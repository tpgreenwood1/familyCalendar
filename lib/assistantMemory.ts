import type { AssistantMemory, AssistantSource, MemoryCategory } from "@prisma/client";
import type { z } from "zod";
import { prisma } from "@/lib/prisma";
import type { FamilyContext } from "@/lib/authz";
import { ApiError } from "@/lib/api-errors";
import { publishDomainEvent } from "@/lib/realtime";
import type { assistantMemoryCreateSchema, assistantMemoryUpdateSchema } from "@/lib/schemas";

/**
 * Free-text assistant memory (docs/ASSISTANT_WEB.md §5.3/§7.3): short household facts the
 * family teaches the assistant once ("Sam is in Year 3 at St Mary's"). They only ever feed the
 * prompt -- except PANTRY memories, which resolve matches deterministically (matchPantry) so
 * recipe drafts leave "we always have this" items unticked. Rows are created only by the
 * memory page or a parent-applied proposal (D7), never straight from model output.
 */

type CreateMemoryInput = z.infer<typeof assistantMemoryCreateSchema>;
type UpdateMemoryInput = z.infer<typeof assistantMemoryUpdateSchema>;

export type AssistantMemoryDTO = {
  id: number;
  familyMemberId: number | null;
  category: MemoryCategory;
  text: string;
  source: AssistantSource;
  createdAt: Date;
  updatedAt: Date;
};

function toMemoryDTO(memory: AssistantMemory): AssistantMemoryDTO {
  return {
    id: memory.id,
    familyMemberId: memory.familyMemberId,
    category: memory.category,
    text: memory.text,
    source: memory.source,
    createdAt: memory.createdAt,
    updatedAt: memory.updatedAt,
  };
}

async function assertMemberInFamily(familyGroupId: number, familyMemberId: number | null | undefined): Promise<void> {
  if (familyMemberId == null) return;
  const count = await prisma.familyMember.count({ where: { id: familyMemberId, familyGroupId } });
  if (count === 0) throw new ApiError(400, "invalid family member");
}

export async function listMemories(ctx: FamilyContext): Promise<AssistantMemoryDTO[]> {
  const memories = await prisma.assistantMemory.findMany({
    where: { familyGroupId: ctx.familyGroupId },
    orderBy: { id: "asc" },
  });
  return memories.map(toMemoryDTO);
}

export async function createMemory(
  ctx: FamilyContext,
  input: CreateMemoryInput,
  options: { source?: AssistantSource } = {}
): Promise<AssistantMemoryDTO> {
  await assertMemberInFamily(ctx.familyGroupId, input.familyMemberId);
  const memory = await prisma.assistantMemory.create({
    data: {
      familyGroupId: ctx.familyGroupId,
      familyMemberId: input.familyMemberId ?? null,
      category: input.category,
      text: input.text,
      source: options.source ?? "MANUAL",
      createdByUserId: ctx.user.id,
    },
  });
  publishDomainEvent({ type: "ASSISTANT_MEMORY_CREATED", familyGroupId: ctx.familyGroupId });
  return toMemoryDTO(memory);
}

export async function updateMemory(ctx: FamilyContext, id: number, input: UpdateMemoryInput): Promise<AssistantMemoryDTO> {
  const existing = await prisma.assistantMemory.findFirst({ where: { id, familyGroupId: ctx.familyGroupId } });
  if (!existing) throw new ApiError(404, "not found");
  await assertMemberInFamily(ctx.familyGroupId, input.familyMemberId);
  const memory = await prisma.assistantMemory.update({
    where: { id },
    data: { text: input.text, category: input.category, familyMemberId: input.familyMemberId },
  });
  publishDomainEvent({ type: "ASSISTANT_MEMORY_UPDATED", familyGroupId: ctx.familyGroupId });
  return toMemoryDTO(memory);
}

export async function deleteMemory(ctx: FamilyContext, id: number): Promise<void> {
  const existing = await prisma.assistantMemory.findFirst({ where: { id, familyGroupId: ctx.familyGroupId } });
  if (!existing) throw new ApiError(404, "not found");
  await prisma.assistantMemory.delete({ where: { id } });
  publishDomainEvent({ type: "ASSISTANT_MEMORY_DELETED", familyGroupId: ctx.familyGroupId });
}

// ---------------------------------------------------------------------------------------
// Prompt selection (§7.3)
// ---------------------------------------------------------------------------------------

/** Prompt cap: 100 entries or roughly 4k tokens (~4 characters per token). */
export const MEMORY_PROMPT_MAX_ENTRIES = 100;
export const MEMORY_PROMPT_MAX_CHARS = 16_000;
/** The memory page warns from this share of either cap. */
const NEARLY_FULL_RATIO = 0.8;

type PromptMemory = Pick<AssistantMemory, "id" | "category" | "text" | "updatedAt">;

/** Rough per-entry prompt size: the text plus the "- id 12 | about Sam | " framing. */
function promptChars(memory: Pick<AssistantMemory, "text">): number {
  return memory.text.length + 30;
}

/**
 * Pure: which memories go in the prompt. Under the cap, all of them. Past it, PERSON/PLACE
 * facts first (they drive "who is this for?" and venues), then the most recently updated of
 * the rest, until either cap is hit. Returned in id order so the prompt block is stable
 * between requests. Relevance retrieval is deferred -- at household scale this rarely bites.
 */
export function selectMemoriesForPrompt<T extends PromptMemory>(
  memories: T[]
): { memories: T[]; truncated: boolean; nearlyFull: boolean } {
  const totalChars = memories.reduce((sum, m) => sum + promptChars(m), 0);
  const nearlyFull =
    memories.length >= MEMORY_PROMPT_MAX_ENTRIES * NEARLY_FULL_RATIO ||
    totalChars >= MEMORY_PROMPT_MAX_CHARS * NEARLY_FULL_RATIO;
  if (memories.length <= MEMORY_PROMPT_MAX_ENTRIES && totalChars <= MEMORY_PROMPT_MAX_CHARS) {
    return { memories: [...memories].sort((a, b) => a.id - b.id), truncated: false, nearlyFull };
  }

  const priority = (m: T) => (m.category === "PERSON" || m.category === "PLACE" ? 0 : 1);
  const ranked = [...memories].sort(
    (a, b) => priority(a) - priority(b) || b.updatedAt.getTime() - a.updatedAt.getTime() || b.id - a.id
  );
  const kept: T[] = [];
  let chars = 0;
  for (const memory of ranked) {
    if (kept.length >= MEMORY_PROMPT_MAX_ENTRIES) break;
    if (chars + promptChars(memory) > MEMORY_PROMPT_MAX_CHARS) continue;
    kept.push(memory);
    chars += promptChars(memory);
  }
  return { memories: kept.sort((a, b) => a.id - b.id), truncated: true, nearlyFull: true };
}

/** The family's memories for the assistant prompt, capped per selectMemoriesForPrompt. */
export async function memoriesForPrompt(
  familyGroupId: number
): Promise<(AssistantMemory & { familyMember: { name: string } | null })[]> {
  const memories = await prisma.assistantMemory.findMany({
    where: { familyGroupId },
    include: { familyMember: { select: { name: true } } },
    orderBy: { id: "asc" },
  });
  return selectMemoriesForPrompt(memories).memories;
}

// ---------------------------------------------------------------------------------------
// Pantry matching (§5.3)
// ---------------------------------------------------------------------------------------

/** Lowercased, whitespace-collapsed, with a plain plural "s" dropped ("Onions" ~ "onion"). */
export function normalizeItemName(name: string): string {
  const base = name.trim().toLowerCase().replace(/\s+/g, " ");
  return base.length > 3 && base.endsWith("s") && !base.endsWith("ss") ? base.slice(0, -1) : base;
}

/**
 * Pure, deterministic: the PANTRY memory text an item name matches, case-insensitively and
 * ignoring a plain plural, or null. Used by resolve to default "we always have this"
 * ingredients to unticked in recipe drafts.
 */
export function matchPantry(itemName: string, pantry: Pick<AssistantMemory, "text">[]): string | null {
  const key = normalizeItemName(itemName);
  if (!key) return null;
  return pantry.find((memory) => normalizeItemName(memory.text) === key)?.text ?? null;
}

/** The family's PANTRY memories, for matchPantry. */
export function loadPantry(familyGroupId: number): Promise<AssistantMemory[]> {
  return prisma.assistantMemory.findMany({ where: { familyGroupId, category: "PANTRY" }, orderBy: { id: "asc" } });
}
