# HARD-29 — `/FlateDecode` scorecards: the last 3% that `sharp` can already read

**Severity:** low · **Wave:** B · **Blocked by:** nothing
**Owns:** `utils/documentImage.js`
**Source:** split out of HARD-25 on 12 Sep 2026, which built Phase 1 and deliberately
deferred this. Spun into its own package so that "worth doing once Phase 1 has run a
season" survives the twelve months until that is true.

## Why this is separate, and why it is small

HARD-25 established, by measuring the whole archive rather than a sample, that **every
document scorecard is an image inside a wrapper** — so converting one is *extraction*, not
rendering. Phase 1 shipped the verbatim cases and covers **104 of 141 files, 74%**: all 14
`.docx` (zip read) and 90 of 127 PDFs (`/DCTDecode`, where the stream already *is* a JPEG).

This is the `/FlateDecode` slice: **3% of PDFs**, so roughly **one scorecard a season**.
The image is real pixels, deflated. `zlib` and `sharp` are both already dependencies, so
there is nothing to install — but unlike Phase 1 there is arithmetic to get right, and a
resource risk that verbatim extraction simply does not have.

## What it needs that Phase 1 did not

1. **The raw wrap.** After inflating you have pixel bytes, not an image file. `sharp` needs
   to be told `{ raw: { width, height, channels } }`, which means reading `/Width`,
   `/Height`, `/BitsPerComponent` and `/ColorSpace` out of the image dictionary and getting
   the channel count right. HARD-25 measured a clean sample at **3.00 bytes/px**, i.e. RGB;
   do not assume it.
2. **`/DecodeParms` predictors.** PNG predictors are common in PDF Flate streams and change
   how the inflated bytes map to pixels. Ignoring them produces an image that decodes
   without error and looks like static — which is worse than failing.
3. **The inflate cap.** This is the phase that introduces the bomb surface: a small upload
   can inflate to something enormous. Cap the output size and abort past it. HARD-25's
   guard rails say inflating first is how a small upload becomes an OOM, and calls the cap
   "the admission fee for Phase 2".

## What to do

- Extend `utils/documentImage.js`. The extractor already walks the PDF dictionary and
  already handles unordered keys and bare-CR `stream` markers — both were bugs found the
  hard way in Phase 1, so do not rewrite that walk.
- Fall back to today's behaviour on anything it cannot do: store the document, skip OCR,
  and tell the captain plainly. That path exists and works.

## Acceptance criteria

- A `/FlateDecode` scorecard PDF is stored as a readable image, checked **by eye** — a
  predictor mistake produces a valid image file full of noise, so an automated check that
  only asserts "an image came out" would pass.
- An inflate that exceeds the cap is refused without the process dying.
- Coverage measured over the **whole** corpus and reported as a fraction of it, not of a
  sample. HARD-25 reported 65% and 59% before the true 74%, and both wrong figures came
  from measuring the wrong denominator.
- A test per shape, against real files.

## Out of scope

- `/CCITTFaxDecode` — HARD-30.
- Any backfill. Forward-facing only, as with Phase 1.

## Done, 24 Dec 2026

Started over the Christmas break at Neil's request, not on the 2 Nov trigger (a real
failed upload), which never came.

- **Coverage, over the whole corpus:** every `.pdf` and `.docx` in `badmintontemp`, 158
  files (144 PDFs, 14 .docx; the 141 of HARD-25 plus 17 since). Before **128 (81.0%)**,
  after **130 (82.3%)**. None that extracted before stops extracting, and none changes its
  output. Only two files in the corpus are this shape: one filled card and the blank
  Tameside form already in `__tests__/fixtures/`. So "about one a season" was right.
- **Checked by eye:** both. The filled card (a 4032×3024 iPhone photo saved as a PDF
  by macOS) and the blank form are clean, with no noise, no shear, and the right colours.
- **The inflate cap:** the size is worked out from `/Width × /Height × channels` (plus a
  byte a row for PNG predictors) before anything is inflated, refused over 64MB, and is
  the inflate's own `maxOutputLength` (+1, to tell "more than the image" from "exactly
  it"). A test feeds a 70MB-of-zeros stream (~70KB deflated) behind a 600×400 dictionary.
  It declines, and the spy shows the inflate was capped at the declared 240,001 bytes.
- **A test per shape:** the real blank form (RGB, no predictor), and generated files for
  the PNG predictors (all five row types), the TIFF predictor, greyscale through
  `[/ICCBased n 0 R]`, and the colour space behind a reference (`/ColorSpace 9 0 R` →
  `[/ICCBased 10 0 R]`). That last one is the filled card's shape, which carries names,
  so it is rebuilt from a generated file. Each is compared pixel by pixel with the pattern
  it was built from (`__tests__/fixtures/flate-pattern.js`). Breaking the Paeth predictor
  on purpose moved the mean error from under 4 to 30. Declines are tested too: over the
  cap, inflates past the image, shorter than the image, predictor columns ≠ width, CMYK,
  an unknown predictor, a `/Decode` array.

What still declines (28) is in the header of `utils/documentImage.js`. None of it is a
codec: 19 sliced scans, 5 pairs of similar images, 3 typed documents, and one 4-page PDF
with a logo and a photo on every page. A package for the last two would be about which
image a page draws, not decoding. Not opened as a package: 6 files in two years.
