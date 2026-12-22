// UI acceptance: screenshots, overflow, tap targets, profile switcher, declutter rules, player proof. Needs a dev
// instance (AUTH_DISABLED=true) that has some history from the last 24 hours, e.g. the four test titles requested once.
// See the README.
// Run it with Debian's Chromium (it has H.264/AAC, which Playwright's bundled Chromium lacks), e.g. in a
// container with `chromium` and `playwright-core` installed:
//   docker run --rm --network host -v $PWD/scripts:/work/s -v $PWD/screens:/out -e BASE=http://127.0.0.1:7017 -w /work <image> node s/ui-acceptance.mjs
import { chromium } from 'playwright-core';

const BASE = process.env.BASE ?? 'http://127.0.0.1:7017';
const OUT = process.env.OUT ?? '/out';
const results = [];
const check = (name, ok, note = '') => {
  results.push({ name, ok, note });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${note ? ' — ' + note : ''}`);
};

const browser = await chromium.launch({
  executablePath: '/usr/bin/chromium',
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
});
const problems = [];

async function open(width, theme, path, height = 900) {
  const ctx = await browser.newContext({ viewport: { width, height }, colorScheme: theme });
  const page = await ctx.newPage();
  page.on('console', (m) => {
    // Only poster/backdrop images that metahub does not have are tolerated; anything else is a finding.
    if (
      m.type() === 'error' &&
      !(/Failed to load resource.*404/.test(m.text()) && /metahub\.space/.test(m.location().url))
    )
      problems.push(`[${width}/${theme}] ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`[${width}/${theme}] pageerror ${e.message}`));
  await page.addInitScript((t) => {
    if (!localStorage.getItem('td-theme')) localStorage.setItem('td-theme', t);
    document.addEventListener('securitypolicyviolation', (e) =>
      console.error('CSP VIOLATION ' + e.violatedDirective + ' ' + e.blockedURI),
    );
  }, theme);
  await page.goto(BASE + path, { waitUntil: 'networkidle' });
  return { ctx, page };
}

/** Polls from Node: page.waitForFunction evaluates a string in the page, which the CSP (no unsafe-eval) forbids. */
async function until(page, fn, timeout = 40000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await page.evaluate(fn).catch(() => false)) return true;
    await page.waitForTimeout(400);
  }
  return false;
}

const overflow = (page) =>
  page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
    body: document.body.scrollWidth,
  }));

const list = await (await fetch(`${BASE}/api/requests?limit=100`)).json();
// Profile names are only shown when there is more than one profile.
const profileNames = (await (await fetch(`${BASE}/api/profiles`)).json()).profiles.map((p) => p.name);
const namePattern = new RegExp(profileNames.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'));
/** Wording that belongs to the old request path and must not appear in the UI. */
const STALE_WORDING = /\bpartial\b|\bburst|warm run|deadline/i;
const openFold = async (page, selector) => {
  if (!(await page.locator(`${selector}[open]`).count())) await page.click(`${selector} > summary`);
};
// An F1 request whose first trailer is our trimmed HLS (a lookup that missed the Apple id has none).
let f1;
for (const r of list.items.filter((x) => x.imdbId === 'tt16311594' && x.result === 'preferred')) {
  const full = await (await fetch(`${BASE}/api/requests/${r.id}`)).json();
  if (full.output?.trailerStreams?.[0]?.url?.includes('/hls/')) {
    f1 = r;
    break;
  }
}
if (!f1) throw new Error('no F1 request in the history: seed first');

const pages = [
  ['home', '/', '.rail article'],
  ['history', '/history', '#rows .hrow'],
  ['detail', `/history/${f1.id}`, '.detail-rail .tile'],
  ['insights', '/insights', '.insights h2'],
  ['settings', '/settings', '.profiles .pf'],
];
for (const width of [390, 768, 1440]) {
  for (const theme of ['dark', 'light']) {
    for (const [name, path, ready] of pages) {
      const { ctx, page } = await open(width, theme, path);
      await page.waitForSelector(ready, { timeout: 15000 });
      await page.waitForTimeout(900);
      const o = await overflow(page);
      check(
        `overflow ${name} ${width} ${theme}`,
        o.scroll <= o.client && o.body <= o.client,
        `scrollWidth ${o.scroll} <= clientWidth ${o.client}`,
      );
      if (theme === 'dark') {
        const text = await page.evaluate(() => document.body.innerText);
        check(
          `no old-path wording on ${name} ${width}`,
          !STALE_WORDING.test(text),
          text.match(STALE_WORDING)?.[0],
        );
      }
      if (name === 'settings') await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: `${OUT}/${name}-${width}-${theme}.png`, fullPage: true });
      await ctx.close();
    }
  }
}

