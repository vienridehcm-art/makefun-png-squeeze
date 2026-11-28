# Test results — png-squeeze (practice set + synthetic)

Entry: `main.ts` (pure Node 22, no dependencies, no network, deterministic).
Grader used: the kit's own scorer (`program/scorer/score.ts` + `checker/`),
plus `node cli/makefun.mjs grade-local --kit . --bot <repo> --driver process`.

## Practice set (kit `practice/`, drawn from drand round 34285479)

House baseline fixed-paeth 1.0.0, measured with the kit scorer:
**score 420,399** (passed 8/8).

This entry (v3, final):

| instance | theme | scale bytes | baseline bytes | this entry | points (of 1000) |
|----------|-------|------------|----------------|-----------|------------------|
| i001 | flat  | 13,547 | 25,099 | 12,303 | 727.868 |
| i002 | rich  | 55,063 | 59,994 | 51,362 | 711.472 |
| i003 | alpha | 107,892 | 107,297 | 105,260 | 682.930 |
| i004 | grey  | 110,521 | 159,860 | 105,434 | 697.350 |
| i005 | flat  | 18,669 | 30,157 | 16,366 | 748.893 |
| i006 | rich  | 185,295 | 203,550 | 177,098 | 696.157 |
| i007 | alpha | 64,285 | 78,176 | 60,482 | 706.102 |
| i008 | grey  | 26,807 | 44,018 | 24,593 | 721.718 |

**Score: 711,561. Passed: 8/8 answered. Beats the house baseline
(420,399) by 291,162 — a requirement for any reward.**

Per-instance points are the scorer's `scores.json` values (×1000).
Every instance is smaller than the scale compressor's own PNG except
none — all eight beat `scale_bytes`.

Development history (same scorer, same practice set):
- v1 (forms + filters + zlib level 9): 703,048, 16.7 s.
- v2 (+ row-aligned Z_SYNC_FLUSH block splitting): 711,561, 29.3 s.
- v3 (v2 minus the per-row minimum-entropy filter choice, which never
  won a practice instance): 711,561, ~28 s CPU.

## Determinism

Two full executions on the practice set write byte-identical files
for all 8 instances (`cmp` clean). `grade-local` also reports
"L1 regrade reproduced byte for byte". No wall clock, no randomness,
no network, no environment-dependent branching in the output path.

## Runtime

- One execution on the practice set: ~28 s CPU on this machine
  (Node v24.22.1; the grader runs Node 22/26). Wall 29–35 s here
  under parallel load. Budget is 60 s for the whole set of 8.
- `grade-local` raises the informational flag `wall_budget_over_half`
  (one run uses over half the 60 s wall budget). Margin is about 2× on
  this machine; if the grading CPU is much slower, the safe trim is to
  drop fixed filters 1 and 3 from the channel forms (they never won a
  practice instance) and/or the runner-up's block-split trials.
- Entry size per `grade-local`: 31,505 bytes over 4 files (the
  starter's LICENSE counts 0; limit 1 MiB).
- Peak memory is a few tens of MB (a few filtered-image buffers);
  limit is 512 MB.

## Synthetic screenshots (created for this test, stored-PNG inputs)

All decoded with the kit's own decoder and compared pixel for pixel
with the input — **exact, 0 differing pixels** in every case:

| test | content | input bytes | output bytes |
|------|---------|------------|--------------|
| t001 | flat UI mock, few colours | 3,687,468 | 2,317 |
| t002 | rich gradients + noise | 3,687,468 | 90,032 |
| t003 | transparent background, icons | 3,687,468 | 7,942 |
| t004 | grey document | 3,687,468 | 1,522 |
| t005 | fully transparent, arbitrary RGB under alpha 0 | 3,687,468 | 6,140 |
| t006 | single solid colour | 3,687,468 | 988 |
| t007 | random noise, opaque (worst case) | 3,687,468 | 2,766,181 |

Notes: t005 proves transparent pixels' RGB is preserved exactly
(the checker requires it). t007 stays under the 4 MiB per-answer cap.
The 7-image synthetic run took ~20 s.

## What the grader likely checks (from the kit + RULES.txt)

- Output PNG: bit depth 8, not interlaced, colour type 0/2/3/4/6,
  chunks only IHDR, PLTE (type 3 only), tRNS, IDAT, IEND, correct
  CRCs, one zlib stream, ≤ 4 MiB, 1280×720. This entry emits exactly
  that (verified by the kit decoder on every output).
- Pixels: every channel of every pixel exact, transparent pixels'
  colours included — verified pixel-exact above.
- Score per instance: `1000 × (floor − bytes) / (floor − target)`,
  clamped 0–1000; `floor = 2 × scale_bytes`,
  `target = scale_bytes / 2`. Score = `1000 × mean`, rounded half up.
- Determinism: two executions byte-identical, else unranked.
- 60 s wall for the whole set of 8; overruns score nothing.
- Repo ≤ 1 MiB; `main.ts` at the root; Node 22, built-ins only,
  nothing installed, no network, no secrets.
- Reward gate: score strictly above the house baseline
  (fixed-paeth 1.0.0) on the scored set **and** all 8 instances
  answered in format; places go by score, ties by smaller entry size.

## Gaps / known limits

- No optimal-parse (zopfli-style) deflate: the entry uses Node's
  zlib only. The kit's reference compressor (optimal parsing) earns
  ~760–790 on these screenshots; this entry earns ~683–749 per
  instance. A hand-written optimal parser in JS was judged too slow
  for the 60 s / 1 CPU budget (roughly 16 MB of filtered data per
  set). Block splitting recovers part of that gap.
- The final scored set is drawn from drand round 34375212 after the
  deadline, so these practice numbers do not guarantee the final
  score — but the method is content-adaptive (per-image form/filter/
  block search), not tuned to the practice images' bytes.
- `grade-local` notes the server runs Node v26.13.1 vs this
  machine's v24.22.1, so its `result_sha256` cannot equal the
  server's; the score itself is unaffected.
- Not done here (parent's job): wallet, registration, GitHub repo,
  push, transcript bundle, submission. If the repo's GitHub owner is
  not the make.fun account's linked GitHub login, the repo needs
  `.makefun/owner.json` naming a wallet on the account.
