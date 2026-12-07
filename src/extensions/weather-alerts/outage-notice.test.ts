import { describe, expect, it, vi } from 'vitest';

import { deliverWeatherOutageNotice } from './delivery.js';
import type { WeatherAlertMonitor } from './types.js';

describe('weather outage notice', () => {
  it('goes to the admin channel with an id derived from the outage start', async () => {
    const queue = vi.fn();
    const monitor = { agent_group_id: 'qa_generic_weather_alert', outage_after_minutes: 60 } as WeatherAlertMonitor;
    await deliverWeatherOutageNotice(monitor, '2026-03-01T08:00:00.000Z', queue);
    await deliverWeatherOutageNotice(monitor, '2026-03-01T08:00:00.000Z', queue);
    expect(queue).toHaveBeenCalledTimes(2);
    const [text, id] = queue.mock.calls[0];
    expect(text).toContain('60');
    expect(text).toContain('2026-03-01 08:00');
    expect(id).toMatch(/^weather-outage-[0-9a-f]{24}$/);
    expect(queue.mock.calls[1][1]).toBe(id);
  });

  it('needs no configuring user, since it no longer goes to a private chat', async () => {
    const queue = vi.fn();
    const monitor = {
      agent_group_id: 'qa_generic_weather_alert',
      outage_after_minutes: 30,
      notify_user_id: null,
    } as WeatherAlertMonitor;
    await expect(deliverWeatherOutageNotice(monitor, '2026-03-01T08:00:00.000Z', queue)).resolves.toBeUndefined();
  });

  it('lets a missing admin binding fail the attempt so the next tick retries', async () => {
    const queue = vi.fn(() => {
      throw new Error('ops-alerts: admin logical channel has no primary binding');
    });
    const monitor = { agent_group_id: 'g', outage_after_minutes: 30 } as WeatherAlertMonitor;
    await expect(deliverWeatherOutageNotice(monitor, '2026-03-01T08:00:00.000Z', queue)).rejects.toThrow(/admin/);
  });
});
