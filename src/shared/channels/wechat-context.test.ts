import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { loadWechatContextToken, saveWechatContextToken } from './wechat-context.js';

let directory: string;
let file: string;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-context-'));
  file = path.join(directory, 'contexts.json');
});
afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));
it('restores the last server-issued token from disk and keeps bot/user scopes separate', () => {
  expect(loadWechatContextToken(file, 'bot-a', 'user-a')).toBeUndefined();
  saveWechatContextToken(file, 'bot-a', 'user-a', 'first');
  saveWechatContextToken(file, 'bot-a', 'user-a', 'latest');
  saveWechatContextToken(file, 'bot-b', 'user-a', 'other-bot');
  expect(loadWechatContextToken(file, 'bot-a', 'user-a')).toBe('latest');
  expect(loadWechatContextToken(file, 'bot-b', 'user-a')).toBe('other-bot');
  expect(loadWechatContextToken(file, 'bot-a', 'unknown')).toBeUndefined();
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(fs.readdirSync(directory)).toEqual(['contexts.json']);
});
it('does not silently treat a corrupted context store as an empty cache', () => {
  fs.writeFileSync(file, '{broken');
  expect(() => loadWechatContextToken(file, 'bot-a', 'user-a')).toThrow();
});
