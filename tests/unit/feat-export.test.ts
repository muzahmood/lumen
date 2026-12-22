// @vitest-environment jsdom
/**
 * Export (src/lib/exportNote.ts): a note as Markdown (a .md, or a .zip with its images, files and
 * drawings so links work outside Lumen) and as a print layout for Save as PDF, from the text this device
 * has. Fetching, rendering and the store are stubbed; the zip is read back with fflate.
 */
import { strFromU8, unzipSync } from 'fflate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  assetBytes: vi.fn(async (url: string): Promise<Uint8Array> => new TextEncoder().encode(`bytes of ${url}`)),
  renderMarkdown: vi.fn((_md: string, _env: { resolveTitle: (t: string) => string | null }, _opts: unknown) => ''),
  hydrateAssetsNow: vi.fn(async () => undefined),
  hydrateMermaid: vi.fn(async () => undefined),
  getNote: vi.fn(),
  download: vi.fn(),
  toast: vi.fn(),
  known: null as { content: string; version: number } | null,
  notes: {} as Record<string, { id: string; title: string; deleted_at: number | null; tags?: string[] }>,
}));

vi.mock('../../src/lib/api', () => ({
  api: { assetBytes: h.assetBytes, getNote: h.getNote },
  errorMessage: (e: Error) => e.message,
}));
vi.mock('../../src/lib/assets', () => ({ decryptingAssets: () => false, hydrateAssetsNow: h.hydrateAssetsNow }));
vi.mock('../../src/lib/liveEdit', () => ({ knownText: () => h.known }));
vi.mock('../../src/lib/markdown', () => ({ renderMarkdown: h.renderMarkdown }));
vi.mock('../../src/lib/mermaid', () => ({ hydrateMermaid: h.hydrateMermaid }));
vi.mock('../../src/lib/store', () => ({ toast: h.toast, useApp: { getState: () => ({ notes: h.notes, drawingRevs: {} }) } }));
vi.mock('../../src/lib/utils', async (original) => ({ ...(await original<typeof import('../../src/lib/utils')>()), downloadBlob: h.download }));

const { exportMarkdown, exportNote, noteAttachments, printNote } = await import('../../src/lib/exportNote');

const note = (title: string, content: string, tags: string[] = []) => ({ id: 'n1', title, content, tags, created_at: 0, updated_at: Date.UTC(2026, 10, 17, 9) });

async function unzip(blob: Blob) {
  const files = unzipSync(new Uint8Array(await blob.arrayBuffer()));
  return Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strFromU8(v)]));
}

beforeEach(() => {
  vi.clearAllMocks();
  h.notes = {};
  h.known = null;
  h.assetBytes.mockImplementation(async (url: string) => new TextEncoder().encode(`bytes of ${url}`));
});

describe('what a note links to', () => {
  it('lists each image, file and drawing once, however often it’s linked', () => {
    const md = '![a](/api/files/abc123/photo%20one.png) ![a again](/api/files/abc123/photo%20one.png) [📎 r.pdf](/api/files/def456/r.pdf)\n![d](/api/drawings/dr0001.svg?v=3) ![d](/api/drawings/dr0001.svg)';
    expect(noteAttachments(md)).toEqual([
      { kind: 'file', id: 'abc123', path: 'attachments/abc123-photo-one.png', fetch: '/api/files/abc123' },
      { kind: 'file', id: 'def456', path: 'attachments/def456-r.pdf', fetch: '/api/files/def456' },
      { kind: 'drawing', id: 'dr0001', path: 'drawings/dr0001.svg', fetch: '/api/drawings/dr0001.svg', scene: { path: 'drawings/dr0001.excalidraw', fetch: '/api/drawings/dr0001/scene' } },
    ]);
  });

  it('names a file safely even when its name is badly encoded or missing', () => {
    expect(noteAttachments('![x](/api/files/abc123/%E0%A4%A.png) ![y](/api/files/zzz999)').map((a) => a.path)).toEqual(['attachments/abc123-file', 'attachments/zzz999-file']);
  });

  it('ignores ids too short to be Lumen’s', () => {
    expect(noteAttachments('![x](/api/files/abc/x.png) ![d](/api/drawings/ab.svg)')).toEqual([]);
  });
});

