// Focused end-to-end recovery leg for content-addressed pictures:
// two synthetic PNGs have equal lengths and identical sampled head/tail but different
// middles; a signed malformed PICTURE reaches a collaborator, its line is dropped and
// reconnected, both body and header references arrive, and saved ODTs reopen complete.
// Run with the repository's Node 22 and a Playwright Chromium with system libraries.
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { unzipSync, strFromU8 } from 'fflate';
import { checker, collectErrors, devServer, openApp, settle } from '../browser.mjs';
import { startRelay } from '../../relay/server.mjs';

const APP_PORT = Number(process.env.IMAGE_RECOVERY_PORT ?? 4591);
const RELAY_PORT = Number(process.env.IMAGE_RECOVERY_RELAY_PORT ?? 4592);
const OUT_DIR = process.env.IMAGE_RECOVERY_DIR ?? '/tmp/edentext-image-recovery';
mkdirSync(OUT_DIR, { recursive: true });
process.env.RELAY_PORT = String(RELAY_PORT);

const { check, failures } = checker();
const pageErrors = [];
let relay = null;
let server = null;
let browser = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ready = (page) => page.waitForFunction(() => document.querySelector('.tiptap-host .tiptap')?.editor, null, { timeout: 30_000 });

// A valid RGB PNG with identical first/last several rows and a different colored middle.
// The long identical tEXt tail keeps the old head/tail/length key sample equal too.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  typeBytes.copy(out, 4);
  data.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 8 + data.length);
  return out;
}
function makeCollisionPng(kind) {
  const width = 512;
  const height = 1024;
  const rowSize = 1 + width * 3;
  const raw = Buffer.alloc(height * rowSize);
  const main = kind === 'a' ? [214, 48, 54] : [37, 99, 214];
  const light = kind === 'a' ? [255, 214, 214] : [214, 226, 255];
  for (let y = 0; y < height; y++) {
    const row = y * rowSize;
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const at = row + 1 + x * 3;
      let rgb = [255, 255, 255];
      if (y >= 210 && y <= 812 && x >= 36 && x <= width - 37) rgb = main;
      if (y >= 250 && y <= 286 && x >= 80 && x <= width - 81) rgb = light;
      if (y >= 390 && y <= 426 && x >= 80 && x <= width - 81) rgb = [255, 255, 255];
      if (y >= 530 && y <= 566 && x >= 80 && x <= width - 81) rgb = light;
      if (y >= 670 && y <= 706 && x >= 80 && x <= width - 81) rgb = [255, 255, 255];
      // A large block marker in the center makes the two recovered pages visibly distinct.
      if (y >= 455 && y <= 640 && x >= 205 && x <= 307) rgb = [255, 255, 255];
      if (kind === 'a' && y >= 485 && y <= 610 && x >= 232 && x <= 280) rgb = main;
      if (kind === 'b' && y >= 485 && y <= 610 && x >= 232 && x <= 280) rgb = main;
      raw[at] = rgb[0]; raw[at + 1] = rgb[1]; raw[at + 2] = rgb[2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const tailText = Buffer.concat([Buffer.from('Comment\0', 'ascii'), Buffer.from('x'.repeat(16_000), 'ascii')]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 0 })),
    pngChunk('tEXt', tailText),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
function zipPictureHashes(bytes) {
  const files = unzipSync(new Uint8Array(bytes));
  return Object.entries(files)
    .filter(([name]) => name.startsWith('Pictures/'))
    .map(([name, data]) => ({ name, sha256: createHash('sha256').update(Buffer.from(data)).digest('hex'), bytes: data.length }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function saveMenuOdt(page, downloadPath, label) {
  const downloadPromise = page.waitForEvent('download', { timeout: 90_000 });
  await page.click('.ribbon-tab-file');
  const item = page.locator('.ribbon-menu button', { hasText: '(.odt)' }).first();
  await item.click({ timeout: 10_000 });
  await page.locator('dialog[open] button.primary').click({ timeout: 10_000 }).catch(() => {});
  const download = await downloadPromise;
  await download.saveAs(downloadPath);
  check(true, `${label}: downloaded ${join(OUT_DIR, downloadPath).split('/').at(-1)}`);
}

async function newClient(browser, name, init) {
  const context = await browser.newContext({ viewport: { width: 1400, height: 1000 }, locale: 'en-US', serviceWorkers: 'block', acceptDownloads: true });
  await context.addInitScript((userName) => {
    localStorage.setItem('edentext-user-name', userName);
    Object.defineProperty(window, 'showSaveFilePicker', { value: undefined, configurable: true });
    window.__relaySockets = [];
    const OriginalWebSocket = window.WebSocket;
    window.WebSocket = class extends OriginalWebSocket {
      constructor(...args) {
        super(...args);
        if (String(args[0]).includes('/relay')) window.__relaySockets.push(this);
      }
    };
  }, name);
  if (init) await context.addInitScript(init);
  const page = await context.newPage();
  collectErrors(page, pageErrors, `${name}: `);
  page.on('dialog', (dialog) => dialog.accept().catch(() => {}));
  return { context, page };
}

let lagMs = 0;
try {
  const pngA = makeCollisionPng('a');
  const pngB = makeCollisionPng('b');
  const pathA = join(OUT_DIR, 'collision-a.png');
  const pathB = join(OUT_DIR, 'collision-b.png');
  writeFileSync(pathA, pngA);
  writeFileSync(pathB, pngB);
  const hashA = createHash('sha256').update(pngA).digest('hex');
  const hashB = createHash('sha256').update(pngB).digest('hex');
  const dataA = `data:image/png;base64,${pngA.toString('base64')}`;
  const dataB = `data:image/png;base64,${pngB.toString('base64')}`;
  const dataHashA = createHash('sha256').update(dataA).digest('hex');
  const dataHashB = createHash('sha256').update(dataB).digest('hex');
  check(pngA.length === pngB.length && hashA !== hashB, `fixture images are equal ${pngA.length} bytes and have distinct hashes`);
  check(dataA.length === dataB.length && dataA.slice(0, 4096) === dataB.slice(0, 4096) && dataA.slice(-4096) === dataB.slice(-4096),
    'fixture data URIs reproduce the sampled-key collision condition');

  relay = await startRelay({ port: RELAY_PORT, maxFrame: 1 << 20, beat: 600_000, ping: 600_000, lag: () => lagMs });
  server = await devServer(APP_PORT);
  const app = await openApp(APP_PORT);
  browser = app.browser;
  const a = app.page;
  collectErrors(a, pageErrors, 'A: ');
  await a.addInitScript(() => Object.defineProperty(window, 'showSaveFilePicker', { value: undefined, configurable: true }));
  await a.goto(`http://127.0.0.1:${APP_PORT}/`, { waitUntil: 'load' });
  await a.evaluate(() => {
    localStorage.clear();
    localStorage.setItem('edentext-user-name', 'Anna');
    localStorage.setItem('edentext-ai', JSON.stringify({ enabled: false }));
  });
  await a.reload({ waitUntil: 'load' });
  await ready(a);

  await a.click('.ribbon-tab[data-tab="insert"]');
  const imageInput = a.locator('.ribbon-body input[type="file"][accept="image/*"]').first();
  await imageInput.setInputFiles(pathA);
  await a.waitForFunction(() => [...document.querySelectorAll('.tiptap-host .tiptap img')].some((i) => i.complete && i.naturalWidth > 0 && i.src.length > 1_000_000), null, { timeout: 60_000 });
  await imageInput.setInputFiles(pathB);
  await a.waitForFunction(() => [...document.querySelectorAll('.tiptap-host .tiptap img')].filter((i) => i.complete && i.naturalWidth > 0 && i.src.length > 1_000_000).length >= 2, null, { timeout: 60_000 });

  await a.waitForFunction(() => {
    const raw = localStorage.getItem('edentext-doc') ?? '';
    return new Set([...raw.matchAll(/idb:([0-9a-f]{64})/g)].map((m) => m[1])).size >= 2;
  }, null, { timeout: 30_000 });
  const identity = await a.evaluate(async () => {
    const store = await import('/src/lib/storage/imageStore.ts');
    const editor = document.querySelector('.tiptap-host .tiptap').editor;
    const srcs = [];
    editor.state.doc.descendants((node) => { if (node.type.name === 'image') srcs.push(node.attrs.src); });
    return srcs.map((src) => ({ len: src.length, legacy: store.legacyKeyOf(src), key: store.keyOf(src) }));
  });
  check(identity.length === 2 && identity[0].legacy === identity[1].legacy && identity[0].key !== identity[1].key,
    `save pipeline gives the colliding pair two full keys (legacy ${identity[0]?.legacy} same; ${identity[0]?.key.slice(0, 12)}… vs ${identity[1]?.key.slice(0, 12)}…)`);
  check(identity.some((x) => x.key === dataHashA) && identity.some((x) => x.key === dataHashB), 'browser full keys match the complete data-URI hashes');

  // Reuse the first picture in the header so the export preflight must cover zones too.
  await a.locator('.hf-layer .hf-zone.hf-header:not(.hf-active)').first().dblclick({ timeout: 10_000 })
    .catch(async () => { await a.locator('.hf-layer .hf-zone.hf-header').first().dispatchEvent('dblclick'); });
  await a.waitForSelector('.hf-header.hf-active .tiptap', { timeout: 15_000 });
  await a.click('.ribbon-tab[data-tab="insert"]');
  await a.locator('.ribbon-body input[type="file"][accept="image/*"]').first().setInputFiles(pathA);
  await a.waitForFunction(() => [...document.querySelectorAll('.hf-header.hf-active img')].some((i) => i.complete && i.naturalWidth > 0), null, { timeout: 30_000 });
  await a.keyboard.press('Escape');
  await a.waitForFunction(() => (localStorage.getItem('edentext-header') ?? '').includes('idb:'), null, { timeout: 15_000 });
  await sleep(1200);

  const initialOdt = join(OUT_DIR, '01-initial.odt');
  await saveMenuOdt(a, initialOdt, 'starter saved the two body pictures and header reuse');
  const initialPictures = zipPictureHashes(readFileSync(initialOdt));
  const initialHashes = new Set(initialPictures.map((p) => p.sha256));
  check(initialPictures.length >= 3 && initialHashes.has(hashA) && initialHashes.has(hashB),
    `initial ODT contains both distinct image bytes and header reuse (${initialPictures.map((p) => `${p.name}:${p.bytes}`).join(', ')})`);
  await a.screenshot({ path: join(OUT_DIR, '01-starter.png'), fullPage: true }).catch(() => {});

  // Start the real relay session and join a receiver through the link.
  await a.click('.ribbon-tab-file');
  await a.click('.ribbon [data-cmd="collab"]');
  await a.click('dialog[open] [data-cmd="collabStart"]');
  await a.waitForFunction(() => window.__collab?.view()?.status === 'live', null, { timeout: 30_000 });
  const link = await a.inputValue('dialog[open] input[readonly]');
  await a.click('dialog[open] .primary');
  const aMe = await a.evaluate(() => window.__collab.session.me);

  lagMs = 350;
  const ben = await newClient(browser, 'Ben');
  const b = ben.page;
  await b.goto(link, { waitUntil: 'load' });
  await ready(b);
  await b.waitForFunction(() => window.__collab?.view()?.status === 'live', null, { timeout: 45_000 });
  await b.waitForFunction(() => document.querySelectorAll('.image-waiting').length >= 2, null, { timeout: 45_000 });
  await b.evaluate(() => {
    window.__pictureFrames = [];
    window.__collab.session.debug.tap = (frame) => { if (frame[0] === 6) window.__pictureFrames.push(frame.length); };
  });
  const bMe = await b.evaluate(() => window.__collab.session.me);
  await sleep(500);

  // A validly signed but structurally cut PICTURE from the starter reaches Ben. The old
  // parser's getUint32 past the frame end threw; the new parser rejects it safely.
  const injection = await a.evaluate(async ({ link, bMe }) => {
    const keyModule = await import('/src/lib/collab/key.ts');
    const secret = new URL(link).hash.slice('#collab='.length);
    const keys = keyModule.writeKeys(secret);
    const enc = new TextEncoder();
    const u32 = (n) => { const bytes = new Uint8Array(4); new DataView(bytes.buffer).setUint32(0, n); return bytes; };
    const cat = (...parts) => {
      const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let at = 0;
      for (const part of parts) { out.set(part, at); at += part.length; }
      return out;
    };
    const damaged = cat([6], u32(bMe), u32(64), enc.encode('short-key'));
    const signed = keyModule.signed(keys.sign, damaged);
    window.__collab.session.debug.send(signed, bMe);
    return { damagedLength: damaged.length, signedLength: signed.length };
  }, { link, bMe });
  await b.waitForFunction((signedLength) => (window.__pictureFrames ?? []).some((len) => len < signedLength), injection.signedLength + 10, { timeout: 20_000 });
  await sleep(500);
  check(!pageErrors.some((error) => /RangeError|offset is out of bounds|DataView/.test(error)),
    `receiver parsed the cut picture frame without an out-of-bounds exception (injected ${injection.signedLength} signed bytes)`);

  // Drop Ben's relay line, then let the channel reconnect and the picture wants run again.
  lagMs = 0;
  await b.evaluate(() => window.__relaySockets.at(-1)?.close());
  await b.waitForFunction(() => window.__collab?.view()?.status !== 'live', null, { timeout: 10_000 }).catch(() => {});
  await b.waitForFunction(() => window.__collab?.view()?.status === 'live', null, { timeout: 60_000 });
  await b.waitForFunction(() => window.__collab.view().missing === 0 && document.querySelectorAll('.image-waiting').length === 0,
    null, { timeout: 90_000, polling: 500 });
  const benImages = await b.evaluate(() => {
    const editor = document.querySelector('.tiptap-host .tiptap').editor;
    const model = [];
    editor.state.doc.descendants((node) => { if (node.type.name === 'image') model.push(String(node.attrs.src).slice(0, 80)); });
    const dom = [...editor.view.dom.querySelectorAll('img')].map((img) => ({
      length: img.src.length, complete: img.complete, width: img.naturalWidth,
    }));
    const header = [...document.querySelectorAll('.hf-zone img')].map((img) => ({
      length: img.src.length, complete: img.complete, width: img.naturalWidth,
    }));
    return { model, dom, header, waiting: document.querySelectorAll('.image-waiting').length };
  });
  console.log('Ben recovered image state:', JSON.stringify(benImages).slice(0, 2000));
  const benBodyPictures = benImages.dom.filter((i) => i.length > 1_000_000 && i.complete && i.width > 0);
  check(benImages.model.length === 2 && benBodyPictures.length === 2,
    `receiver's body pictures are fulfilled after the damaged frame and reconnect (model ${benImages.model.length}, decoded large images ${benBodyPictures.length})`);
  check(benImages.header.some((i) => i.complete && i.width > 0 && i.length > 1_000_000),
    `receiver's header picture is fulfilled through the seeded store (header images ${benImages.header.length})`);
  await b.screenshot({ path: join(OUT_DIR, '02-receiver-recovered.png'), fullPage: true }).catch(() => {});

  const recoveredOdt = join(OUT_DIR, '03-receiver-recovered.odt');
  await saveMenuOdt(b, recoveredOdt, 'receiver exported after recovery');
  const recoveredPictures = zipPictureHashes(readFileSync(recoveredOdt));
  const recoveredHashes = new Set(recoveredPictures.map((p) => p.sha256));
  const recoveredZip = unzipSync(new Uint8Array(readFileSync(recoveredOdt)));
  const recoveredStyles = strFromU8(recoveredZip['styles.xml'] ?? new Uint8Array());
  check(recoveredPictures.length >= 3 && recoveredHashes.has(hashA) && recoveredHashes.has(hashB),
    `recovered export contains both distinct images and header reference (${recoveredPictures.map((p) => `${p.name}:${p.sha256.slice(0, 10)}`).join(', ')})`);
  check(recoveredStyles.includes('Pictures/image3.png'), 'recovered ODT styles.xml keeps the header image part');

  // Reopen the receiver's saved file in a fresh page: this is the saved-file reopen check.
  const reopened = await newClient(browser, 'Reopen');
  const c = reopened.page;
  await c.goto(`http://127.0.0.1:${APP_PORT}/`, { waitUntil: 'load' });
  await ready(c);
  await c.setInputFiles('input.file-input[accept*=".odt"]', recoveredOdt);
  await settle(c, true, 120_000);
  const reopenImages = await c.evaluate(async () => {
    const editor = document.querySelector('.tiptap-host .tiptap').editor;
    const model = [];
    editor.state.doc.descendants((node) => { if (node.type.name === 'image') model.push(String(node.attrs.src).slice(0, 60)); });
    const body = [...editor.view.dom.querySelectorAll('img')].map((img) => ({ length: img.src.length, complete: img.complete, width: img.naturalWidth }));
    const headerImgs = [...document.querySelectorAll('.hf-zone img')].filter((img) => img.complete && img.naturalWidth > 0).length;
    const digest = async (src) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(src))))
      .map((b) => b.toString(16).padStart(2, '0')).join('');
    const bodyHashes = [];
    for (const img of editor.view.dom.querySelectorAll('img')) bodyHashes.push(await digest(img.src));
    const headerHashes = [];
    for (const img of document.querySelectorAll('.hf-zone img')) if (img.src.startsWith('data:')) headerHashes.push(await digest(img.src));
    return { model, body, headerImgs, bodyHashes, headerHashes };
  });
  console.log('Reopened image state:', JSON.stringify(reopenImages).slice(0, 2500));
  const reopenedBodyPictures = reopenImages.body.filter((i) => i.length > 1_000_000 && i.complete && i.width > 0);
  check(reopenImages.model.length === 2 && reopenedBodyPictures.length === 2 && reopenImages.headerImgs > 0,
    `reopened saved file shows both body images and a header image (model ${reopenImages.model.length}, decoded large images ${reopenedBodyPictures.length}, header clones ${reopenImages.headerImgs})`);
  check(new Set(reopenImages.bodyHashes).has(dataHashA) && new Set(reopenImages.bodyHashes).has(dataHashB),
    'reopened body decodes the exact two distinct data-URI contents');
  check(new Set(reopenImages.headerHashes).has(dataHashA), 'reopened header decodes the reused first picture');
  await c.screenshot({ path: join(OUT_DIR, '04-reopened-saved.png'), fullPage: true }).catch(() => {});

  check(pageErrors.length === 0, `no browser page errors (${pageErrors.slice(0, 5).join(' | ')})`);
  console.log(`Artifacts: ${OUT_DIR}`);
} catch (error) {
  console.error(error);
  check(false, `image recovery scenario threw: ${error?.stack ?? error}`);
} finally {
  await sleep(500);
  await browser?.close().catch(() => {});
  await relay?.close().catch(() => {});
  if (server?.pid) { try { process.kill(-server.pid, 'SIGTERM'); } catch { server.kill('SIGTERM'); } }
  if (failures.length) {
    console.error(`\n${failures.length} check(s) failed`);
    process.exitCode = 1;
  } else {
    console.log('\nimage recovery scenario passed');
  }
}
