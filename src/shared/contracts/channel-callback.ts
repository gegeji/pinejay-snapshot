export interface TelegramCallbackQuery {
  id: string;
  from: { id: number; username?: string };
  message: {
    message_id: number;
    message_thread_id?: number;
    chat: { id: number; type?: string };
    reply_markup?: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
  };
  data: string;
}

export interface EditMessageReplyMarkupArgs {
  chat_id: number;
  message_id: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  reply_markup?: any;
}

export interface EditMessageTextArgs {
  chat_id: number;
  message_id: number;
  text: string;
  rich_html?: string;
  markdown_v2?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  reply_markup?: any;
}

export interface AnswerCallbackQueryArgs {
  callback_query_id: string;
  text?: string;
  show_alert?: boolean;
}

export type InlineKeyboard = Array<Array<{ text: string; callback_data: string }>>;

export interface ChannelCallbackIdentity {
  senderUserId: string;
  isDm: boolean;
  platformId: string;
}

export interface ChannelCallbackContext {
  readonly callback: TelegramCallbackQuery;
  readonly senderUserId: string;
  now(): string;
  editMessageReplyMarkup(args: EditMessageReplyMarkupArgs): Promise<unknown>;
  readonly editMessageText?: (args: EditMessageTextArgs) => Promise<unknown>;
  answerCallbackQuery(args: AnswerCallbackQueryArgs): Promise<unknown>;
  authorize(logLabel: string): Promise<ChannelCallbackIdentity | null>;
  isInstallOwner(): boolean;
  toast(text: string, showAlert?: boolean): Promise<void>;
  replaceKeyboard(keyboard: { inline_keyboard: InlineKeyboard }, toastText?: string): Promise<void>;
}

/**
 * Handles every callback whose data starts with `prefix`. Prefixes are owned
 * exclusively: a duplicate, or one prefix that starts another, fails Host
 * composition because a tap could otherwise reach the wrong owner.
 */
export interface ChannelCallback {
  readonly prefix: string;
  readonly handle: (context: ChannelCallbackContext) => Promise<void>;
}
