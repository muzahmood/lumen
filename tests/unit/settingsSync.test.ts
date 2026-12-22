// @vitest-environment jsdom
/** Settings that follow you to every device: what's taken from another device's save, and what's sent. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const saved: string[] = [];
let serverAt = 100;

vi.mock('../../src/lib/api', () => {
  class ApiError extends Error {}
  class NetworkError extends Error {}
  return {
    ApiError,
    NetworkError,
    // Unlocked: what's sent is encrypted (api.saveSettings, a stand-in here).
    currentCodec: () => ({}),
    api: {
      openSettings: async (s: { data: string }) => s.data,
      saveSettings: async (json: string) => {
        saved.push(json);
        serverAt += 10;
        return { ok: true, at: serverAt };
      },
    },
  };
});

// jsdom has no matchMedia; settings.ts reads the system theme at load.
window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;

const { receiveSettings, usable } = await import('../../src/lib/settingsSync');
const { useSettings } = await import('../../src/lib/settings');

const stored = (values: object, at: number, enc = true) => ({ at, enc, data: JSON.stringify(values), kgen: 0 });
const stamp = () => JSON.parse(localStorage.getItem('kb.settings.sync') || 'null');

beforeEach(() => {
  localStorage.clear();
  saved.length = 0;
  useSettings.getState().update({ theme: 'system', noteFont: 'sans', fontSize: 16, sort: 'updated' });
  localStorage.removeItem('kb.settings.sync');
});

describe('another device’s settings', () => {
  it('are taken only where they fit this version, never for text size, and not for settings it no longer has', () => {
    expect(usable({ theme: 'dark', accent: 'teal', fontSize: 30, defaultMode: 'read', noteFont: 7, exportPaper: null, workspaceName: 'Mine', sort: 'title' })).toEqual({ theme: 'dark', sort: 'title' });
  });

  it('leave out values this version doesn’t know, one by one, keeping the rest', () => {
    const unknown = {
      theme: 'purple',
      sort: 'sideways',
      readingWidth: 'huge',
      noteFont: 'comic',
      remoteImages: 'never',
      captureTo: 'inbox',
      exportFormat: 'docx',
      exportPaper: 'a3',
      livePreview: 'yes',
      accent: 'toString',
    };
    expect(usable(unknown)).toEqual({});
    expect(usable({ ...unknown, sort: 'title', noteFont: 'mono' })).toEqual({ sort: 'title', noteFont: 'mono' });
  });

  it('that can’t be read as settings at all change nothing', () => {
    for (const v of [null, 5, 'theme', ['dark']]) expect(usable(v)).toEqual({});
  });

  it('apply whole when newer than what this device last had, over a change here not yet sent: the last save wins', async () => {
    useSettings.getState().update({ sort: 'title' }); // changed here, not yet sent
    expect(stamp().unsent).toBe(true);
    await receiveSettings(stored({ theme: 'dark', sort: 'updated', noteFont: 'serif' }, 50));
    const s = useSettings.getState();
    expect([s.theme, s.sort, s.noteFont]).toEqual(['dark', 'updated', 'serif']);
    expect(saved).toEqual([]);
    expect(stamp()).toEqual({ at: 50, unsent: false });
  });

  it('not newer: this device’s change is sent, all its synced settings together', async () => {
    // As an older version left it: in step at 10, nothing left to send.
    localStorage.setItem('kb.settings.sync', JSON.stringify({ at: 10, dirty: [] }));
    useSettings.getState().update({ noteFont: 'mono' });
    await receiveSettings(stored({ theme: 'light' }, 10));
    expect(saved).toHaveLength(1);
    expect(JSON.parse(saved[0])).toMatchObject({ theme: 'system', noteFont: 'mono', sort: 'updated' });
    expect(stamp()).toEqual({ at: 110, unsent: false });
  });

  it('an older version’s changes left to send are still sent', async () => {
    localStorage.setItem('kb.settings.sync', JSON.stringify({ at: 70, dirty: ['theme'] }));
    await receiveSettings(stored({ theme: 'dark' }, 70));
    expect(saved).toHaveLength(1);
  });

  it('are left alone when nothing changed anywhere', async () => {
    localStorage.setItem('kb.settings.sync', JSON.stringify({ at: 70, dirty: [] }));
    await receiveSettings(stored({ theme: 'dark' }, 70));
    expect(saved).toEqual([]);
    expect(useSettings.getState().theme).toBe('system');
  });

  it('start from this device’s when none were saved, and are re-saved when found unencrypted', async () => {
    localStorage.setItem('kb.settings.sync', JSON.stringify({ at: 70, dirty: [] }));
    await receiveSettings(null);
    expect(saved).toHaveLength(1);
    await receiveSettings(stored({ theme: 'system' }, stamp().at, false));
    expect(saved).toHaveLength(2);
  });
});

describe('settings stored in this browser', () => {
  async function loadWith(stored: unknown) {
    localStorage.setItem('kb.settings', JSON.stringify(stored));
    vi.resetModules();
    const fresh = await import('../../src/lib/settings');
    return fresh.useSettings.getState();
  }

  it('keep what fits, bring numbers into range, fall back to the default for the rest, and ignore settings no longer here', async () => {
    const s = await loadWith({
      theme: 'dark',
      defaultMode: 'split',
      sort: 7,
      accent: 'blue',
      fontSize: 40,
      sidebarWidth: 'wide',
      listWidth: 100,
      autoLockMinutes: -5,
      expandedFolders: ['a', 3, 'b'],
      exportPaper: 'a3',
      workspaceName: 'Field notes',
    });
    expect(s).toMatchObject({
      theme: 'dark',
      sort: 'updated',
      fontSize: 21,
      sidebarWidth: 252,
      listWidth: 260,
      autoLockMinutes: 0,
      expandedFolders: ['a', 'b'],
    });
    for (const gone of ['defaultMode', 'accent', 'exportPaper', 'workspaceName']) expect(s).not.toHaveProperty(gone);
  });

  it('start from the defaults when what’s stored isn’t settings', async () => {
    for (const v of [null, 5, 'x', [1]]) expect((await loadWith(v)).theme).toBe('system');
  });

  it('still take a font chosen under its earlier name, if it’s one there is', async () => {
    expect((await loadWith({ editorFont: 'serif' })).noteFont).toBe('serif');
    expect((await loadWith({ editorFont: 'comic' })).noteFont).toBe('sans');
    expect((await loadWith({ editorFont: 'serif', noteFont: 'mono' })).noteFont).toBe('mono');
  });
});
