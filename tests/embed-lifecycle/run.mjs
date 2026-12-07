// Real host-page lifecycle leg: a delayed embed load is superseded by New and Export,
// then timeout/cancel/destroy and a fresh mount verify request ids and document identity.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { unzipSync } from 'fflate';
import { ROOT, checker, devServer, openApp } from '../browser.mjs';

const EDITOR_PORT = Number(process.env.EMBED_EDITOR_PORT ?? 4191);
const HOST_PORT = Number(process.env.EMBED_HOST_PORT ?? 4192);
const { check, failures } = checker();
const editorProcess = await devServer(EDITOR_PORT);
const { browser, page, pageErrors } = await openApp(EDITOR_PORT, { viewport: { width: 1600, height: 1100 } });
let hostServer;

async function waitFor(predicate, timeoutMs, label) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function odtContentXml(base64) {
  const bytes = Uint8Array.from(Buffer.from(base64, 'base64'));
  const files = unzipSync(bytes);
  return new TextDecoder().decode(files['content.xml']);
}

const receipts = () => page.evaluate(() => window.__lifecycle.receipts());
const receiptStatus = async (id) => (await receipts()).find((r) => r.id === id)?.status;

try {
  const hostDir = join(ROOT, 'tests/embed-lifecycle');
  hostServer = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === '/embed.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      return res.end(readFileSync(join(ROOT, 'public/embed.js')));
    }
    if (pathname === '/sample.odt') {
      res.writeHead(200, { 'content-type': 'application/vnd.oasis.opendocument.text' });
      return res.end(readFileSync(join(ROOT, 'tests/corpus/01-flow.odt')));
    }
    if (pathname === '/' || pathname === '/host.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(readFileSync(join(hostDir, 'host.html')));
    }
    res.writeHead(404).end('not found');
  });
  hostServer.listen(HOST_PORT, '127.0.0.1');
  await new Promise((resolve) => hostServer.once('listening', resolve));

  let releaseRaceImport;
  const raceImportGate = new Promise((resolve) => { releaseRaceImport = resolve; });
  let raceImportSeen = false;
  await page.route('**/src/lib/import/odt.ts**', async (route) => {
    raceImportSeen = true;
    await raceImportGate;
    await route.continue();
  });

  const hostUrl = `http://127.0.0.1:${HOST_PORT}/?editor=${encodeURIComponent(`http://localhost:${EDITOR_PORT}/`)}`;
  await page.goto(hostUrl, { waitUntil: 'load' });
  await page.waitForFunction(() => Boolean(window.__lifecycle), null, { timeout: 15_000 });
  const firstVersion = await page.evaluate(() => window.__lifecycle.initFirst());
  check(Boolean(firstVersion), `first host frame boots and accepts init (${firstVersion ?? 'no version'})`);

  let frame = page.frames().find((f) => f.url().includes('embed=1'));
  await frame.waitForSelector('.tiptap', { timeout: 30_000 });

  // A password prompt is an unbounded real load delay; generate the protected file in
  // the editor's own dev modules so the host page receives ordinary bytes.
  const protectedBase64 = await frame.evaluate(async () => {
    const [{ buildOdt }, { encryptOdf }] = await Promise.all([
      import('/src/lib/export/odt.ts'),
      import('/src/lib/crypto/odf.ts'),
    ]);
    const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'TIMEOUT_OLD_MARKER' }] }] };
    const encrypted = await encryptOdf(await buildOdt(doc), 'lifecycle-password');
    let binary = '';
    for (const byte of encrypted) binary += String.fromCharCode(byte);
    return btoa(binary);
  });
  await page.evaluate((b64) => {
    window.__lifecycle.setProtectedBytes(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
  }, protectedBase64);

  // The delayed load is still inside its lazy importer when New and Export arrive.
  await page.evaluate(() => { void window.__lifecycle.raceLoad(); });
  await waitFor(() => raceImportSeen, 5_000, 'delayed ODT import request');
  await page.waitForTimeout(250);
  await page.evaluate(() => { void window.__lifecycle.raceNew(); });
  await page.waitForSelector('#receipt-new-race.fulfilled', { timeout: 10_000 });
  await page.waitForSelector('#receipt-load-race.cancelled', { timeout: 10_000 });

  await frame.click('.tiptap p');
  await page.keyboard.type('RACE_NEW_MARKER');
  await page.evaluate(() => { void window.__lifecycle.raceExport(); });
  await page.waitForSelector('#receipt-export-race.fulfilled', { timeout: 20_000 });

  let allReceipts = await receipts();
  const raceExport = allReceipts.find((r) => r.id === 'export-race').detail;
  const raceOldDocumentId = raceExport.documentId;
  check(raceExport.name === 'replacement-new.odt' && Boolean(raceExport.documentId),
    `race export uses the New document identity (${raceExport.name}, ${String(raceExport.documentId).slice(-8)})`);
  const raceXml = odtContentXml(await page.evaluate(() => window.__lifecycle.raceExportBase64()));
  check(raceXml.includes('RACE_NEW_MARKER'), 'the export after New contains the replacement edit, not the delayed load');
  const raceEditor = await frame.evaluate(() => ({
    text: document.querySelector('.tiptap')?.textContent ?? '',
    name: document.querySelector('.doc-name-input')?.value ?? '',
  }));
  check(raceEditor.text.includes('RACE_NEW_MARKER') && raceEditor.name === 'replacement-new',
    'the editor page shows the New document and normalized host name');

  releaseRaceImport();
  await page.waitForTimeout(800);
  const afterRelease = await frame.evaluate(() => ({
    text: document.querySelector('.tiptap')?.textContent ?? '',
    name: document.querySelector('.doc-name-input')?.value ?? '',
  }));
  check(afterRelease.text.includes('RACE_NEW_MARKER') && afterRelease.name === 'replacement-new',
    'releasing the old import cannot commit the cancelled load afterward');
  check(await receiptStatus('load-race') === 'cancelled', 'host receipt marks the superseded load cancelled');

  const timeoutCode = await page.evaluate(async () => {
    try {
      await window.__lifecycle.timeoutLoad();
      return 'fulfilled';
    } catch (error) {
      return error.code;
    }
  });
  check(timeoutCode === 'timeout', `the delayed encrypted load settles as timeout (got ${timeoutCode})`);
  await frame.waitForFunction(() => !Array.from(document.querySelectorAll('dialog'))
    .some((dialog) => dialog.open && dialog.querySelector('input[type="password"]')), null, { timeout: 5_000 });
  check(true, 'timeout cancellation closes the editor password prompt');

  await page.evaluate(() => { void window.__lifecycle.cancelLoad(); });
  await frame.waitForSelector('dialog[open] input[type="password"]', { timeout: 10_000 });
  await page.evaluate(() => window.__lifecycle.abortCancelLoad());
  await page.waitForSelector('#receipt-load-cancel.cancelled', { timeout: 10_000 });
  await frame.waitForFunction(() => !Array.from(document.querySelectorAll('dialog'))
    .some((dialog) => dialog.open && dialog.querySelector('input[type="password"]')), null, { timeout: 5_000 });
  check(await receiptStatus('load-cancel') === 'cancelled', 'an explicit AbortSignal cancels the waiting load');

  await page.evaluate(() => window.__lifecycle.configureBeforeDestroy());
  await page.evaluate(() => { void window.__lifecycle.pendingDestroyLoad(); });
  await frame.waitForSelector('dialog[open] input[type="password"]', { timeout: 10_000 });
  await page.evaluate(() => window.__lifecycle.destroyFirst());
  await page.waitForSelector('#receipt-load-destroy.destroyed', { timeout: 5_000 });
  await page.evaluate(() => { void window.__lifecycle.configureAfterDestroy(); });
  await page.waitForSelector('#receipt-configure-after-destroy.destroyed', { timeout: 5_000 });
  check(await page.locator('#mount iframe').count() === 0, 'destroy removes the first iframe');

  allReceipts = await receipts();
  const statuses = Object.fromEntries(allReceipts.map((r) => [r.id, r.status]));
  check(statuses['configure-before-destroy'] === 'fulfilled', 'configuration before destroy completes');
  check(statuses['load-destroy'] === 'destroyed' && statuses['configure-after-destroy'] === 'destroyed',
    'all waits on the destroyed helper settle and later calls reject as destroyed');

  const secondVersion = await page.evaluate(() => window.__lifecycle.mountSecond());
  check(Boolean(secondVersion), `remount creates a fresh editor instance (${secondVersion ?? 'no version'})`);
  const frames = page.frames().filter((f) => f.url().includes('embed=1'));
  check(frames.length === 1, `remount leaves one editor frame (found ${frames.length})`);
  const secondFrame = frames[0];
  await secondFrame.waitForSelector('.tiptap', { timeout: 30_000 });

  await page.evaluate(() => window.__lifecycle.rebuiltNew());
  await page.waitForSelector('#receipt-new-rebuilt.fulfilled', { timeout: 10_000 });
  const rebuiltName = await secondFrame.evaluate(() => document.querySelector('.doc-name-input')?.value ?? '');
  check(rebuiltName === 'rebuilt-new', `rebuilt editor shows the new file name (${rebuiltName})`);

  await secondFrame.click('.tiptap p');
  await page.keyboard.type('REBUILT_IDENTITY_MARKER');
  await page.waitForFunction(() => window.__lifecycle.dirtyEvents().some((e) => e.dirty), null, { timeout: 10_000 });
  await page.evaluate(() => window.__lifecycle.rebuiltExport());
  await page.waitForSelector('#receipt-export-rebuilt.fulfilled', { timeout: 20_000 });

  allReceipts = await receipts();
  const rebuiltExport = allReceipts.find((r) => r.id === 'export-rebuilt').detail;
  const newDocumentId = rebuiltExport.documentId;
  check(rebuiltExport.name === 'rebuilt-new.odt' && Boolean(newDocumentId) && newDocumentId !== raceOldDocumentId,
    `rebuilt export has a new file identity (${rebuiltExport.name}, ${String(newDocumentId).slice(-8)})`);
  const rebuiltXml = odtContentXml(await page.evaluate(() => window.__lifecycle.rebuiltExportBase64()));
  check(rebuiltXml.includes('REBUILT_IDENTITY_MARKER'), 'the rebuilt export contains the rebuilt document edit');

  await page.waitForTimeout(500);
  const dirtyAfterExport = await page.evaluate(() => window.__lifecycle.dirtyEvents().at(-1));
  check(dirtyAfterExport?.dirty === true && dirtyAfterExport.documentId === newDocumentId,
    'export alone does not mark the rebuilt document saved');

  await page.evaluate((oldId) => window.__lifecycle.markSaved(oldId, 'stale'), raceOldDocumentId);
  await page.waitForSelector('#receipt-mark-stale.fulfilled', { timeout: 10_000 });
  allReceipts = await receipts();
  const staleMark = allReceipts.find((r) => r.id === 'mark-stale').detail;
  check(staleMark?.applied === false && staleMark.documentId === newDocumentId,
    `a markSaved for the first instance's document cannot clear the rebuilt document (${JSON.stringify(staleMark)})`);
  await page.waitForTimeout(700);
  check(await secondFrame.locator('.doc-dirty').count() > 0, 'the rebuilt editor still shows unsaved changes after the stale mark');

  await page.evaluate((id) => window.__lifecycle.markSaved(id, 'current'), newDocumentId);
  await page.waitForSelector('#receipt-mark-current.fulfilled', { timeout: 10_000 });
  allReceipts = await receipts();
  const currentMark = allReceipts.find((r) => r.id === 'mark-current').detail;
  check(currentMark?.applied === true && currentMark.documentId === newDocumentId,
    'markSaved with the rebuilt export identity clears that document');
  await page.waitForFunction((documentId) => window.__lifecycle.dirtyEvents()
    .some((e) => e.documentId === documentId && e.dirty === false), newDocumentId, { timeout: 10_000 });
  await secondFrame.waitForFunction(() => !document.querySelector('.doc-dirty'), null, { timeout: 5_000 });

  const documentEvents = await page.evaluate(() => window.__lifecycle.documentEvents());
  check(documentEvents.some((e) => e.instance === 'second' && e.documentId === newDocumentId && e.name === 'rebuilt-new'),
    'the host document-event area corresponds to the rebuilt file identity');

  await page.screenshot({ path: '/tmp/embed-lifecycle-final.png', fullPage: true });
  check(pageErrors.length === 0, pageErrors.length ? `no uncaught page errors — ${pageErrors.join(' | ')}` : 'no uncaught host or editor page errors');
} catch (error) {
  check(false, `embed lifecycle leg threw: ${error?.stack ?? error}`);
  await page.screenshot({ path: '/tmp/embed-lifecycle-error.png', fullPage: true }).catch(() => {});
} finally {
  await browser.close();
  hostServer?.close();
  if (editorProcess?.pid) process.kill(-editorProcess.pid);
}

process.exit(failures.length ? 1 : 0);
