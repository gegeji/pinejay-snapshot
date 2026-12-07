import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';

import { afterEach, describe, expect, it } from 'vitest';

import { buildTeamsAppPackage } from './teams-manifest.js';

const tmpDirs: string[] = [];
function mkTestDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-teams-manifest-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function decodePng(buf: Buffer): {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  raw: Buffer;
} {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  expect(buf.subarray(0, 8).equals(sig)).toBe(true);

  let offset = 8;
  let ihdr: Buffer | null = null;
  const idatParts: Buffer[] = [];
  while (offset < buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + len);
    if (type === 'IHDR') ihdr = data;
    if (type === 'IDAT') idatParts.push(data);
    offset += 8 + len + 4;
    if (type === 'IEND') break;
  }
  if (!ihdr) throw new Error('no IHDR chunk found');

  const width = ihdr.readUInt32BE(0);
  const height = ihdr.readUInt32BE(4);
  const bitDepth = ihdr[8];
  const colorType = ihdr[9];
  const raw = zlib.inflateSync(Buffer.concat(idatParts));
  return { width, height, bitDepth, colorType, raw };
}

function pixelAt(raw: Buffer, width: number, x: number, y: number): [number, number, number, number] {
  const rowBytes = width * 4;
  const rowStart = y * (rowBytes + 1) + 1;
  const i = rowStart + x * 4;
  return [raw[i], raw[i + 1], raw[i + 2], raw[i + 3]];
}

describe('buildTeamsAppPackage', () => {
  it('writes manifest.json, both icons, and a zip containing all three', () => {
    const outDir = mkTestDir();
    const result = buildTeamsAppPackage({
      appId: 'abc-123',
      shortName: 'Andy',
      longDescription: 'Andy personal assistant powered by NanoClaw.',
      websiteUrl: 'https://example.com/nanoclaw',
      outDir,
    });

    expect(fs.existsSync(result.manifestPath)).toBe(true);
    expect(fs.existsSync(result.outlinePath)).toBe(true);
    expect(fs.existsSync(result.colorPath)).toBe(true);
    expect(fs.existsSync(result.zipPath)).toBe(true);

    const listing = execFileSync('unzip', ['-l', result.zipPath], { encoding: 'utf-8' });
    expect(listing).toContain('manifest.json');
    expect(listing).toContain('outline.png');
    expect(listing).toContain('color.png');
  });

  it('renders a manifest that matches the input options', () => {
    const outDir = mkTestDir();
    const result = buildTeamsAppPackage({
      appId: 'my-app-id',
      shortName: 'Andy',
      longDescription: 'Long description here.',
      websiteUrl: 'https://nanoclaw.example.com/app',
      outDir,
    });

    const manifest = JSON.parse(fs.readFileSync(result.manifestPath, 'utf-8'));
    expect(manifest.id).toBe('my-app-id');
    expect(manifest.manifestVersion).toBe('1.16');
    expect(manifest.name.short).toBe('Andy');
    expect(manifest.name.full).toBe('Andy Assistant');
    expect(manifest.description.full).toBe('Long description here.');
    expect(manifest.bots[0].botId).toBe('my-app-id');
    expect(manifest.bots[0].scopes).toEqual(['personal', 'team', 'groupchat']);
    expect(manifest.icons).toEqual({ outline: 'outline.png', color: 'color.png' });
    expect(manifest.accentColor).toBe('#4A90D9');
    expect(manifest.validDomains).toEqual(['nanoclaw.example.com']);
    expect(manifest.developer.websiteUrl).toBe('https://nanoclaw.example.com/app');
  });

  it('truncates an overlong short name to the 30-char Teams limit', () => {
    const outDir = mkTestDir();
    const longName = 'A'.repeat(50);
    const result = buildTeamsAppPackage({
      appId: 'x',
      shortName: longName,
      longDescription: 'd',
      websiteUrl: 'https://example.com',
      outDir,
    });
    const manifest = JSON.parse(fs.readFileSync(result.manifestPath, 'utf-8'));
    expect(manifest.name.short.length).toBe(30);
    expect(manifest.name.short).toBe('A'.repeat(30));
  });

  it('produces a valid, decodable outline PNG with a transparent interior and opaque border', () => {
    const outDir = mkTestDir();
    const result = buildTeamsAppPackage({
      appId: 'x',
      shortName: 'x',
      longDescription: 'd',
      websiteUrl: 'https://example.com',
      outDir,
    });
    const png = decodePng(fs.readFileSync(result.outlinePath));
    expect(png.width).toBe(32);
    expect(png.height).toBe(32);
    expect(png.bitDepth).toBe(8);
    expect(png.colorType).toBe(6);

    expect(pixelAt(png.raw, 32, 0, 0)).toEqual([0, 0, 0, 0]);
    expect(pixelAt(png.raw, 32, 4, 16)).toEqual([255, 255, 255, 255]);
    expect(pixelAt(png.raw, 32, 16, 16)).toEqual([0, 0, 0, 0]);
  });

  it('produces a valid, decodable color PNG filled with the brand-blue background', () => {
    const outDir = mkTestDir();
    const result = buildTeamsAppPackage({
      appId: 'x',
      shortName: 'x',
      longDescription: 'd',
      websiteUrl: 'https://example.com',
      outDir,
    });
    const png = decodePng(fs.readFileSync(result.colorPath));
    expect(png.width).toBe(192);
    expect(png.height).toBe(192);
    expect(pixelAt(png.raw, 192, 5, 5)).toEqual([0x4a, 0x90, 0xd9, 255]);
  });

  it('is idempotent: rebuilding into the same outDir replaces stale output rather than erroring', () => {
    const outDir = mkTestDir();
    const opts = {
      appId: 'first-app',
      shortName: 'First',
      longDescription: 'd',
      websiteUrl: 'https://example.com',
      outDir,
    };
    buildTeamsAppPackage(opts);
    const second = buildTeamsAppPackage({ ...opts, appId: 'second-app', shortName: 'Second' });
    const manifest = JSON.parse(fs.readFileSync(second.manifestPath, 'utf-8'));
    expect(manifest.id).toBe('second-app');
    expect(manifest.name.short).toBe('Second');

    const listing = execFileSync('unzip', ['-l', second.zipPath], { encoding: 'utf-8' });
    const fileLines = listing.split('\n').filter((l) => /\.(json|png)$/.test(l.trim()));
    expect(fileLines).toHaveLength(3);
  });
});
