"use client";

import type { RosterMember } from "@/lib/rosterMember";
import { getFamilyMemberColor } from "@/lib/familyMemberColors";
import { getFamilyMemberAvatar } from "@/lib/familyMemberAvatars";

/** Multi-select roster chips (same look as RoutineModal's single-select "For" chips). */
export default function MemberChips({
  members,
  selected,
  onChange,
}: {
  members: RosterMember[];
  selected: number[];
  onChange: (ids: number[]) => void;
}) {
  function toggle(id: number) {
    onChange(selected.includes(id) ? selected.filter((s) => s !== id) : [...selected, id]);
  }

  return (
    <div className="flex flex-wrap gap-2">
      {members.map((member) => {
        const color = getFamilyMemberColor(member.color);
        const avatar = getFamilyMemberAvatar(member.avatar);
        const isSelected = selected.includes(member.id);
        return (
          <button
            key={member.id}
            type="button"
            aria-pressed={isSelected}
            onClick={() => toggle(member.id)}
            className={`flex items-center gap-2 rounded-full border-2 bg-gray-800 px-3 py-2 text-sm text-white ${
              color.accent
            } ${isSelected ? "ring-2 ring-white" : "opacity-50"}`}
          >
            <span aria-hidden="true">{avatar.emoji}</span>
            {member.name}
          </button>
        );
      })}
    </div>
  );
}
