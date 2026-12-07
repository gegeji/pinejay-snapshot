export function classifyTelegramDeliveryError(status: number, text: string | undefined): boolean {
  if (!text) return false;
  if (status === 403 && /bot was (blocked|kicked)/i.test(text)) return true;
  if (status === 400 && /chat not found/i.test(text)) return true;
  return false;
}
