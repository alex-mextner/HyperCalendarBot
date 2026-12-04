import { setSystemTime } from 'bun:test';
import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CalendarEvent, EventOccurrence } from '../../../src/database/types.ts';
import { weekImageJob } from '../../../src/services/image/render-week.ts';
import { processRenderJob } from '../../../src/worker/image-render.queue.ts';
import { playwrightPool } from '../../../src/worker/playwright-pool.ts';
import { weeklyOverviewTemplate } from '../../../src/worker/templates/weekly-overview.ts';

const label = process.argv[2];
if (label !== 'before' && label !== 'after') throw new Error('Specify before or after');
const stamp = new Date().toISOString().replaceAll(/[^0-9A-Za-z]/g, '');
const logPath = `/tmp/hcb-week-render-proof-${label}-${stamp}-${process.pid}.log`;
writeFileSync(logPath, '', { mode: 0o600, flag: 'wx' });
chmodSync(logPath, 0o600);
function log(stage: string, details: string) {
  const line = `${new Date().toISOString()} ${stage} ${details}\n`;
  appendFileSync(logPath, line);
  console.log(line.trimEnd());
}
log('start', `label=${label} log=${logPath}`);
const started = performance.now();
const output = process.env.HCB_RENDER_PROOF_DIR;
if (!output) throw new Error('Set HCB_RENDER_PROOF_DIR to a scratch directory outside the checkout');
mkdirSync(output, { recursive: true, mode: 0o700 });

function occurrence(
  id: number,
  title: string,
  start_at: string,
  end_at: string | null,
  extra: Partial<CalendarEvent> = {},
): EventOccurrence {
  const event: CalendarEvent = {
    id, title, start_at, end_at,
    user_id: 123,
    description: null,
    category: null,
    all_day: 0,
    timezone: 'Europe/Belgrade',
    location: null,
    recurrence_rule: null,
    recurrence_end_at: null,
    parent_event_id: null,
    original_start_at: null,
    is_cancelled: 0,
    is_deleted: 0,
    reminder_overrides: null,
    google_event_id: null,
    google_calendar_id: null,
    google_etag: null,
    sync_status: 'local_only',
    sync_version: 0,
    owner_type: 'user',
    group_id: null,
    created_by: 123,
    resolved_address: null,
    latitude: null,
    longitude: null,
    google_maps_url: null,
    location_verified: 0,
    venue_name: null,
    last_synced_at: null,
    created_at: '2026-11-01T00:00:00Z',
    updated_at: '2026-11-01T00:00:00Z',
    ...extra,
  };
  return { event, occurrence_start: start_at, occurrence_end: end_at, is_exception: false };
}

const now = new Date('2026-11-21T12:00:00Z');
const occurrences = [
  occurrence(1, 'Overnight trip', '2026-11-15T22:30:00Z', '2026-11-16T00:30:00Z'),
  occurrence(2, 'Planning', '2026-11-16T09:00:00Z', '2026-11-16T10:00:00Z'),
  occurrence(3, 'Workshop', '2026-11-17T10:00:00Z', '2026-11-17T12:00:00Z'),
  occurrence(4, 'Conference', '2026-11-18T00:00:00Z', '2026-11-20T00:00:00Z', { all_day: 1 }),
  occurrence(5, 'New retrospective', '2026-11-20T09:00:00Z', '2026-11-20T10:00:00Z', { location: 'Studio A', description: 'Review decisions and agree on the next steps.', displayMetadata: { invitationStatus: 'Alex: ✅ Accepted; Sam: ⏳ Pending', invitationSummary: [{status: 'accepted',count:1},{status:'pending',count:1}] } }),
  occurrence(6, 'Breakfast', '2026-11-21T07:00:00Z', '2026-11-21T08:00:00Z'),
  occurrence(7, 'Ongoing discussion', '2026-11-21T11:30:00Z', '2026-11-21T12:30:00Z'),
  occurrence(8, 'New appointment', '2026-11-21T15:00:00Z', '2026-11-21T16:00:00Z', { location: 'Room B', description: 'Bring the draft and discuss the release plan.', displayMetadata: { invitationStatus: 'Alex: ✅ Accepted; Jo: ⏳ Pending', invitationSummary: [{status:'accepted',count:1},{status:'pending',count:1}] } }),
  occurrence(9, 'Long walk', '2026-11-22T09:00:00Z', '2026-11-22T11:00:00Z'),
];
const presentation = { now, highlightedEventIds: new Set([5, 8]) };
setSystemTime(now);
const job = weekImageJob(occurrences, '2026-11-16', 'Europe/Belgrade', 'en', 123, undefined, presentation);
setSystemTime();
if (job.type !== 'weekly-overview') throw new Error('Expected weekly picture');
const hashes: { [file: string]: string } = {};
for (const file of [
  'src/services/image/render-week.ts',
  'src/services/image/data-mapper.ts',
  'src/worker/templates/types.ts',
  'src/worker/templates/weekly-overview.ts',
  'src/worker/templates/event-details.ts',
  'src/worker/templates/daily-agenda.ts',
  'src/worker/templates/monthly-calendar.ts',
  'src/worker/templates/event-card.ts',
  'src/services/event/week-window.ts',
  'src/services/event/agenda-enrichment.ts',
  'src/database/types.ts',
  'src/worker/templates/labels.ts',
]) {
  hashes[file] = new Bun.CryptoHasher('sha256').update(await Bun.file(file).arrayBuffer()).digest('hex');
}

