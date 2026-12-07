import type {
  ChronicleVoiceEntityCard,
  ChronicleVoiceTranscriptEntry,
} from '../../../shared/db/chronicle-voice-sessions.js';

export interface VoiceDraftInput {
  startedAt: string;
  title: string | null;
  transcript: ChronicleVoiceTranscriptEntry[];
  lookedUpCards: ChronicleVoiceEntityCard[];
}

export interface VoiceDraftOutput {
  date: string;
  title: string;
  text: string;
}

export type VoiceDraftGenerator = (input: VoiceDraftInput) => Promise<VoiceDraftOutput>;

function inferDate(startedAt: string): string {
  const iso = startedAt.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso : new Date().toISOString().slice(0, 10);
}

function deriveTitle(input: VoiceDraftInput, userLines: string[]): string {
  if (input.title && input.title.trim()) return input.title.trim().slice(0, 40);
  const first = userLines[0]?.replace(/[。！？，、\s]+/g, ' ').trim() ?? '';
  if (!first) return `${inferDate(input.startedAt)} 语音记录`;
  return first.length > 24 ? `${first.slice(0, 24)}…` : first;
}

export function synthesizeDraftLocally(input: VoiceDraftInput): VoiceDraftOutput {
  const userLines = input.transcript
    .filter((entry) => entry.role === 'user' && entry.text.trim().length > 0)
    .map((entry) => entry.text.trim());

  const date = inferDate(input.startedAt);
  const title = deriveTitle(input, userLines);
  const text = userLines.length > 0 ? userLines.join('\n\n') : '';
  return { date, title, text };
}

export const DEFAULT_VOICE_DRAFT_MODEL = 'gpt-6.2-astra';
const DRAFT_TIMEOUT_MS = 180_000;

export const VOICE_DRAFT_INSTRUCTIONS = [
  '你把一通语音聊天的转写写成用户的第一人称日记草稿。这份草稿是用户的原始记录，之后会写入他的个人史库，所以细节比文采重要。',
  '1. 按聊天的先后顺序，把用户讲过的每一个具体细节都写进去：人名和称呼、时间、地点、经过、对话和原话、数字、物品、他的感受和想法、顺带提到的小事。不要概括成总结，不要合并成一句“聊了很多”，不要删掉看起来琐碎的内容，篇幅不设上限。',
  '2. 用户回答助手提问时说出的内容算用户的陈述，结合助手的问题写成完整的事实（助手问“做了个什么？”，用户答“小板凳”，写成做了一个小板凳）。',
  '3. 助手的推测、建议，以及助手从史库或网上查到的资料，都不是用户的经历，不要写进日记；用户明确认可的除外。用户没说过的不要补。',
  '4. 人名优先用提供的实体规范名纠正听写错误；拿不准的保留用户说的读法。',
  '5. 用平实的口吻分段写，一段一件事，保留用户的说法和语气，不加评论和升华。',
  '返回 JSON {"date":"YYYY-MM-DD","title":"简短标题","text":"分段日记正文"}。',
].join('\n');

export function createVoiceDraftGenerator(options: {
  apiKey: () => string | null;
  model?: () => string | undefined;
  endpointUrl?: string;
  fetchImpl?: typeof fetch;
}): VoiceDraftGenerator {
  const endpointUrl = options.endpointUrl ?? 'https://api.openai.com/v1/chat/completions';
  const fetchImpl = options.fetchImpl ?? fetch;

  return async (input: VoiceDraftInput): Promise<VoiceDraftOutput> => {
    const fallback = synthesizeDraftLocally(input);
    const apiKey = options.apiKey();
    if (!apiKey || !fallback.text) return fallback;
    const model = options.model?.()?.trim() || DEFAULT_VOICE_DRAFT_MODEL;

    const entityGlossary = input.lookedUpCards.map((card) => ({
      canonical_name: card.canonicalName,
      type: card.type,
      aliases: card.aliases ?? [],
    }));
    const dialogue = input.transcript
      .filter((e) => e.role === 'user' || e.role === 'assistant')
      .map((e) => `${e.role === 'user' ? '用户' : '助手'}：${e.text}`)
      .join('\n');

    try {
      const response = await fetchImpl(endpointUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(DRAFT_TIMEOUT_MS),
        body: JSON.stringify({
          model,
          response_format: { type: 'json_object' },
          messages: [
            {
              role: 'system',
              content: VOICE_DRAFT_INSTRUCTIONS,
            },
            {
              role: 'user',
              content: JSON.stringify({
                call_date: fallback.date,
                grounded_entities: entityGlossary,
                transcript: dialogue,
              }),
            },
          ],
        }),
      });
      if (!response.ok) return fallback;
      const data = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const rawContent = data.choices?.[0]?.message?.content;
      if (!rawContent) return fallback;
      const parsed = JSON.parse(rawContent) as Partial<VoiceDraftOutput>;
      const date =
        typeof parsed.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.date) ? parsed.date : fallback.date;
      const title =
        typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim().slice(0, 60) : fallback.title;
      const text = typeof parsed.text === 'string' && parsed.text.trim() ? parsed.text.trim() : fallback.text;
      return { date, title, text };
    } catch {
      return fallback;
    }
  };
}
