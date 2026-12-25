# Gift lists

Christmas and birthday ideas for the family and anyone else, on `/gifts`, `/assistant` and
Telegram/WhatsApp. Code: `lib/giftRules.ts` (pure rules), `lib/gifts.ts` (service),
`components/GiftLists.tsx`, `app/api/gifts/`.

## Model

- `GiftPerson`: one list. Either a roster member (`familyMemberId`, created on first read) or
  anyone else by `name`.
- `GiftIdea`: text, optional notes/link/price, an occasion (`ANY` default, `CHRISTMAS`,
  `BIRTHDAY`), a status (`IDEA`, `BOUGHT`, `GIVEN` with `givenOn`) and the login that added it.
  Unused ideas simply stay on the list; given ones are the history ("Christmas 2026").

## Dates

- Christmas is always 25 December (`nextChristmas`); nothing is stored.
- Birthdays come from Special Occasions, never a second copy: the occasion linked in
  `birthdayOccasionId`, else a birthday titled exactly "<name>'s Birthday" (`findBirthday`).
- "Coming up" shows birthdays within 60 days and Christmas within 90. Any-time ideas count
  towards both, and a present already given for that occasion counts as bought. The viewer's own list is left out.

## Who sees what

`canSeeIdea` is the only visibility rule:

| Idea | Author | Person it's for | Other parent |
|---|---|---|---|
| Normal | yes | **no** | yes |
| Private (`isPrivate`) | yes | no | **no** |
| Added to your own list (a wish) | yes | (same person) | yes, unless private |

Nobody is told that something is hidden: an idea you can't see is a 404, never a 403 or a count.
Related cases:

- A wish someone else marks bought still shows as an idea to the person who wished for it.
  Others can't reword or remove it.
- A person known only from private ideas (`listed = false`) appears only to that author. If the
  other parent removes a person, private ideas for them survive.
- Assistant history shows gift changes only to whoever made them (`GIFT_OPS`).
- The prompt, duplicate check and resolver all use `listGifts` for the person asking.
- The page's query key includes the login, because the cache outlives a sign-out.
- Nothing appears on the dashboard or wall display. Birthdays do, as ordinary occasions.

This relies on each parent using their own login. It isn't encryption: someone with access to the
database, or to the author's Telegram chat, can read everything.

## Assistant

Tools: `add_gift_ideas`, `update_gift_idea`, `remove_gift_idea`, `save_birthday`; all are
confirmed and can be undone like any other change. New names say "(new person)" in the
confirmation. A shared first name is a question, not a guess. A pasted document alone can add
ideas but can't change or remove any.

**A chat sender must be linked to their login** (`allowed_senders.user_id`). Without it the
assistant acts as a stand-in adult (`identityUnknown`), so gift tools refuse. To check and fix:

```sql
SELECT s.wa_id, s.name, s.user_id FROM allowed_senders s;
UPDATE allowed_senders SET user_id = (SELECT id FROM "user" WHERE email = '<their login email>')
WHERE wa_id = 'tg:<their id>';
```

## Tests

`lib/giftRules.test.ts` runs in `npm test`. `lib/gifts.integration.test.ts` covers visibility,
undo and history against a throwaway migrated Postgres:

```bash
TEST_DATABASE_URL=postgresql://... npx vitest run -c vitest.integration.config.ts lib/gifts
```

## Deploying

Apply migration `20261226120000_add_gift_lists` (`npx prisma migrate deploy`) before deploying.

## Not built

Reminders before birthdays and Christmas. `lib/reminders.ts#deliver` announces on the wall tablet
and messages every parent, so gift reminders need their own route that skips the tablet and the
person the gift is for.