const fontManifestPath = process.env.HCB_RENDER_PROOF_FONTS_MANIFEST;
if (!fontManifestPath || !process.env.FONTCONFIG_FILE) throw new Error('Specify task-owned font provenance and FONTCONFIG_FILE');
const fontEnvironment = await Bun.file(fontManifestPath).json();
fontEnvironment.verifiedDestinationHashes = {};
for (const font of fontEnvironment.files) {
  const file = join(dirname(fontManifestPath), font.file);
  const actual = new Bun.CryptoHasher('sha256').update(await Bun.file(file).arrayBuffer()).digest('hex');
  if (actual !== font.sha256) throw new Error('Production font hash mismatch: ' + font.file);
  fontEnvironment.verifiedDestinationHashes[font.file] = actual;
}
fontEnvironment.actualFontconfigSha256 = new Bun.CryptoHasher('sha256')
  .update(await Bun.file(process.env.FONTCONFIG_FILE).arrayBuffer()).digest('hex');
if (fontEnvironment.actualFontconfigSha256 !== fontEnvironment.fontconfig_sha256) throw new Error('Fontconfig hash mismatch');

try {
  log('browser', 'initializing task-owned renderer pool');
  await playwrightPool.initialize();
  const rendered = await processRenderJob(job);
  const png = join(output, `${label}.png`);
  await Bun.write(png, Buffer.from(rendered.bufferBase64, 'base64'));
  const html = weeklyOverviewTemplate.render(job.data);
  await Bun.write(join(output, `${label}.html`), html);

  const page = await playwrightPool.acquire();
  let styles: {
    footerLists: number;
    pastText: { text: string; contrastRatio: number }[];
    continuation: { label: string; labelBottom: number; titleTop: number; overnightWordRectCount: number; titleWidth: number; titleScrollWidth: number } | null;
  };
  let fontUsage: { familyName: string; glyphCount: number; isCustomFont: boolean }[] = [];
  try {
    await page.setContent(html, { waitUntil: 'load' });
    await page.evaluate('document.fonts.ready.then(() => true)');
    styles = await page.evaluate(`(() => {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const ctx = canvas.getContext('2d');
  const rgba = value => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = value;
    ctx.fillRect(0, 0, 1, 1);
    const c = Array.from(ctx.getImageData(0, 0, 1, 1).data);
    return [c[0], c[1], c[2], c[3] / 255];
  };
  const over = (top, bottom) => {
    const alpha = top[3] + bottom[3] * (1 - top[3]);
    return [0, 1, 2].map(i => (top[i] * top[3] + bottom[i] * bottom[3] * (1 - top[3])) / alpha).concat(alpha);
  };
  const chain = el => {
    const result = [];
    for (let node = el; node; node = node.parentElement) result.unshift(node);
    return result;
  };
  const luminance = color => color.slice(0, 3).map(v => {
    v /= 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }).reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
  const textMetric = el => {
    const ancestors = chain(el);
    const style = getComputedStyle(el);
    const background = ancestors.reduce((bg, node) => over(rgba(getComputedStyle(node).backgroundColor), bg), [255, 255, 255, 1]);
    const opacity = ancestors.reduce((value, node) => value * Number(getComputedStyle(node).opacity), 1);
    const foreground = rgba(style.color);
    foreground[3] *= opacity;
    const effectiveText = over(foreground, background);
    const a = luminance(effectiveText), b = luminance(background);
    return {
      text: el.textContent, class: el.className, color: style.color,
      fontSize: style.fontSize, effectiveOpacity: opacity,
      effectiveText, background, contrastRatio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
    };
  };
  const pills = Array.from(document.querySelectorAll('.event-pill'));
  const overnight = pills.find(el => el.querySelector('.event-pill__title').textContent === 'Overnight trip');
  let continuation = null;
  if (overnight) {
    const label = overnight.querySelector('.event-pill__time');
    const title = overnight.querySelector('.event-pill__title');
    const node = title.firstChild;
    const start = node.textContent.indexOf('Overnight');
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, start + 'Overnight'.length);
    continuation = {
      label: label.textContent,
      labelBottom: label.getBoundingClientRect().bottom,
      titleTop: title.getBoundingClientRect().top,
      titleText: title.textContent,
      overnightWordRectCount: Array.from(range.getClientRects()).filter(rect => rect.width > 0).length,
      titleWidth: title.clientWidth, titleScrollWidth: title.scrollWidth
    };
  }
  return {
    columns: Array.from(document.querySelectorAll('.day-column')).map(el => ({
      class: el.className, opacity: getComputedStyle(el).opacity, background: getComputedStyle(el).backgroundColor
    })),
    pills: pills.map(el => ({
      title: el.querySelector('.event-pill__title').textContent,
      timeLabel: el.querySelector('.event-pill__time')?.textContent ?? null,
      class: el.className, opacity: getComputedStyle(el).opacity,
      background: getComputedStyle(el).backgroundColor,
      outlineStyle: getComputedStyle(el).outlineStyle,
      outlineWidth: getComputedStyle(el).outlineWidth,
      outlineColor: getComputedStyle(el).outlineColor,
      titleMetric: textMetric(el.querySelector('.event-pill__title')),
      timeMetric: el.querySelector('.event-pill__time') ? textMetric(el.querySelector('.event-pill__time')) : null
    })),
    footerLists: document.querySelectorAll('.agenda-details').length,
    details: Array.from(document.querySelectorAll('.event-pill > .event-card-details')).map(el => ({
      title: el.parentElement.querySelector('.event-pill__title').textContent,
      class: el.parentElement.className, color: getComputedStyle(el).color,
      height: el.getBoundingClientRect().height,
      width: el.getBoundingClientRect().width,
      textMode: getComputedStyle(el.querySelector('.event-card-details__text')).display,
      compactMode: getComputedStyle(el.querySelector('.event-card-details__compact')).display
    })),
    pastText: Array.from(document.querySelectorAll(
      '.event-pill--past .event-pill__time, .event-pill--past .event-pill__title, .day-column--past .day-column__name, .day-column--past .day-column__number, .day-column--past .day-column__weather, .event-pill--past .event-card-details__row'
    )).filter(el => el.getBoundingClientRect().height > 0).map(textMetric),
    continuation
  };
})()`);
    const session = await page.context().newCDPSession(page);
    try {
      await session.send('DOM.enable');
      await session.send('CSS.enable');
      const { root } = await session.send('DOM.getDocument');
      const selector = label === 'after' ? '.event-card-details__row--invitation' : '.agenda-details__item > div:last-child';
      const { nodeId } = await session.send('DOM.querySelector', { nodeId: root.nodeId, selector });
      fontUsage = (await session.send('CSS.getPlatformFontsForNode', { nodeId })).fonts;
    } finally {
      await session.detach();
    }
    if (!fontUsage.some(font => /Noto Color Emoji|Unifont/.test(font.familyName) && font.glyphCount > 0)) {
      throw new Error('The status glyph did not use a production-supported font');
    }
    if (label === 'after') {
      if (styles.footerLists !== 0) throw new Error('Unexpected bottom event list');
      if (styles.pastText.length === 0 || styles.pastText.some(metric => metric.contrastRatio < 4.5)) {
        throw new Error('Past text contrast is below 4.5:1');
      }
      const c = styles.continuation;
      if (!c || c.label !== 'Continued' || c.titleTop < c.labelBottom || c.overnightWordRectCount !== 1 || c.titleScrollWidth > c.titleWidth + 1) {
        throw new Error('Continuation/title row or word-wrapping regression');
      }
    }
  } finally {
    await playwrightPool.release(page);
  }
  const receipt = {
    label, baselineSha: '0850fd11830f3caa6d5759a61186618b9197eab3',
    synthetic: true, now: now.toISOString(), timezone: 'Europe/Belgrade',
    weekStart: '2026-11-16', highlightedEventIds: [5, 8], occurrences,
    renderer: 'processRenderJob', hashes, data: job.data, styles, fontEnvironment, fontUsage,
    result: { width: rendered.width, height: rendered.height, renderTimeMs: rendered.renderTimeMs },
    pngSha256: new Bun.CryptoHasher('sha256').update(await Bun.file(png).arrayBuffer()).digest('hex'),
    logPath,
  };
  await Bun.write(join(output, `${label}.json`), JSON.stringify(receipt, null, 2));
  log('rendered', `${png} ${rendered.width}x${rendered.height} time_ms=${rendered.renderTimeMs}`);
} catch (error) {
  log('failure', error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  process.exitCode = 1;
} finally {
  await playwrightPool.shutdown();
  log('finish', `code=${process.exitCode ?? 0} elapsed_ms=${Math.round(performance.now() - started)} browser=closed log=${logPath}`);
}
