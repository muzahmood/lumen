import { api } from './api';
import { isHeic, nameForType, showsInNote, typeFromName } from '../../shared/media';
import type { FileInfo } from './types';
import { uploadSafeName } from './utils';

const MAX_DIMENSION = 2560;

/** How far into a PNG its animation control chunk is looked for (it comes before the image data). */
const PNG_HEAD = 256 * 1024;

/**
 * An animated WebP, PNG (APNG) or AVIF, which a canvas would flatten to its first frame. Read from the
 * file's first bytes: WebP's animation flag, an APNG's acTL chunk before its first IDAT, AVIF's "avis" brand.
 */
async function isAnimated(file: File): Promise<boolean> {
  try {
    if (file.type === 'image/webp') {
      const b = new Uint8Array(await file.slice(0, 21).arrayBuffer());
      return b.length === 21 && ascii(b, 12, 4) === 'VP8X' && (b[20] & 0x02) !== 0;
    }
    if (file.type === 'image/avif') return ascii(new Uint8Array(await file.slice(0, 12).arrayBuffer()), 8, 4) === 'avis';
    if (file.type !== 'image/png') return false;
    const b = new Uint8Array(await file.slice(0, PNG_HEAD).arrayBuffer());
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    for (let at = 8; at + 8 <= b.length; ) {
      const type = ascii(b, at + 4, 4);
      if (type === 'acTL') return true;
      if (type === 'IDAT' || type === 'IEND') return false;
      at += 12 + view.getUint32(at);
    }
    return false;
  } catch {
    // Unreadable: left as it is, rather than risk flattening it.
    return true;
  }
}

const ascii = (b: Uint8Array, at: number, length: number) => String.fromCharCode(...b.subarray(at, at + length));

/**
 * Shrink large photos before upload: phone pictures are often 4-8 MB and
 * 4000px wide, which wastes free-tier storage. Small images, GIFs, animated
 * WebP and PNG (animation) and SVGs are left alone. A HEIC photo (from an
 * iPhone, which only Safari shows) is converted whatever its size, wherever
 * this browser can read it; where it can't, it's kept and linked as a file.
 */
export async function prepareImage(file: File): Promise<File> {
  const heic = isHeic(file.type, file.name);
  if (!heic) {
    if (!file.type.startsWith('image/') || /gif|svg|x-icon/.test(file.type)) return file;
    if (file.size < 400_000 || (await isAnimated(file))) return file;
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return file; // e.g. HEIC in browsers that can't decode it
  }
  try {
    const scale = Math.min(1, MAX_DIMENSION / Math.max(bitmap.width, bitmap.height));
    if (!heic && scale === 1 && file.size < 1_500_000) return file;
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;
    ctx.drawImage(bitmap, 0, 0, w, h);
    const toBlob = (type: string, q: number) =>
      new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, q));
    let blob = await toBlob('image/webp', 0.86);
    if (!blob || blob.type !== 'image/webp') {
      // Safari can't encode WebP; JPEG is fine for photos but would drop PNG transparency.
      if (file.type === 'image/png') return file;
      blob = await toBlob('image/jpeg', 0.86);
    }
    // A HEIC photo is converted even when that makes it larger (HEIC packs tighter): it shows everywhere then.
    if (!blob || (!heic && blob.size >= file.size)) return file;
    const ext = blob.type === 'image/webp' ? 'webp' : 'jpg';
    const base = file.name.replace(/\.[^.]+$/, '') || 'image';
    return new File([blob], `${base}.${ext}`, { type: blob.type, lastModified: file.lastModified });
  } finally {
    bitmap.close();
  }
}

export interface UploadResult {
  file: FileInfo;
  markdown: string;
}

/**
 * The file with a type: one its browser gave none (as some do for .opus, .heic or .m4a) gets the one its
 * name says, so it's stored as what it is and shown or played as one, not kept as a nameless download.
 */
function withType(file: File): File {
  if (file.type && file.type !== 'application/octet-stream') return file;
  const type = typeFromName(file.name);
  return type ? new File([file], file.name, { type, lastModified: file.lastModified }) : file;
}

/** `id`, chosen here (idFor), lets the same upload be sent again without storing the file twice. */
export async function uploadForNote(file: File, compress = true, id?: string): Promise<UploadResult> {
  const typed = withType(file);
  const prepared = compress ? await prepareImage(typed) : typed;
  const name = nameForType(uploadSafeName(prepared.name || 'pasted-image.png'), prepared.type);
  const info = await api.uploadFile(prepared, name, id ? { id } : {});
  return { file: info, markdown: markdownFor(info) };
}

/**
 * Shown in the note (a picture, a player) when it will show there; anything else, a HEIC photo a browser
 * can't convert among them, as a link to the file rather than a picture that would only ever be broken.
 */
export function markdownFor(info: Pick<FileInfo, 'mime' | 'name' | 'url'>): string {
  const named = info.name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').trim() || info.name;
  // A phone's camera and photo picker name files by number (1000000037.jpg): nothing worth reading out.
  const label = /\p{L}/u.test(named) ? named : info.mime.startsWith('video/') ? 'Video' : info.mime.startsWith('audio/') ? 'Audio' : 'Photo';
  if (showsInNote(info.mime, info.url)) return `![${label}](${info.url})`;
  return `[📎 ${info.name}](${info.url})`;
}

/** Open the OS file picker (or the camera, or the picker of a whole folder) and resolve with the chosen files. */
export function pickFiles(accept: string, multiple = true, from?: 'camera' | 'folder'): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = multiple;
    if (from === 'camera') input.setAttribute('capture', 'environment');
    input.webkitdirectory = from === 'folder';
    input.style.display = 'none';
    document.body.appendChild(input);
    let settled = false;
    const done = (files: File[]) => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(files);
    };
    input.addEventListener('change', () => done(Array.from(input.files ?? [])));
    input.addEventListener('cancel', () => done([]));
    input.click();
  });
}
