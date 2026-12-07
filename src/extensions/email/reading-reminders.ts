import type Database from 'better-sqlite3';
import {
  readingCallback,
  type ReadingDocument,
  type ReadingPosition,
  type ReadingButton,
} from '../../shared/util/reading-navigation.js';
const choices = ['urgent', 'digest', 'mute'] as const;
export function applyEmailReadingControl(
  db: Database.Database,
  document: ReadingDocument,
  position: ReadingPosition,
  userId: string,
  action: string,
  target: number,
): ReadingPosition {
  const next = { ...position };
  const mutation = ['senderchoice', 'categorychoice', 'reminderundo', 'mailchoice', 'mailundo'].includes(action);
  const itemIndex = mutation ? Math.floor(target / 10) : position.item;
  const metadata = document.items[itemIndex]?.metadata ?? {};
  if (mutation) {
    next.item = itemIndex;
    target %= 10;
  }
  if (action === 'reminders') next.panel = 'reminders';
  else if (action === 'mailclass') next.panel = 'mailclass';
  else if (action === 'mailundo') {
    for (const id of document.items[itemIndex]?.sourceIds ?? [])
      db.prepare('UPDATE email_items SET user_category=NULL WHERE id=?').run(id);
    next.panel = 'mailclass';
  } else if (action === 'mailchoice' && ['action', 'information', 'research', 'ignored'][target]) {
    for (const id of document.items[itemIndex]?.sourceIds ?? [])
      db.prepare('UPDATE email_items SET user_category=? WHERE id=?').run(
        ['action', 'information', 'research', 'ignored'][target],
        id,
      );
    next.panel = 'mailclass';
  } else if (action === 'senderpref' && metadata.sender) next.panel = 'sender';
  else if (action === 'categorypref' && metadata.category) next.panel = 'category';
  else if ((action === 'senderchoice' || action === 'categorychoice') && choices[target]) {
    const scope = action === 'senderchoice' ? 'sender' : 'category';
    if (metadata[scope])
      db.transaction(() => {
        db.prepare(
          'UPDATE email_reminder_preferences SET revoked_at=? WHERE user_id=? AND scope=? AND object=? AND revoked_at IS NULL',
        ).run(new Date().toISOString(), userId, scope, metadata[scope]);
        db.prepare(
          'INSERT INTO email_reminder_preferences(user_id,scope,object,choice,created_at) VALUES (?,?,?,?,?)',
        ).run(userId, scope, metadata[scope], choices[target], new Date().toISOString());
      })();
    next.panel = scope;
  } else if (action === 'reminderundo') {
    const scope = target === 0 ? 'sender' : 'category';
    db.prepare(
      'UPDATE email_reminder_preferences SET revoked_at=? WHERE user_id=? AND scope=? AND object=? AND revoked_at IS NULL',
    ).run(new Date().toISOString(), userId, scope, metadata[scope] ?? '');
  } else if (action === 'controlback' || ['item', 'overview', 'directory', 'original', 'summary'].includes(action))
    next.panel = undefined;
  return next;
}
export function addEmailReadingControls(
  db: Database.Database,
  document: ReadingDocument,
  position: ReadingPosition,
  userId: string,
  rendered: { text: string; keyboard: ReadingButton[][] },
): void {
  if (
    position.view === 'collapsed' ||
    (!['detail', 'original', 'pages'].includes(position.view) && document.items.length !== 1)
  )
    return;
  const metadata = document.items[position.item]?.metadata ?? {};
  if (!metadata.sender) return;
  const button = (text: string, action: string, target = 0) => ({
    text,
    callback_data: readingCallback(document.id, action, target),
  });
  if (position.panel === 'reminders') {
    rendered.text += '\n\n提醒对象：选择发件人或邮件类别。';
    rendered.keyboard.push(
      [
        button(`发件人：${metadata.sender}`, 'senderpref'),
        button('纠正本封分类', 'mailclass'),
        button(`类别长期规则：${metadata.category}`, 'categorypref'),
      ],
      [button('返回阅读', 'controlback')],
    );
  } else if (position.panel === 'mailclass') {
    const source = document.items[position.item]?.sourceIds[0];
    const row = db.prepare('SELECT user_category FROM email_items WHERE id=?').get(source) as
      { user_category: string | null } | undefined;
    rendered.text += `\n\n只纠正本封邮件分类：${({ action: '待处理', information: '值得了解', research: '研究更新', ignored: '忽略' } as Record<string, string>)[row?.user_category ?? metadata.category] ?? '未分类'}，不改变长期发件人规则。`;
    rendered.keyboard.push(
      ['待处理', '值得了解', '研究更新', '忽略'].map((label, i) => button(label, 'mailchoice', position.item * 10 + i)),
      [button('撤销本封纠正', 'mailundo', position.item * 10), button('返回阅读', 'controlback')],
    );
  } else if (position.panel === 'sender' || position.panel === 'category') {
    const scope = position.panel;
    const record = db
      .prepare(
        'SELECT choice FROM email_reminder_preferences WHERE user_id=? AND scope=? AND object=? AND revoked_at IS NULL',
      )
      .get(userId, scope, metadata[scope]) as { choice: string } | undefined;
    rendered.text += `\n\n提醒对象：${scope === 'sender' ? '发件人' : '类别'}「${metadata[scope]}」。当前：${record ? ({ urgent: '立即提醒', digest: '只进摘要', mute: '不再提醒' } as Record<string, string>)[record.choice] : '默认'}。`;
    rendered.keyboard.push(
      ['立即提醒', '只进摘要', '不再提醒'].map((label, i) => button(label, `${scope}choice`, position.item * 10 + i)),
      [
        button('撤销提醒偏好', 'reminderundo', position.item * 10 + (scope === 'sender' ? 0 : 1)),
        button('返回阅读', 'controlback'),
      ],
    );
  } else rendered.keyboard.push([button('调整提醒', 'reminders')]);
}
export function emailReminderChoice(
  db: Database.Database,
  sender: string,
  category?: string,
): 'urgent' | 'digest' | 'mute' | null {
  const row = db
    .prepare(
      `SELECT choice FROM email_reminder_preferences WHERE revoked_at IS NULL AND ((scope='sender' AND object=?) OR (scope='category' AND object=?)) ORDER BY CASE scope WHEN 'sender' THEN 0 ELSE 1 END,id DESC LIMIT 1`,
    )
    .get(sender.toLowerCase(), category ?? '') as { choice: 'urgent' | 'digest' | 'mute' } | undefined;
  return row?.choice ?? null;
}
export function inferEmailReminderCategory(sender: string, subject: string): 'action' | 'information' | 'research' {
  if (/scholar|arxiv|acm\.org|academic/i.test(sender + ' ' + subject)) return 'research';
  if (
    /confirm|verification|reset.*password|invoice|deadline|rsvp|invitation|action required|确认|验证|重置|账单|截止|邀请/i.test(
      subject,
    )
  )
    return 'action';
  return 'information';
}
