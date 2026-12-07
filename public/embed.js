/*! EdenText embed helper | MIT License | Copyright (c) 2026 Steffen Becker */
// EdenText embed helper: puts the editor in an iframe and drives it over postMessage.
// Usage and messages: docs/architecture/embed.md. Load it as a module from the same
// EdenText instance the iframe shows, e.g. import { EdenTextFrame } from '…/embed.js'.
const PROTOCOL = 1;

// The instance serving this file; the npm package's copy defaults to /edentext/ instead.
const defaultUrl = () => new URL('./', import.meta.url);

export class EdenTextRequestError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'EdenTextRequestError';
    this.code = code;
  }
}

export class EdenTextTimeoutError extends EdenTextRequestError {
  /** @param {number} timeoutMs */
  constructor(timeoutMs) {
    super('timeout', `EdenText request timed out after ${timeoutMs}ms`);
    this.name = 'EdenTextTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

export class EdenTextCancelledError extends EdenTextRequestError {
  /** @param {string} [message] */
  constructor(message = 'EdenText request was cancelled') {
    super('cancelled', message);
    this.name = 'EdenTextCancelledError';
  }
}

export class EdenTextDestroyedError extends EdenTextRequestError {
  constructor() {
    super('destroyed', 'EdenText frame was destroyed');
    this.name = 'EdenTextDestroyedError';
  }
}

export class EdenTextFrame {
  #frame;
  #origin;
  #settings;
  #next = 0;
  #pending = new Map();
  #listeners = new Map();
  #destroyed = false;
  #readyResolve;
  #readyReject;

  /**
   * @param {HTMLElement} container where the iframe goes
   * @param {{ url?: string, user?: string, locale?: string, theme?: string, chrome?: string, name?: string, accent?: string, ai?: boolean | object, dictation?: boolean | object, templates?: boolean | object }} [options]
   *   `url`: the EdenText instance, by default the one serving this file. Types: embed.d.ts.
   */
  constructor(container, { url, ...settings } = {}) {
    const src = new URL(url ?? defaultUrl(), location.href);
    src.searchParams.set('embed', '1');
    this.#origin = src.origin;
    this.#settings = settings;
    const frame = document.createElement('iframe');
    frame.src = src.href;
    frame.title = 'EdenText';
    // The microphone is for dictation, unless the host switches it off from the start.
    frame.allow = `clipboard-read; clipboard-write; local-fonts${settings.dictation === false ? '' : '; microphone'}`;
    frame.style.cssText = 'border:0;width:100%;height:100%;display:block';
    this.#frame = frame;
    /** Resolves once the editor is up and has taken `settings`. */
    this.ready = new Promise((resolve, reject) => {
      this.#readyResolve = resolve;
      this.#readyReject = reject;
    });
    addEventListener('message', this.#handleMessage);
    container.append(frame);
  }

  #handleMessage = (/** @type {MessageEvent} */ e) => {
    const m = e.data;
    if (e.source !== this.#frame.contentWindow || e.origin !== this.#origin || typeof m?.edentext !== 'number') return;
    if (m.type === 'ready' && (m.protocol ?? m.edentext) !== PROTOCOL) {
      this.#readyReject?.(new Error(`EdenText ${m.version} at ${this.#origin} speaks protocol ${m.protocol ?? m.edentext}; this helper speaks ${PROTOCOL}. Use the helper from the same release.`));
      return;
    }
    if (m.edentext !== PROTOCOL) return;
    if (m.type === 'refused') {
      this.#readyReject?.(new Error(`EdenText at ${this.#origin} does not accept ${location.origin} as its host: add it to the instance's embed.config.json.`));
      return;
    }
    if (m.type === 'ready') {
      this.version = m.version;
      this.#send('init', this.#settings).then(
        () => this.#readyResolve?.(this),
        (error) => this.#readyReject?.(error),
      );
      return;
    }
    if (m.type === 'response') {
      const pending = this.#pending.get(m.id);
      if (!pending) return;
      pending.cleanup?.();
      this.#pending.delete(m.id);
      if (m.error !== undefined) {
        if (m.code === 'cancelled') pending.reject(new EdenTextCancelledError(m.error));
        else pending.reject(new EdenTextRequestError(m.code ?? 'request-failed', m.error));
      } else pending.resolve(m);
      return;
    }
    for (const fn of this.#listeners.get(m.type) ?? []) fn(m);
  };

  /**
   * @param {string} type
   * @param {Record<string, unknown>} [data]
   * @param {Transferable[]} [transfer]
   * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options]
   */
  #send(type, data = {}, transfer = [], options = {}) {
    const id = ++this.#next;
    return new Promise((resolve, reject) => {
      if (this.#destroyed) {
        reject(new EdenTextDestroyedError());
        return;
      }
      /** @type {{ resolve: (value: unknown) => void, reject: (error: unknown) => void, cleanup?: () => void }} */
      const pending = { resolve, reject };
      let timer;
      let onAbort;
      pending.cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        if (onAbort && options.signal) options.signal.removeEventListener('abort', onAbort);
      };
      this.#pending.set(id, pending);
      const cancelLocally = (error) => {
        if (!this.#pending.has(id)) return;
        pending.cleanup?.();
        this.#pending.delete(id);
        pending.reject(error);
        void this.#send('cancel', { requestId: id }).catch(() => {});
      };
      if (options.signal?.aborted) {
        cancelLocally(new EdenTextCancelledError());
        return;
      }
      if (options.signal) {
        onAbort = () => cancelLocally(new EdenTextCancelledError());
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
      if (typeof options.timeoutMs === 'number' && options.timeoutMs > 0) {
        timer = setTimeout(() => cancelLocally(new EdenTextTimeoutError(options.timeoutMs)), options.timeoutMs);
      }
      try {
        this.#frame.contentWindow.postMessage({ ...data, edentext: PROTOCOL, type, id }, this.#origin, transfer);
      } catch (cause) {
        pending.cleanup?.();
        this.#pending.delete(id);
        reject(new EdenTextRequestError('postmessage-failed', cause instanceof Error ? cause.message : String(cause)));
      }
    });
  }

  /**
   * Change user, locale, theme ('light'|'dark'|'allBlack'|'auto'), chrome ('ribbon'|'modern'),
   * name, accent (a preset name or '#rrggbb') ai or dictation (false hides it, an object presets its server),
   * templates (an object with items or builtIn: true offers New from Template).
   * @param {Record<string, unknown>} settings
   * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options]
   */
  async configure(settings, options) {
    await this.#send('configure', settings, [], options);
  }

  /**
   * Open a document (.odt, .ott, .docx or .dotx; the name's extension picks the reader).
   * Resolves false when the reader backed out, e.g. at a password prompt.
   * @param {Blob | ArrayBuffer | Uint8Array} data
   * @param {string} [name]
   * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options]
   */
  async load(data, name = data instanceof File ? data.name : 'document.odt', options) {
    const bytes = data instanceof Blob ? await data.arrayBuffer()
      : data instanceof ArrayBuffer ? data.slice(0)
      : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    const r = await this.#send('load', { bytes, name }, [bytes], options);
    return r.ok;
  }

  /** Start an empty, unchanged document; `name` is the host's file name for it. */
  async newDocument(name, options) {
    await this.#send('new', name === undefined ? {} : { name }, [], options);
  }

  /**
   * The document as a file to store. It stays "changed" until `markSaved()`. The returned
   * File carries `documentId`, matching the `document` and `dirty` events.
   * @param {'odt' | 'docx' | 'pdf'} format
   * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options]
   * @returns {Promise<File & { documentId: string }>}
   */
  async export(format, options) {
    const r = await this.#send('export', { format }, [], options);
    const file = new File([r.bytes], r.name, { type: r.mime });
    Object.defineProperty(file, 'documentId', { value: r.documentId ?? '', enumerable: true, configurable: true });
    return file;
  }

  /**
   * Tell the editor the exported file has been stored: the document counts as unchanged
   * from here. Pass the `documentId` from the exported File so a newer document is not
   * marked clean by a stale receipt.
   * @param {string | { signal?: AbortSignal, timeoutMs?: number }} [documentIdOrOptions]
   * @param {{ signal?: AbortSignal, timeoutMs?: number }} [options]
   */
  async markSaved(documentIdOrOptions, options) {
    let documentId;
    if (typeof documentIdOrOptions === 'string') {
      documentId = documentIdOrOptions;
    } else {
      options = documentIdOrOptions;
    }
    return this.#send('markSaved', documentId === undefined ? {} : { documentId }, [], options);
  }

  /**
   * 'dirty' ({dirty, documentId}), 'saveRequest' (the reader pressed Save or Ctrl+S),
   * 'warning' ({warnings}), 'template' ({template, name}), 'document' ({documentId, name}).
   * @param {string} type
   * @param {(message: Record<string, unknown>) => void} fn
   * @returns {() => void} unsubscribe
   */
  on(type, fn) {
    const set = this.#listeners.get(type) ?? new Set();
    this.#listeners.set(type, set);
    set.add(fn);
    return () => set.delete(fn);
  }

  destroy() {
    if (this.#destroyed) return;
    this.#destroyed = true;
    removeEventListener('message', this.#handleMessage);
    const error = new EdenTextDestroyedError();
    for (const pending of this.#pending.values()) {
      pending.cleanup?.();
      pending.reject(error);
    }
    this.#pending.clear();
    this.#readyReject?.(error);
    this.#listeners.clear();
    this.#frame.remove();
  }
}
