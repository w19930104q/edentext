# Embed lifecycle protocol

The host owns the document and drives one iframe through `src/lib/embed/bridge.ts`
and `public/embed.js`. This page covers request ordering, cancellation, document
identity and remount cleanup. The message catalog and host options stay in
[`embed.md`](embed.md).

## Invariants

- Messages are matched by their original request `id`. A response never uses a
  document field as the envelope id.
- Bridge requests are handled in arrival order through one queue.
- `load` and `new` are document replacements. A later replacement aborts the previous
  replacement before it commits; the old request gets
  `{ ok: false, code: "cancelled", cancelled: true }`.
- `export` and `markSaved` wait behind earlier document work, so they observe the
  document produced by the preceding intent.
- Every committed document has an opaque `documentId`. It is included in `load`,
  `new`, `export`, `markSaved`, `dirty` and `document` messages.
- A stale `markSaved(documentId)` returns `{ applied: false, documentId: current }`
  and does not clear the current document's dirty baseline. `markSaved()` with no id
  keeps the older unconditional behavior for existing hosts.
- Destroying a helper ends every pending host promise and rejects later calls. A new
  frame has separate listeners, pending map and `event.source` filter, so old instance
  responses cannot resolve the remounted instance.

## Request flow

The editor bridge keeps one FIFO queue and an `AbortController` per request. It also
remembers the latest `load`/`new` request. When another replacement arrives, it aborts
that controller before enqueueing the new job. Cancellation is cooperative:

- `App.applyImport(bytes, …, signal)` checks the signal around password entry, frame
  paint, lazy importer loading, import repair and embedded-font registration.
- `importBytes` races the lazy `odt`/`docx` imports with the signal, so a held module
  request does not keep the old replacement alive.
- Password prompt waiting rejects and closes the dialog when aborted.
- Once `loadContent` commits the document, later cleanup does not revert it; the
  queue then runs the newer replacement. The deterministic browser leg delays the lazy
  importer before commit and asserts the old load is cancelled and never overwrites
  the New document after its gate is released.

The bridge answers each request from its own closure with the message's original id.
If a task throws while its signal is aborted, the catch path replies with
`code: "cancelled"`; other failures use `{ ok: false, error }`.

## Host helper options

`configure`, `load`, `newDocument` and `export` accept an optional
`{ signal?: AbortSignal; timeoutMs?: number }`:

```js
const controller = new AbortController();
const file = await ed.export('docx', { signal: controller.signal, timeoutMs: 10_000 });
controller.abort();
```

A local abort or timeout removes the pending receipt, rejects with
`EdenTextCancelledError` or `EdenTextTimeoutError`, and sends
`{ type: 'cancel', requestId }`. The editor cancels the matching bridge controller.
A timeout is a host-side receipt state even if the editor response arrives later; the
helper no longer has a pending entry for that request id.

`export()` returns a `File` with an enumerable `documentId` property. The host stores
the file and then calls:

```js
await ed.markSaved(file.documentId);
```

If the document was replaced while the export was in flight or before the saved
receipt arrived, the response tells the host whether that marker applied. The host
receipt area should show the request id, status (`pending`, `fulfilled`,
`cancelled`, `timeout`, `destroyed`, `error`) and the returned `documentId`.

`destroy()` sets the helper destroyed flag, removes the window message listener,
clears timeout/signal resources, rejects all pending entries with
`EdenTextDestroyedError`, rejects `ready` if it is still pending and removes the
iframe. Subsequent method calls reject with the same error instead of posting to a
removed frame and waiting forever.

## Name identity

Host `name` values are file names, not bare title fields. `configure`, `new` and
`load` normalize an extension with `docNameOfFile`; `.odt`/`.ott` select the ODF
format suffix and `.docx`/`.dotx` select DOCX. This prevents
`replacement-new.odt` from becoming `replacement-new.odt.odt` in an export name while
the read-only title input still shows the base name and correct extension label.

## Verification

`npm run test:embed-lifecycle` runs
[`tests/embed-lifecycle/run.mjs`](../../tests/embed-lifecycle/run.mjs) against a real
cross-origin host page, [`tests/embed-lifecycle/host.html`](../../tests/embed-lifecycle/host.html),
with a receipt panel and document-event list. It:

1. Delays `src/lib/import/odt.ts`, starts `load('delayed-old.odt')`, then calls
   `newDocument('replacement-new.odt')`, types a marker and exports ODT.
2. Asserts the old receipt is `cancelled`, the editor shows the New marker/name, the
   exported ODT contains the New marker and correct `documentId`, and releasing the
   delayed import cannot commit the old document.
3. Uses a generated encrypted ODT at the password prompt for a 700 ms timeout and an
   explicit `AbortController` cancellation, asserting the password dialog closes.
4. Starts another waiting load, destroys the helper, and calls `configure` afterward;
   all pending and later receipts are `destroyed` and the iframe is gone.
5. Remounts a second frame, creates `rebuilt-new.odt`, types a unique marker and
   exports it. A `markSaved` using the first instance's `documentId` returns
   `applied: false` and leaves the dirty dot; the matching id clears dirty and the
   host `document` event matches the rebuilt export.

The bridge queue and id/state guard also have generic jsdom coverage in
[`tests/unit/embed-bridge.test.ts`](../../tests/unit/embed-bridge.test.ts).

Run the browser leg with the existing dev server and the Playwright library path used
by the environment:

```sh
EMBED_EDITOR_PORT=5173 EMBED_HOST_PORT=4192 \
LD_LIBRARY_PATH=/path/to/playwright-libs \
npm run test:embed-lifecycle
```

Without `EMBED_EDITOR_PORT`, the runner starts and warms Vite on port 4191 and serves
the host on 127.0.0.1:4192.
