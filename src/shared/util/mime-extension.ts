const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/bmp': '.bmp',
  'image/svg+xml': '.svg',
  'application/pdf': '.pdf',
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
};

export function extensionForMime(mime: string | undefined): string | undefined {
  if (!mime) return undefined;
  return MIME_TO_EXT[mime.toLowerCase()];
}

const EXT_TO_MIME: Record<string, string> = Object.entries(MIME_TO_EXT).reduce<Record<string, string>>(
  (acc, [mime, ext]) => {
    if (!(ext in acc)) acc[ext] = mime;
    return acc;
  },
  {},
);

export function mimeForFilename(filename: string | undefined): string | undefined {
  if (!filename) return undefined;
  const dot = filename.lastIndexOf('.');
  if (dot <= 0 || dot >= filename.length - 1) return undefined;
  return EXT_TO_MIME[filename.slice(dot).toLowerCase()];
}

export function hasExtension(name: string): boolean {
  if (!name) return false;
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return false;
  return dot < name.length - 1;
}

export function ensureExtension(name: string, mime: string | undefined): string {
  if (hasExtension(name)) return name;
  const ext = extensionForMime(mime);
  if (!ext) return name;
  return `${name}${ext}`;
}

export function sniffExtension(buffer: Buffer): string | undefined {
  if (buffer.length < 4) return undefined;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return '.jpg';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return '.png';
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) return '.gif';
  if (buffer[0] === 0x25 && buffer[1] === 0x50 && buffer[2] === 0x44 && buffer[3] === 0x46) return '.pdf';
  if (buffer.length >= 12) {
    if (
      buffer[0] === 0x52 &&
      buffer[1] === 0x49 &&
      buffer[2] === 0x46 &&
      buffer[3] === 0x46 &&
      buffer[8] === 0x57 &&
      buffer[9] === 0x45 &&
      buffer[10] === 0x42 &&
      buffer[11] === 0x50
    ) {
      return '.webp';
    }
    if (buffer[4] === 0x66 && buffer[5] === 0x74 && buffer[6] === 0x79 && buffer[7] === 0x70) {
      const brand = buffer.toString('ascii', 8, 12);
      if (brand === 'heic' || brand === 'heix' || brand === 'heif' || brand === 'mif1' || brand === 'msf1') {
        return '.heic';
      }
    }
  }
  return undefined;
}
