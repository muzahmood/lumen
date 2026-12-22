/** What's deployed, as wrangler.jsonc says: nothing that would undo what the code and README promise. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8').replace(/^\s*\/\/.*$/gm, '')) as Record<string, any>;

describe('wrangler.jsonc', () => {
  it('sends every request through the Worker’s sign-in check, the app’s own files included', () => {
    expect(config.assets.run_worker_first).toBe(true);
    expect(config.preview_urls).toBe(false);
  });

  it('keeps errors in the logs, not a record of every request and its address', () => {
    expect(config.observability).toMatchObject({ enabled: true, logs: { enabled: true, invocation_logs: false } });
  });

  it('never carries settings that open it up, or that belong to one account', () => {
    expect(config.vars).toBeUndefined();
    expect(JSON.stringify(config)).not.toMatch(/LOCAL_DEV|account_id|database_id/);
  });
});
