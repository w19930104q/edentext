// The postMessage protocol between an embedded editor and its host page; the host side
// is public/embed.js, the messages are listed in docs/architecture/embed.md.
import type { HostAi, HostDictation, HostTemplates } from '../storage/hostConfig.svelte';
import { fetchAsset } from '../utils/loadFailure';

export const PROTOCOL = 1;

export type ExportFormat = 'odt' | 'docx' | 'pdf';

export interface EmbedSettings {
  user?: string;
  locale?: string;
  theme?: string;
  chrome?: string;
  name?: string;
  accent?: string;
  ai?: boolean | HostAi;
  dictation?: boolean | HostDictation;
  templates?: boolean | HostTemplates;
}

export interface EmbedDocumentIdentity {
  documentId: string;
  name: string;
}

export interface EmbedExportResult {
  bytes: Uint8Array;
  mime: string;
  name: string;
  documentId?: string;
}

export interface EmbedMarkSavedResult {
  applied: boolean;
  documentId: string;
  name: string;
}

export interface EmbedApi {
  configure(settings: EmbedSettings): void;
  /** False when the reader backed out (a password not given). */
  load(bytes: Uint8Array, name: string, signal?: AbortSignal): Promise<boolean>;
  newDocument(name?: string, signal?: AbortSignal): void | Promise<void | EmbedDocumentIdentity>;
  exportAs(format: ExportFormat, signal?: AbortSignal): Promise<EmbedExportResult>;
  markSaved(documentId?: string): EmbedMarkSavedResult | boolean | void;
  documentIdentity(): EmbedDocumentIdentity;
}

