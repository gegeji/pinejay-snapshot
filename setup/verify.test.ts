import { describe, expect, it } from 'vitest';

import { serviceStateFromHostStatus } from './verify.js';

describe('serviceStateFromHostStatus', () => {
  it('reports running only for a successful ready identity', () => {
    expect(serviceStateFromHostStatus({ exitCode: 0, body: { state: 'ready' } })).toBe('running');
  });

  it('does not treat a starting Host as running', () => {
    expect(serviceStateFromHostStatus({ exitCode: 11, body: { state: 'starting' } })).toBe('stopped');
  });

  it('does not treat an absent lock as running', () => {
    expect(serviceStateFromHostStatus({ exitCode: 10, body: { state: 'stopped' } })).toBe('stopped');
  });
});