// Home at 390 x 844: the first viewport holds the status line, the latest delivery with Play and the rail.
{
  const { ctx, page } = await open(390, 'dark', '/', 844);
  await page.waitForSelector('.rail article');
  await page.waitForTimeout(600);
  const fold = await page.evaluate(() => {
    const top = (sel) => document.querySelector(sel)?.getBoundingClientRect().top ?? Infinity;
    return {
      status: top('#status'),
      play: top('#heroPlay'),
      rail: top('.rail article .thumb'),
      h: innerHeight,
    };
  });
  check(
    'home 390x844: the rail starts in the first viewport',
    fold.rail < fold.h - 60 && fold.play < fold.rail && fold.status < fold.play,
    JSON.stringify(fold),
  );
  const status = (await page.locator('#status').textContent()).trim();
  check(
    'home: one status line (Working/Paused · ... · Index N% ready), linked to Insights',
    /^(Working|Paused)( · [^·]+)*$/.test(status) &&
      /^\/insights#/.test(await page.locator('#status').getAttribute('href')),
    status,
  );
  check(
    'home: no request headline, no range toggle, no provider popup',
    (await page.locator('#total, .period, dialog#providers, .warming').count()) === 0,
  );
  const recap = page.locator('#recap');
  check(
    'home: "Last 24 hours" summary links to Insights',
    /^Last 24 hours/.test((await recap.textContent()).trim()) &&
      (await recap.getAttribute('href')) === '/insights#coverage',
  );
  const latest = (await page.locator('.home-hero h1').textContent()).trim();
  const rail = await page.$$eval('.rail article h3', (els) => els.map((e) => e.textContent.trim()));
  check(
    'home: the rail skips the hero title and has no duplicates',
    !rail.includes(latest) && new Set(rail).size === rail.length,
    `${latest} | ${rail.join(', ')}`,
  );
  await page.screenshot({ path: `${OUT}/home-390-fold.png` });
  const chips = await page.$$eval('#issues .causes a', (els) => els.map((e) => e.getAttribute('href')));
  check(
    'home: "Worth a look" cause chips link to a filtered History',
    (await page.locator('#issues').count()) === 0 ||
      (chips.length > 0 && chips.every((h) => /^\/history\?result=[a-z-]+$/.test(h))),
    chips.join(' '),
  );
  if (chips.length) {
    await page.click('#issues .causes a >> nth=0');
    await page.waitForSelector('#rows');
    await page.waitForTimeout(600);
    const wanted = chips[0].split('result=')[1];
    const results = await page.$$eval('#rows .hrow', (els) => els.map((e) => e.dataset.result));
    check(
      'history opened from a cause chip shows that filter',
      (await page.locator('.chips.applied .chip').count()) === 1 && results.every((r) => r === wanted),
      `${wanted}: ${[...new Set(results)].join(',')}`,
    );
  }
  await ctx.close();
}

// Insights: three open sections, Activity and Advanced closed.
for (const width of [390, 1440]) {
  const { ctx, page } = await open(width, 'dark', '/insights', width < 700 ? 844 : 900);
  await page.waitForSelector('.insights h2');
  const shown = await page.evaluate(() => ({
    sections: [...document.querySelectorAll('.insights > section.insight h2')].map((e) => e.textContent),
    openFolds: document.querySelectorAll('.insights details.fold[open]').length,
    folds: [...document.querySelectorAll('.insights > details.fold .fold-title')].map((e) => e.textContent),
  }));
  check(
    `insights ${width}: at most 3 open sections by default (Coverage, Index & budget, Sources)`,
    shown.sections.length + shown.openFolds <= 3 &&
      shown.sections.join() === 'Coverage,Index & budget,Sources' &&
      shown.folds.join() === 'Activity,Advanced',
    JSON.stringify(shown),
  );
  const summary = await page.$$eval('.metrics.summary span', (els) => els.map((e) => e.textContent));
  check(
    `insights ${width}: three summary numbers (index ready, coverage, budget)`,
    summary.length === 3 && /Index ready/.test(summary[0]) && /budget today/.test(summary[2]),
    summary.join(' | '),
  );
  await ctx.close();
}

