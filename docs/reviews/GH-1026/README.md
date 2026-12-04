# Calendar rendering evidence — GH-1026

This evidence covers the current-week presentation and the requested placement of event details inside calendar cards.

The rendering harness uses synthetic events and the production processRenderJob entry point. The main before/after week and dense-week scenarios use a fixed clock of 2026-11-21 12:00 UTC in Europe/Belgrade. The day and month supplements use fixed calendar dates for layout verification; their fixtures do not inject the current-time or current-day markers. The harness does not create calendar events or send Telegram messages.

## Images

| Artifact | Purpose |
|---|---|
| before.png | Retained matched pre-layout baseline rendered from tree aaaa7f8c2dd0a9e7f8160dca02c7dd3f4d244a4b with identical main-fixture inputs. |
| after.png | Updated week with readable past states, highlighted new events and details inside cards. |
| dense-week.png | Text and compact indicator modes under different daily event counts. |
| day.png | Short, long, overlapping and all-day events, including a long title without metadata. |
| month.png | Days with different event counts and the existing overflow indicator. |

Before and after use identical occurrence records, including descriptions and invitation metadata, and the same fixed clock, timezone, locale, week start and highlighted event IDs. The retained BEFORE is the pre-in-card-layout renderer and already includes week fading and highlights. This matched comparison isolates card-detail layout and legibility; it does not depict a feature-free weekly baseline. The supplementary images use separate scenarios for the revised card layout. Files ending in -detail.png are exact pixel crops of the corresponding complete image; crops.json records source hashes and crop coordinates. No content is redrawn or rescaled.

## What to inspect

Day, week and month images must have no appended event-detail list. Descriptions, locations and authorized invitation information belong to their corresponding cards. Spacious cards use text; smaller cards use compact indicators when they fit. Titles and times retain priority. Long text may be clamped, while visible icons and counts must remain whole.

Known-empty invitation summaries must not create placeholders. Legacy status text without a summary must not acquire invented participant counts.

The render-proof.ts and adaptive-layout-proof.ts harnesses define the scenarios. JSON receipts and manifest.json record inputs, measurements, source hashes and image hashes.

The adaptive harness now uses a concrete result-row type. The manifest's proof_harness_sha256 retains the harness that produced these images; harness_type_refinement records the current reproduction file and its type-only change. Installed Bun 1.4.4 and TypeScript 5.9.3 each emitted byte-identical JavaScript before and after that change. The production renderer, fixtures and images are unchanged, and no new render is claimed.

The canonical task retains all original criteria 1–6 unchanged. Appended criteria 7 and 8 isolate observable image requirements; the strict native review at 2026-12-03 22:00:03 UTC passed those criteria using the exact canonical card and all five complete images, with artifact membership 5/5 and no asserted-only override. The production-source, temporal-behavior and authorization requirements in original criteria 4 and 6 remain intact and require their separate source and functional evidence. Images do not establish delivery, pin lifecycle, full CI, code-review approval or deployment health.

This refresh allows a spacious plain weekly title to use its available height, keeps compact indicator rows whole, and restores readable contrast for in-card metadata. The three supplemental renders report zero geometry violations and zero appended lists. Their minimum measured metadata contrast is 5.5697:1 for dense week, 13.8337:1 for day and 14.2813:1 for month, against the 4.5:1 threshold. The personal invitation example uses an unnumbered check mark and makes no participant-total claim.

Earlier legibility and mismatched-fixture failures remain historical evidence. The strict review at 2026-12-03 21:52:37 UTC passed every image but failed the mixed visual/source criteria 4 and 6; its sanitized result is preserved in history. The later observable-criteria pass does not erase that result or waive the original obligations. The preceding public manifest and its native receipt hashes are also retained unchanged in history.

## Reproducing the matched before baseline

The manifest distinguishes two references:

| Field | Meaning |
|---|---|
| `baseline_tree` = `aaaa7f8c2dd0a9e7f8160dca02c7dd3f4d244a4b` | Production source tree used for the current `before.png`, before the in-card layout change. |
| `historical_weekly_baseline_sha` = `0850fd11830f3caa6d5759a61186618b9197eab3` | Historical reference from the earlier weekly rendering work, also retained as `baselineSha` in `after.json`. It does not identify the source used for the current before image. |

This recipe requires the retained baseline source Git object `aaaa7f8c2dd0a9e7f8160dca02c7dd3f4d244a4b`. The object is retained with the task evidence and is absent from a fresh clone of the published repository. The fixture patch does not contain the baseline production sources, so the commands below apply only to a checkout that already has that retained object. The current before image was reused after exact input and hash checks; no fresh before render is claimed.

