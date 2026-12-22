// @vitest-environment jsdom
/**
 * Uploading from a note (src/lib/upload.ts): large photos are shrunk before upload, everything else
 * goes as it is (GIFs keep their animation, SVGs their vectors, PNGs their transparency when WebP
 * isn't available); the Markdown each kind of file gets; and the file picker. jsdom has no image
 * decoding or canvas, so those are stood in for.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { json, polyfillMatchMedia, standInServer, type StandIn } from './cov-helpers';

polyfillMatchMedia();

let upload: typeof import('../../src/lib/upload');
let server: StandIn;
let bitmap: { width: number; height: number; close: ReturnType<typeof vi.fn> };
let drawn: Array<{ w: number; h: number }>;
/** What the canvas can encode: type → resulting size in bytes (null: can't). */
let encodes: Record<string, number | null>;

const fileOf = (size: number, type: string, name = 'photo.jpg') => new File([new Uint8Array(size)], name, { type, lastModified: 1234 });

beforeEach(async () => {
  server = standInServer();
  bitmap = { width: 4000, height: 3000, close: vi.fn() };
  drawn = [];
  encodes = { 'image/webp': 300_000, 'image/jpeg': 350_000 };
  vi.stubGlobal('createImageBitmap', vi.fn(async () => bitmap));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    return { drawImage: (_b: unknown, _x: number, _y: number, w: number, h: number) => drawn.push({ w, h }) } as never;
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb: BlobCallback, type?: string) => {
    const size = encodes[type ?? ''];
    // Safari answers a WebP request with a PNG.
    cb(size === null || size === undefined ? new Blob([new Uint8Array(10)], { type: 'image/png' }) : new Blob([new Uint8Array(size)], { type }));
  });
  vi.resetModules();
  upload = await import('../../src/lib/upload');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('shrinking photos before upload', () => {
  it('scales a large photo to 2560 pixels on its long side, as WebP, keeping its name', async () => {
    const out = await upload.prepareImage(fileOf(5_000_000, 'image/jpeg', 'IMG_0001.JPG'));
    expect(drawn).toEqual([{ w: 2560, h: 1920 }]);
    expect(out).toMatchObject({ name: 'IMG_0001.webp', type: 'image/webp', size: 300_000, lastModified: 1234 });
    expect(bitmap.close).toHaveBeenCalled();
  });

  it('leaves small images, GIFs, SVGs and icons alone without decoding them', async () => {
    for (const f of [fileOf(100_000, 'image/jpeg'), fileOf(5_000_000, 'image/gif', 'a.gif'), fileOf(5_000_000, 'image/svg+xml', 'a.svg'), fileOf(900_000, 'image/x-icon', 'f.ico'), fileOf(5_000_000, 'application/pdf', 'a.pdf')]) {
      expect(await upload.prepareImage(f)).toBe(f);
    }
    expect(createImageBitmap).not.toHaveBeenCalled();
  });

  it('leaves a mid-sized image that’s already small enough on screen', async () => {
    bitmap.width = 2000;
    bitmap.height = 1500;
    const f = fileOf(1_000_000, 'image/jpeg');
    expect(await upload.prepareImage(f)).toBe(f);
    expect(drawn).toEqual([]);
    expect(bitmap.close).toHaveBeenCalled();
  });

  it('keeps the original when the browser can’t decode it (HEIC, say)', async () => {
    vi.stubGlobal('createImageBitmap', vi.fn(async () => Promise.reject(new DOMException('decode failed', 'InvalidStateError'))));
    const f = fileOf(3_000_000, 'image/heic', 'IMG.HEIC');
    expect(await upload.prepareImage(f)).toBe(f);
  });

  it('converts a HEIC photo wherever it can be read, small, already small enough, or coming out larger', async () => {
    encodes['image/webp'] = null;
    encodes['image/jpeg'] = 900_000;
    bitmap.width = 1200;
    bitmap.height = 900;
    // Small, not to be scaled, and larger as JPEG (HEIC packs tighter): converted all the same.
    const out = await upload.prepareImage(fileOf(300_000, 'image/heic', 'IMG_0042.HEIC'));
    expect(out).toMatchObject({ name: 'IMG_0042.jpg', type: 'image/jpeg', size: 900_000 });
    expect(drawn).toEqual([{ w: 1200, h: 900 }]);
    // Known by its name when the browser gave no type.
    expect(await upload.prepareImage(fileOf(300_000, '', 'IMG_0043.heic'))).toMatchObject({ name: 'IMG_0043.jpg', type: 'image/jpeg' });
  });

  it('leaves animated WebP, PNG and AVIF alone, which shrinking would flatten to their first frame', async () => {
    const bytes = (size: number, head: number[]) => {
      const b = new Uint8Array(size);
      b.set(head);
      return b;
    };
    const text = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
    const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
    const webp = (flags: number) => new File([bytes(5_000_000, [...text('RIFF'), 0, 0, 0, 0, ...text('WEBPVP8X'), 10, 0, 0, 0, flags])], 'a.webp', { type: 'image/webp' });
    const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];
    const chunk = (type: string, length: number) => [...u32(length), ...text(type), ...new Array(length + 4).fill(0)];
    const png = (...chunks: number[][]) => new File([bytes(5_000_000, [...PNG_SIG, ...chunks.flat()])], 'a.png', { type: 'image/png' });
    const animatedWebp = webp(0x02);
    expect(await upload.prepareImage(animatedWebp)).toBe(animatedWebp);
    const apng = png(chunk('IHDR', 13), chunk('tEXt', 2000), chunk('acTL', 8), chunk('IDAT', 100));
    expect(await upload.prepareImage(apng)).toBe(apng);
    const avis = new File([bytes(5_000_000, [0, 0, 0, 32, ...text('ftypavis')])], 'a.avif', { type: 'image/avif' });
    expect(await upload.prepareImage(avis)).toBe(avis);
    expect(createImageBitmap).not.toHaveBeenCalled();
    // Still ones are shrunk as before.
    expect((await upload.prepareImage(webp(0x10))).size).toBe(300_000);
    expect((await upload.prepareImage(png(chunk('IHDR', 13), chunk('IDAT', 100), chunk('acTL', 8)))).size).toBe(300_000);
  });

  it('without WebP, a photo goes as JPEG, but a PNG stays a PNG so it keeps its transparency', async () => {
    encodes['image/webp'] = null;
    const photo = await upload.prepareImage(fileOf(5_000_000, 'image/jpeg', 'a.jpeg'));
    expect(photo).toMatchObject({ name: 'a.jpg', type: 'image/jpeg' });
    const png = fileOf(5_000_000, 'image/png', 'logo.png');
    expect(await upload.prepareImage(png)).toBe(png);
  });

  it('keeps the original when shrinking wouldn’t make it smaller, or there’s no canvas', async () => {
    encodes['image/webp'] = 6_000_000;
    const f = fileOf(5_000_000, 'image/jpeg');
    expect(await upload.prepareImage(f)).toBe(f);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    expect(await upload.prepareImage(f)).toBe(f);
  });

  it('names a nameless file “image”', async () => {
    const out = await upload.prepareImage(fileOf(5_000_000, 'image/jpeg', '.jpg'));
    expect(out.name).toBe('image.webp');
  });
});

