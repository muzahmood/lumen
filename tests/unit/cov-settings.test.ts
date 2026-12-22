// @vitest-environment jsdom
/**
 * Settings on this device (src/lib/settings.ts) and the edges of sending them to others
 * (src/lib/settingsSync.ts), beyond settingsSync.test.ts: settings saved by earlier versions, a store
 * that can't be read or written, changes made in another tab, the system theme, and saves that fail
 * in unexpected ways.
 */
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let settings: typeof import('../../src/lib/settings');
let sync: typeof import('../../src/lib/settingsSync');
let saveSettings: ReturnType<typeof vi.fn>;
let openSettings: ReturnType<typeof vi.fn>;
let mq: { matches: boolean; listeners: Set<() => void> };

class FakeApiError extends Error {}
class FakeNetworkError extends Error {}

async function load() {
  vi.resetModules();
  vi.doMock('../../src/lib/api', () => ({
    ApiError: FakeApiError,
    NetworkError: FakeNetworkError,
    // Unlocked: what's sent is encrypted (api.saveSettings, a stand-in here).
    currentCodec: () => ({}),
    api: { saveSettings: (...a: unknown[]) => saveSettings(...a), openSettings: (...a: unknown[]) => openSettings(...a) },
  }));
  settings = await import('../../src/lib/settings');
  sync = await import('../../src/lib/settingsSync');
}

const stored = () => JSON.parse(localStorage.getItem('kb.settings') || '{}');
const stamp = () => JSON.parse(localStorage.getItem('kb.settings.sync') || 'null');

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  localStorage.clear();
  mq = { matches: false, listeners: new Set() };
  window.matchMedia = ((q: string) => ({
    get matches() {
      return q.includes('dark') ? mq.matches : false;
    },
    media: q,
    addEventListener: (_: string, fn: () => void) => mq.listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => mq.listeners.delete(fn),
  })) as unknown as typeof window.matchMedia;
  let at = 100;
  saveSettings = vi.fn(async () => ({ ok: true, at: (at += 10) }));
  openSettings = vi.fn(async (s: { data: string }) => s.data);
  await load();
});

afterEach(() => {
  vi.useRealTimers();
  vi.doUnmock('../../src/lib/api');
  vi.restoreAllMocks();
});

describe('settings saved by earlier versions', () => {
  it('carry over: the old font setting; ones this version no longer has are ignored', async () => {
    localStorage.setItem('kb.settings', JSON.stringify({ editorFont: 'serif', accent: 'rose', workspaceName: 'Knowledgebase', defaultMode: 'split', fontSize: 18 }));
    await load();
    expect(settings.useSettings.getState()).toMatchObject({ noteFont: 'serif', fontSize: 18 });
    for (const gone of ['accent', 'workspaceName', 'defaultMode']) expect(settings.useSettings.getState()).not.toHaveProperty(gone);
    localStorage.setItem('kb.settings', JSON.stringify({ noteFont: 'mono', editorFont: 'serif' }));
    await load();
    expect(settings.useSettings.getState()).toMatchObject({ noteFont: 'mono' });
  });

  it('that can’t be read give the defaults', async () => {
    localStorage.setItem('kb.settings', '{not json');
    await load();
    expect(settings.useSettings.getState()).toMatchObject({ theme: 'system', noteFont: 'sans', fontSize: 16, autoLockMinutes: 0 });
  });
});

describe('changing a setting', () => {
  it('stores only what changed, on top of what another tab stored since this one opened', () => {
    // Another tab turned on auto-lock after this one loaded.
    localStorage.setItem('kb.settings', JSON.stringify({ autoLockMinutes: 5 }));
    settings.useSettings.getState().update({ theme: 'dark' });
    expect(stored()).toEqual({ autoLockMinutes: 5, theme: 'dark' });
  });

  it('starts again from the change when what’s stored can’t be read', () => {
    localStorage.setItem('kb.settings', 'garbage');
    settings.useSettings.getState().update({ fontSize: 20 });
    expect(stored()).toEqual({ fontSize: 20 });
  });

  it('still applies for this session when storage refuses writes', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    expect(() => settings.useSettings.getState().update({ noteFont: 'serif' })).not.toThrow();
    expect(settings.useSettings.getState().noteFont).toBe('serif');
  });

  it('made in another tab applies here too, without this tab sending it to other devices again', async () => {
    localStorage.setItem('kb.settings', JSON.stringify({ theme: 'dark', noteFont: 'mono' }));
    window.dispatchEvent(new StorageEvent('storage', { key: 'kb.settings' }));
    expect(settings.useSettings.getState()).toMatchObject({ theme: 'dark', noteFont: 'mono' });
    expect(stamp()).toBeNull();
    await vi.advanceTimersByTimeAsync(2000);
    expect(saveSettings).not.toHaveBeenCalled();
    // Other keys changing elsewhere are none of its business.
    localStorage.setItem('kb.settings', JSON.stringify({ theme: 'light' }));
    window.dispatchEvent(new StorageEvent('storage', { key: 'kb.draft.x' }));
    expect(settings.useSettings.getState().theme).toBe('dark');
  });
});

