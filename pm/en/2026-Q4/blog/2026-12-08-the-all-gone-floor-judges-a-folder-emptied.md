<!--
@license
Copyright (c) rljson

Use of this source code is governed by terms that can be
found in the LICENSE file in the root of this package.
-->

# The all-gone floor judges a folder emptied, not one that shrinks

## Motivation

- The guard against mass deletions has two parts. The ratio part refuses a
  head that takes away a large share of a folder; the all-gone part refuses
  one that empties a folder, however small the share.
- The all-gone part read: something disappears, more than
  `ALL_GONE_MIN_FILES` (10) were held, and that many or fewer remain. One
  file of eleven deleted by hand matched it: eleven held, ten left.
- That deletion was refused at the sender when it was not watched, and by
  every receiver even when it was. Each receiver kept the file and authored
  it again, so it came back on the machine that had deleted it.
- A guard that refuses ordinary edits teaches people to ignore its signals,
  and the deletion they meant never happens.

## Strategy

- Make the rule say what its name says: a folder emptied, not one that
  shrinks.
- Change the rule only, at the sender and at the receiver alike, and keep
  its floor of 10.
- Prove it with tests that fail on the old rule: one deletion of eleven,
  and the mesh case where the file came back.

## The exact rule

- `allGone` is now: more than `allGoneMinFiles` files disappear at once,
  and that many or fewer remain.
- At the sender, `fs-send.ts` judges a scan by it; at the receiver,
  `fs-agent.ts` judges an incoming head by it
  (`lost.length > ALL_GONE_MIN_FILES` and the target holds that many or
  fewer).
- Eleven files down to ten is an edit now. Fourteen of fourteen gone, or
  twenty of twenty-one, is still refused: a folder emptied.
- The documentation of `ALL_GONE_MIN_FILES` and the guard text in
  `README.architecture.md` say the same.

## Tests

- `fs-send.spec.ts`: one file of eleven gone and ten of twenty are
  authored; more than ten gone at once with ten or fewer left are refused.
- `fs-mesh-wiped-and-reverted.spec.ts`: a folder of eleven that loses one
  file by hand loses it on every node, and it does not come back.
- Both fail on the old rule.

## Result

- A small folder can lose a file everywhere again. An emptied folder is
  still refused and signalled, and a person decides.

## Dependency updates

- Development tools only (typescript-eslint 8.75, eslint-plugin-jsdoc
  65.7.5, vite 8.4.2); nothing changes at run time.

## Open Points

- The change debounce waits for 300 ms of quiet without an upper bound: a
  file rewritten more often than that would hold authoring back for as long
  as it is written. Not seen so far.