describe('the Markdown for an upload', () => {
  it('shows images, video and audio, and links anything else', () => {
    expect(upload.markdownFor({ mime: 'image/png', name: 'my_holiday-photo.png', url: '/api/files/f1/my_holiday-photo.png' })).toBe('![my holiday photo](/api/files/f1/my_holiday-photo.png)');
    expect(upload.markdownFor({ mime: 'video/mp4', name: 'clip.mp4', url: '/api/files/f2/clip.mp4' })).toBe('![clip](/api/files/f2/clip.mp4)');
    expect(upload.markdownFor({ mime: 'audio/mpeg', name: 'memo.mp3', url: '/api/files/f3/memo.mp3' })).toBe('![memo](/api/files/f3/memo.mp3)');
    expect(upload.markdownFor({ mime: 'audio/ogg', name: 'PTT-20261122.opus', url: '/api/files/f5/PTT-20261122.opus' })).toBe('![PTT 20261122](/api/files/f5/PTT-20261122.opus)');
    expect(upload.markdownFor({ mime: 'application/pdf', name: 'Invoice 7.pdf', url: '/api/files/f4/Invoice%207.pdf' })).toBe('[📎 Invoice 7.pdf](/api/files/f4/Invoice%207.pdf)');
    // Android's camera and photo picker name files by number alone.
    expect(upload.markdownFor({ mime: 'image/webp', name: '1000000037.webp', url: '/api/files/f6/1000000037.webp' })).toBe('![Photo](/api/files/f6/1000000037.webp)');
    expect(upload.markdownFor({ mime: 'video/mp4', name: '20261218_101500.mp4', url: '/api/files/f7/20261218_101500.mp4' })).toBe('![Video](/api/files/f7/20261218_101500.mp4)');
    // A name that's all separators keeps its own name as the label.
    expect(upload.markdownFor({ mime: 'image/png', name: '__.png', url: '/u' })).toBe('![__.png](/u)');
  });

  it('links, rather than embeds, what a note couldn’t show: a HEIC photo, a .3gp video, audio a note can’t tell is audio', () => {
    expect(upload.markdownFor({ mime: 'image/heic', name: 'IMG_0042.HEIC', url: '/api/files/f6/IMG_0042.HEIC' })).toBe('[📎 IMG_0042.HEIC](/api/files/f6/IMG_0042.HEIC)');
    expect(upload.markdownFor({ mime: 'image/tiff', name: 'scan.tif', url: '/api/files/f7/scan.tif' })).toBe('[📎 scan.tif](/api/files/f7/scan.tif)');
    expect(upload.markdownFor({ mime: 'video/3gpp', name: 'clip.3gp', url: '/api/files/f8/clip.3gp' })).toBe('[📎 clip.3gp](/api/files/f8/clip.3gp)');
    expect(upload.markdownFor({ mime: 'audio/amr', name: 'call.amr', url: '/api/files/f9/call.amr' })).toBe('[📎 call.amr](/api/files/f9/call.amr)');
    // Its address doesn't say it's audio, so a note would show it as a (broken) picture.
    expect(upload.markdownFor({ mime: 'audio/mpeg', name: 'memo', url: '/api/files/fa/memo' })).toBe('[📎 memo](/api/files/fa/memo)');
    // A type with parameters (an encrypted upload keeps the browser's own) is known by its kind.
    expect(upload.markdownFor({ mime: 'audio/webm;codecs=opus', name: 'rec.weba', url: '/api/files/fb/rec.weba' })).toBe('![rec](/api/files/fb/rec.weba)');
  });

  /** Unlocked, with the server answering an upload as the Worker does: its name and type stay in `sealed`. */
  async function unlocked() {
    const [apiMod, e2ee, crypto] = await Promise.all([import('../../src/lib/api'), import('../../src/lib/e2ee'), import('../../src/lib/crypto')]);
    apiMod.setCodec(e2ee.createCodec(await crypto.newMasterKey()));
    server.on('POST', '/api/files', (req) => {
      const id = req.headers['x-file-id'];
      return json(201, { id, name: '', mime: 'application/octet-stream', enc: true, sealed: req.headers['x-kb-sealed'], url: `/api/files/${id}` });
    });
  }

  it('gives a file its type from its name when the browser gave none, and a voice note the extension a note plays it by', async () => {
    await unlocked();
    const opus = await upload.uploadForNote(new File([new Uint8Array(10)], 'PTT-0001.opus', { type: '' }), true);
    expect(opus.file.mime).toBe('audio/ogg');
    expect(opus.markdown).toBe(`![PTT 0001](/api/files/${opus.file.id}/PTT-0001.opus)`);
    const memo = await upload.uploadForNote(new File([new Uint8Array(10)], 'Voice 001', { type: 'audio/mp4' }), true);
    expect(memo.file.name).toBe('Voice-001.m4a');
    expect(memo.markdown).toBe(`![Voice 001](/api/files/${memo.file.id}/Voice-001.m4a)`);
    // Named as what it is already: left so.
    const song = await upload.uploadForNote(new File([new Uint8Array(10)], 'song.mp3', { type: 'audio/mpeg' }), true);
    expect(song.file.name).toBe('song.mp3');
  });

  it('uploads with a safe name (a pasted image has none)', async () => {
    await unlocked();
    const res = await upload.uploadForNote(new File([new Uint8Array(10)], '', { type: 'image/png' }), false);
    expect(res.file.name).toBe('pasted-image.png');
    expect(res.markdown).toBe(`![pasted image](/api/files/${res.file.id}/pasted-image.png)`);
    expect(createImageBitmap).not.toHaveBeenCalled();
  });
});

