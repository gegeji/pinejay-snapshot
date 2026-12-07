import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface PcmAudio {
  sampleRate: number;
  channels: number;
  data: Buffer;
}

export class AudioFormatError extends Error {}

export function parseWav(wav: Buffer): PcmAudio {
  if (wav.length < 12 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
    throw new AudioFormatError('audio is not a RIFF/WAVE file');
  }
  let offset = 12;
  let format: { channels: number; sampleRate: number; bits: number; code: number } | null = null;
  while (offset + 8 <= wav.length) {
    const id = wav.toString('ascii', offset, offset + 4);
    const declared = wav.readUInt32LE(offset + 4);
    const start = offset + 8;
    const size = Math.min(declared, wav.length - start);
    if (id === 'fmt ') {
      format = {
        code: wav.readUInt16LE(start),
        channels: wav.readUInt16LE(start + 2),
        sampleRate: wav.readUInt32LE(start + 4),
        bits: wav.readUInt16LE(start + 14),
      };
    } else if (id === 'data') {
      if (!format) throw new AudioFormatError('WAV data chunk precedes its format');
      if (format.code !== 1 || format.bits !== 16) {
        throw new AudioFormatError(`unsupported WAV encoding (format ${format.code}, ${format.bits}-bit)`);
      }
      const frame = format.channels * 2;
      const usable = size - (size % frame);
      return { sampleRate: format.sampleRate, channels: format.channels, data: wav.subarray(start, start + usable) };
    }
    offset = start + size + (size % 2);
  }
  throw new AudioFormatError('WAV has no data chunk');
}

export function buildWav(audio: PcmAudio): Buffer {
  const header = Buffer.alloc(44);
  const byteRate = audio.sampleRate * audio.channels * 2;
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + audio.data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(audio.channels, 22);
  header.writeUInt32LE(audio.sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(audio.channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(audio.data.length, 40);
  return Buffer.concat([header, audio.data]);
}

export function concatPcm(clips: readonly PcmAudio[], gapsSec: readonly number[] = []): PcmAudio {
  if (clips.length === 0) throw new AudioFormatError('no audio to join');
  const { sampleRate, channels } = clips[0]!;
  const parts: Buffer[] = [];
  clips.forEach((clip, i) => {
    if (clip.sampleRate !== sampleRate || clip.channels !== channels) {
      throw new AudioFormatError(
        `audio clips differ in format (${clip.sampleRate} Hz/${clip.channels} ch vs ${sampleRate} Hz/${channels} ch)`,
      );
    }
    const gap = i === 0 ? 0 : (gapsSec[i] ?? 0);
    if (gap > 0) parts.push(Buffer.alloc(Math.round(gap * sampleRate) * channels * 2));
    parts.push(clip.data);
  });
  return { sampleRate, channels, data: Buffer.concat(parts) };
}

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (command: string, args: string[], options: { timeoutMs: number }) => Promise<CommandResult>;

export function runCommand(command: string, args: string[], options: { timeoutMs: number }): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`${command} timed out after ${options.timeoutMs}ms`));
    }, options.timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    });
  });
}

export interface EncodeOptions {
  ffmpegCommand: string;
  runner?: CommandRunner;
  workDir: string;
  timeoutMs: number;
}

export async function encodeOggOpus(audio: PcmAudio, options: EncodeOptions): Promise<Buffer> {
  const runner = options.runner ?? runCommand;
  fs.mkdirSync(options.workDir, { recursive: true });
  const input = path.join(options.workDir, 'input.wav');
  const output = path.join(options.workDir, 'voice.ogg');
  try {
    fs.writeFileSync(input, buildWav(audio));
    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      input,
      '-ac',
      '1',
      '-c:a',
      'libopus',
      '-b:a',
      '32k',
      '-application',
      'voip',
      output,
    ];
    let result: CommandResult;
    try {
      result = await runner(options.ffmpegCommand, args, { timeoutMs: options.timeoutMs });
    } catch (err) {
      throw new Error(`ffmpeg failed: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    if (result.code !== 0) {
      throw new Error(`ffmpeg failed: ${(result.stderr || result.stdout).replace(/\s+/g, ' ').trim().slice(0, 300)}`);
    }
    return fs.readFileSync(output);
  } finally {
    fs.rmSync(options.workDir, { recursive: true, force: true });
  }
}
