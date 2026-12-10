// Production regression: STAFF_URL=http://localhost:3055 CHROME=/usr/bin/google-chrome
// NODE_PATH=/path/to/playwright-core/node_modules node e2e/csp-nonce.mjs
// Optional SHOTS captures actual rendered screens. API data is synthetic.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer, request as httpRequest } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { installFixtures } from './csp-fixtures.mjs';

const { chromium } = createRequire(import.meta.url)('playwright-core');
const upstream = process.env.STAFF_URL ?? 'http://localhost:3055';
const upgradedSockets = new Set();
// Forward the public host/protocol as a reverse proxy does. Enforcement is
// applied ONLY here; no application flag enables it in production.
const proxy = createServer((req, res) => {
  const headers = { ...req.headers, 'accept-encoding': 'identity', 'x-forwarded-host': req.headers.host, 'x-forwarded-proto': 'http' };
  delete headers['x-csp-test-enforce'];
  delete headers['x-csp-test-probe'];
  const request = httpRequest(new URL(req.url, upstream), { method: req.method, headers }, response => {
    const outgoing = { ...response.headers };
    if (req.headers['x-csp-test-enforce'] === '1' && outgoing['content-security-policy-report-only']) {
      outgoing['content-security-policy'] = outgoing['content-security-policy-report-only'];
      delete outgoing['content-security-policy-report-only'];
    }
    if (req.headers['x-csp-test-probe'] === '1' && outgoing['content-type']?.includes('text/html')) {
      delete outgoing['content-length'];
      delete outgoing.etag;
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        // A parser-inserted script is untrusted. A debugger-injected script can
        // inherit trust and would not be a meaningful strict-dynamic regression.
        const html = Buffer.concat(chunks).toString().replace('</body>', '<script>window.cspProbeExecuted = true</script></body>');
        res.writeHead(response.statusCode, outgoing);
        res.end(html);
      });
    } else {
      res.writeHead(response.statusCode, outgoing);
      response.pipe(res);
    }
  });
  request.on('error', () => { res.writeHead(502); res.end('Test upstream unavailable'); });
  req.pipe(request);
});
proxy.on('upgrade', (req, socket) => {
  upgradedSockets.add(socket);
  socket.on('close', () => upgradedSockets.delete(socket));
  socket.on('error', () => socket.destroy());
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.write(Buffer.from([0x81, 4, ...Buffer.from('pong')]));
  socket.end(Buffer.from([0x88, 0]));
});
await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${proxy.address().port}`;
let browser;
const paths = ['/login', '/pos', '/docs', '/order/csp-fixture', '/kiosk/csp-fixture', '/customer-display?t=csp-fixture'];
const getNonce = csp => csp.match(/'nonce-([^']+)'/)?.[1];

try {
  const nonces = new Set();
  for (const path of paths) {
    const response = await fetch(base + path, { headers: { 'x-csp-nonce': 'client-chosen', 'content-security-policy': "script-src 'nonce-client-chosen'" } });
    assert.equal(response.status, 200, path);
    const csp = response.headers.get('content-security-policy-report-only');
    assert.ok(csp, `${path}: report-only policy`);
    const nonce = getNonce(csp);
    assert.match(nonce, /^[A-Za-z0-9+/]{22}==$/);
    assert.ok(!nonces.has(nonce), 'fresh nonce on each response');
    nonces.add(nonce);
    assert.equal(response.headers.get('content-security-policy'), null, 'deployed policy stays report-only');
    assert.match(response.headers.get('cache-control'), /no-store/, 'nonced HTML must not be shared-cached');
    assert.doesNotMatch(csp, /upgrade-insecure-requests|unsafe-eval|client-chosen/);
    assert.match(csp, /report-uri \/csp-report/);
    const html = await response.text();
    const scripts = [...html.matchAll(/<script\b([^>]*)>/g)];
    assert.ok(scripts.length > 0, `${path}: application scripts exist`);
    for (const [, attributes] of scripts) assert.ok(attributes.includes(`nonce="${nonce}"`), `${path}: every initial script must match the response nonce`);
    console.log(`${path}: ${scripts.length}/${scripts.length} script nonces match, uncached HTML`);
  }
  const first = await fetch(base + '/login');
  const second = await fetch(base + '/login');
  assert.notEqual(getNonce(first.headers.get('content-security-policy-report-only')), getNonce(second.headers.get('content-security-policy-report-only')), 'repeat requests also renew the nonce');
  const asset = (await second.text()).match(/src="([^" ]*\/_next\/static\/[^" ]+\.js)"/)[1];
  const assetResponse = await fetch(new URL(asset, base));
  assert.match(assetResponse.headers.get('cache-control'), /immutable/);
  assert.equal(assetResponse.headers.get('content-security-policy-report-only'), null);

  browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome' });
  if (process.env.SHOTS) await mkdir(process.env.SHOTS, { recursive: true });
  for (const enforce of [false, true]) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-GB', colorScheme: 'dark', extraHTTPHeaders: enforce ? { 'x-csp-test-enforce': '1' } : {} });
    context.setDefaultTimeout(15000);
    await installFixtures(context);
    await context.addInitScript(() => {
      localStorage.setItem('nodedr-locale', 'en');
      localStorage.setItem('theme', 'dark');
      window.cspViolations = [];
      window.printCalls = 0;
      window.print = () => { window.printCalls++; };
      document.addEventListener('securitypolicyviolation', e => {
        if (e.target?.ownerDocument && e.target.ownerDocument !== document) return;
        window.cspViolations.push({ directive: e.effectiveDirective, disposition: e.disposition, blocked: e.blockedURI === 'inline' ? 'inline' : 'resource' });
      });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const clean = async label => {
      await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 50)));
      assert.deepEqual(await page.evaluate(() => window.cspViolations), [], `${label}: legitimate page violates CSP`);
      assert.deepEqual(errors, [], `${label}: browser exceptions`);
      console.log(`${enforce ? 'enforced' : 'report-only'}: ${label}, no violations`);
    };
    const shot = async name => { if (process.env.SHOTS && enforce) await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` }); };

    await page.goto(base + '/login');
    await page.locator('input[type="password"]').fill('test-only-password');
    await page.getByRole('button', { name: /show password/i }).click();
    assert.equal(await page.locator('input[type="password"]').count(), 0);
    await page.getByRole('button', { name: /hide password/i }).click();
    assert.equal(await page.locator('input[type="password"]').count(), 1);
    assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), true);
    let loginAttempts = 0;
    page.on('request', request => { if (request.method() === 'POST' && request.url().endsWith('/auth/login')) loginAttempts++; });
    await page.locator('#email').fill('alex@example.test');
    await page.locator('#password').fill('x');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.locator('#password-error').waitFor();
    assert.equal(loginAttempts, 0, 'jitless Zod still rejects an invalid login before any API request');
    await page.locator('#password').fill('test-only-password');
    await page.locator('#password-error').waitFor({ state: 'hidden' });
    await clean('login and theme');
    await shot('login-dark');

    await page.goto(base + '/order/csp-fixture');
    await page.getByLabel("What's your name?").fill('Guest');
    await page.getByRole('button', { name: 'Continue to menu' }).click();
    await page.getByText('Tomato pasta', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Add Tomato pasta', exact: true }).click();
    await clean('QR menu interaction');
    await shot('qr-menu');

    await page.goto(base + '/kiosk/csp-fixture');
    await page.getByRole('button', { name: /Touch the screen to start/i }).click();
    await page.getByRole('button', { name: /eat here/i }).click();
    await page.getByText('Tomato pasta', { exact: true }).waitFor();
    await clean('kiosk menu');
    await page.waitForFunction(async () => (await navigator.serviceWorker.getRegistration('/kiosk/'))?.active);

    await page.goto(base + '/customer-display?t=csp-fixture');
    await page.locator('[data-screen="order"]').getByText('Tomato pasta').waitFor();
    await clean('customer display');
    await shot('customer-display');

    await page.goto(base + '/customers');
    await page.getByRole('heading', { name: 'Customers', exact: true }).waitFor();
    await page.locator('#app-sidebar a[href="/orders"]').click();
    await page.waitForURL('**/orders');
    await clean('staff client navigation');
    const socket = await page.evaluate(() => new Promise((resolve, reject) => {
      const ws = new WebSocket(location.origin.replace('http', 'ws') + '/csp-ws');
      ws.onmessage = e => { resolve(e.data); ws.close(); };
      ws.onerror = () => reject(new Error('websocket failed'));
    }));
    assert.equal(socket, 'pong');
    await clean('LAN websocket');

    await page.evaluate(() => { const frame = document.createElement('iframe'); frame.id = 'csp-frame'; frame.src = '/customer-display?t=csp-fixture'; document.body.append(frame); });
    await page.frameLocator('#csp-frame').locator('[data-screen="order"]').getByText('Tomato pasta').waitFor();
    await clean('same-origin display frame');
    await page.route('**/api/v1/auth/me', route => route.fulfill({ status: 401, json: { message: 'Not signed in' } }));
    await page.goto(base + '/');
    await page.evaluate(() => { window.cspNavigationMarker = true; });
    await page.locator('a[href="/docs"]').click();
    await page.waitForURL('**/docs');
    assert.equal(await page.evaluate(() => window.cspNavigationMarker), true, 'docs navigation stays in the original document');
    await page.unroute('**/api/v1/auth/me');
    await page.locator('iframe').scrollIntoViewIfNeeded();
    await page.frameLocator('iframe').getByText('Walkthrough frame').waitFor();
    await clean('documentation video frame');

    await page.goto(base + '/team?tab=payroll');
    await page.getByRole('button', { name: /Finalized/ }).click();
    const popupPromise = page.waitForEvent('popup');
    await page.getByRole('button', { name: 'Print salary slip', exact: true }).click();
    const popup = await popupPromise;
    await popup.getByText('Alex', { exact: true }).waitFor();
    await popup.waitForFunction(() => window.printCalls === 1, null, { timeout: 5000 });
    assert.equal(await popup.locator('script').count(), 0, 'payslip does not inject an inline print script');
    await popup.close();
    await clean('payroll print popup');

    await page.setExtraHTTPHeaders({ ...(enforce ? { 'x-csp-test-enforce': '1' } : {}), 'x-csp-test-probe': '1' });
    const [reportResponse] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith('/csp-report') && r.request().method() === 'POST'),
      page.goto(base + '/login'),
    ]);
    await page.waitForFunction(() => window.cspViolations.length > 0);
    assert.equal(await page.evaluate(() => window.cspProbeExecuted === true), !enforce);
    assert.equal(reportResponse.status(), 204, 'browser report reaches the real receiver');
    assert.ok((await page.evaluate(() => window.cspViolations)).some(v => v.directive === 'script-src-elem' && v.disposition === (enforce ? 'enforce' : 'report')));
    console.log(`CSP ${enforce ? 'controlled enforcement' : 'report-only'}: hydration, theme, QR, kiosk, display, navigation, frames, websocket, printing and reports OK`);
    await context.close();
  }
  console.log('csp-nonce: OK (production build through HTTP reverse proxy; synthetic API data)');
} catch (error) {
  for (const context of browser?.contexts() ?? []) {
    for (const page of context.pages()) {
      console.error('Failed page:', page.url());
      console.error((await page.locator('body').innerText().catch(() => '')).slice(0,1800));
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/failure.png` }).catch(() => {});
    }
  }
  throw error;
} finally {
  await browser?.close();
  for (const socket of upgradedSockets) socket.destroy();
  proxy.closeAllConnections();
  await new Promise(resolve => proxy.close(resolve));
}