// Theme switch: dark / light / system, persisted, data-theme wins over prefers-color-scheme.
{
  const { ctx, page } = await open(1440, 'light', '/');
  const attr = () => page.evaluate(() => document.documentElement.getAttribute('data-theme'));
  await page.selectOption('#theme', 'dark');
  check(
    'theme dark sets data-theme over a light OS',
    (await attr()) === 'dark' &&
      (await page.evaluate(() => getComputedStyle(document.body).backgroundColor)) === 'rgb(12, 14, 18)',
  );
  await page.reload({ waitUntil: 'networkidle' });
  check('theme choice persists', (await attr()) === 'dark' && (await page.inputValue('#theme')) === 'dark');
  await page.selectOption('#theme', 'system');
  check(
    'theme system removes data-theme',
    (await attr()) === null && (await page.evaluate(() => localStorage.getItem('td-theme'))) === 'system',
  );
  await ctx.close();
}

// Navigation: bottom tab bar on mobile, top navigation on desktop.
{
  const m = await open(390, 'dark', '/');
  const mobile = await m.page.evaluate(() => {
    const r = document.querySelector('nav.main').getBoundingClientRect();
    return {
      top: r.top,
      h: innerHeight,
      pos: getComputedStyle(document.querySelector('nav.main')).position,
      links: [...document.querySelectorAll('nav.main a')].map((a) => a.textContent.trim()),
    };
  });
  check(
    'mobile: bottom tab bar Home/History/Insights/Settings',
    mobile.pos === 'fixed' &&
      mobile.top > mobile.h - 90 &&
      mobile.links.join() === 'Home,History,Insights,Settings',
    JSON.stringify(mobile),
  );
  await m.ctx.close();
  const d = await open(1440, 'dark', '/');
  const desktop = await d.page.evaluate(() => {
    const r = document.querySelector('nav.main').getBoundingClientRect();
    return { top: r.top, pos: getComputedStyle(document.querySelector('nav.main')).position };
  });
  check('desktop: top navigation', desktop.top < 120 && desktop.pos !== 'fixed', JSON.stringify(desktop));
  await d.ctx.close();
}

// Profile switcher.
{
  const { ctx, page } = await open(1440, 'dark', '/settings');
  await page.waitForSelector('.profiles .pf');
  const tiles = await page.$$eval('.profiles .pf:not(.add)', (els) =>
    els.map((e) => ({
      name: e.querySelector('b').textContent,
      lang: e.querySelector('small').textContent,
      checked: e.getAttribute('aria-pressed'),
      hue: e.style.getPropertyValue('--h'),
      initials: e.querySelector('.av').textContent,
    })),
  );
  check(
    'profile avatars: initials, name, language, one active',
    tiles.length >= 3 &&
      tiles.filter((t) => t.checked === 'true').length === 1 &&
      tiles.every((t) => t.initials && t.lang && t.hue),
    JSON.stringify(tiles),
  );
  check(
    'profile switcher: plain group, "+ New" outside it',
    (await page.locator('.profile-group[role="group"] .pf.add').count()) === 0 &&
      (await page.locator('.pf.add').count()) === 1,
  );
  await openFold(page, '#manage');
  check(
    'profile avatars: "+ New" tile and Delete action',
    (await page.locator('.pf.add').count()) === 1 &&
      (await page.getByRole('button', { name: /Delete “/ }).count()) === 1,
  );
  const before = await page.inputValue('#url');
  await page.click('.profiles .pf:not(.add) >> nth=1');
  await page.waitForTimeout(300);
  const after = await page.inputValue('#url');
  check(
    'switching profile changes the manifest URL',
    before !== after && /\/p\/[A-Za-z0-9_-]+\/manifest\.json$/.test(after),
    after,
  );
  await ctx.close();
}

