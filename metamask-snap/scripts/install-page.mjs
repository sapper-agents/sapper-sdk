// Drives the site's /snap page in headless Chromium: once with no wallet, once with a stand-in
// MetaMask provider announced over EIP-6963, and checks the exact wallet_requestSnaps call.
// node scripts/install-page.mjs <base-url> <out-dir>
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const [base = 'http://127.0.0.1:5213', outDir = 'screenshots'] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });

const standIn = () => {
  window.__requests = [];
  const provider = {
    async request(args) {
      window.__requests.push(args);
      if (args.method === 'wallet_getSnaps') return {};
      if (args.method === 'wallet_requestSnaps') {
        await new Promise((r) => setTimeout(r, 300));
        return { 'npm:@sapper-agents/snap': { id: 'npm:@sapper-agents/snap', version: '0.1.0', enabled: true, blocked: false } };
      }
      throw Object.assign(new Error('unsupported'), { code: 4200 });
    },
  };
  const announce = () =>
    window.dispatchEvent(
      new CustomEvent('eip6963:announceProvider', {
        detail: Object.freeze({ info: { uuid: 'test', name: 'MetaMask', icon: 'data:,', rdns: 'io.metamask' }, provider }),
      }),
    );
  window.addEventListener('eip6963:requestProvider', announce);
};

const browser = await chromium.launch({ headless: true });
try {
  const plain = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await plain.goto(`${base}/snap`, { waitUntil: 'networkidle' });
  await plain.getByText('Snaps run in the MetaMask browser extension').waitFor();
  await plain.screenshot({ path: join(outDir, 'site-snap-no-wallet.png') });

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(standIn);
  const page = await context.newPage();
  await page.goto(`${base}/snap`, { waitUntil: 'networkidle' });
  const button = page.getByRole('button', { name: 'Add to MetaMask' });
  await button.waitFor();
  await page.screenshot({ path: join(outDir, 'site-snap.png') });
  await button.click();
  await page.getByText('Installed, version 0.1.0').waitFor();
  await page.screenshot({ path: join(outDir, 'site-snap-installed.png') });

  const requests = await page.evaluate(() => window.__requests);
  assert.deepEqual(requests, [
    { method: 'wallet_getSnaps' },
    { method: 'wallet_requestSnaps', params: { 'npm:@sapper-agents/snap': {} } },
  ]);

  await page.goto(`${base}/docs#metamask`, { waitUntil: 'networkidle' });
  await page.evaluate(() => window.scrollTo(0, document.getElementById('metamask').getBoundingClientRect().top + window.scrollY - 96));
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(outDir, 'site-docs-metamask.png') });

  const phone = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await phone.goto(`${base}/snap`, { waitUntil: 'networkidle' });
  const overflow = await phone.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.equal(overflow, 0, 'no horizontal scroll on a phone');
  await phone.screenshot({ path: join(outDir, 'site-snap-phone.png'), fullPage: true });
  console.log('install page: no-wallet, ready, installed and phone states pass; request params match');
} finally {
  await browser.close();
}
