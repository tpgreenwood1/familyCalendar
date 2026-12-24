import type { FamilyMember } from "@prisma/client";

/** The roster fields client components need for member chips and names -- a plain,
 * serializable subset of FamilyMember (no Date fields) to pass from Server Components. */
export type RosterMember = Pick<FamilyMember, "id" | "name" | "color" | "avatar" | "role">;

export const rosterMemberSelect = { id: true, name: true, color: true, avatar: true, role: true } as const;