// Tap targets: the element, or its ::after hit area, is at least 44 px high and wide at 390 px.
async function tapTargets(path, selectors, label, prepare) {
  const { ctx, page } = await open(390, 'dark', path);
  await page.waitForTimeout(900);
  if (prepare) await prepare(page);
  for (const sel of selectors) {
    const boxes = await page.$$eval(sel, (els) =>
      els
        .filter((e) => e.getClientRects().length)
        .map((e) => {
          const r = e.getBoundingClientRect();
          const after = getComputedStyle(e, '::after');
          const extra =
            after.content !== 'none' ? [parseFloat(after.width), parseFloat(after.height)] : [0, 0];
          return [Math.round(Math.max(r.width, extra[0])), Math.round(Math.max(r.height, extra[1]))];
        }),
    );
    check(
      `tap target ${label} ${sel}`,
      boxes.length > 0 && boxes.every(([w, h]) => w >= 44 && h >= 44),
      JSON.stringify(boxes.slice(0, 3)),
    );
  }
  await ctx.close();
}
await tapTargets('/', ['.rail h3 a', '.avatar', '#status', '#heroPlay', '#recap', '.arrows button'], 'home');
await tapTargets('/history', ['#filtersBtn', '#lookupBtn', '.searchbox input'], 'history');
await tapTargets('/insights', ['.period button', '.src > summary', '.insights .fold > summary'], 'insights');
await tapTargets(
  '/settings',
  ['.profiles .pf', 'input[type="checkbox"]', '#copy', '#editOrder', 'li .square', '.editor .fold > summary'],
  'settings',
  async (page) => {
    await page.waitForSelector('#editOrder');
    await page.click('#editOrder');
    await page.waitForSelector('#fallbacks');
  },
);

// History keeps clearance above the bottom tab bar; rows show the profile name; Home tiles too.
{
  const { ctx, page } = await open(390, 'dark', '/history');
  await page.waitForSelector('#rows .hrow');
  const gap = await page.evaluate(() => {
    window.scrollTo(0, document.body.scrollHeight);
    const last = [...document.querySelectorAll('#rows .hrow')].pop().getBoundingClientRect();
    return document.querySelector('nav.main').getBoundingClientRect().top - last.bottom;
  });
  check('history: bottom clearance above the tab bar', gap >= 24, `${Math.round(gap)} px`);
  const source = await page.locator('#rows .hrow .source').first().textContent();
  check(
    'history rows show the profile name only when there is more than one profile',
    profileNames.length > 1 ? namePattern.test(source) : !namePattern.test(source),
    `${profileNames.length} profiles: ${source}`,
  );
  await page.click('#filtersBtn');
  await page.waitForSelector('dialog.sheet[open]');
  const sheet = await page.evaluate(() => {
    const r = document.querySelector('dialog.sheet').getBoundingClientRect();
    return { bottom: Math.round(r.bottom), w: Math.round(r.width), ih: innerHeight, iw: innerWidth };
  });
  check(
    'history 390: Filters open as a bottom sheet with result, provider and auto-refresh',
    sheet.bottom >= sheet.ih - 1 &&
      sheet.w === sheet.iw &&
      (await page.locator('dialog.sheet select').count()) === 2 &&
      (await page.locator('dialog.sheet #auto').count()) === 1,
    JSON.stringify(sheet),
  );
  await page.screenshot({ path: `${OUT}/history-filters-390.png` });
  await page.selectOption('dialog.sheet select[aria-label="Result"]', 'preferred');
  await page.click('dialog.sheet .primary');
  await page.waitForTimeout(700);
  check(
    'history: an applied filter shows as a clearable chip and counts on the Filters button',
    (await page.locator('.chips.applied .chip').count()) === 1 &&
      /1/.test(await page.locator('#filtersBtn .count').textContent()),
  );
  await page.click('.chips.applied .chip');
  await page.click('#lookupBtn');
  await page.waitForSelector('dialog[open] input[aria-label="IMDb ID to look up"]');
  check('history: "+ Look up" opens a dialog', true);
  await page.screenshot({ path: `${OUT}/history-lookup-390.png` });
  await page.keyboard.press('Escape');
  await ctx.close();
  const home = await open(1440, 'dark', '/');
  await home.page.waitForSelector('.rail article');
  const tile = await home.page.locator('.rail article .info').first().textContent();
  check(
    'home tiles show the profile name only when there is more than one profile',
    profileNames.length > 1 ? namePattern.test(tile) : !namePattern.test(tile),
    `${profileNames.length} profiles: ${tile}`,
  );
  await home.ctx.close();
}