describe('exporting as Markdown', () => {
  it('writes a .md with the title as a heading and links back to this Lumen', async () => {
    const out = await exportMarkdown(note('Plan: Q1/Q2', 'See [other](/note/abc123def)'));
    expect(out.filename).toBe('Plan Q1 Q2.md');
    expect(out.missing).toBe(0);
    expect(await out.blob.text()).toBe(`# Plan: Q1/Q2\n\nSee [other](${location.origin}/note/abc123def)`);
  });

  it('doesn’t add a heading when the note starts with one, or has no title', async () => {
    expect(await (await exportMarkdown(note('T', '\n# Already\nx'))).blob.text()).toBe('\n# Already\nx');
    const untitled = await exportMarkdown(note('  ', 'body'));
    expect([untitled.filename, await untitled.blob.text()]).toEqual(['Untitled.md', 'body']);
  });

  it('zips the note with its files and drawings, pointing its links at the copies', async () => {
    const md = '![p](/api/files/abc123/my%20photo.png)\n![p](/api/files/abc123/my%20photo.png)\n![d](/api/drawings/dr0001.svg?v=2)\n[n](/note/abc123def)';
    const out = await exportMarkdown(note('Trip', md));
    expect(out.filename).toBe('Trip.zip');
    const files = await unzip(out.blob);
    expect(Object.keys(files).sort()).toEqual(['Trip.md', 'attachments/abc123-my-photo.png', 'drawings/dr0001.excalidraw', 'drawings/dr0001.svg']);
    expect(files['Trip.md']).toBe(
      `# Trip\n\n![p](attachments/abc123-my-photo.png)\n![p](attachments/abc123-my-photo.png)\n![d](drawings/dr0001.svg)\n[n](${location.origin}/note/abc123def)`,
    );
    expect(files['attachments/abc123-my-photo.png']).toBe('bytes of /api/files/abc123');
  });

  it('keeps links to files it couldn’t fetch pointing at Lumen, and counts them', async () => {
    h.assetBytes.mockImplementation(async (url: string) => {
      if (url.includes('gone00')) throw new Error('404');
      if (url.endsWith('/scene')) throw new Error('no scene');
      return new Uint8Array([1]);
    });
    const out = await exportMarkdown(note('T', '![a](/api/files/gone00/a.png) ![d](/api/drawings/dr0001.svg)'));
    expect(out.missing).toBe(1);
    const files = await unzip(out.blob);
    expect(Object.keys(files).sort()).toEqual(['T.md', 'drawings/dr0001.svg']);
    expect(files['T.md']).toBe(`# T\n\n![a](${location.origin}/api/files/gone00/a.png) ![d](drawings/dr0001.svg)`);
  });
});

describe('exporting from a menu', () => {
  it('takes the text this device has, unsaved changes included, else the server’s, and says what was downloaded', async () => {
    h.notes = { n1: { id: 'n1', title: 'Plan', deleted_at: null, tags: [] } };
    h.known = { content: 'typed here', version: 3 };
    await exportNote('n1', 'md');
    expect(h.download.mock.calls[0][1]).toBe('Plan.md');
    expect(await (h.download.mock.calls[0][0] as Blob).text()).toBe('# Plan\n\ntyped here');
    expect(h.toast).toHaveBeenLastCalledWith('Downloaded Plan.md', { kind: 'success' });
    h.known = null;
    h.getNote.mockResolvedValueOnce(note('Plan', 'saved there'));
    await exportNote('n1', 'md');
    expect(h.getNote).toHaveBeenCalledWith('n1');
    expect(await (h.download.mock.calls[1][0] as Blob).text()).toBe('# Plan\n\nsaved there');
  });

  it('says why when the note can’t be had', async () => {
    h.getNote.mockRejectedValueOnce(new Error('You’re offline.'));
    await exportNote('n1', 'md');
    expect(h.download).not.toHaveBeenCalled();
    expect(h.toast).toHaveBeenLastCalledWith('Couldn’t export the note: You’re offline.', { kind: 'error' });
  });
});

