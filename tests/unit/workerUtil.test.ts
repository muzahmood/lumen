/** Worker helpers: ids, file names, the ciphertext shape check, Access settings parsing. */
import { describe, expect, it } from 'vitest';
import { isPlainEmail, normalizeTeamDomain, parseList } from '../../worker/auth';
import { uploadSafeName } from '../../shared/fileName';
import { cleanSealed, isCipher, isId, newId, parseSealed } from '../../worker/util';

describe('ids', () => {
  it('makes ids that pass the id check', () => {
    for (let i = 0; i < 200; i++) expect(isId(newId())).toBe(true);
    expect(isId('abc')).toBe(false);
    expect(isId('../etc/passwd')).toBe(false);
    expect(isId('a'.repeat(65))).toBe(false);
  });
});

describe('uploadSafeName', () => {
  it('keeps only safe characters', () => {
    expect(uploadSafeName('my photo (1).png')).toBe('my-photo-1.png');
    expect(uploadSafeName('../../x\\y"z.png')).not.toMatch(/[/\\"]/);
    expect(uploadSafeName('???')).toBe('file');
    // Never a path step, nor half a letter at the length cap.
    expect(uploadSafeName('..')).toBe('file');
    expect(uploadSafeName(`${'a'.repeat(119)}\u{20000}`)).toBe('a'.repeat(119));
  });
});

describe('ciphertext shape', () => {
  const c = 'e1:' + 'A'.repeat(40);
  it('accepts the app’s format only', () => {
    expect(isCipher(c)).toBe(true);
    expect(isCipher('e1:short')).toBe(false);
    expect(isCipher('plain text')).toBe(false);
    expect(isCipher('e1:' + 'A'.repeat(40) + ' ')).toBe(false);
    expect(isCipher(c, 10)).toBe(false);
  });

  it('cleanSealed refuses plaintext and unknown fields', () => {
    expect(cleanSealed({ t: c, g: c, p: c })).toEqual({ t: c, g: c, p: c });
    expect(cleanSealed({ t: 'plain' })).toBeNull();
    expect(cleanSealed({ x: c })).toBeNull();
    expect(cleanSealed({ g: c }, ['t'])).toBeNull();
    expect(cleanSealed([c])).toBeNull();
  });

  it('parseSealed tolerates anything stored', () => {
    expect(parseSealed('{"t":"x"}')).toEqual({ t: 'x' });
    expect(parseSealed('not json')).toEqual({});
    expect(parseSealed('[1]')).toEqual({});
    expect(parseSealed(null)).toEqual({});
  });
});

describe('Access settings', () => {
  it('normalises the team domain and refuses anything else', () => {
    expect(normalizeTeamDomain('Team.CloudflareAccess.com/')).toBe('https://team.cloudflareaccess.com');
    expect(normalizeTeamDomain('https://evil.com')).toBeNull();
    expect(normalizeTeamDomain('https://a.cloudflareaccess.com.evil.com')).toBeNull();
    expect(normalizeTeamDomain('')).toBeNull();
  });

  it('parses comma or space separated lists', () => {
    expect(parseList(' a@x.com, b@x.com  c@x.com ,')).toEqual(['a@x.com', 'b@x.com', 'c@x.com']);
    expect(parseList(undefined)).toEqual([]);
  });

  it('takes only a plain email address as the owner', () => {
    expect(isPlainEmail('First.Last+notes@mail.example.co.uk')).toBe(true);
    for (const bad of ['<b>@x.com', 'a"b@x.com', 'a b@x.com', 'a@x', 'a,b@x.com', 'a@<x>.com', 'a@x.com\n', `${'a'.repeat(65)}@x.com`]) {
      expect(isPlainEmail(bad), bad).toBe(false);
    }
  });
});