// Settings: two-line names, save bar only when dirty (mobile), "+ New" asks before discarding changes.
{
  const { ctx, page } = await open(390, 'dark', '/settings');
  await page.waitForSelector('.profiles .pf');
  const names = await page.$$eval('.profiles .pf:not(.add) b', (els) =>
    els.map((e) => ({
      title: e.closest('.pf').getAttribute('title'),
      clamp: getComputedStyle(e).webkitLineClamp,
      h: e.getBoundingClientRect().height,
    })),
  );
  check(
    'profile names clamp to two lines and carry a title',
    names.every((n) => n.title && n.clamp === '2'),
    JSON.stringify(names),
  );
  check('mobile save bar hidden while clean', !(await page.locator('.save').first().isVisible()));
  await openFold(page, '#manage');
  const dirtyInput = page.locator('#manage input[aria-label="Profile name"]');
  await dirtyInput.fill('Dirty ' + Date.now()).catch(() => {});
  await page.waitForTimeout(200);
  const visible = await page.locator('.save').first().isVisible();
  let dialogs = 0;
  page.on('dialog', (d) => {
    dialogs += 1;
    d.dismiss();
  });
  await page.click('.pf.add');
  await page.waitForTimeout(300);
  check(
    '"+ New" with unsaved changes asks for confirmation',
    visible && dialogs === 1,
    `save bar visible: ${visible}, confirms: ${dialogs}`,
  );
  await ctx.close();
}

