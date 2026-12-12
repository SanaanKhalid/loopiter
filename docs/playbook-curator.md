# Playbook curator

A playbook is a list of bullets. The curator model proposes operations. The SDK merges them. It does not ask the model for a replacement list.

The same functions are in the Node SDK (`src/playbook.ts`, exported from the package root) and the Python SDK (`loopiter.playbook`). They read and write the same JSON keys.

## Bullet

```json
{ "id": "b-00001", "section": "general", "text": "Paginate list calls.", "helpful": 0, "harmful": 0, "seeded": false }
```

`helpful` and `harmful` are counters. `recordBulletFeedback` / `record_bullet_feedback` adds to them by id. An unknown id is ignored and the reason is recorded. An EDIT keeps the counters and the seed flag. An ADD starts at zero and is not a seed.

Ids are `b-` plus a zero-padded integer. The playbook stores `nextId` so a removed id is not reused.

## Scoped notes

A bullet can carry a case-sensitive `scope` such as `["music.album", "library.*", "tool:x"]`. Saved scopes must be arrays of nonblank strings. ADD and EDIT trim keys, discard blanks and keep the first occurrence of each key. An EDIT can set the scope without resending the text. Omitting `scope` preserves the current keys and `[]` clears it. Empty scopes are omitted from JSON, so unscoped playbooks keep their original bytes.

| Node | Python | Result |
| --- | --- | --- |
| `bulletsFor(playbook, key)` | `bullets_for(playbook, key)` | Accepts a playbook or bullet list. Returns each match once, exact keys first, then dotted wildcards, then `*`. Ties keep input order. Unscoped bullets never match. |
| `formatScopedNotes(bullets, { maxCount: 3 })` | `format_scoped_notes(bullets, max_count=3)` | Returns `Notes for this API:` followed by one `- [id] text` line per bullet, or an empty string for zero notes. Omit the limit to show all. |
| `scopeFromCitations(text, { apiNames })` | `scope_from_citations(text, {"apiNames": names})` | Uses the anchored lint parser. Returns known lowercase `app.api` names in first-mention order, stripping `apis.`. Pass the result as `scope` explicitly. |

`library.*` matches `library.search` and `library.books.list`. It skips `library` and `library2.search`. The bare `*` matches every key.

## Candidate admission

Use `await admitCandidates({ candidates, cases, replay, policy })` or `await admit_candidates(candidates, cases, replay, policy)` to screen individual notes before merging. Both SDKs export the helper at the package root. It performs no I/O of its own and leaves the playbook and the existing acceptance gate unchanged.

- Give each candidate a unique string `id` and each case a unique string `id` across `cases.targets` and `cases.controls`. Use `appliesTo(candidate, item)` / `applies_to` to filter cases. The default includes all cases.
- Supply a sync or async `replay(candidate, item, index)` returning a boolean or an object with a boolean `passed`. Calls run sequentially in candidate order, targets before controls, in case order, with indexes starting at zero. On first use of a case, all reference repeats run with `null` / `None` before the candidate. Later candidates reuse those results.
- Optionally pass `baselineOutcomes` / `baseline_outcomes` as a map from case id to exactly `repeats` booleans. Each entry replaces that case's reference calls. Pass this map and the predicate alongside `policy` as top-level options or Python keyword arguments.

The optional policy defaults to `repeats=2` (minimum 2), `minFixes=1`, `maxBreaks=0` and `minControls=1`. Python uses `min_fixes`, `max_breaks` and `min_controls`.

Each result reports `candidateId`, `admitted`, `reason` and the counts and rates below, in candidate order. Python uses snake_case. Each matched repeat counts as one attempt. Compare the candidate and reference at the same index. A failed target turned into a pass counts toward `targetFixes`. A lost reference pass counts toward `targetLosses` or `controlBreaks`. Subtract both from fixes to get `netFixes`.

`referenceTargetPassRate` and `referenceControlPassRate` are the fractions of reference attempts that passed. `referenceFlipRate` is the fraction of all within-case pairs of reference repeats that disagree, pooled over applicable targets and controls. Rates with no observations are null. With two repeats, one inconsistent target and one stable control give a flip rate of 0.5.

The first matching rule determines the reason.

1. `insufficient_controls` if fewer than `minControls` distinct controls apply.
2. `rejected_regression` if `controlBreaks > maxBreaks + referenceFlipRate * controlAttempts`.
3. `rejected_no_fix` if `targetFixes < minFixes`.
4. `noise_dominated` if `netFixes <= referenceFlipRate * targetAttempts`. In the two-repeat example, one net fix ties the threshold.
5. `admitted` otherwise. Only this result sets `admitted` to true.