export function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(new DOMException('Embed request cancelled', 'AbortError'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      reject(new DOMException('Embed request cancelled', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Embed request cancelled', 'AbortError');
}

// Pinned by the first `init`: nothing about the document goes anywhere before it. An
// opaque origin ("null", a sandboxed or file:// host) can only be answered with '*'.
let hostOrigin: string | null = null;

// The hosts that may drive the editor: VITE_EMBED_ORIGINS (space- or comma-separated) at
// build time, else embed.config.json beside index.html ({ "origins": [...] }, "self" for
// the editor's own origin). With neither, the first page to send `init` is the host.
const buildHosts = import.meta.env.VITE_EMBED_ORIGINS?.split(/[\s,]+/).filter(Boolean);

// A file that arrives but is malformed allows no host, since it was meant to restrict.
async function configuredHosts(): Promise<string[] | undefined> {
  if (buildHosts?.length) return buildHosts;
  const res = await fetchAsset(new URL('embed.config.json', location.href).href, { cache: 'no-cache' }).catch(() => null);
  if (!res) return undefined;
  const origins = await res.json().then((c) => c?.origins, () => null);
  if (!Array.isArray(origins)) {
    console.error('[embed] embed.config.json needs { "origins": [...] }; no host may drive the editor');
    return [];
  }
  return origins.map((o) => (o === 'self' ? location.origin : String(o)));
}

/** Tell the host something; dropped until it has introduced itself. */
export function notify(type: string, data: Record<string, unknown> = {}, transfer: Transferable[] = []): void {
  if (hostOrigin === null) return;
  window.parent.postMessage({ edentext: PROTOCOL, type, ...data }, hostOrigin === 'null' ? '*' : hostOrigin, transfer);
}

export async function startBridge(api: EmbedApi): Promise<() => void> {
  const allowedHosts = await configuredHosts();
  // Requests are handled in arrival order. A newer document replacement aborts the
  // previous replacement still waiting in asynchronous import work; the queue then
  // lets the later intent commit before exports and mark-saved replies run.
  const controllers = new Map<unknown, AbortController>();
  let queue: Promise<unknown> = Promise.resolve();
  let latestMutationId: unknown = null;

  const abortRequest = (id: unknown, reason?: unknown): void => {
    const controller = controllers.get(id);
    if (controller && !controller.signal.aborted) controller.abort(reason ?? new Error('embed request superseded'));
  };

  const reply = (msg: Record<string, unknown>, data: Record<string, unknown>, transfer: Transferable[] = []): void => {
    notify('response', { ...data, id: msg.id }, transfer);
  };

  async function handleRequest(msg: Record<string, unknown>, signal: AbortSignal): Promise<void> {
    try {
      switch (msg.type) {
        case 'init':
        case 'configure':
          api.configure(msg as EmbedSettings);
          return reply(msg, { ok: true, documentId: api.documentIdentity().documentId });
        case 'load': {
          if (!(msg.bytes instanceof ArrayBuffer || ArrayBuffer.isView(msg.bytes))) throw new Error('load needs bytes');
          const v = msg.bytes as ArrayBuffer | ArrayBufferView;
          const bytes = v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
          const ok = await api.load(bytes, String(msg.name ?? 'document.odt'), signal);
          const identity = api.documentIdentity();
          return reply(msg, { ok, documentId: identity.documentId, name: identity.name });
        }
        case 'new': {
          await api.newDocument(typeof msg.name === 'string' ? msg.name : undefined, signal);
          const identity = api.documentIdentity();
          return reply(msg, { ok: true, documentId: identity.documentId, name: identity.name });
        }
        case 'export': {
          if (msg.format !== 'odt' && msg.format !== 'docx' && msg.format !== 'pdf') {
            throw new Error('export needs format odt, docx or pdf');
          }
          const out = await api.exportAs(msg.format, signal);
          const buffer = out.bytes.buffer.slice(out.bytes.byteOffset, out.bytes.byteOffset + out.bytes.byteLength) as ArrayBuffer;
          return reply(msg, {
            ok: true,
            bytes: buffer,
            mime: out.mime,
            name: out.name,
            documentId: out.documentId ?? api.documentIdentity().documentId,
          }, [buffer]);
        }
        case 'markSaved': {
          const documentId = typeof msg.documentId === 'string' ? msg.documentId : undefined;
          const result = api.markSaved(documentId);
          const identity = api.documentIdentity();
          const saved: EmbedMarkSavedResult = result && typeof result === 'object'
            ? result as EmbedMarkSavedResult
            : { applied: result ?? true, documentId: identity.documentId, name: identity.name };
          return reply(msg, { ok: true, ...saved });
        }
        case 'cancel':
          abortRequest(msg.requestId ?? msg.id);
          return reply(msg, { ok: true, cancelled: true });
        default:
          throw new Error(`unknown message ${String(msg.type)}`);
      }
    } catch (err) {
      if (signal.aborted) {
        const error = signal.reason instanceof Error ? signal.reason.message : 'embed request cancelled';
        return reply(msg, { ok: false, code: 'cancelled', cancelled: true, error });
      }
      reply(msg, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  const onMessage = (e: MessageEvent): void => {
    const msg = e.data as { edentext?: number; type?: string; id?: unknown } | null;
    if (e.source !== window.parent || msg?.edentext !== PROTOCOL) return;
    if (msg.type === 'init' && hostOrigin === null) {
      // A turned-away page learns only that, so its developer sees why nothing loads.
      if (allowedHosts && !allowedHosts.includes(e.origin)) {
        return window.parent.postMessage({ edentext: PROTOCOL, type: 'refused' }, '*');
      }
      hostOrigin = e.origin;
    }
    if (e.origin !== hostOrigin) return;

    const message = msg as Record<string, unknown>;
    if (msg.type === 'cancel') {
      abortRequest(message.requestId ?? msg.id);
      return reply(message, { ok: true, cancelled: true });
    }

    const id = msg.id ?? Symbol('embed-request');
    const controller = new AbortController();
    controllers.set(id, controller);
    if (msg.type === 'load' || msg.type === 'new') {
      if (latestMutationId !== null && latestMutationId !== id) abortRequest(latestMutationId);
      latestMutationId = id;
    }
    const job = queue.then(() => handleRequest(message, controller.signal));
    queue = job.catch(() => {});
    void job.finally(() => {
      if (controllers.get(id) === controller) controllers.delete(id);
    });
  };
  addEventListener('message', onMessage);
  // No document data rides on it, so it goes out before the host has introduced itself.
  window.parent.postMessage({ edentext: PROTOCOL, type: 'ready', protocol: PROTOCOL, version: __APP_VERSION__ }, '*');
  return () => removeEventListener('message', onMessage);
}
