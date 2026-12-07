// The embed bridge answers only the host that introduced itself, and with VITE_EMBED_ORIGINS
// or embed.config.json only the hosts they name.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EmbedApi } from '../../src/lib/embed/bridge';

vi.stubGlobal('__APP_VERSION__', 'test');

// `config` is embed.config.json's body; without it the file is not there.
async function bridge(origins?: string, config?: string) {
  vi.resetModules();
  if (origins !== undefined) vi.stubEnv('VITE_EMBED_ORIGINS', origins);
  vi.stubGlobal('fetch', vi.fn(async () => (config === undefined ? new Response('', { status: 404 }) : new Response(config))));
  const configure = vi.fn();
  const api = { configure, load: vi.fn(), newDocument: vi.fn(), exportAs: vi.fn(), markSaved: vi.fn() } as unknown as EmbedApi;
  await (await import('../../src/lib/embed/bridge')).startBridge(api);
  const send = async (origin: string, type: string) => {
    window.dispatchEvent(new MessageEvent('message', { data: { edentext: 1, type, id: 1 }, origin, source: window }));
    await Promise.resolve();
  };
  return { configure, send, api };
}

afterEach(() => vi.unstubAllEnvs());

describe('embed bridge origins', () => {
  it.each([
    ['any host by default', undefined, ['https://a.example', 'https://b.example'], 1],
    ['a listed host', 'https://b.example, https://a.example', ['https://a.example'], 1],
    ['no unlisted host', 'https://b.example', ['https://a.example'], 0],
    ['a host embed.config.json lists', undefined, ['https://b.example', 'https://a.example'], 1, '{"origins":["https://a.example"]}'],
    ['its own origin as "self"', undefined, ['https://a.example', location.origin], 1, '{"origins":["self"]}'],
    ['no host from a malformed embed.config.json', undefined, ['https://a.example'], 0, '{"origin":"https://a.example"}'],
    ['the build list over embed.config.json', 'https://a.example', ['https://a.example'], 1, '{"origins":[]}'],
  ])('takes %s, pinned at the first init', async (_, origins, hosts, expected, config?: string) => {
    const { configure, send } = await bridge(origins, config);
    for (const h of hosts) await send(h, 'init');
    await send('https://evil.example', 'configure');
    expect(configure).toHaveBeenCalledTimes(expected);
  });
});

async function lifecycleBridge(apiOverrides: Partial<EmbedApi> = {}) {
  vi.resetModules();
  vi.stubGlobal('__APP_VERSION__', 'test');
  vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404 })));
  const api: EmbedApi = {
    configure: vi.fn(),
    load: vi.fn(),
    newDocument: vi.fn(),
    exportAs: vi.fn(),
    markSaved: vi.fn(() => ({ applied: true, documentId: 'doc-current', name: 'current.odt' })),
    documentIdentity: vi.fn(() => ({ documentId: 'doc-current', name: 'current.odt' })),
    ...apiOverrides,
  } as EmbedApi;
  const { startBridge } = await import('../../src/lib/embed/bridge');
  const stopBridge = await startBridge(api);
  const postMessage = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
  const replies = () => postMessage.mock.calls
    .map((call) => call[0] as { edentext?: number; type?: string; id?: unknown })
    .filter((message) => message.edentext === 1 && message.type === 'response');
  const send = (type: string, data: Record<string, unknown> = {}) => {
    window.dispatchEvent(new MessageEvent('message', {
      data: { edentext: 1, type, ...data },
      origin: 'https://host.example',
      source: window,
    }));
  };
  const waitForReply = async (id: unknown) => {
    const started = Date.now();
    while (Date.now() - started < 5000) {
      const reply = replies().find((r) => r.id === id);
      if (reply) return reply;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`timed out waiting for response ${String(id)}`);
  };
  send('init', { id: 1 });
  await waitForReply(1);
  return {
    api,
    send,
    replies,
    waitForReply,
    cleanup: () => { stopBridge(); postMessage.mockRestore(); },
  };
}

