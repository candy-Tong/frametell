import { cosyVoice2Tts, elevenLabsTts, volcengineTts, type TtsProvider, type VoiceProviderId } from '@frametell/voice';
import type { Config } from './config.js';

export function voiceConnections(cfg: Config) {
  return { volcengine: !!cfg.tts.volcengine, elevenlabs: !!cfg.tts.elevenlabs, cosyvoice2: !!cfg.cosyvoice2?.baseUrl };
}

export function voiceService(cfg: Config, provider: VoiceProviderId): TtsProvider | undefined {
  switch (provider) {
    case 'cosyvoice2': return cfg.cosyvoice2?.baseUrl ? cosyVoice2Tts(cfg.cosyvoice2.baseUrl, cfg.cosyvoice2.token) : undefined;
    case 'elevenlabs': return cfg.tts.elevenlabs ? elevenLabsTts(cfg.tts.elevenlabs, undefined, { baseUrl: cfg.ttsBaseUrls?.elevenlabs }) : undefined;
    case 'volcengine': return cfg.tts.volcengine ? volcengineTts(cfg.tts.volcengine, { baseUrl: cfg.ttsBaseUrls?.volcengine }) : undefined;
  }
}
