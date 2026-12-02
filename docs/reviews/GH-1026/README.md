# Current-week creation preview — visual evidence

Issue: [#1026](https://github.com/alex-mextner/HyperCalendarBot/issues/1026).

Both images use the same nine synthetic occurrences, frozen at **2026-11-21 12:00 UTC** in **Europe/Belgrade**, for the current week **16–22 November**. IDs 5 and 8 represent newly created events. The production processRenderJob and Playwright pool produced the PNGs. No Telegram messages or calendar writes were made.

| Before | After |
| --- | --- |
| ![Baseline weekly calendar](before.png) | ![Weekly calendar with readable muted past segments and outlined new events](after.png) |

The corrected view includes the overnight event that began before Monday, labeled **Continued**, and the all-day conference on both of its floating dates. Those additional Monday and Thursday segments come from the same input records: the baseline used start-date-only bucketing and omitted them.

Past days and completed events use readable neutral text and muted backgrounds; the ongoing event stays active. The newly added past event and upcoming appointment have distinct outlines, including their detail rows. Time and continuation labels sit above titles, so “Overnight” stays intact.

## Verification

The baseline production sources match commit 0850fd11830f3caa6d5759a61186618b9197eab3. The [manifest](manifest.json) records the six integrated renderer source digests and both PNG digests. The JSON receipts contain identical input occurrences and clock values, rendered data, font digests and browser measurements. Public receipts omit private host and scratch-log locations; original receipt digests remain in the manifest.

The [browser measurements](visual-metrics.json) cover 24 past-text samples in this captured theme. Their contrast ratios range from **5.57:1 to 5.75:1**. The continuation label ends above the title, “Overnight” occupies one text rectangle, and the title has no horizontal overflow. Browser font usage confirms Noto Color Emoji supplies the location pin glyph. The focused renderer file passed **20 tests and 56 assertions**, with coverage disabled, after reproducing the layout and missing-end fallback regressions. Missing-end events retain the existing 60-minute display/ended-state fallback; their week/day membership still uses only the start, and explicit zero-duration events remain points.

A fresh render after that fallback correction produced the same PNG and browser measurements for this unchanged fixture. The source and raw-receipt hashes were refreshed; no new native visual verdict is claimed.

The isolated render used hash-verified copies of production Noto Color Emoji and Unifont Upper fonts. No font binaries or production font changes are included in this patch. Font coverage matches production; the proof does not claim an identical host operating system or architecture.

## Reproduction

Use an isolated checkout with frozen dependencies and Playwright Chromium installed. Keep the generated output, font files and font cache in a task scratch directory outside the checkout.

Supply the two font files listed in the manifest, with matching SHA-256 digests, and an isolated Fontconfig file that includes their directory. Put a JSON font manifest beside the files with a files array containing their file and sha256 fields, plus fontconfig_sha256 containing the digest of that Fontconfig file. The harness verifies these inputs before rendering and confirms actual browser glyph usage afterward.

From the repository root, set all three paths and run:

    HCB_RENDER_PROOF_DIR=/absolute/task-scratch/render-proof \
    HCB_RENDER_PROOF_FONTS_MANIFEST=/absolute/task-scratch/fonts/provenance.json \
    FONTCONFIG_FILE=/absolute/task-scratch/fonts/fonts.conf \
    bun docs/reviews/GH-1026/render-proof.ts after

The script writes after.png, .html and .json into the output directory, logs to a unique private /tmp file, and closes its browser pool. For the baseline comparison, copy the harness to the same relative location in an isolated baseline checkout and run it with before, using the same font files and Fontconfig. The old builder ignores the optional presentation argument; the harness freezes its implicit clock too.

Rendering is a bounded synthetic proof. Full tests, coverage and typecheck run on established CI or RunPod.
