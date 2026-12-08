# Playbook curator

A playbook is a list of bullets. The curator model proposes operations. The SDK merges them. It does not ask the model for a replacement list.

The same functions are in the Node SDK (`src/playbook.ts`, exported from the package root) and the Python SDK (`loopiter.playbook`). They read and write the same JSON keys.

## Bullet

```json
{ "id": "b-00001", "section": "general", "text": "Paginate list calls.", "helpful": 0, "harmful": 0, "seeded": false }
```

`helpful` and `harmful` are counters. `recordBulletFeedback` / `record_bullet_feedback` adds to them by id. An unknown id is ignored and the reason is recorded. An EDIT keeps the counters and the seed flag. An ADD starts at zero and is not a seed.

Ids are `b-` plus a zero-padded integer. The playbook stores `nextId` so a removed id is not reused.

## Operations

The model returns a JSON object:

```json
{ "operations": [
  { "type": "ADD", "section": "lessons", "text": "Finish with complete_task." },
  { "type": "EDIT", "id": "b-00001", "text": "Paginate every list call.", "section": "rules" },
  { "type": "REMOVE", "id": "b-00002" }
] }
```

`applyCuratorText` / `apply_curator_text` reads that object, or a bare array of operations. A payload that is a list of strings, or an object that contains the playbook itself, is not applied. Invalid JSON is not applied. The playbook stays as it was, and the result records `malformed` or `malformed_response`.

`mergePlaybook` / `merge_playbook` applies already-parsed operations:

- Order is the operation order. Existing bullets keep their relative order. An ADD is appended.
- An unknown id on EDIT or REMOVE is ignored with reason `unknown_id`.
- A malformed operation is ignored with reason `malformed`.
- An ADD or EDIT whose text matches another remaining bullet is ignored with reason `duplicate`.
- The first operation after the first 128 is ignored with reason `too_many`. Later operations are not recorded.
- Bullet text longer than 4000 code points is ignored with reason `too_long`.

Those two limits can be set on the merge. Matching uses Unicode NFC, lowercasing, and collapsed whitespace. It is not full case folding. Both SDKs use one whitespace set, including U+0085, U+FEFF, and U+001C through U+001F. The stored text keeps that trimmed spelling.

If shortening a playbook so it fits leaves the same bullets it started with, the next id stays the one it started with. The AppWorld gate then does not propose that playbook.

## Removal limit

`maxRemovalFraction` defaults to `0.5`. If the operations remove more than that share of the incumbent bullets, the whole merge is discarded. The playbook is unchanged, `rejected` is true, and `rejectReason` is `max_removal`. Removing exactly the limit is kept. The share is the count of removed incumbent ids divided by the incumbent length. An empty playbook has share zero.

## Loading an older list

`loadPlaybook` / `load_playbook` accepts JSON no deeper than 32 levels. It accepts:

- a playbook object (`version`, `nextId`, `bullets`)
- a list of bullet objects
- a list of strings
- the change envelope `{ "bullets": "<json>" }` used by the AppWorld candidate

A string becomes a bullet with the next id, section `general` unless `section` is passed, counters at zero, and `seeded` false unless `seeded` is passed. Blank strings are skipped. Structured bullets keep their own section and seed flag.

## AppWorld

The playbook arm calls this merge after the reflector. The served prompt is the bullet text. The candidate file stores the structured bullets and the merge record, including ignored operations. A rejected merge, or a response that applies nothing, does not propose a candidate. Seeded rules stay in place unless an operation edits or removes them, and a merge past the removal limit does not.
