import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ inspect: vi.fn(), configs: vi.fn(), groups: vi.fn(), event: vi.fn() }));
vi.mock('child_process', () => ({ execFileSync: mocks.inspect }));
vi.mock('../../shared/config.js', () => ({ CONTAINER_IMAGE: 'nanoclaw-agent:latest' }));
vi.mock('./container-runtime.js', () => ({ CONTAINER_RUNTIME_BIN: 'docker' }));
vi.mock('../../shared/db/agent-group-images.js', () => ({ getAllAgentGroupImageTags: mocks.configs }));
vi.mock('../../shared/db/agent-groups.js', () => ({ getAllAgentGroups: mocks.groups }));
vi.mock('../../shared/db/runtime-events.js', () => ({ recordRuntimeEvent: mocks.event }));
import { containerImageExists, ensureAgentImagesReady } from './image-readiness.js';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.configs.mockReturnValue([]);
  mocks.groups.mockReturnValue([{ id: 'chronicle_agent' }]);
});

describe('image readiness before channel startup', () => {
  it.each(['Error response from daemon: No such image: missing:tag', 'Error: notFound: image missing:tag not found'])(
    'recognizes explicit absence: %s',
    (stderr) => {
      mocks.inspect.mockImplementation(() => {
        throw Object.assign(new Error('inspect failed'), { stderr });
      });
      expect(containerImageExists('missing:tag')).toBe(false);
      expect(mocks.inspect).toHaveBeenCalledWith(
        'docker',
        ['image', 'inspect', 'missing:tag'],
        expect.objectContaining({ timeout: 15000 }),
      );
    },
  );
  it.each(['Cannot connect to the Docker daemon', 'permission denied', 'ETIMEDOUT'])(
    'does not rebuild on %s',
    async (message) => {
      mocks.inspect.mockImplementation(() => {
        throw new Error(message);
      });
      const rebuild = vi.fn();
      await expect(ensureAgentImagesReady(rebuild)).rejects.toThrow(message);
      expect(rebuild).not.toHaveBeenCalled();
      expect(mocks.event).not.toHaveBeenCalled();
    },
  );
  it('stops before derived builds when base image is missing, with actionable evidence', async () => {
    mocks.inspect.mockImplementation(() => {
      throw new Error('No such image: nanoclaw-agent:latest');
    });
    const rebuild = vi.fn();
    await expect(ensureAgentImagesReady(rebuild)).rejects.toThrow('bash container/build.sh');
    expect(rebuild).not.toHaveBeenCalled();
    expect(mocks.event).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: {
          kind: 'container.image-missing',
          image: 'nanoclaw-agent:latest',
          runtime: 'docker',
          repairCommand: 'bash container/build.sh',
        },
      }),
    );
  });
  it('reconstructs missing configured image and proves it exists before returning', async () => {
    mocks.configs.mockReturnValue([{ agent_group_id: 'chronicle_agent', image_tag: 'custom:chronicle' }]);
    mocks.inspect
      .mockImplementationOnce(() => '')
      .mockImplementationOnce(() => {
        throw new Error('No such image: custom:chronicle');
      })
      .mockReturnValue('');
    const rebuild = vi.fn();
    await ensureAgentImagesReady(rebuild);
    expect(rebuild).toHaveBeenCalledWith('chronicle_agent');
    expect(mocks.inspect).toHaveBeenCalledTimes(3);
  });
  it('propagates rebuild failure, preventing startup', async () => {
    mocks.configs.mockReturnValue([{ agent_group_id: 'chronicle_agent', image_tag: 'custom:chronicle' }]);
    mocks.inspect
      .mockImplementationOnce(() => '')
      .mockImplementation(() => {
        throw new Error('No such image: custom:chronicle');
      });
    await expect(ensureAgentImagesReady(vi.fn().mockRejectedValue(new Error('build failed')))).rejects.toThrow(
      'build failed',
    );
    await expect(ensureAgentImagesReady(vi.fn())).rejects.toThrow();
  });
  it('skips archived groups and existing images', async () => {
    mocks.configs.mockReturnValue([
      { agent_group_id: 'archived', image_tag: 'old:tag' },
      { agent_group_id: 'chronicle_agent', image_tag: 'current:tag' },
    ]);
    const rebuild = vi.fn();
    await ensureAgentImagesReady(rebuild);
    expect(rebuild).not.toHaveBeenCalled();
    expect(mocks.inspect).toHaveBeenCalledTimes(2);
  });
});