describe('embed request lifecycle', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('cancels a load superseded by New and keeps the reply on the original id', async () => {
    let abortLoad: (() => void) | undefined;
    const load = vi.fn((_bytes: Uint8Array, _name: string, signal?: AbortSignal) => new Promise<boolean>((_resolve, reject) => {
      abortLoad = () => reject(new DOMException('Aborted', 'AbortError'));
      signal?.addEventListener('abort', abortLoad, { once: true });
    }));
    const newDocument = vi.fn();
    const documentIdentity = vi.fn(() => ({ documentId: 'doc-new', name: 'replacement.odt' }));
    const h = await lifecycleBridge({ load, newDocument, documentIdentity });
    try {
      h.send('load', { id: 2, bytes: new ArrayBuffer(1), name: 'delayed.odt' });
      await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
      h.send('new', { id: 3, name: 'replacement.odt' });
      const oldReply = await h.waitForReply(2);
      const newReply = await h.waitForReply(3);
      expect(oldReply).toMatchObject({ id: 2, ok: false, code: 'cancelled', cancelled: true });
      expect(newReply).toMatchObject({ id: 3, ok: true, documentId: 'doc-new', name: 'replacement.odt' });
      expect(newDocument).toHaveBeenCalledWith('replacement.odt', expect.any(AbortSignal));
      expect(load.mock.invocationCallOrder[0]).toBeLessThan(newDocument.mock.invocationCallOrder[0]);
    } finally {
      abortLoad?.();
      h.cleanup();
    }
  });

  it('orders export behind New and rejects a markSaved for an older document', async () => {
    const order: string[] = [];
    const newDocument = vi.fn(() => { order.push('new'); });
    const exportAs = vi.fn(async () => {
      order.push('export');
      return { bytes: new Uint8Array([80, 75]), mime: 'application/vnd.oasis.opendocument.text', name: 'replacement.odt', documentId: 'doc-new' };
    });
    const markSaved = vi.fn((documentId?: string) => ({
      applied: documentId === 'doc-new', documentId: 'doc-new', name: 'replacement.odt',
    }));
    const documentIdentity = vi.fn(() => ({ documentId: 'doc-new', name: 'replacement.odt' }));
    const h = await lifecycleBridge({ newDocument, exportAs, markSaved, documentIdentity });
    try {
      h.send('new', { id: 2, name: 'replacement.odt' });
      await h.waitForReply(2);
      h.send('export', { id: 3, format: 'odt' });
      const exportReply = await h.waitForReply(3);
      expect(exportReply).toMatchObject({ id: 3, ok: true, name: 'replacement.odt', documentId: 'doc-new' });
      expect(order).toEqual(['new', 'export']);

      h.send('markSaved', { id: 4, documentId: 'doc-old' });
      const staleReply = await h.waitForReply(4);
      expect(markSaved).toHaveBeenCalledWith('doc-old');
      expect(staleReply).toMatchObject({ id: 4, ok: true, applied: false, documentId: 'doc-new' });

      h.send('markSaved', { id: 5, documentId: 'doc-new' });
      const currentReply = await h.waitForReply(5);
      expect(currentReply).toMatchObject({ id: 5, ok: true, applied: true, documentId: 'doc-new' });
    } finally {
      h.cleanup();
    }
  });

  it('stops an active request when the host sends cancel with its request id', async () => {
    let signal: AbortSignal | undefined;
    const load = vi.fn((_bytes: Uint8Array, _name: string, requestSignal?: AbortSignal) => {
      signal = requestSignal;
      return new Promise<boolean>(() => {});
    });
    const h = await lifecycleBridge({ load });
    try {
      h.send('load', { id: 2, bytes: new ArrayBuffer(1), name: 'waiting.odt' });
      await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
      h.send('cancel', { id: 3, requestId: 2 });
      const cancelReply = await h.waitForReply(3);
      expect(cancelReply).toMatchObject({ id: 3, ok: true, cancelled: true });
      expect(signal?.aborted).toBe(true);
    } finally {
      h.cleanup();
    }
  });
});
