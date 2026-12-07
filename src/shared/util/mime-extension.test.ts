import { describe, expect, it } from 'vitest';
import { extensionForMime, hasExtension, ensureExtension, sniffExtension } from './mime-extension.js';

describe('extensionForMime', () => {
  it('returns common image extensions', () => {
    expect(extensionForMime('image/jpeg')).toBe('.jpg');
    expect(extensionForMime('image/png')).toBe('.png');
    expect(extensionForMime('image/webp')).toBe('.webp');
    expect(extensionForMime('image/gif')).toBe('.gif');
    expect(extensionForMime('image/heic')).toBe('.heic');
  });

  it('returns common document/media extensions', () => {
    expect(extensionForMime('application/pdf')).toBe('.pdf');
    expect(extensionForMime('audio/ogg')).toBe('.ogg');
    expect(extensionForMime('audio/mpeg')).toBe('.mp3');
    expect(extensionForMime('video/mp4')).toBe('.mp4');
  });

  it('returns undefined for unknown / missing MIME', () => {
    expect(extensionForMime(undefined)).toBeUndefined();
    expect(extensionForMime('')).toBeUndefined();
    expect(extensionForMime('application/x-unknown-blob')).toBeUndefined();
  });

  it('is case-insensitive', () => {
    expect(extensionForMime('IMAGE/JPEG')).toBe('.jpg');
  });
});

describe('hasExtension', () => {
  it('detects extension presence', () => {
    expect(hasExtension('photo.jpg')).toBe(true);
    expect(hasExtension('archive.tar.gz')).toBe(true);
    expect(hasExtension('attachment-1747')).toBe(false);
    expect(hasExtension('')).toBe(false);
    expect(hasExtension('.bashrc')).toBe(false);
  });
});

describe('ensureExtension', () => {
  it('returns input unchanged when extension already present', () => {
    expect(ensureExtension('photo.jpg', 'image/png')).toBe('photo.jpg');
  });

  it('appends derived extension when missing', () => {
    expect(ensureExtension('photo', 'image/png')).toBe('photo.png');
    expect(ensureExtension('attachment-123', 'image/jpeg')).toBe('attachment-123.jpg');
  });

  it('returns input unchanged when MIME unknown and no extension', () => {
    expect(ensureExtension('blob', 'application/x-unknown')).toBe('blob');
    expect(ensureExtension('blob', undefined)).toBe('blob');
  });
});

describe('sniffExtension', () => {
  it('detects images from leading magic bytes (no mime/name needed)', () => {
    expect(sniffExtension(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('.jpg');
    expect(sniffExtension(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('.png');
    expect(sniffExtension(Buffer.from('GIF89a', 'ascii'))).toBe('.gif');
  });

  it('detects PDF', () => {
    expect(sniffExtension(Buffer.from('%PDF-1.7', 'ascii'))).toBe('.pdf');
  });

  it('detects WebP via RIFF/WEBP container', () => {
    const webp = Buffer.concat([
      Buffer.from('RIFF', 'ascii'),
      Buffer.from([0x00, 0x00, 0x00, 0x00]),
      Buffer.from('WEBP', 'ascii'),
    ]);
    expect(sniffExtension(webp)).toBe('.webp');
  });

  it('detects HEIC via ftyp box brand', () => {
    const heic = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from('ftyp', 'ascii'),
      Buffer.from('heic', 'ascii'),
    ]);
    expect(sniffExtension(heic)).toBe('.heic');
  });

  it('returns undefined for unrecognised or too-short content', () => {
    expect(sniffExtension(Buffer.from([0x00, 0x01, 0x02, 0x03]))).toBeUndefined();
    expect(sniffExtension(Buffer.from([0xff, 0xd8]))).toBeUndefined();
    expect(sniffExtension(Buffer.from('plain text', 'ascii'))).toBeUndefined();
  });
});