Use the baseline tree's own `render-proof.ts` with [matched-baseline-fixture.patch](matched-baseline-fixture.patch). The current harness expects `event-details.ts`, which is absent from this pre-layout tree. The patch changes only the baseline proof harness: it supplies the exact nine occurrence records from the matched before/after receipts, including descriptions and invitation metadata; records the actual baseline, locale and request user; and selects the baseline `agenda-details` markup for the font probe. Production renderer files remain the baseline versions.

| Harness | SHA256 |
|---|---|
| Original baseline harness | `bcbbe2c68b72c22973825b67a68564d60b67e942748edc1e91ddf723f0335b58` |
| Applied fixture overlay, used for `before.png` | `644579ec0c6b6eaff85e1b0657aa1517aac03c2b8b3cc855442f34cbff7ffa0a` |

From the repository root containing this evidence, reconstruct an isolated source snapshot with the following command. It reads the recorded Git tree, applies only the supplied harness patch, verifies the renderer hashes and exact fixture inputs, and prints the new snapshot directory. It does not install dependencies or render an image.

```sh
python3 - <<'PY'
from pathlib import Path
import hashlib
import json
import subprocess
import tarfile
import tempfile

repo = Path.cwd()
proof = repo / 'docs/reviews/GH-1026'
baseline = 'aaaa7f8c2dd0a9e7f8160dca02c7dd3f4d244a4b'
harness_path = 'docs/reviews/GH-1026/render-proof.ts'
original_sha = 'bcbbe2c68b72c22973825b67a68564d60b67e942748edc1e91ddf723f0335b58'
overlay_sha = '644579ec0c6b6eaff85e1b0657aa1517aac03c2b8b3cc855442f34cbff7ffa0a'
sha = lambda data: hashlib.sha256(data).hexdigest()
before = json.loads((proof / 'before.json').read_text())
after = json.loads((proof / 'after.json').read_text())
manifest = json.loads((proof / 'manifest.json').read_text())
assert before['baselineTree'] == manifest['baseline_tree'] == baseline
subprocess.run(['git', 'cat-file', '-e', baseline + '^{tree}'], check=True)
snapshot = Path(tempfile.mkdtemp(prefix='hcb-matched-before-', dir='/tmp'))
archive = subprocess.Popen(['git', 'archive', '--format=tar', baseline], stdout=subprocess.PIPE)
with tarfile.open(fileobj=archive.stdout, mode='r|') as source:
    for entry in source:
        if entry.name != '.claude/settings.local.json':
            source.extract(entry, path=snapshot, filter='data')
archive.stdout.close()
assert archive.wait() == 0
harness = snapshot / harness_path
assert sha(harness.read_bytes()) == original_sha
patch = proof / 'matched-baseline-fixture.patch'
subprocess.run(['git', 'apply', '--check', str(patch)], cwd=snapshot, check=True)
subprocess.run(['git', 'apply', str(patch)], cwd=snapshot, check=True)
assert sha(harness.read_bytes()) == overlay_sha
for path, expected in before['hashes'].items():
    assert sha((snapshot / path).read_bytes()) == expected, path
literal = harness.read_text().split('const occurrences = ', 1)[1]
literal = literal.split(' as unknown as EventOccurrence[];', 1)[0]
assert json.loads(literal) == before['occurrences'] == after['occurrences']
fields = ('now', 'timezone', 'weekStart', 'highlightedEventIds', 'occurrences')
assert all(before[field] == after[field] for field in fields)
assert before['locale'] == after['data']['locale'] == 'en'
assert before['requestUserId'] == 123
matched = {field: before[field] for field in fields + ('locale', 'requestUserId')}
canonical = json.dumps(matched, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()
assert sha(canonical) == 'bc7bb66e43acf494bf82d64a12b6c717d2e8005f963d272660612f92f0514300'
print('Verified baseline renderer, fixture overlay and matched inputs:', snapshot)
PY
```

For an authorized image replay, run that snapshot through the normal render offload workflow with Bun `1.4.2+744846f84`, its frozen lockfile, the matching Playwright environment, and the font files recorded in `manifest.json`. The task-owned font provenance must name the actual proof font directory and the SHA256 of its relocated fontconfig. Set `FONTCONFIG_FILE`, `HCB_RENDER_PROOF_FONTS_MANIFEST` and `HCB_RENDER_PROOF_DIR` in that worker environment; the output directory must be outside the source checkout. The worker commands are:

```sh
bun --no-env-file install --frozen-lockfile
bun --no-env-file docs/reviews/GH-1026/render-proof.ts before
```

The retained replay used this overlay and recorded a `2160 × 2000` PNG with SHA256 `07466d3cf8650b6063947e5dbbe1787eb2f86897225ab4e08bea43e2841a8151`. Source reconstruction and fixture equality can be verified without rerendering. Pixel comparison also requires the recorded runtime and font environment; the checked-in receipts have private host paths and raw-log locations removed as described in `manifest.json`.
