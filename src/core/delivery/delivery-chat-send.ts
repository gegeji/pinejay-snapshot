import { getChannelCapabilities } from '../../shared/channels/channel-registry.js';
import { type OutboundFile } from '../../shared/channels/adapter.js';
import { extractSplittableText, measureChannelLength, splitMarkdownForDelivery } from './delivery-segmentation.js';
import { deliverThroughConfiguredAdapter, type DeliveryMessageAdmission } from './delivery-policy-runtime.js';
import type { Session } from '../../shared/types.js';
import type { DeliveryPolicyPresentation } from '../../shared/contracts/delivery-policy.js';
import type { ChannelSendContext, ChannelSendFile, ChannelSendPlan } from '../../shared/contracts/host-hooks.js';

export interface ChannelChatSendResult {
  platformMsgId: string | undefined;
  finalPlatformMsgId: string | undefined;
  deliveredFiles: OutboundFile[] | undefined;
}

export type ChannelSendMethodRunner = (plan: ChannelSendPlan, context: ChannelSendContext) => Promise<ChannelSendPlan>;

let runChannelSendMethods: ChannelSendMethodRunner = async (plan) => plan;

export function installChannelSendMethods(runner: ChannelSendMethodRunner): void {
  runChannelSendMethods = runner;
}

const CONTROLS_FOLLOW_UP_TEXT = '选择下一步：';

const NO_FILES: readonly ChannelSendFile[] = Object.freeze([]);

function toOutboundFile(file: ChannelSendFile): OutboundFile {
  return {
    filename: file.filename,
    data: Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data),
    ...(file.mimeType ? { mimeType: file.mimeType } : {}),
  };
}

export async function sendChannelChatMessage(args: {
  msg: {
    id: string;
    kind: string;
    channel_type: string;
    platform_id: string;
    thread_id: string | null;
    in_reply_to?: string | null;
  };
  content: Record<string, unknown>;
  presentation: DeliveryPolicyPresentation;
  admission: DeliveryMessageAdmission;
  files: OutboundFile[] | undefined;
  session: Pick<Session, 'id' | 'agent_group_id'>;
}): Promise<ChannelChatSendResult> {
  const { msg, presentation, admission, session } = args;
  let platformMsgId: string | undefined;
  let finalPlatformMsgId: string | undefined;
  const initialFiles = args.files ?? NO_FILES;
  const plan = await runChannelSendMethods(
    { method: 'text', kind: msg.kind, content: args.content, files: initialFiles },
    {
      agentGroupId: session.agent_group_id,
      sessionId: session.id,
      messageId: msg.id,
      channelType: msg.channel_type,
      platformId: msg.platform_id,
      threadId: msg.thread_id,
      inReplyTo: msg.in_reply_to ?? null,
      controlsOnFinalPart: presentation.textSplitting === 'enabled-with-final-controls',
      sendNotice: async (text) => {
        await deliverThroughConfiguredAdapter(
          admission,
          msg.channel_type,
          msg.platform_id,
          msg.thread_id,
          'chat',
          JSON.stringify({ text }),
          undefined,
        );
      },
    },
  );
  const content = plan.content as Record<string, unknown>;
  const files = plan.files === initialFiles ? args.files : plan.files.map(toOutboundFile);
  const deliveredFiles = files;
  const { inline_keyboard: inlineKeyboard, ...contentWithoutControls } = content;

  if (plan.method !== 'text') {
    platformMsgId = await deliverThroughConfiguredAdapter(
      admission,
      msg.channel_type,
      msg.platform_id,
      msg.thread_id,
      plan.kind,
      JSON.stringify(content),
      files,
    );
    finalPlatformMsgId = platformMsgId;
    const controls = args.content.inline_keyboard;
    if (controls) {
      const controlsPlatformMsgId = await deliverThroughConfiguredAdapter(
        admission,
        msg.channel_type,
        msg.platform_id,
        msg.thread_id,
        'chat',
        JSON.stringify({ text: CONTROLS_FOLLOW_UP_TEXT, inline_keyboard: controls }),
        undefined,
      );
      finalPlatformMsgId = controlsPlatformMsgId ?? platformMsgId;
    }
  } else {
    const capabilities = getChannelCapabilities(msg.channel_type);
    const splittingCandidate =
      presentation.textSplitting === 'enabled-with-final-controls' ? contentWithoutControls : content;
    const splittableText =
      capabilities && presentation.textSplitting !== 'disabled' ? extractSplittableText(splittingCandidate) : null;
    const overLimit =
      capabilities && splittableText !== null
        ? measureChannelLength(splittableText, capabilities.lengthUnit) > capabilities.maxMessageLength
        : false;

    if (capabilities && splittableText !== null && overLimit) {
      const chunks = splitMarkdownForDelivery(splittableText, capabilities.maxMessageLength, capabilities.lengthUnit);
      const textKey =
        typeof contentWithoutControls.markdown === 'string' && contentWithoutControls.markdown.length > 0
          ? 'markdown'
          : 'text';
      let firstId: string | undefined;
      for (let i = 0; i < chunks.length; i++) {
        const chunkContent = {
          ...contentWithoutControls,
          [textKey]: chunks[i],
          ...(inlineKeyboard && i === chunks.length - 1 ? { inline_keyboard: inlineKeyboard } : {}),
        };
        const id = await deliverThroughConfiguredAdapter(
          admission,
          msg.channel_type,
          msg.platform_id,
          msg.thread_id,
          msg.kind,
          JSON.stringify(chunkContent),
          i === 0 ? files : undefined,
        );
        if (i === 0) firstId = id;
        finalPlatformMsgId = id;
      }
      platformMsgId = firstId;
    } else {
      platformMsgId = await deliverThroughConfiguredAdapter(
        admission,
        msg.channel_type,
        msg.platform_id,
        msg.thread_id,
        msg.kind,
        JSON.stringify(content),
        files,
      );
      finalPlatformMsgId = platformMsgId;
    }
  }

  return { platformMsgId, finalPlatformMsgId, deliveredFiles };
}
