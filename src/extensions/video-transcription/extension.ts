import { defineHostExtension } from '../../shared/contracts/host-extension.js';
import { log } from '../../shared/log.js';
import { createVideoTranscriptionHttpHandler, type VideoTranscriptionHttpManager } from './http-server.js';
import { createInboundVoiceHook } from './inbound-voice.js';
import { VideoTranscriptionJobManager } from './job-manager.js';
import { videoTranscriptionSettings } from './host-context.js';
import { getSharedVideoTranscriptionRuntime } from './lib.js';

const VIDEO_TRANSCRIPTION_STOP_TIMEOUT_MS = 12_000;

export const videoTranscriptionHostExtension = defineHostExtension({
  id: 'video-transcription',
  setup(api) {
    videoTranscriptionSettings.set(api.settings);
    const declared = (api.settings.get('NANOCLAW_UNAVAILABLE_CAPABILITIES') ?? '').split(',').map((n) => n.trim());
    if (declared.includes('local_whisper')) {
      log.info(
        'Ignoring local_whisper in NANOCLAW_UNAVAILABLE_CAPABILITIES; transcription depends on the Google service account',
      );
    }
    let jobs: VideoTranscriptionJobManager | undefined;
    const manager: VideoTranscriptionHttpManager = {
      submit: (url, options, agentGroupId) => started().submit(url, options, agentGroupId),
      getJob: (jobId, agentGroupId) => started().getJob(jobId, agentGroupId),
      readTranscript: (transcriptId, input, agentGroupId) =>
        started().readTranscript(transcriptId, input, agentGroupId),
    };
    const started = (): VideoTranscriptionJobManager => {
      if (!jobs) throw new Error('Video transcription job manager has not started');
      return jobs;
    };

    api.registerService<VideoTranscriptionJobManager>({
      name: 'job manager',
      phase: 'background',
      failure: 'fail-start',
      drain: 'accepted-work',
      stopTimeoutMs: VIDEO_TRANSCRIPTION_STOP_TIMEOUT_MS,
      start: () => {
        const { store, engine } = getSharedVideoTranscriptionRuntime();
        jobs = new VideoTranscriptionJobManager({ store, engine });
        return jobs;
      },
      seal: (manager) => void manager.stop().catch(() => undefined),
      stop: (manager) => manager.stop(),
    });

    api.registerContainerService({
      name: 'video transcription',
      pathPrefix: '/video-transcription',
      urlEnv: 'NANOCLAW_HOST_VIDEO_TRANSCRIPTION_URL',
      bearerEnv: 'NANOCLAW_VIDEO_TRANSCRIPTION_BEARER',
      createHandler: ({ resolveBearerIdentity }) => createVideoTranscriptionHttpHandler(manager, resolveBearerIdentity),
    });

    api.on(
      'inbound',
      createInboundVoiceHook((key) => api.settings.get(key)),
    );
  },
});
