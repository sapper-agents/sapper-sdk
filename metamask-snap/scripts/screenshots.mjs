// Renders the UI trees saved by test/screens.snap.test.tsx into 1440x900 PNGs, in a light frame
// laid out like a wallet confirmation, and copies each panel's text beside them. The frame is ours; the
// content is exactly what the Snap returned. With a panel path, also writes the watched panel alone at
// 2x for the website.
// node scripts/screenshots.mjs <ui-dir> <out-dir> [panel.png]
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright-core';

const [uiDir = '/tmp/sapper-snap-ui', outDir = 'screenshots', panel] = process.argv.slice(2);

// `home` is the build's home chain, saved with each screen: its network name and settlement asset.
const captions = (home) => ({
  watched: ['See whether Sapper watches a contract before you sign.', `Pot balance, bounty prices and bounties paid, read on ${home.network} through MetaMask.`],
  'empty-pot': ['An empty pot is flagged.', `Sapper holds new scans of a contract until its owner adds ${home.asset}.`],
  'not-watched': ['Unwatched contracts say so.', 'Upgradeable contracts show when their code last changed.'],
  'opted-out': ['Opt-outs are on the record.', 'The panel shows when the owner opted in, and that they have since opted out.'],
  'other-network': ['Quiet on other networks.', `This Snap reads Sapper's contracts on ${home.network}. Elsewhere it reads nothing.`],
});

const HYPERLIQUID = {
  'approve-agent': [
    'See what an API wallet can do before you approve it.',
    "MetaMask shows the address, its expiry and what Hyperliquid's docs say an API wallet can sign. Decoded on your device.",
  ],
  'approve-agent-named': ['Named wallets, with the one they replace.', 'A named approval shows its name, its expiry and which existing API wallet it removes.'],
  'builder-fee': ['A builder fee, with its ceiling.', 'The builder and the most it can charge on your orders, read from the request.'],
  'spot-send': ['Transfers show where funds go.', 'The destination, the amount and the token ID, before you sign.'],
  'staking-link': ['Permanent links say so.', "Linking a staking account carries Hyperliquid's own statement of what the staking account can then move."],
  'multi-sig': ['Multi-sig signers see the account they sign for.', 'The multi-sig account and the user who sends the action, beside the action itself.'],
  'exchange-action': ['A hash is named as a hash.', 'Orders and cancels arrive as a hash. The panel says so in one line and guesses nothing.'],
  'corewriter-spot-send': ['CoreWriter calls, decoded.', 'A HyperEVM transaction to CoreWriter shows the HyperCore action it requests, with the token named by HyperCore.'],
  'corewriter-api-wallet': ['Contracts can add API wallets too.', 'An API wallet added through CoreWriter gets the same plain reading as one approved in the app.'],
};

