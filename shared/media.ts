/**
 * Which uploads a note shows as what: a picture, a video or audio player, or a link to the file. One
 * set of rules for the reading view (markdown.ts), the editor's live preview,
 * uploading (upload.ts) and opening attachments (assets.ts), which each used to keep a list of their
 * own (none knew .opus, so a voice note showed as a broken picture).
 */

const VIDEO_EXTENSIONS = ['mp4', 'webm', 'mov', 'm4v', 'ogv'];
/** .opus and .weba are how voice notes often come (Android, messaging apps, a browser's recorder). */
const AUDIO_EXTENSIONS = ['mp3', 'm4a', 'wav', 'ogg', 'oga', 'opus', 'weba', 'flac', 'aac'];

const byExtension = (list: string[]) => new RegExp(`\\.(${list.join('|')})(\\?|#|$)`, 'i');

/** An address (or file name) played in a video element. An audio-only .webm plays there too. */
export const VIDEO_ADDRESS = byExtension(VIDEO_EXTENSIONS);
/** An address (or file name) played in an audio element. */
export const AUDIO_ADDRESS = byExtension(AUDIO_EXTENSIONS);

export const isMediaAddress = (src: string) => VIDEO_ADDRESS.test(src) || AUDIO_ADDRESS.test(src);

/** Extensions of files opened in a tab of their own (assets.ts): pictures, video, audio, PDFs and text. */
export const OPENS_IN_TAB = new RegExp(`\\.(png|jpe?g|gif|webp|avif|bmp|ico|pdf|txt|${[...VIDEO_EXTENSIONS, ...AUDIO_EXTENSIONS].join('|')})$`, 'i');

/**
 * Files a browser can't show in a note, or only Safari can: HEIC and HEIF photos (from iPhones and
 * some Android phones), TIFF, and video and audio browsers don't play (.3gp, .amr, .avi and the like).
 * Embedded as a picture one would only ever be a broken one, so a note links to the file instead.
 */
export const UNSHOWN_ADDRESS = byExtension(['heic', 'heif', 'hif', 'tif', 'tiff', '3gp', '3g2', 'amr', 'awb', 'caf', 'avi', 'wmv', 'wma']);

/** Picture types every browser shows. */
const SHOWN_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/svg+xml',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);

/** The extension a video or audio file of each type is given when its name has none a note knows it by. */
const MEDIA_EXTENSION: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/ogg': 'ogv',
  'video/quicktime': 'mov',
  'video/x-m4v': 'm4v',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/webm': 'weba',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
};

/** The type of a file by its extension, for one its browser gave none (some do for .opus, .heic or .m4a). */
const TYPE_OF_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  heic: 'image/heic',
  heif: 'image/heif',
  hif: 'image/heif',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  ogv: 'video/ogg',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  weba: 'audio/webm',
  wav: 'audio/wav',
  flac: 'audio/flac',
  pdf: 'application/pdf',
  txt: 'text/plain',
};

/** A type without its parameters ("audio/webm;codecs=opus" is audio/webm), as the server stores it. */
const baseType = (type: string) => type.split(';')[0].trim().toLowerCase();

/** A file's type from its name, or null when the name doesn't say. */
export function typeFromName(name: string): string | null {
  const ext = /\.([a-z0-9]{1,5})$/i.exec(name)?.[1]?.toLowerCase();
  return (ext && TYPE_OF_EXTENSION[ext]) || null;
}

/** HEIC or HEIF, by its type or (when the browser gave it none that says so) its name. */
export function isHeic(type: string, name: string): boolean {
  return /^image\/hei[cf](-sequence)?$/.test(baseType(type)) || /\.(heic|heif|hif)$/i.test(name);
}

/**
 * The name to store a video or audio file under: with the extension its type goes by when it has none
 * a note would know it by ("Voice 001" from a recorder becomes "Voice 001.m4a"), since that is how a
 * note tells a player from a picture.
 */
export function nameForType(name: string, type: string): string {
  const ext = MEDIA_EXTENSION[baseType(type)];
  return ext && !isMediaAddress(name) ? `${name}.${ext}` : name;
}

/**
 * Whether a note shows an upload in place (a picture, or a player for video and audio) rather than as
 * a link to it: only for what will show. Its address is where its name and extension are read from.
 */
export function showsInNote(rawType: string, address: string): boolean {
  const type = baseType(rawType);
  if (UNSHOWN_ADDRESS.test(address)) return false;
  if (type.startsWith('image/')) return SHOWN_IMAGE_TYPES.has(type) && !isMediaAddress(address);
  if (type.startsWith('video/') || type.startsWith('audio/')) return type in MEDIA_EXTENSION && isMediaAddress(address);
  return false;
}