describe('the file picker', () => {
  it('resolves with the chosen files, or none when cancelled, and leaves nothing behind', async () => {
    const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
      queueMicrotask(() => this.dispatchEvent(new Event('cancel')));
    });
    const none = await upload.pickFiles('image/*', false, 'camera');
    expect(none).toEqual([]);
    const input = click.mock.contexts[0] as HTMLInputElement;
    expect(input).toMatchObject({ type: 'file', accept: 'image/*', multiple: false });
    expect(input.getAttribute('capture')).toBe('environment');
    expect(document.querySelectorAll('input[type=file]')).toHaveLength(0);

    const chosen = [new File(['a'], 'a.txt')];
    click.mockImplementation(function (this: HTMLInputElement) {
      Object.defineProperty(this, 'files', { value: chosen });
      queueMicrotask(() => {
        this.dispatchEvent(new Event('change'));
        this.dispatchEvent(new Event('cancel')); // a late second event changes nothing
      });
    });
    expect(await upload.pickFiles('.md')).toEqual(chosen);
    expect((click.mock.contexts[1] as HTMLInputElement).webkitdirectory).toBe(false);
    expect(await upload.pickFiles('.md', true, 'folder')).toEqual(chosen);
    expect((click.mock.contexts[2] as HTMLInputElement).webkitdirectory).toBe(true);
    expect(document.querySelectorAll('input[type=file]')).toHaveLength(0);
  });
});