describe('the print layout', () => {
  beforeEach(() => {
    vi.spyOn(window, 'print').mockImplementation(() => undefined);
    document.title = 'Lumen';
  });
  afterEach(() => {
    vi.restoreAllMocks();
    document.querySelectorAll('.export-print, style[data-export-page]').forEach((el) => el.remove());
    document.body.className = '';
  });

  it('lays the note out with its title, escaped, and opens the print window, which picks the paper', async () => {
    h.renderMarkdown.mockReturnValue('<p>Body</p>');
    await printNote(note('<b>Plan</b> & co', 'Body', ['work', '<x>']));
    const root = document.querySelector('.export-print')!;
    expect(root.querySelector('h1.export-title')!.textContent).toBe('<b>Plan</b> & co');
    expect(root.querySelector('h1 b')).toBeNull();
    expect(root.textContent).not.toContain('#work');
    expect(document.head.querySelector('style[data-export-page]')!.textContent).not.toContain('size');
    // Only what kind of page it is (and so the PDF's name): browsers keep titles in their history.
    expect(document.title).toBe('Note');
    expect(document.body.classList.contains('is-exporting')).toBe(true);
    expect(window.print).toHaveBeenCalledTimes(1);
  });

  it('names the page (and so the PDF) just “Note”, and puts the title back after printing', async () => {
    await printNote(note('Divorce lawyer', 'x'));
    expect(document.title).toBe('Note');
    window.dispatchEvent(new Event('afterprint'));
    expect(document.title).toBe('Lumen');
    // The title is still printed on the page itself, which only the person sees.
    await printNote(note('Divorce lawyer', 'x'));
    expect(document.querySelector('h1.export-title')!.textContent).toBe('Divorce lawyer');
  });

  it('makes paper-friendly links, drops editing buttons and opens folded sections', async () => {
    h.renderMarkdown.mockReturnValue(
      '<p><a href="/note/abc123def">Other</a> <a class="kb-wikilink is-missing" href="#">Not yet</a> <a href="https://x.test/">Web</a></p>' +
        '<details><summary>More</summary>Hidden</details><button>Copy</button><div class="kb-block-edit">Edit</div>',
    );
    await printNote(note('T', 'x'));
    const root = document.querySelector('.export-print')!;
    expect([...root.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual([`${location.origin}/note/abc123def`, 'https://x.test/']);
    expect(root.textContent).toContain('Not yet');
    expect(root.querySelector('button, .kb-block-edit')).toBeNull();
    expect((root.querySelector('details') as HTMLDetailsElement).open).toBe(true);
  });

  it('links [[titles]] to notes in any case, skipping notes in the trash', async () => {
    h.notes = {
      a: { id: 'a', title: ' Roadmap ', deleted_at: null },
      b: { id: 'b', title: 'roadmap', deleted_at: null },
      c: { id: 'c', title: 'Old', deleted_at: 5 },
    };
    await printNote(note('T', 'x'));
    const { resolveTitle } = h.renderMarkdown.mock.calls[0][1];
    expect([resolveTitle('ROADMAP'), resolveTitle('old'), resolveTitle('nothing')]).toEqual(['a', null, null]);
  });

  it('holds back images from other websites when Settings say ask first, as reading view does', async () => {
    const { useSettings } = await import('../../src/lib/settings');
    try {
      useSettings.setState({ remoteImages: 'ask' });
      await printNote(note('T', 'x'));
      expect(h.renderMarkdown.mock.calls[0][2]).toMatchObject({ remoteImages: 'ask' });
      // The browser's rule against them holds until the page opens again, so the print keeps to it too.
      useSettings.setState({ remoteImages: 'load' });
      await printNote(note('T', 'x'));
      expect(h.renderMarkdown.mock.calls[1][2]).toMatchObject({ remoteImages: 'ask' });
      document.head.querySelector('meta[data-kb-image-rule]')!.remove();
      await printNote(note('T', 'x'));
      expect(h.renderMarkdown.mock.calls[2][2]).toMatchObject({ remoteImages: 'load' });
    } finally {
      useSettings.setState({ remoteImages: 'load' });
    }
  });

  it('puts the page back as it was once printing is over, and clears a copy an earlier export left', async () => {
    const stale = document.createElement('div');
    stale.className = 'export-print';
    document.body.appendChild(stale);
    await printNote(note('Report', 'x'));
    expect(document.querySelectorAll('.export-print')).toHaveLength(1);
    window.dispatchEvent(new Event('afterprint'));
    expect(document.querySelector('.export-print')).toBeNull();
    expect(document.head.querySelector('style[data-export-page]')).toBeNull();
    expect(document.body.classList.contains('is-exporting')).toBe(false);
    expect(document.title).toBe('Lumen');
  });
});
