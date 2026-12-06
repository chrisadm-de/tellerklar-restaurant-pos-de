// Run against the web app; API responses are local fixtures, so no backend is needed:
// STAFF_URL=http://localhost:1995 CHROME=/usr/bin/google-chrome NODE_PATH=... node e2e/sidebar-persistence.mjs
// Set SHOTS to a directory to capture the preview, pinned sidebar and mobile drawer.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright-core');
const base = process.env.STAFF_URL ?? 'http://localhost:1995';
const key = 'tellerklar.sidebar.collapsed';
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome' });
if (process.env.SHOTS) await mkdir(process.env.SHOTS, { recursive: true });

async function openPage(width, options = {}) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, locale: 'en-GB', colorScheme: 'light', ...options });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    let data = [];
    if (path.endsWith('/auth/me')) data = { user: {
      id: 'sidebar-user', name: 'Alex', email: 'alex@example.test', restaurantId: 'sidebar-restaurant',
      roleName: 'OWNER', branchIds: ['sidebar-branch'],
      permissions: ['dashboard.sales.view', 'orders.create', 'tables.view', 'reservations.manage',
        'menu.view', 'kds.manage', 'customers.manage', 'customers.view', 'expenses.submit', 'reports.access', 'settings.manage'],
    } };
    else if (path.endsWith('/branches')) data = [{ id: 'sidebar-branch', name: 'Main Branch' }];
    else if (path.includes('/settings')) data = {
      restaurant: { id: 'sidebar-restaurant', name: 'Harbour Kitchen', currency: 'EUR', timezone: 'Europe/Rome' },
      branch: { id: 'sidebar-branch', name: 'Main Branch', country: 'IT' },
    };
    else if (path.includes('/notifications')) data = { data: [], unreadCount: 0, total: 0, totalPages: 0 };
    else if (path.endsWith('/orders/dues')) data = { rows: [], totalOutstanding: 0, customers: [] };
    else if (path.endsWith('/demo-info')) data = { enabled: false };
    await route.fulfill({ json: data });
  });
  await page.route('**/socket.io/**', (route) => route.abort());
  await page.goto(`${base}/customers`);
  await page.getByRole('heading', { name: 'Customers', exact: true }).waitFor();
  return { page, errors };
}

const toggle = (page) => page.locator('button[aria-controls="app-sidebar"]');
const stored = (page) => page.evaluate((key) => localStorage.getItem(key), key);
async function widthIs(page, expanded, pinned) {
  await page.waitForFunction(({ expanded, pinned }) => {
    const sidebar = document.querySelector('#app-sidebar');
    return sidebar.offsetWidth === (pinned ? 256 : 72)
      && sidebar.firstElementChild.offsetWidth === (expanded ? 256 : 72);
  }, { expanded, pinned });
}
async function leaveSidebar(page) {
  await page.mouse.move(700, 500);
  await page.locator('main').focus();
}
async function screenshot(page, name) {
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
}
try {
  for (const width of [1440, 1024]) {
    const { page, errors } = await openPage(width);
    await widthIs(page, false, false);
    assert.equal(await stored(page), null, 'a new browser starts compact');

    // The sidebar never opens by itself: hovering the rail leaves it compact.
    await page.mouse.move(35, 150);
    await page.waitForTimeout(600);
    await widthIs(page, false, false);
    assert.equal(await stored(page), null, 'hovering must not change the preference');

    // Every compact icon is a real link: one click goes to the page, no expanding first.
    const dues = page.locator('#app-sidebar').getByRole('link', { name: 'Orders', exact: true });
    await dues.hover();
    await page.waitForTimeout(400);
    await widthIs(page, false, false);
    await dues.click();
    await page.waitForURL('**/orders');
    await widthIs(page, false, false);
    await page.goto(`${base}/customers`);
    await page.getByRole('heading', { name: 'Customers', exact: true }).waitFor();

    // Keyboard focus does not open it either.
    await page.locator('#app-sidebar a[href="/customers"]').focus();
    await widthIs(page, false, false);

    // Only the toggle pins it open, and the choice survives leaving, navigating and reloading.
    await toggle(page).click();
    await leaveSidebar(page);
    await widthIs(page, true, true);
    assert.equal(await stored(page), '0');
    assert.equal(await toggle(page).getAttribute('aria-expanded'), 'true');
    await page.reload();
    await widthIs(page, true, true);
    await screenshot(page, `pinned-${width}`);
    await page.getByRole('link', { name: 'Customers', exact: true }).click();
    await page.waitForURL('**/customers');
    await widthIs(page, true, true);
    await page.reload();
    await widthIs(page, true, true);

    await toggle(page).click();
    await leaveSidebar(page);
    await widthIs(page, false, false);
    assert.equal(await stored(page), '1');
    await page.reload();
    await widthIs(page, false, false);
    await screenshot(page, `compact-${width}`);

    // Keyboard: Tab reaches the toggle; Enter pins, Space collapses.
    for (let i = 0; i < 30 && !await toggle(page).evaluate((button) => button === document.activeElement); i++) {
      await page.keyboard.press('Tab');
    }
    assert.equal(await toggle(page).evaluate((button) => button === document.activeElement), true, 'Tab reaches the pin control');
    await page.keyboard.press('Enter');
    await widthIs(page, true, true);
    await page.keyboard.press('Space');
    await widthIs(page, false, false);
    assert.equal(await stored(page), '1');
    assert.deepEqual(errors, []);
    await page.close();
    console.log(`sidebar: no auto-open, icon links, pin and reload OK at ${width}px`);
  }

  const { page, errors } = await openPage(1024, { hasTouch: true, reducedMotion: 'reduce' });
  await widthIs(page, false, false);
  await toggle(page).tap();
  await widthIs(page, true, true);
  await page.reload();
  await widthIs(page, true, true);
  for (const width of [768, 375]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.locator('#app-sidebar').isVisible(), false);
    await page.getByRole('button', { name: 'Open navigation', exact: true }).tap();
    await page.getByRole('dialog').waitFor();
    await screenshot(page, `drawer-${width}`);
    await page.getByRole('dialog').getByRole('link', { name: 'Customers', exact: true }).tap();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    assert.equal(await stored(page), '0', 'drawer navigation must not change the desktop preference');
  }
  await page.setViewportSize({ width: 1024, height: 900 });
  await widthIs(page, true, true);
  await toggle(page).tap();
  await widthIs(page, false, false);
  assert.equal(await stored(page), '1');
  assert.deepEqual(errors, []);
  await page.close();
  console.log('sidebar-persistence: touch, reduced motion and 768px/375px drawers OK');
} finally {
  await browser.close();
}
