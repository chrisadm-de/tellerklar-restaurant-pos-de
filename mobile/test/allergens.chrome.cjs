// Allergen projections in the standalone POS with real IndexedDB and the actual cart/options UI.
// Run with playwright-core installed and CHROME pointing to the Chromium executable.
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const { chromium } = require('playwright-core');

const base = 'http://127.0.0.1:1995';
const root = join(__dirname, '../www/pos');
const dish = { id: 'soup', name: 'Soup', categoryId: 'lunch', price: 30, taxRate: 0, pausedUntil: null, sellOffline: true };
const snapshot = {
  generatedAt: '2026-11-25T09:00:00Z', user: { id: 'server-user' },
  branch: { id: 'br1', name: 'Lunch', taxMode: 'INCLUSIVE' },
  restaurant: { currency: 'GBP', timezone: 'Europe/London', upiVpa: 'lunch@bank' }, floors: [],
  categories: [{ id: 'lunch', name: 'Lunch' }], items: [dish],
};

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome' });
  try {
    const page = await browser.newPage({ viewport: { width: 430, height: 932 }, locale: 'en-GB' });
    page.setDefaultTimeout(5000);
    const failures = [];
    page.on('pageerror', (error) => failures.push(error.message));
    let paused = false;
    let fullSnapshots = 0;
    await page.route(base + '/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/blank') return route.fulfill({ contentType: 'text/html', body: '<html></html>' });
      if (path.startsWith('/api/')) {
        let json = {};
        if (path.endsWith('/setup-status')) json = { isSetup: true };
        if (path.endsWith('/branches')) json = [snapshot.branch];
        if (path.endsWith('/snapshot')) { fullSnapshots++; json = snapshot; }
        if (path.endsWith('/server-info')) json = { product: 'tellerklar', capabilities: {} };
        if (path.endsWith('/menu-pauses')) {
          assert.equal(new URL(route.request().url()).searchParams.get('branchId'), 'br1');
          json = paused ? [{ id: 'soup', pausedUntil: '2026-11-25T12:00:00Z' }] : [];
        }
        return route.fulfill({ json });
      }
      const file = join(root, path);
      const contentType = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html';
      try { await route.fulfill({ contentType, body: await readFile(file) }); }
      catch { await route.fulfill({ status: 404 }); }
    });
    await page.clock.install({ time: new Date('2026-11-25T09:00:00Z') });
    await page.goto(base + '/blank');
    await page.evaluate(async (snap) => {
      const { kv } = await import('/lib/store.js');
      await kv.setMany([['snapshot', snap], ['branchId', snap.branch.id], ['serverBase', location.origin]]);
    }, snapshot);
    const synced = page.waitForResponse((r) => r.url().includes('/heartbeat'));
    await page.goto(base + '/index.html');
    await synced;
    const add = page.locator('[data-add="soup"]');
    await add.waitFor();


    await add.click();
    await page.locator('#cartbtn').click();
    await page.getByRole('heading', { name: 'Cart', exact: true }).waitFor();
    assert.equal(await page.locator('.allergen-note').count(), 0);
    await page.locator('[data-close]').click();
    const evidence = state => ({ enabled: true, complete: true, capturedAt: new Date().toISOString(), results: [{ code: 'milk', name: 'Milk', state }], legacyWarnings: [] });
    const enriched = { ...snapshot, items: [{ ...dish, allergenInformation: evidence('DECLARED_ABSENT'), options: [{ id: 'extra', name: 'Extras', min: 0, max: 1, choices: [{ id: 'cream', name: 'Cream', price: 2, allergenInformation: evidence('PRESENT') }] }] }] };
    Object.assign(snapshot, enriched);
    await page.evaluate(async snap => (await import('/lib/store.js')).kv.set('snapshot', snap), enriched);
    await page.reload();
    await add.click();
    await page.getByRole('heading', { name: 'Soup', exact: true }).waitFor();
    const sheet = page.locator('#sheet');
    assert.match(await sheet.innerText(), /confirm with staff/);
    assert.doesNotMatch(await sheet.innerText(), /Milk: Contains/);
    await page.locator('[data-g="extra"]').check();
    assert.match(await sheet.innerText(), /Milk: Contains/);
    await page.locator('#oadd').click();
    await page.locator('#cartbtn').click();
    await page.getByRole('heading', { name: 'Cart', exact: true }).waitFor();
    assert.match(await sheet.innerText(), /Milk: Contains/);
    assert.deepEqual(failures, []);
    if (process.env.ALLERGEN_SCREENSHOT) await page.screenshot({ path: process.env.ALLERGEN_SCREENSHOT });
    console.log('Mobile allergen browser checks passed: feature-off cart, selected options, saved warnings.');
  } finally { await browser.close(); }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
