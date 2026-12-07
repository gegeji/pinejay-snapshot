import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { QrLoginOptions } from '../src/shared/channels/wechat/login.js';
import { authenticateWechat } from './wechat-auth.js';

let directory: string;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-auth-'));
});
afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

it('explicit login persists the QR and private reusable credentials', async () => {
  const login = vi.fn(async (options: QrLoginOptions) => {
    options.onQRCode('https://example.invalid/qr');
    return { botToken: 'token', accountId: 'acct', baseUrl: 'https://example.invalid', userId: 'owner' };
  });
  await authenticateWechat(directory, { assertOwned: () => {} }, login);
  const auth = path.join(directory, 'auth.json');
  expect(JSON.parse(fs.readFileSync(auth, 'utf8'))).toEqual({
    botToken: 'token',
    accountId: 'acct',
    baseUrl: 'https://example.invalid',
    operatorUserId: 'owner',
  });
  expect(fs.statSync(auth).mode & 0o777).toBe(0o600);
  expect(fs.readFileSync(path.join(directory, 'qr.txt'), 'utf8')).toBe('https://example.invalid/qr');
});

it('passes the verification prompt through to the operator', async () => {
  const readVerifyCode = vi.fn().mockResolvedValue('42');
  const login = vi.fn(async (options: QrLoginOptions) => {
    expect(await options.readVerifyCode('Enter the number: ')).toBe('42');
    return { botToken: 'token', accountId: 'acct' };
  });
  await authenticateWechat(directory, { assertOwned: () => {} }, login, readVerifyCode);
  expect(readVerifyCode).toHaveBeenCalledWith('Enter the number: ');
});

it('failed login does not persist credentials', async () => {
  const login = vi.fn().mockRejectedValue(new Error('WeChat login stopped: the QR code expired 3 times'));
  await expect(authenticateWechat(directory, { assertOwned: () => {} }, login)).rejects.toThrow('expired');
  expect(fs.existsSync(path.join(directory, 'auth.json'))).toBe(false);
});

it('does not save credentials after losing maintenance authority', async () => {
  const login = vi.fn().mockResolvedValue({ botToken: 'token', accountId: 'acct' });
  const assertOwned = vi
    .fn()
    .mockImplementationOnce(() => {})
    .mockImplementation(() => {
      throw new Error('lease lost');
    });
  await expect(authenticateWechat(directory, { assertOwned }, login)).rejects.toThrow('lease lost');
  expect(fs.existsSync(path.join(directory, 'auth.json'))).toBe(false);
});
