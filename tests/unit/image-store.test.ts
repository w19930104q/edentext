import { describe, it, expect, vi, afterEach } from 'vitest';
import { stashImages, putImages, IDB_SRC, keyOf, legacyKeyOf, pictureKeyMatches, holdImage, withHeldImages, fetchImagesWith } from '../../src/lib/storage/imageStore';
import { fakeIndexedDb } from '../fakeIdb';

const big = (fill: string) => `data:image/png;base64,${fill.repeat(5000)}`;

const doc = (...content: any[]) => ({ type: 'doc', content });
const img = (src: string) => ({ type: 'image', attrs: { src, width: 100 } });
const para = (...content: any[]) => ({ type: 'paragraph', content });

describe('stashImages', () => {
  it('replaces a large picture and keeps its other attrs', () => {
    const src = big('A');
    const json: any = doc(para(img(src)));
    const { json: slim, blobs } = stashImages(json);
    const out = (slim as any).content[0].content[0];
    expect(out.attrs.src.startsWith(IDB_SRC)).toBe(true);
    expect(out.attrs.width).toBe(100);
    expect([...blobs.values()]).toEqual([src]);
    // The caller's JSON is what the editor is still holding.
    expect(json.content[0].content[0].attrs.src).toBe(src);
  });

  it('leaves an icon and a non-data src inline', () => {
    const { json: slim, blobs } = stashImages(doc(para(img('data:image/png;base64,AAAA'), img('https://x/y.png'))));
    expect(blobs.size).toBe(0);
    expect((slim as any).content[0].content[0].attrs.src).toBe('data:image/png;base64,AAAA');
    expect((slim as any).content[0].content[1].attrs.src).toBe('https://x/y.png');
  });

  it('reaches a picture at any depth and dedupes by content', () => {
    const src = big('B');
    const cell = (...c: any[]) => ({ type: 'tableCell', content: c });
    const { json: slim, blobs } = stashImages(doc(
      { type: 'table', content: [{ type: 'tableRow', content: [cell(para(img(src)))] }] },
      { type: 'textBox', content: [para(img(src))] },
    ));
    expect(blobs.size).toBe(1);
    const keys = JSON.stringify(slim).match(new RegExp(`${IDB_SRC}[a-z0-9]+`, 'g'));
    expect(keys?.length).toBe(2);
    expect(new Set(keys).size).toBe(1);
  });

  it('gives two different pictures two keys', () => {
    const { blobs } = stashImages(doc(para(img(big('C')), img(big('D')))));
    expect(blobs.size).toBe(2);
  });

  it('uses full content identity for equal-length pictures with identical samples', () => {
    const prefix = 'data:image/png;base64,' + 'A'.repeat(5000);
    const tail = 'Z'.repeat(4096);
    const first = `${prefix}${'1'.repeat(12000)}${tail}`;
    const second = `${prefix}${'2'.repeat(12000)}${tail}`;

    expect(first.length).toBe(second.length);
    expect(first.slice(0, 4096)).toBe(second.slice(0, 4096));
    expect(first.slice(-4096)).toBe(second.slice(-4096));
    expect(legacyKeyOf(first)).toBe(legacyKeyOf(second));
    expect(keyOf(first)).not.toBe(keyOf(second));
    expect(pictureKeyMatches(legacyKeyOf(first), first)).toBe(true);
    expect(pictureKeyMatches(keyOf(first), first)).toBe(true);
    expect(pictureKeyMatches(keyOf(first), second)).toBe(false);

    const { json: slim, blobs } = stashImages(doc(para(img(first), img(second))));
    expect(blobs.size).toBe(2);
    expect(new Set(blobs.keys()).size).toBe(2);
    expect(JSON.stringify(slim).match(new RegExp(`${IDB_SRC}[0-9a-f]{64}`, 'g'))).toHaveLength(2);
  });

  it('resolves held session pictures and counts keys still missing', () => {
    const key = 'a'.repeat(64);
    const src = 'data:image/png;base64,QQ==';
    expect(holdImage(key, src)).toBe(true);
    const value = {
      found: { attrs: { src: `${IDB_SRC}${key}` } },
      missing: { attrs: { src: `${IDB_SRC}${'b'.repeat(64)}` } },
    };
    const result = withHeldImages(value);
    expect(result.json.found.attrs.src).toBe(src);
    expect(result.missing).toBe(1);
  });
});

afterEach(() => {
  fetchImagesWith(null);
});

describe('putImages', () => {
  it('sweeps what no document names any more, and nothing else', async () => {
    const idb = fakeIndexedDb();
    vi.stubGlobal('indexedDB', { open: idb.open });
    localStorage.clear();
    // A second document, stored by another tab and not open here.
    localStorage.setItem('edentext-doc@d2', JSON.stringify({ attrs: { src: `${IDB_SRC}theirs` } }));
    idb.data.set('theirs', big('B'));
    idb.data.set('orphan', big('C'));
    await putImages(new Map([['mine', big('A')]]));
    expect([...idb.data.keys()].sort()).toEqual(['mine', 'theirs']);
  });
});
