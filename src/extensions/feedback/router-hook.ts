const UNDO_TOKENS = new Set(['撤销', '撤回', '不要', 'undo']);

export interface UndoHookArgs {
  text: string;
  channel: string;
  user_id: string;
  undo: () => Promise<{ undone_rule_ids: string[]; message: string }>;
  ack: (message: string) => Promise<void> | void;
}

export async function tryInterceptUndo(args: UndoHookArgs): Promise<boolean> {
  const normalized = args.text.trim().toLowerCase();
  if (!UNDO_TOKENS.has(normalized)) return false;
  const res = await args.undo();
  await args.ack(res.message);
  return true;
}