## Operations

The curator prompt asks for ADD only. Each lesson is a general, behavioral, reusable rule of at most 40 words. The section is an app, API, or skill area, not a task id. The prompt includes generic examples and says that ground truth and test details will not exist when the playbook is used. `mergePlaybook` / `merge_playbook` still applies EDIT and REMOVE when a caller sends them. Pass `addsOnly` / `adds_only` to ignore those.

A new bullet is dropped, and the reason is recorded, when it contains a task-id-like token, evaluator wording such as `private_data`, ground truth, or an expected output, a literal id or amount, an instruction to add or write tests, answer-gating advice, or more than 40 words. At most 8 ADD operations are kept (`maxAdds` / `max_adds`). Dropped bullets are on the merge result as `dropped`.

`prunePlaybook` / `prune_playbook` removes a bullet when harmful exceeds helpful. The default margin is 1, so a tie stays. `recordBulletFeedback` / `record_bullet_feedback` is what adds to the counters.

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

Those two limits can be set on the merge. Matching uses Unicode NFC, then collapses whitespace, then lowercases. Both SDKs use one whitespace set, including U+0085, U+FEFF, and U+001C through U+001F. The stored text keeps that trimmed spelling.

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

## Several rounds

`improvePlaybook` (`improve_playbook` in Python) applies this merge for `rounds` proposals in one call. The default is 1. The caller supplies each round. The function does not call a model.

Each round receives the redacted traces from the previous round, the current best playbook, and the rejection ledger. It returns curator text. The merge runs on that playbook. A merge that changes nothing, or that is discarded, is a no-op and is not sent to the gate. A proposal whose digest is already in the ledger is refused again without a second gate call. Any other proposal is scored against the current best, not against the playbook the session started from, and `decideAcceptance` / `decide_acceptance` is called with the gate parameters the caller passed. Headroom, the regression cap, redaction, and the ledger are unchanged.

An accepted playbook becomes the base for the next round. A rejected proposal does not. A round may return bullet marks. Those marks update helpful and harmful counters, and bullets whose harmful count then exceeds the helpful count are pruned, before the curator text is merged. Without marks, the counters stay as they are. Only an accepted round clears the consecutive-rejection count. A no-op leaves that count as it was. A round may also set `forceReject` / `force_reject` to refuse the merge without the acceptance gate.

A round is charged the larger of `roundTokens` (`round_tokens`) and the tokens the round reports. The session stops when the total reaches or passes `tokenBudget` (`token_budget`) and does not start another round. It also stops before a round whose reservation alone would pass the budget. It stops after `maxConsecutiveRejections` (`max_consecutive_rejections`) rejected proposals in a row. It stops when the gate reports headroom of zero. That field is present only when the gate uses the headroom floor, so other gate settings do not trip this stop. Otherwise the session stops when the requested rounds are done.

The Node callback is `onRound`. It receives `round`, `playbook`, `traces`, and `rejections`. `traces` is the previous round's text, unquoted. Fence it as untrusted data before putting it in a prompt. The callback returns `curatorText`, `traces`, and, when the merge changes the playbook, `scores` plus `incumbentScores` on the first gated round. The Python callback is `on_round` and uses `curator_text` and `incumbent_scores` for those two fields. `tokens` is required only when `roundTokens` / `round_tokens` is omitted. When `secrets` is omitted, trace redaction uses the same known task credentials as a rejection excerpt, including `taskCredentials` / `task_credentials`. Credentials returned on a round (`credentials`, or `taskCredentials` / `task_credentials`) are added and kept. Summary field names follow each SDK: `acceptedRounds` and `stopReason` in Node, `accepted_rounds` and `stop_reason` in Python. The digests, verdicts, reasons, scores, and token total match.

Each round record stores the proposal digest, the verdict, the reason, the paired scores, and the tokens charged. Trace text is redacted for declared secrets and shaped tokens, then kept up to 8000 code points (`TRACE_TEXT_LIMIT`). The next round receives that same text, not a JSON-quoted excerpt. A rejection excerpt, when `rejectionSummary` (`rejection_summary`) is set, still uses the rejection-summary redaction. The excerpt keeps up to 4000 code points (`REJECTION_SUMMARY_LIMIT`). A caller can pass a shorter limit. The ledger can also store the validation item ids the candidate made worse (`brokenTasks` in Node, `broken_tasks` in Python). Each loader accepts both names. The summary lists the accepted round indexes, the digest of the starting playbook, the digest of the best playbook, the mean score change between those two, the tokens charged, and the stop reason: `rounds_complete`, `token_budget`, `consecutive_rejections`, or `no_headroom`.
