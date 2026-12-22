/** An upload's name made safe to store and to put in its address (used by the app and the Worker alike). */
export function uploadSafeName(name: string): string {
  const cleaned = name
    .normalize('NFKD')
    // Letters and digits of any script (a name in Arabic or Chinese keeps its name), not symbols.
    .replace(/[^\p{L}\p{N}_.\- ]+/gu, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 120)
    // A letter cut in half by the length cap: alone, its first half can't be put in an address.
    .replace(/[\uD800-\uDBFF]$/, '');
  // Only dots ("..") would be a path step in the file's address.
  return cleaned && !/^\.+$/.test(cleaned) ? cleaned : 'file';
}