const esc = (s) => String(s).replace(/[&<>"]/gu, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const hue = (a) => parseInt(a.slice(2, 8), 16) % 360;

function html(node) {
  if (node === null || node === undefined || node === false || node === true) return '';
  if (typeof node === 'string') return esc(node);
  if (Array.isArray(node)) return node.map(html).join('');
  const { type, props } = node;
  const kids = html(props.children);
  switch (type) {
    case 'Box':
      return `<div class="box">${kids}</div>`;
    case 'Section':
      return `<div class="section">${kids}</div>`;
    case 'Heading':
      return `<h3 class="heading ${props.size ?? 'md'}">${kids}</h3>`;
    case 'Text':
      return `<p class="text ${props.color ?? ''} ${props.size ?? ''}">${kids}</p>`;
    case 'Link':
      return `<a class="link">${kids}</a>`;
    case 'Bold':
      return `<b>${kids}</b>`;
    case 'Address':
      return `<span class="address"><i style="--h:${hue(props.address)}"></i>${short(props.address)}</span>`;
    case 'Row':
      return `<div class="row ${props.variant ?? ''}"><span class="label">${esc(props.label)}${props.tooltip ? '<i class="info">i</i>' : ''}</span><span class="value">${kids}</span></div>`;
    case 'Banner':
      return `<div class="banner ${props.severity}"><strong>${esc(props.title)}</strong>${kids}</div>`;
    default:
      return kids;
  }
}

const icon = readFileSync(new URL('../images/icon.svg', import.meta.url), 'utf8');

const top = ({ kind, to, network, origin }) =>
  kind === 'signature'
    ? `<span class="net">${esc(network)}</span><h2>Signature request</h2><div class="to">Request from ${esc(origin)}</div>`
    : `<span class="net">${esc(network)}</span><h2>Contract interaction</h2><div class="to">To ${short(to)}</div>`;

const page = (ui, [title, line]) => `<!doctype html>
<html><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; }
  html, body { width: 1440px; height: 900px; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Inter", "Helvetica Neue", sans-serif; color: #121314;
    background: #eef0f3; display: flex; align-items: center; justify-content: center; gap: 96px;
    -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; }
  .caption { width: 520px; }
  .caption .brand { display: flex; align-items: center; gap: 10px; font-size: 15px; font-weight: 600; color: #3c4250; margin-bottom: 28px; }
  .caption .brand svg { width: 28px; height: 28px; border-radius: 8px; }
  .caption h1 { font-size: 40px; line-height: 1.12; letter-spacing: -0.02em; font-weight: 650; }
  .caption p { margin-top: 18px; font-size: 18px; line-height: 1.5; color: #4b5260; }
  .wallet { zoom: .94; width: 400px; background: #fff; border-radius: 20px; box-shadow: 0 1px 2px rgba(16,24,40,.06), 0 24px 48px -12px rgba(16,24,40,.18); overflow: hidden; }
  .top { padding: 14px 20px 12px; border-bottom: 1px solid #eceef2; }
  .net { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: #4b5260; background: #f3f5f8; border-radius: 999px; padding: 4px 10px; }
  .net::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: #2bb673; }
  .top h2 { margin-top: 8px; font-size: 17px; font-weight: 650; }
  .top .to { margin-top: 4px; font-size: 13px; color: #6a7280; }
  .insight { padding: 12px 20px 14px; }
  .insight .who { display: flex; align-items: center; gap: 8px; font-size: 13px; color: #6a7280; margin-bottom: 12px; }
  .insight .who svg { width: 20px; height: 20px; border-radius: 6px; }
  .insight .who b { color: #121314; font-weight: 600; }
  .box { display: flex; flex-direction: column; gap: 10px; }
  .heading { font-weight: 650; }
  .heading.md { font-size: 17px; }
  .heading.sm { font-size: 14px; }
  .text { font-size: 14px; line-height: 1.45; }
  .text.sm { font-size: 12px; line-height: 1.45; }
  .text.muted { color: #6a7280; }
  .link { color: #0376c9; text-decoration: none; font-weight: 500; }
  .section { background: #f6f7f9; border-radius: 10px; padding: 10px 14px; display: flex; flex-direction: column; gap: 7px; }
  .section .box { gap: 7px; }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 12px; font-size: 14px; }
  .row .label { color: #4b5260; display: inline-flex; align-items: center; gap: 6px; }
  .row .value .text { font-size: 14px; font-weight: 500; text-align: right; }
  .row.warning .value .text { color: #b45309; }
  .info { font-style: normal; font-size: 9px; font-weight: 700; color: #8a919e; width: 13px; height: 13px; border: 1.3px solid #a7adb8; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; }
  .address { display: inline-flex; align-items: center; gap: 6px; font-weight: 500; font-size: 14px; }
  .address i { width: 16px; height: 16px; border-radius: 50%; background: conic-gradient(hsl(var(--h) 70% 55%), hsl(calc(var(--h) + 90) 70% 60%), hsl(calc(var(--h) + 200) 65% 50%), hsl(var(--h) 70% 55%)); }
  .banner { border-radius: 10px; padding: 12px 14px; display: flex; flex-direction: column; gap: 4px; font-size: 14px; }
  .banner.warning { background: #fff6e5; box-shadow: inset 3px 0 0 #f59e0b; }
  .banner strong { font-weight: 650; }
  .actions { display: flex; gap: 12px; padding: 0 20px 16px; }
  .actions span { flex: 1; text-align: center; padding: 9px 0; border-radius: 999px; font-size: 14px; font-weight: 600; border: 1px solid #c9ced6; color: #121314; }
  .actions span.primary { background: #121314; color: #fff; border-color: #121314; }
</style></head><body>
  <div class="caption">
    <div class="brand">${icon}Sapper for MetaMask</div>
    <h1>${esc(title)}</h1>
    <p>${esc(line)}</p>
  </div>
  <div class="wallet">
    <div class="top">${top(ui)}</div>
    <div class="insight">
      <div class="who">${icon}<b>Sapper</b> · ${ui.kind === 'signature' ? 'signature' : 'transaction'} insight</div>
      ${html(ui.content)}
    </div>
    <div class="actions"><span>Cancel</span><span class="primary">${ui.kind === 'signature' ? 'Sign' : 'Confirm'}</span></div>
  </div>
</body></html>`;

mkdirSync(outDir, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  const tab = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  for (const file of readdirSync(uiDir).filter((f) => f.endsWith('.json'))) {
    const name = file.replace(/\.json$/u, '');
    const ui = JSON.parse(readFileSync(join(uiDir, file), 'utf8'));
    const caption = (ui.home ? captions(ui.home)[name] : HYPERLIQUID[name]) ?? [name, ''];
    await tab.setContent(page(ui, caption));
    await tab.screenshot({ path: join(outDir, `insight-${name}.png`) });
    const text = join(uiDir, `${name}.txt`);
    if (existsSync(text)) copyFileSync(text, join(outDir, `insight-${name}.txt`));
    console.log(join(outDir, `insight-${name}.png`));
  }
  if (panel) {
    const sharp = await browser.newPage({ viewport: { width: 1440, height: 1200 }, deviceScaleFactor: 2 });
    const ui = JSON.parse(readFileSync(join(uiDir, 'watched.json'), 'utf8'));
    await sharp.setContent(page(ui, captions(ui.home).watched).replace('zoom: .94;', ''));
    const box = await sharp.locator('.wallet').boundingBox();
    await sharp.locator('.wallet').screenshot({ path: panel, omitBackground: true });
    console.log(`${panel} ${Math.round(box.width)}x${Math.round(box.height)}`);
  }
} finally {
  await browser.close();
}