// Text log viewer: sections, markers, toggles, full screen, no horizontal overflow; screenshots at 390 and 1440.
for (const width of [390, 1440]) {
  const { ctx, page } = await open(width, 'dark', `/history/${f1.id}`, width < 700 ? 844 : 900);
  await page.waitForSelector('.detail-rail .tile');
  await openFold(page, '#technical');
  await page.waitForSelector('#log > .logbody');
  const headings = await page.$$eval('#log > .logbody h4', (els) => els.map((e) => e.textContent));
  check(
    `log viewer ${width}: five sections in order`,
    headings.join() === 'Request,Providers,Candidates,Selection,Result',
    headings.join(),
  );
  const markers = await page.$$eval('#log > .logbody .mk', (els) =>
    els.map((e) => e.textContent.trim()).filter(Boolean),
  );
  check(
    `log viewer ${width}: selected lines carry a text marker`,
    markers.some((m) => /selected/.test(m)),
    markers.slice(0, 4).join(' | '),
  );
  const droppedBefore = await page.locator('#log > .logbody .tone-dropped').count();
  await page
    .getByRole('button', { name: /Show dropped/ })
    .first()
    .click();
  const droppedAfter = await page.locator('#log > .logbody .tone-dropped').count();
  check(
    `log viewer ${width}: "Show dropped" reveals dropped lines`,
    droppedBefore === 0 && droppedAfter > 0,
    `${droppedBefore} -> ${droppedAfter}`,
  );
  await page.getByRole('button', { name: 'Wrap', exact: true }).first().click();
  check(`log viewer ${width}: Wrap toggles`, (await page.locator('#log > .logbody.nowrap').count()) === 1);
  await page.getByRole('button', { name: 'Wrap', exact: true }).first().click();
  const o = await overflow(page);
  check(
    `log viewer ${width}: no horizontal page overflow`,
    o.scroll <= o.client && o.body <= o.client,
    `scrollWidth ${o.scroll} <= ${o.client}`,
  );
  const linkInfo = await page.$$eval('#log > .logtools a', (els) => els.map((e) => e.getAttribute('href')));
  check(
    `log viewer ${width}: Download and raw log.txt links`,
    linkInfo.length === 2 && linkInfo.every((h) => /\/log\.txt$/.test(h)),
    linkInfo.join(),
  );
  await page.locator('#log').scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${OUT}/log-viewer-${width}.png` });
  await page.getByRole('button', { name: /Full screen/ }).click();
  await page.waitForSelector('dialog.logdlg[open]');
  const full = await page.evaluate(() => {
    const r = document.querySelector('dialog.logdlg').getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), iw: innerWidth, ih: innerHeight };
  });
  check(
    `log viewer ${width}: full screen dialog fills the viewport`,
    full.w === full.iw && full.h === full.ih,
    JSON.stringify(full),
  );
  await page.screenshot({ path: `${OUT}/log-viewer-full-${width}.png` });
  await page.keyboard.press('Escape');
  check(
    `log viewer ${width}: Escape closes the full screen view`,
    (await page.locator('dialog.logdlg[open]').count()) === 0,
  );
  await ctx.close();
}

// Settings: compact preferences, grouped providers without discovery, Advanced closed.
{
  const { ctx, page } = await open(390, 'dark', '/settings', 844);
  await page.waitForSelector('.profiles .pf');
  const layout = await page.evaluate(() => {
    const top = (sel) => Math.round(document.querySelector(sel)?.getBoundingClientRect().top ?? -1);
    return {
      profiles: top('.profiles'),
      url: top('#url'),
      fields: top('#preferences .fields'),
      sources: top('#sources'),
      h: innerHeight,
    };
  });
  check(
    'settings 390: switcher, manifest URL, then language/quality/max trailers',
    layout.profiles < layout.url && layout.url < layout.fields && layout.fields < layout.sources,
    JSON.stringify(layout),
  );
  check(
    'settings: fallback order as a one-line summary with "Edit order"',
    /→|Off|no languages/.test(await page.locator('#fallbackOrder').textContent()) &&
      (await page.locator('#fallbacks').count()) === 0,
  );
  check(
    'settings: "Series: latest season first" toggle',
    (await page.locator('#latestSeasonFirst').count()) === 1,
  );
  const groups = await page.$$eval('#sources h3.group', (els) => els.map((e) => e.textContent));
  check('settings: providers grouped (Core first)', groups[0] === 'Core', groups.join(' | '));
  check(
    'settings: no KinoCheck or TMDB discovery rows',
    (await page.locator('[data-provider="kinocheck"], [data-provider="tmdb"]').count()) === 0 &&
      !/KinoCheck|TMDB/.test(await page.locator('#sources').innerText()),
  );
  check(
    'settings: Advanced (addons, output, overrides) is closed',
    (await page.locator('#advanced[open]').count()) === 0 &&
      (await page.locator('#advanced #addons, #advanced #output, #advanced #overrides').count()) === 3,
  );
  await page.screenshot({ path: `${OUT}/settings-390-fold.png` });
  await ctx.close();
}

// Generic addons: per-addon stats and the YouTube-only hint.
{
  const { ctx, page } = await open(390, 'dark', '/settings');
  await page.waitForSelector('#advanced');
  await openFold(page, '#advanced');
  await page.waitForSelector('#addons');
  const rows = await page.$$eval('.addon-row .addon-stat', (els) => els.map((e) => e.textContent.trim()));
  const configured = await page.locator('.addon-row').count();
  check(
    'settings: every configured addon shows its 7-day stats line',
    rows.length === configured && rows.every((t) => /^(Last 7 days: |No runs)/.test(t)),
    configured ? rows.join(' | ') : 'no addon configured',
  );
  const hints = await page.$$eval('.addon-hint', (els) => els.map((e) => e.textContent.trim()));
  console.log('addon hints:', JSON.stringify(hints));
  check(
    'settings: YouTube-only hint wording',
    hints.every((h) => /only returns YouTube links – it adds latency but no playable trailers/.test(h)),
  );
  await page.locator('#addons').scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${OUT}/addons-390.png` });
  await ctx.close();
}

