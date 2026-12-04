import { setSystemTime } from 'bun:test';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { CalendarEvent, EventOccurrence } from '../../../src/database/types.ts';
import { mapDailyAgendaData, mapMonthlyCalendarData } from '../../../src/services/image/data-mapper.ts';
import { weekImageJob } from '../../../src/services/image/render-week.ts';
import { type ImageRenderJob, processRenderJob } from '../../../src/worker/image-render.queue.ts';
import { playwrightPool } from '../../../src/worker/playwright-pool.ts';
import { getTemplate } from '../../../src/worker/templates/index.ts';
import { THEME_LIGHT } from '../../../src/worker/templates/themes.ts';
import { agendaEvent } from '../../../test/fixtures/agenda269.ts';

const output = process.env.HCB_RENDER_PROOF_DIR;
if (!output) throw new Error('Set HCB_RENDER_PROOF_DIR outside the checkout');
mkdirSync(output, { recursive: true });
// A proof run owns its output once. A failed replay must never leave a stale success receipt.
const supplementaryArtifacts = [
  'adaptive-layout.json', 'adaptive-layout-failure.json',
  ...['dense-week', 'day', 'month'].flatMap(name => ['png', 'html', 'json'].map(extension => name + '.' + extension)),
];
if (supplementaryArtifacts.some(name => existsSync(join(output, name)))) {
  throw new Error('Adaptive proof output already contains artifacts; use a fresh output directory');
}
mkdirSync(join(output, '.adaptive-layout-run'));
const now = new Date('2026-11-21T12:00:00Z');
const common = { timezone: 'Europe/Belgrade', locale: 'ru' as const, theme: THEME_LIGHT };
const authorized = {
  invitationStatus: 'Алекс: ✅ принят; Сэм: ⏳ ожидает',
  invitationSummary: [{ status: 'accepted' as const, count: 1 }, { status: 'pending' as const, count: 1 }],
};
function occurrence(id: number, date: string, hour: number, duration: number, extra: Partial<CalendarEvent> = {}): EventOccurrence {
  const start = new Date(`${date}T${String(hour).padStart(2, '0')}:00:00Z`);
  const event = agendaEvent({
    id, title: `Встреча ${id}`, timezone: common.timezone,
    start_at: start.toISOString(), end_at: new Date(start.getTime() + duration * 60_000).toISOString(),
    location: 'Студия <Восток> & зал 2',
    description: 'Обсудить план выпуска, проверить заметки и распределить следующие задачи. '.repeat(4),
    displayMetadata: authorized, ...extra,
  });
  return { event, occurrence_start: event.start_at, occurrence_end: event.end_at, is_exception: false };
}
const counts = [1, 2, 3, 4, 5, 7, 1];
const dense: EventOccurrence[] = counts.flatMap((count, day) =>
  Array.from({ length: count }, (_, index) => occurrence(100 + day * 10 + index, `2026-11-${16 + day}`, 7 + index, 45)),
);
dense[dense.length - 1] = occurrence(199, '2026-11-22', 10, 60, {
  title: 'Без приглашённых', location: null, description: null,
  displayMetadata: { invitationStatus: 'No invitations', invitationSummary: [] },
});
dense[dense.length - 2] = occurrence(198, '2026-11-21', 13, 45, {
  title: 'Статус без сводки', displayMetadata: { invitationStatus: 'Получатель ожидает ответа' },
});
dense[dense.length - 3] = occurrence(197, '2026-11-21', 12, 45, {
  title: 'Встреча с командой',
});
const daily = [
  occurrence(200, '2026-11-21', 0, 24 * 60, {
    all_day: 1, title: 'Очень длинное название события на весь день без дополнительных данных, чтобы проверить две строки и отступы внутри плашки. '.repeat(4),
    location: null, description: null, displayMetadata: undefined,
  }),
  occurrence(201, '2026-11-21', 0, 24 * 60, { all_day: 1, title: 'Весь день: подготовка встречи' }),
  occurrence(202, '2026-11-21', 8, 15, { title: 'Короткая встреча' }),
  occurrence(203, '2026-11-21', 9, 30, {
    title: 'Полчаса: проверить материалы',
    displayMetadata: {
      invitationStatus: 'Ваше приглашение: ✅ принято; Организатор: Алекс',
      invitationSummary: [{ status: 'accepted', count: 1 }],
      invitationSummaryScope: 'self',
    },
  }),
  occurrence(204, '2026-11-21', 10, 120, { title: 'Два часа: подробный план', location: 'ОченьДлинноеНазваниеЗданияБезПробелов'.repeat(5) }),
  occurrence(205, '2026-11-21', 10, 60, { title: 'Параллельная встреча' }),
  ...Array.from({ length: 6 }, (_, i) => occurrence(210 + i, '2026-11-21', 13, 60, { title: `Пересечение ${i + 1}` })),
];
const byDay = new Map<string, EventOccurrence[]>();
for (const item of dense) {
  const key = item.occurrence_start.slice(0, 10);
  const day = byDay.get(key) ?? [];
  day.push(item); byDay.set(key, day);
}
setSystemTime(now);
const jobs: { name: string; job: ImageRenderJob }[] = [
  { name: 'dense-week', job: weekImageJob(dense, '2026-11-16', common.timezone, common.locale, 123, undefined, { now, highlightedEventIds: new Set([150, 151]) }) },
  { name: 'day', job: { type: 'daily-agenda', userId: 123, data: mapDailyAgendaData({ ...common, occurrences: daily, dateIso: '2026-11-21' }) } },
  { name: 'month', job: { type: 'monthly-calendar', userId: 123, data: mapMonthlyCalendarData({ ...common, occurrencesByDay: byDay, year: 2026, month: 10 }) } },
];
setSystemTime();
const inspect = `(() => {
  const round = n => Math.round(n * 100) / 100;
  const rect = el => { const r = el.getBoundingClientRect(); return {x:round(r.x),y:round(r.y),width:round(r.width),height:round(r.height),right:round(r.right),bottom:round(r.bottom)}; };
  const shown = el => el && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > .5 && el.getBoundingClientRect().width > .5 && !Array.from(el.parentElement ? ancestors(el.parentElement) : []).some(parent => getComputedStyle(parent).display === 'none');
  function ancestors(el) { const values=[]; for (let node=el;node;node=node.parentElement) values.push(node);return values; }
  const visibleRect = el => {
    if (!shown(el)) return null;
    const r=el.getBoundingClientRect();
    const visible={left:r.left,right:r.right,top:r.top,bottom:r.bottom};
    for(const parent of ancestors(el.parentElement)) {
      const style=getComputedStyle(parent),clip=parent.getBoundingClientRect();
      if(/hidden|clip|scroll|auto/.test(style.overflowX)){visible.left=Math.max(visible.left,clip.left);visible.right=Math.min(visible.right,clip.right);}
      if(/hidden|clip|scroll|auto/.test(style.overflowY)){visible.top=Math.max(visible.top,clip.top);visible.bottom=Math.min(visible.bottom,clip.bottom);}
    }
    return visible.right-visible.left < .5 || visible.bottom-visible.top < .5 ? null : visible;
  };
  const fullyVisible = el => {
    const visible=visibleRect(el);
    if(!visible) return false;
    const r=el.getBoundingClientRect();
    return visible.left<=r.left+.75 && visible.right>=r.right-.75 && visible.top<=r.top+.75 && visible.bottom>=r.bottom-.75;
  };
  const canvas=document.createElement('canvas');canvas.width=canvas.height=1;
  const ctx=canvas.getContext('2d');
  const rgba=value=>{ctx.clearRect(0,0,1,1);ctx.fillStyle=value;ctx.fillRect(0,0,1,1);const c=Array.from(ctx.getImageData(0,0,1,1).data);return [c[0],c[1],c[2],c[3]/255];};
  const over=(top,bottom)=>{const a=top[3]+bottom[3]*(1-top[3]);return [0,1,2].map(i=>(top[i]*top[3]+bottom[i]*bottom[3]*(1-top[3]))/a).concat(a);};
  const luminance=color=>color.slice(0,3).map(v=>{v/=255;return v<=.04045?v/12.92:((v+.055)/1.055)**2.4;}).reduce((sum,value,i)=>sum+value*[.2126,.7152,.0722][i],0);
  const textMetric=el=>{
    const chain=ancestors(el).reverse(),style=getComputedStyle(el);
    const background=chain.reduce((bg,node)=>over(rgba(getComputedStyle(node).backgroundColor),bg),[255,255,255,1]);
    const opacity=chain.reduce((value,node)=>value*Number(getComputedStyle(node).opacity),1);
    const foreground=rgba(style.color);foreground[3]*=opacity;
    const effectiveText=over(foreground,background),a=luminance(effectiveText),b=luminance(background);
    return {text:el.textContent,class:el.className,color:style.color,fontSize:style.fontSize,effectiveOpacity:opacity,effectiveText,background,contrastRatio:(Math.max(a,b)+.05)/(Math.min(a,b)+.05)};
  };
  const violations = [];
  const roots = Array.from(document.querySelectorAll('.event-pill, .event-block:not(.event-block--overflow), .allday__item, .ev-dot'));
  const cards = roots.map(card => {
    const title = card.querySelector('.event-pill__title,.event-block__title,.allday__title,.ev-title');
    const outer = card.getBoundingClientRect();
    const css = getComputedStyle(card);
    const px = value => parseFloat(value) || 0;
    const bounds = {left:outer.left+px(css.borderLeftWidth)+px(css.paddingLeft),right:outer.right-px(css.borderRightWidth)-px(css.paddingRight),top:outer.top+px(css.borderTopWidth)+px(css.paddingTop),bottom:outer.bottom-px(css.borderBottomWidth)-px(css.paddingBottom)};
    const details = card.querySelector(':scope > .event-card-details');
    if (card.classList.contains('event-pill') && !details && outer.height >= 180 && title && title.scrollHeight > title.clientHeight + .75) {
      violations.push({kind:'spacious_plain_title_clipped',title:title.textContent,card:rect(card),titleRect:rect(title),scrollHeight:title.scrollHeight,clientHeight:title.clientHeight});
    }
    const text = details?.querySelector('.event-card-details__text');
    const compact = details?.querySelector('.event-card-details__compact');
    for (const node of card.querySelectorAll('.event-pill__inner,.event-block__heading,.event-block__meta,.allday__heading,.ev-inner')) {
      if (!shown(node)) continue;
      const r=node.getBoundingClientRect();
      if(r.right>bounds.right+.75 || r.left<bounds.left-.75 || r.bottom>bounds.bottom+.75 || r.top<bounds.top-.75) violations.push({kind:'title_or_time_outside_card',title:title?.textContent,node:node.className,card:rect(card),rect:rect(node)});
    }
    if (shown(text)) {
      const limit = details.getBoundingClientRect();
      for (const row of text.children) {
        const r=row.getBoundingClientRect();
        if(r.right>limit.right+.75 || r.bottom>limit.bottom+.75) violations.push({kind:'text_outside_details',title:title?.textContent,node:row.className,limit:rect(details),rect:rect(row)});
      }
    }
    const metadataContrast=Array.from(card.querySelectorAll('.event-card-details__row,.event-card-chip__count')).filter(node=>visibleRect(node)).map(textMetric);
    for(const metric of metadataContrast) {
      if(metric.contrastRatio<4.5) violations.push({kind:'metadata_text_contrast',title:title?.textContent,...metric});
    }
    const chips=Array.from(card.querySelectorAll('.event-card-chip'));
    const chipData=chip=>({label:chip.getAttribute('aria-label'),text:chip.textContent});
    return {title:title?.textContent ?? '',class:card.className,rect:rect(card),details:details?rect(details):null,
      mode:shown(text)?'text':shown(compact)?'icons':shown(card.querySelector('.event-block__indicators'))?'inline-icons':'none',
      invitation:card.querySelector('.event-card-details__row--invitation')?.textContent ?? null,
      allIndicators:chips.map(chipData),visibleIndicators:chips.filter(fullyVisible).map(chipData),metadataContrast};
  });
  for (const strip of document.querySelectorAll('.event-card-indicators')) {
    if(!shown(strip)) continue;
    const limit=strip.getBoundingClientRect();
    for (const chip of strip.children) {
      const r=chip.getBoundingClientRect();
      const visible=visibleRect(chip);
      if(!visible) {
        const details=strip.closest('.event-card-details__compact')?.closest('.event-card-details');
        if(details && shown(details)) {
          const box=details.getBoundingClientRect(),style=getComputedStyle(details),px=value=>parseFloat(value)||0;
          const room={left:box.left+px(style.borderLeftWidth)+px(style.paddingLeft),right:box.right-px(style.borderRightWidth)-px(style.paddingRight),top:box.top+px(style.borderTopWidth)+px(style.paddingTop),bottom:box.bottom-px(style.borderBottomWidth)-px(style.paddingBottom)};
          if(r.left>=room.left-.75 && r.right<=room.right+.75 && r.top>=room.top-.75 && r.bottom<=room.bottom+.75) violations.push({kind:'indicator_hidden_despite_available_space',limit:rect(strip),room,rect:rect(chip),label:chip.getAttribute('aria-label')});
        }
        continue;
      }
      if(visible.left>r.left+.75 || visible.right<r.right-.75 || visible.top>r.top+.75 || visible.bottom<r.bottom-.75) violations.push({kind:'partially_visible_chip',limit:rect(strip),rect:rect(chip),visible,label:chip.getAttribute('aria-label')});
    }
  }
  return {footerLists:document.querySelectorAll('.agenda-details').length,cards,violations,
    modeCounts:cards.reduce((counts,card)=>(counts[card.mode]=(counts[card.mode]??0)+1,counts),{}),
    overflowLabels:Array.from(document.querySelectorAll('.ev-overflow,.overflow-more')).map(el=>el.textContent)};
})()`;
type Metrics = { footerLists: number; cards: { title: string; invitation: string | null; allIndicators: {label: string | null; text: string | null}[] }[]; violations: unknown[]; modeCounts: Record<string, number>; overflowLabels: string[] };
interface LayoutProofResult {
  name: string;
  pngSha256: string;
  width: number;
  height: number;
  renderTimeMs: number;
  metrics: Metrics;
  data: ImageRenderJob['data'];
}
const results: LayoutProofResult[] = [];
try {
  await playwrightPool.initialize();
  for (const { name, job } of jobs) {
    const rendered = await processRenderJob(job);
    const png = join(output, `${name}.png`);
    await Bun.write(png, Buffer.from(rendered.bufferBase64, 'base64'));
    const html = getTemplate(job.type).render(job.data);
    await Bun.write(join(output, `${name}.html`), html);
    const page = await playwrightPool.acquire();
    let metrics: Metrics;
    try {
      await page.setContent(html, { waitUntil: 'load' });
      await page.evaluate('document.fonts.ready.then(() => true)');
      metrics = await page.evaluate(inspect) as Metrics;
    } finally { await playwrightPool.release(page); }
    const pngSha256 = new Bun.CryptoHasher('sha256').update(await Bun.file(png).arrayBuffer()).digest('hex');
    const row = { name, pngSha256, width: rendered.width, height: rendered.height, renderTimeMs: rendered.renderTimeMs, metrics, data: job.data };
    await Bun.write(join(output, `${name}.json`), JSON.stringify(row, null, 2));
    results.push(row);
    if(metrics.footerLists || metrics.violations.length) throw new Error(`${name}: layout violations ${JSON.stringify(metrics.violations)}`);
    if (!metrics.modeCounts.text) throw new Error(`${name}: spacious text card is missing`);
    if (name !== 'day' && !metrics.modeCounts.icons) throw new Error(`${name}: compact icon card is missing`);
    if (name === 'day' && !metrics.modeCounts['inline-icons']) throw new Error('day: short-card inline icons are missing');
    const empty = metrics.cards.find(card => card.title === 'Без приглашённых');
    if (empty && (empty.invitation || empty.allIndicators.length)) throw new Error('Known-empty invitation placeholder was rendered');
    const legacy = metrics.cards.find(card => card.title === 'Статус без сводки');
    if (legacy && legacy.allIndicators.some(chip => /Приглашённые:\s*\d/.test(chip.label ?? ''))) throw new Error('Legacy status acquired an invented count');
    console.log(JSON.stringify({ name, width: rendered.width, height: rendered.height, pngSha256, modes: metrics.modeCounts, violations: 0 }));
  }
  await Bun.write(join(output, 'adaptive-layout.json'), JSON.stringify({ passed: true, synthetic: true, renderer: 'processRenderJob', now: now.toISOString(), timezone: common.timezone, results }, null, 2));
} catch (error) {
  await Bun.write(join(output, 'adaptive-layout-failure.json'), JSON.stringify({ passed: false, renderer: 'processRenderJob', error: String(error), results }, null, 2));
  throw error;
} finally { await playwrightPool.shutdown(); }
