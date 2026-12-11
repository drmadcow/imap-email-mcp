# B7 — Bulk mark and move

## Goal

Inbox clean-up in one call: mark or move many emails at once. Delete stays single-message (D4).

## Parameters (`mark_email`, `move_email`)

- `uids`: an array of UIDs, as an alternative to `uid`. Exactly one of `uid`/`uids` must be given.
- Each entry is validated by `parseUid` (no ranges, no `*`), deduped; 1 to 200 entries
  (`MAX_BULK = 200`). The error for a bad entry names its position.

## Behaviour

- One existence check for the set (`searchUids` with the validated set). UIDs not in the folder are reported in
  `not_found` and skipped; if none exist, it's an error.
- The operation runs once on the found set as a UID set built only from validated integers (comma-joined).
- `move_email` without MOVE/UIDPLUS uses the copy + flag fallback for the whole set, as for one UID.
- Results: `mark_email` → `{ updated: [uids], not_found: [uids], flags_added, flags_removed }`;
  `move_email` → `{ moved: [uids], not_found: [uids], to, new_uids: { old: new } | null, source_message }`.
- The single-`uid` form returns exactly what it returns today (backward compatible).

## Tests (both layouts)

- 5 UIDs marked seen and flagged in one call; 2 of them missing → `not_found`, the rest updated.
- Move 5 → all in the target; `new_uids` map correct (gmail) or null (plain, flagged originals).
- Validation: both `uid` and `uids`; neither; 201 entries; `"1:*"` inside the array; duplicates collapse.
- A bulk call never touches a UID that wasn't listed (a neighbouring message keeps its flags/folder).

## Docs

README tools table ("one or many").

## Review
