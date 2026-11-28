# png-squeeze

Squeeze 1280×720 RGBA screenshots into the smallest lossless PNG.

Entry for make.fun bounty
[`png-squeeze-01-run-20261127`](https://make.fun/bounty/png-squeeze-01-run-20261127)
($100, 50 paid places).

## Run

```sh
node main.ts            # reads /input/<id>/image.png, writes /output/<id>/image.png
```

Locally, against the kit's practice set:

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## How it works

Pure Node 22, no dependencies, no network, deterministic (no clock,
no randomness, fixed iteration order):

1. Decode the stored PNG to RGBA.
2. Analyse it: opaque? grey? ≤ 256 distinct colours? a single
   fully-transparent key colour usable as tRNS?
3. Try every exact form the image admits — palette by count, palette by
   luminance (colour type 3 + tRNS), grey / grey+alpha / RGB / RGBA, grey
   or RGB with a tRNS key instead of an alpha channel — each under every
   filter choice (fixed 0–4, per-row minimum-sum, per-row
   fewest-distinct-pairs, per-row brute force weighed by real deflate
   cost with dictionary context), screened by zlib level 6; the best two
   are re-deflated at level 9 (default and filtered strategy, memLevel 9)
   and in row-aligned blocks separated by Z_SYNC_FLUSH, so each block
   gets its own Huffman table.
4. Emit only IHDR, PLTE (type 3 only), tRNS, IDAT, IEND, bit depth 8,
   no interlace, one zlib stream, correct CRCs. Every pixel's RGBA
   decodes exactly, transparent pixels' colours included.

The filter/form screen follows the contest kit's own published approach
(`program/generator/subject/scale.mjs`, MIT); the fixed filters on
palette forms, keeping the level-6 stream as a finalist, and the
row-aligned block splitting are this entry's additions.

## Local results (practice set)

See `TEST-RESULTS.md` for the measured sizes, points and score from the
kit's own scorer, and the comparison with the house baseline
(fixed-paeth 1.0.0).
