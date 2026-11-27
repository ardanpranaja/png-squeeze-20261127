# png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/ardanpranaja/png-squeeze-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/ardanpranaja/png-squeeze-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Squeeze 1280×720 screenshots into the smallest lossless PNG. One program,
`main.ts`, answers all 8 instances of a set in a single run for make.fun's
"Squeeze screenshots into the smallest PNG, 27 November 2026" bounty ($100).

## How it squeezes

Per instance, the program:

1. Decodes the stored PNG to RGBA with its own decoder.
2. Analyses the pixels in one pass — opaque? grey? how many distinct colours?
   Is there a single fully-transparent value the rest of the image never uses
   opaque (a tRNS key)?
3. Builds the candidate lossless forms and screens each one:
   - **palette** (colour type 3, 1 byte/px) when the image holds at most 256
     colours, in two entry orders (by count, by luminance), transparent
     entries first so tRNS stays short;
   - **grey** (type 0) / **grey+alpha** (type 4) when every pixel is grey;
   - **RGB** (type 2, +tRNS key when one exists) / **RGBA** (type 6) otherwise.
4. Tries several per-row filter plans per form — every fixed filter,
   minimum-sum-of-signed-bytes, fewest-distinct-byte-pairs, and a brute-force
   plan that prices each row's five filters by actually deflating the row
   against the previous 32 KiB — and weighs each by one zlib level-6 pass
   plus its PLTE/tRNS chunk bytes. The smallest wins.
5. Re-compresses the winner at zlib level 9 under three strategies (default,
   filtered, RLE) and keeps the smallest stream.
6. Writes exactly IHDR, PLTE?, tRNS?, one IDAT, IEND — bit depth 8, no
   interlace, nothing else — so the sealed checker reads it.

Deterministic by construction: fixed work per instance, no clock, no
randomness, no environment reads, no network. Node 22 standard library only.

## Run it

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

In the grader it runs as `node /bot/main.ts`, reading `/input/<id>/image.png`
and writing `/output/<id>/image.png` for `i001`–`i008`.

## Practice results

On the kit's practice set (8 instances, 1280×720), versus the house baseline
(fixed-Paeth RGBA, zlib level 9) and the kit's scale compressor (level 6):

| instance | theme | baseline | scale | this entry | points |
|----------|-------|----------|-------|-----------|--------|
| i001 | flat | 25,099 | 13,547 | 12,496 | 718.4 |
| i002 | rich | 59,994 | 55,063 | 52,273 | 700.4 |
| i003 | alpha | 107,297 | 107,892 | 108,156 | 665.0 |
| i004 | grey | 159,860 | 110,521 | 106,248 | 692.4 |
| i005 | flat | 30,157 | 18,669 | 16,552 | 742.3 |
| i006 | rich | 203,550 | 185,295 | 178,840 | 689.9 |
| i007 | alpha | 78,176 | 64,285 | 60,890 | 701.9 |
| i008 | grey | 44,018 | 26,807 | 24,900 | 714.1 |

Practice score **703,048** of 1,000,000 (mean 703.0 points/instance), verified
pixel-exact against the kit's reference images with the kit's own checker
(`program/scorer/checker/png.mjs`): 0 differing bytes on all 8 instances.
Local run time for the whole set: ~19 s (wall budget is 60 s); two runs on
the practice set write byte-identical files. The level-6 screen winner is
re-weighed against its shortlist at level 9, so the same code also guards
against filter plans whose ranking flips between levels on the unseen
scored set.

Practice score is computed per instance as
`1000 × (floor − bytes) / (floor − target)` from the kit's manifest
(`practice/reference/manifest.json`); the house baseline scores ≈420,000 of
1,000,000 on this set, the scale compressor 666,667 by construction.

---

<sub>Entered on [make.fun](https://make.fun/?ref=zkyjn780&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