// Insights page: no horizontal overflow at 390 px with every fold open, the test-alert button records (nothing is
// configured to send).
for (const width of [390, 1440]) {
  const { ctx, page } = await open(width, 'dark', '/insights', width < 700 ? 844 : 900);
  await page.waitForSelector('.insights h2');
  await page.waitForTimeout(800);
  check(`insights ${width}: range toggle`, (await page.locator('.period button').count()) === 3);
  await page.screenshot({ path: `${OUT}/insights-${width}-fold.png` });
  await openFold(page, '#activity');
  await openFold(page, '#advanced');
  for (const row of await page.locator('.src').all()) await row.locator('summary').click();
  const o = await overflow(page);
  check(
    `insights ${width}: no horizontal page overflow with everything open`,
    o.scroll <= o.client && o.body <= o.client,
    `scrollWidth ${o.scroll} <= ${o.client}`,
  );
  await page.screenshot({ path: `${OUT}/insights-${width}-open.png`, fullPage: true });
  if (width === 390) {
    await page.click('#testAlert');
    await page.waitForTimeout(600);
    check(
      'insights: "Send test alert" records an alert',
      (await page.locator('[aria-label="Last alerts"] li').count()) >= 1,
    );
  }
  await ctx.close();
}

// Player: F1 #1 (our trimmed HLS) and a Filmstarts MP4.
async function playerRun(label, selector, width, expectHls) {
  const { ctx, page } = await open(width, 'dark', `/history/${f1.id}`, width < 700 ? 844 : 900);
  await page.waitForSelector('.detail-rail .tile');
  await page.click(selector);
  await page.waitForSelector('#player[open]');

  if (expectHls) {
    await until(page, () => document.querySelector('#proof')?.dataset.audioLang === 'de');
  }
  await until(
    page,
    () => {
      const v = document.querySelector('#player video');
      return !!v && v.currentTime > 2;
    },
    45000,
  );
  const state = await page.evaluate(() => {
    const v = document.querySelector('#player video');
    const p = document.querySelector('#proof');
    return {
      currentTime: v.currentTime,
      paused: v.paused,
      w: v.videoWidth,
      h: v.videoHeight,
      src: v.currentSrc.slice(0, 80),
      engine: v.dataset.engine,
      proof: p?.textContent,
      lang: p?.dataset.audioLang,
      name: p?.dataset.audioName,
      level: p?.dataset.height,
      facts: document.querySelector('#player .facts')?.textContent,
    };
  });

  console.log(label, JSON.stringify(state));
  await page.screenshot({ path: `${OUT}/player-${label}-${width}.png` });
  check(
    `${label}: playback advances (currentTime > 2)`,
    state.currentTime > 2 && state.w > 0,
    `${state.currentTime.toFixed(1)} s, ${state.w}x${state.h}`,
  );
  if (expectHls) {
    check(
      `${label}: hls.js reports audio track language de`,
      state.engine === 'hls.js' && state.lang === 'de',
      `${state.name} (${state.lang}); ${state.proof}`,
    );
  } else {
    check(`${label}: MP4 proof shows the video size`, /\d+×\d+/.test(state.proof ?? ''), state.proof);
  }
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  check(`${label}: Escape closes the player`, (await page.locator('#player[open]').count()) === 0);
  const stopped = await page.evaluate(() => {
    const v = document.querySelector('#player video');
    return { src: v.getAttribute('src'), paused: v.paused };
  });
  check(`${label}: playback is stopped on close`, stopped.paused && !stopped.src);
  await ctx.close();
  return state;
}
await playerRun('f1-hls', '.detail-rail .tile:nth-child(1) .thumb', 1440, true);
await playerRun('f1-hls', '#mainPlay', 390, true);
{
  const { ctx, page } = await open(1440, 'dark', `/history/${f1.id}`);
  await page.waitForSelector('.detail-rail .tile');
  const providers = await page.$$eval('.detail-rail .tile', (els) => els.map((e) => e.dataset.provider));
  check('detail page has a Filmstarts MP4 tile to play', providers.includes('webedia'), providers.join());
  await ctx.close();
}
await playerRun('f1-mp4-filmstarts', '.detail-rail .tile[data-provider="webedia"] .thumb', 1440, false);
await playerRun('f1-mp4-filmstarts', '.detail-rail .tile[data-provider="webedia"] .thumb', 390, false);

check(
  'no console errors or CSP violations in any run',
  problems.length === 0,
  problems.slice(0, 5).join(' | '),
);
await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
