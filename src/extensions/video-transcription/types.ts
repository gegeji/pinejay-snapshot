import type { VideoPlatform } from './video-url.js';
export type { VideoPlatform };

export const VIDEO_TRANSCRIPTION_MAX_DURATION_SEC = 5400;
export const VIDEO_TRANSCRIPTION_CACHE_TTL_DAYS = 7;
export const VIDEO_TRANSCRIPTION_DEFAULT_LANGUAGE = 'auto';
export const VIDEO_TRANSCRIPTION_DEFAULT_READ_LIMIT = 12000;

export type VideoTranscriptionLanguage = 'ja' | 'zh' | 'en' | 'auto';
export type VideoTranscriptionModel = string;
export type VideoTranscriptFormat = 'text' | 'srt' | 'json';
export type VideoTranscriptionEngineName = 'gemini';

export interface VideoTranscriptMetadata {
  transcript_id: string;
  canonical_url: string;
  url_hash: string;
  platform: VideoPlatform;
  video_id: string;
  title: string | null;
  duration_sec: number;
  language: VideoTranscriptionLanguage;
  model: VideoTranscriptionModel;
  engine: VideoTranscriptionEngineName;
  created_at: string;
  expires_at: string;
  source: {
    extractor: 'gemini-url' | 'bilibili-api';
  };
  files: {
    text: 'transcript.txt';
    srt: 'transcript.srt';
    json: 'transcript.json';
  };
}

export type TranscribeSubmitResponse =
  | {
      status: 'ready';
      transcript_id: string;
      title: string | null;
      duration_sec: number;
      language: string;
      model: string;
      text?: string;
      read_hint: string;
    }
  | {
      status: 'queued' | 'running';
      job_id: string;
      queue_position: number;
      poll_after_sec: number;
      message: string;
    }
  | {
      status: 'rejected';
      reason: 'unsupported_url' | 'not_configured' | 'duration_limit' | 'rate_limited' | 'cache_corrupt' | 'shutdown';
      message: string;
    };

export interface LocalAudioTranscriptMetadata {
  transcript_id: string;
  content_hash: string;
  duration_sec: number;
  language: VideoTranscriptionLanguage;
  model: VideoTranscriptionModel;
  engine: VideoTranscriptionEngineName;
  created_at: string;
  expires_at: string;
  source: {
    extractor: 'local-attachment';
  };
  files: {
    text: 'transcript.txt';
    srt: 'transcript.srt';
    json: 'transcript.json';
  };
}

export type VideoJobPhase = 'downloading_audio' | 'probing' | 'converting_audio' | 'transcribing' | 'writing_cache';

export interface VideoTranscriptionJobResponse {
  status: 'queued' | 'running' | 'ready' | 'failed';
  transcript_id?: string;
  progress?: { phase: VideoJobPhase; message?: string };
  error?: string;
  poll_after_sec?: number;
}