describe('settings of features since removed', () => {
  it('are ignored, kept here or arriving from another device, and saved searches’ own key goes', async () => {
    const lawyer = [{ id: 'ss1', name: 'Lawyer', query: 'tag:divorce' }];
    localStorage.setItem('kb.saved-searches', JSON.stringify(lawyer));
    localStorage.setItem('kb.settings', JSON.stringify({ sort: 'created', sortReverse: true, searchHere: true, accent: 'teal', noteFont: 'mono' }));
    await load();
    expect(localStorage.getItem('kb.saved-searches')).toBeNull();
    // Sorted by date created: by last edited now.
    expect(settings.useSettings.getState()).toMatchObject({ sort: 'updated', noteFont: 'mono' });
    await sync.receiveSettings({ at: 50, enc: true, data: JSON.stringify({ savedSearches: lawyer, sortReverse: true, sort: 'title' }), kgen: 0 });
    expect(settings.useSettings.getState().sort).toBe('title');
    for (const gone of ['savedSearches', 'sortReverse', 'searchHere', 'accent']) expect(settings.useSettings.getState()).not.toHaveProperty(gone);
    expect(localStorage.getItem('kb.saved-searches')).toBeNull();
  });
});

describe('the system theme', () => {
  it('is followed while the theme is “system”, and ignored otherwise', async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const seen: string[] = [];
    function Probe() {
      seen.push(settings.useResolvedTheme());
      return null;
    }
    const host = document.createElement('div');
    const root = createRoot(host);
    await act(async () => root.render(createElement(Probe)));
    expect(seen.at(-1)).toBe('light');
    await act(async () => {
      mq.matches = true;
      mq.listeners.forEach((fn) => fn());
    });
    expect(seen.at(-1)).toBe('dark');
    await act(async () => settings.useSettings.getState().update({ theme: 'light' }));
    expect(seen.at(-1)).toBe('light');
    await act(async () => root.unmount());
    expect(mq.listeners.size).toBe(0);
  });
});

describe('sending settings to other devices', () => {
  it('a change goes a moment later, in one save', async () => {
    settings.useSettings.getState().update({ theme: 'dark' });
    settings.useSettings.getState().update({ noteFont: 'serif' });
    expect(stamp().unsent).toBe(true);
    await vi.advanceTimersByTimeAsync(1400);
    expect(saveSettings).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(saveSettings).toHaveBeenCalledTimes(1);
    expect(JSON.parse(saveSettings.mock.calls[0][0] as string)).toMatchObject({ theme: 'dark', noteFont: 'serif' });
    expect(stamp()).toEqual({ at: 110, unsent: false });
  });

  it('a per-device setting is never sent', async () => {
    settings.useSettings.getState().update({ fontSize: 22, sidebarWidth: 300, autoLockMinutes: 10, expandedFolders: ['a'] });
    await vi.advanceTimersByTimeAsync(2000);
    expect(saveSettings).not.toHaveBeenCalled();
  });

  it('nothing happens with a server too old to keep settings', async () => {
    await sync.receiveSettings(undefined);
    expect(saveSettings).not.toHaveBeenCalled();
  });

  it('settings stored as something other than JSON are replaced with this device’s', async () => {
    await sync.receiveSettings({ at: 50, enc: true, data: 'not json at all', kgen: 0 });
    expect(saveSettings).toHaveBeenCalledTimes(1);
  });

  it('another device’s save read while this device’s own save landed isn’t taken over it', async () => {
    localStorage.setItem('kb.settings.sync', JSON.stringify({ at: 10, dirty: [] }));
    openSettings.mockImplementation(async (s: { data: string }) => {
      // While this was being read, a save from here finished, at a later version.
      localStorage.setItem('kb.settings.sync', JSON.stringify({ at: 80, dirty: [] }));
      return s.data;
    });
    await sync.receiveSettings({ at: 60, enc: true, data: JSON.stringify({ theme: 'dark' }), kgen: 0 });
    expect(settings.useSettings.getState().theme).toBe('system');
    expect(stamp().at).toBe(80);
  });

  it('a save that fails unexpectedly is logged, kept marked, and doesn’t throw', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    saveSettings.mockRejectedValueOnce(new TypeError('boom'));
    settings.useSettings.getState().update({ theme: 'dark' });
    await vi.advanceTimersByTimeAsync(1600);
    expect(warn).toHaveBeenCalledWith('Settings not synced', expect.any(TypeError));
    expect(stamp().unsent).toBe(true);
    // Offline or refused: quietly kept for the next refresh.
    warn.mockClear();
    saveSettings.mockRejectedValueOnce(new FakeNetworkError('offline'));
    await sync.receiveSettings({ at: 0, enc: true, data: '{}', kgen: 0 });
    expect(warn).not.toHaveBeenCalled();
    expect(stamp().unsent).toBe(true);
  });
});
