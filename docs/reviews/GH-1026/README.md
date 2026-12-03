# Calendar rendering evidence — GH-1026

This evidence covers the current-week presentation and the requested placement of event details inside calendar cards.

The rendering harness uses synthetic events and the production processRenderJob entry point. The main before/after week and dense-week scenarios use a fixed clock of 2026-11-21 12:00 UTC in Europe/Belgrade. The day and month supplements use fixed calendar dates for layout verification; their fixtures do not inject the current-time or current-day markers. The harness does not create calendar events or send Telegram messages.

## Images

| Artifact | Purpose |
|---|---|
| before.png | Fresh pre-layout baseline rendered from tree aaaa7f8c2dd0a9e7f8160dca02c7dd3f4d244a4b with identical main-fixture inputs. |
| after.png | Updated week with readable past states, highlighted new events and details inside cards. |
| dense-week.png | Text and compact indicator modes under different daily event counts. |
| day.png | Short, long, overlapping and all-day events, including a long title without metadata. |
| month.png | Days with different event counts and the existing overflow indicator. |

Before and after use identical occurrence records, including descriptions and invitation metadata, and the same fixed clock, timezone, locale, week start and highlighted event IDs. The supplementary images use separate scenarios for the revised card layout. Files ending in -detail.png are exact pixel crops of the corresponding complete image; crops.json records source hashes and crop coordinates. No content is redrawn or rescaled.

## What to inspect

Day, week and month images must have no appended event-detail list. Descriptions, locations and authorized invitation information belong to their corresponding cards. Spacious cards use text; smaller cards use compact indicators when they fit. Titles and times retain priority. Long text may be clamped, while visible icons and counts must remain whole.

Known-empty invitation summaries must not create placeholders. Legacy status text without a summary must not acquire invented participant counts.

The render-proof.ts and adaptive-layout-proof.ts harnesses define the scenarios. JSON receipts and manifest.json record inputs, measurements, source hashes and image hashes.

These images address visual acceptance criteria 4 and 6. They do not establish delivery, pin lifecycle, access control, full CI, review approval or deployment health; those require their separate verification records.

The earlier visual review failed the supporting-image legibility and mismatched-input comparison. This revision enlarges metadata and indicators, fully wraps a plain all-day heading and shrinks empty month rows. The retained failed review remains historical evidence; renderer receipts do not imply review approval.

## Reproducing the matched before baseline

The manifest distinguishes two references:

| Field | Meaning |
|---|---|
| `baseline_tree` = `aaaa7f8c2dd0a9e7f8160dca02c7dd3f4d244a4b` | Production source tree used for the current `before.png`, before the in-card layout change. |
| `historical_weekly_baseline_sha` = `0850fd11830f3caa6d5759a61186618b9197eab3` | Historical reference from the earlier weekly rendering work, also retained as `baselineSha` in `after.json`. It does not identify the source used for the current before image. |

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
snapshot = Path(tempfile.mkdtemp(prefix='hcb-matched-before-'))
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
