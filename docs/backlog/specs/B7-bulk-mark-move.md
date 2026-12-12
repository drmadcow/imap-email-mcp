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

### B7 review (PR #8), step 1

| Finding | Outcome |
|---|---|
| F1 bulk `mark_email` had no lost-connection path: a dropped socket threw away the UIDs already marked | Fixed: the loop checks `client.usable` before each UID and catches a throw; the UID in flight goes to `not_updated`, the rest to `not_attempted` (new field, present only when non-empty; marking again is safe). Tests: a drop on UID 5's STORE, and a drop on the second change (`-FLAGS`) of a UID |
| F2 a refused add skipped the removal for that UID | Fixed: both changes are tried; the UID is `updated` only when both were made, else `not_updated` ("the other change may have been made"). Test: `+FLAGS \Seen` refused on UID 5, its `\Flagged` is still removed |
| F3 the existence check's command length (200 ten-digit UIDs, about 2.2 KB) | Not changed: wrong as stated. RFC 3501 has no such limit; RFC 7162 §4 (updating RFC 2683) has clients keep command lines to about 8192 octets and servers accept at least 8192. One `UID SEARCH` for the whole list is the design (step 0, finding 1) and is now pinned (C4) |
| C1 `moveMany`'s loop guard was untested | Fixed: test with the connection dropped on UID 13's `\Deleted` flag (after its copy): 13 partial, 15 and 17 `not_attempted`, no `failed` |
| C2 the `&& client.usable` half of the refusal check was untested | Fixed: test with the connection dropped on UID 15's COPY: `failed[15]` is "its state is unknown", 17 `not_attempted` |
| C3 "counted as given" was untested | Fixed: 201 entries with one duplicate are refused ("got 201") |
| C4 the one existence check was untested | Fixed: the 200-entry call sends exactly one SEARCH (a SEARCH recorder beside the mutation recorder) |
| C5 `assertOneUidEach`'s optional `UID ` group was dead | Fixed: the pattern requires the UID form, with a comment saying a bare command fails |
| C6 `delete_email` with `uids` answered about `uid` | Fixed: "delete_email deletes one message at a time: give uid, not uids". Also refused when `uid` is given beside `uids`, so one deletion is never read as many (test: nothing deleted) |
| C7 `flags_added`/`flags_removed` read as applied to every UID | Fixed: the description and README say they are the changes asked for, made on the `updated` UIDs |
| C8 schema-bypassing validation cases were not marked | Fixed: a comment names them (strings, 0, over 200) |
| (reviewer's own) `move_email`'s description and README said `failed` means "nothing changed", while a UID whose connection was lost is in `failed` with "its state is unknown" | Fixed: both say `failed` carries either reason and that a state-unknown UID may have been copied or moved (check both folders before retrying it). Test on the description |

### B7 review (PR #8), step 2 (fix check 1)

| Finding | Outcome |
|---|---|
| N1 a copy whose refusal was read off a lost connection reported "…; nothing changed (its state is unknown: …)" in `failed`, both reasons at once | Fixed: once the connection is gone the reason is "The connection was lost while moving UID n to "folder"" followed by the state-unknown advice; a refusal on a live connection keeps `moveOne`'s "nothing changed" alone. Tests: the copy-drop and MOVE-drop tests assert the whole string |
| N2 the bulk mark's `catch` was reached by no test (both drop tests went through the guard) | Fixed with a test, not docs: a drop on the first of two changes (`+FLAGS` on UID 5) makes the add a refusal and the removal throw on the closed connection, inside the same UID; the result keeps `updated: [3]`, `not_updated: [5]`, `not_attempted: [7]`, and fails without the catch. So both halves of F1's row are pinned; the catch is reached by a lost connection, which is what `not_attempted`'s wording says |

#### Leftover nits (fix check 1)

- `test/server.test.js`: the MOVE-drop test's inline `dropOnMove` duplicates the `dropOn` helper (`dropOn('UID MOVE', forUid(15))`); `dropOn` doesn't check the handler exists as `refuse` does.
- `test/server.test.js`: the C1 test ("a connection lost after one UID is done…") asserts `partial_uids` without `res.partial`.
- `test/server.test.js`: the 200-entry call in the validation test is the only place pinning both the one-SEARCH count and the far end of the batch (noted, no change asked).
- PR #8's body: the test counts (18 new, 16 fail, 157 pass) and the Results bullets (mark without `not_attempted`, move's `failed` as "nothing changed") predate the review fixes.

#### Leftover nits (fix check 2)

- N3 `server.js:1664-1667` and `README.md:233`: `move_email`'s description and the README troubleshooting list don't quote the lost-connection reason "The connection was lost while moving UID … (its state is unknown: …)"; add it to the description's `failed` sentence and a troubleshooting entry.
- N4 `server.js:1998-2002`: the bulk mark's `catch` puts any throw down to a lost connection (`not_attempted`'s wording), while `moveMany` uses `err.message` on a live connection; unreachable today. One clause in the description, or a usable-aware catch with a live-connection test.
- C9 `test/server.test.js:2415`: the drop-on-the-first-change test doesn't assert which command the mock dropped.
- C10 `test/server.test.js:2369`, `:2396`: the lost-connection reason string is written out twice instead of through one helper.
