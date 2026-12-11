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

## Step 0 (the spec against the code, 2026-12-11)

Findings that change the design within the goal (recorded here; the build follows them):

1. **One message at a time, not one command on the set.** The spec ran the operation once on a comma-joined set.
   The build runs `moveOne` (and one `UID STORE` per flag change for `mark_email`) for each UID found. Why: a NO on a
   set MOVE/COPY/STORE leaves an unknown subset done, while each UID's outcome must be reported (moved,
   flagged-not-removed, partial, failed, not_found) and a partial UID must carry "do not retry"; `moveOne`,
   `removeOne` and `originalState` are per message already, so their refusal handling is reused as is; and the
   invariant stays literal: no set or range ever reaches STORE/MOVE/COPY/EXPUNGE. The only set is the one existence
   check (a read: `UID SEARCH UID a,b,c` of validated integers), and only listed UIDs are taken from its answer. Cost:
   up to 200 round trips on one connection, acceptable for a clean-up call.
2. **Results gain what per-message outcomes need.** `move_email`: `source_message` and `new_uids` are keyed by UID;
   `partial: true` with `partial_uids` (copied, original still in the source: do not retry those); `failed` (UID →
   the server's refusal, "nothing changed"); `not_attempted` (the connection was lost; the UID in flight is failed with
   "its state is unknown: check both folders before retrying"). A refusal is only taken as "nothing changed" while the
   connection is still usable. `mark_email`: `not_updated` (a refused STORE; marking again is safe), `folder`. Each
   extra field is present only when non-empty; `from`/`to` as in the single form.
3. **The 200 limit counts the list as given**, before duplicates are dropped (bounded work before validation); the
   empty list is refused. Duplicates collapse to the first appearance (`"9"` and `9` are the same UID).
4. **The single-`uid` form is unchanged** (same result keys); `uid` is no longer `required` in the schema, since
   `uids` is the alternative. `delete_email` keeps `uid` only (D4).

## Docs

README tools table ("one or many").

## Review
