import type Database from 'better-sqlite3';
import {
  readingCallback,
  type ReadingDocument,
  type ReadingPosition,
  type ReadingButton,
} from '../../shared/util/reading-navigation.js';

const reasons = ['有用', '重复报道', '不准确', '这篇不感兴趣'];
const choices = ['more', 'less', 'stop'] as const;
export function applyFeedReadingControl(
  db: Database.Database,
  document: ReadingDocument,
  position: ReadingPosition,
  userId: string,
  action: string,
  target: number,
): ReadingPosition {
  const next = { ...position };
  const mutation = ['evaluated', 'evaluationundo', 'topicchoice', 'sourcechoice', 'preferenceundo'].includes(action);
  const itemIndex = mutation ? Math.floor(target / 1000) : position.item;
  const item = document.items[itemIndex];
  if (!item) return next;
  if (mutation) next.item = itemIndex;
  const sources = JSON.parse(
    item.metadata?.sources ?? JSON.stringify([{ id: item.metadata?.source, label: item.metadata?.sourceLabel }]),
  ) as Array<{ id: string; label: string }>;
  const sourceIndex = Math.floor((target % 1000) / 10);
  if (mutation) target %= 10;
  if (action === 'evaluate') next.panel = 'evaluate';
  else if (action === 'preferences') next.panel = 'preferences';
  else if (action === 'topicpref' && item.metadata?.topic && item.metadata.topic !== 'unknown') next.panel = 'topic';
  else if (action === 'sourcepref' && sources.length) next.panel = 'sources';
  else if (action === 'sourcepick' && sources[target]) next.panel = `source:${target}`;
  else if (action === 'evaluated' && reasons[target]) {
    db.prepare(
      `INSERT INTO feed_article_evaluations VALUES (?,?,?,?,?,NULL) ON CONFLICT(user_id,document_id,ordinal) DO UPDATE SET reason=excluded.reason,created_at=excluded.created_at,revoked_at=NULL`,
    ).run(userId, document.id, item.ordinal, reasons[target], new Date().toISOString());
    next.panel = 'evaluate';
  } else if (action === 'evaluationundo') {
    db.prepare('UPDATE feed_article_evaluations SET revoked_at=? WHERE user_id=? AND document_id=? AND ordinal=?').run(
      new Date().toISOString(),
      userId,
      document.id,
      item.ordinal,
    );
    next.panel = 'evaluate';
  } else if ((action === 'topicchoice' || action === 'sourcechoice') && choices[target]) {
    const scope = action === 'topicchoice' ? 'topic' : 'source';
    const object = scope === 'source' ? sources[sourceIndex]?.id : item.metadata?.topic;
    if (object && object !== 'unknown')
      db.transaction(() => {
        db.prepare(
          'UPDATE feed_preferences SET revoked_at=? WHERE user_id=? AND scope=? AND object=? AND revoked_at IS NULL',
        ).run(new Date().toISOString(), userId, scope, object);
        db.prepare('INSERT INTO feed_preferences(user_id,scope,object,choice,created_at) VALUES (?,?,?,?,?)').run(
          userId,
          scope,
          object,
          choices[target],
          new Date().toISOString(),
        );
      })();
    next.panel = scope === 'source' ? `source:${sourceIndex}` : scope;
  } else if (action === 'preferenceundo') {
    const scope = sourceIndex === 99 ? 'topic' : 'source';
    db.prepare(
      'UPDATE feed_preferences SET revoked_at=? WHERE user_id=? AND scope=? AND object=? AND revoked_at IS NULL',
    ).run(
      new Date().toISOString(),
      userId,
      scope,
      scope === 'source' ? (sources[sourceIndex]?.id ?? '') : (item.metadata?.topic ?? ''),
    );
  } else if (action === 'controlback') next.panel = undefined;
  else if (['item', 'overview', 'directory', 'original', 'summary'].includes(action)) next.panel = undefined;
  return next;
}
export function addFeedReadingControls(
  db: Database.Database,
  document: ReadingDocument,
  position: ReadingPosition,
  userId: string,
  rendered: { text: string; keyboard: ReadingButton[][] },
): void {
  if (!['detail', 'original', 'pages'].includes(position.view) && document.items.length !== 1) return;
  if (position.view === 'collapsed') return;
  const item = document.items[position.item];
  const button = (text: string, action: string, target = 0) => ({
    text,
    callback_data: readingCallback(document.id, action, target),
  });
  const metadata = item.metadata ?? {};
  const sources = JSON.parse(
    metadata.sources ?? JSON.stringify([{ id: metadata.source, label: metadata.sourceLabel }]),
  ) as Array<{ id: string; label: string }>;
  const base = position.item * 1000;
  if (position.panel === 'evaluate') {
    const record = db
      .prepare(
        'SELECT reason FROM feed_article_evaluations WHERE user_id=? AND document_id=? AND ordinal=? AND revoked_at IS NULL',
      )
      .get(userId, document.id, item.ordinal) as { reason: string } | undefined;
    rendered.text += `\n\n文章评价：${record?.reason ?? '尚未评价'}。只评价这篇，不改变长期推荐。`;
    rendered.keyboard.push(
      reasons.map((reason, i) => button(reason, 'evaluated', base + i)),
      [button('撤销评价', 'evaluationundo', base), button('返回阅读', 'controlback')],
    );
  } else if (position.panel === 'preferences') {
    rendered.text += '\n\n调整长期推荐：先选择明确对象。';
    rendered.keyboard.push(
      [
        ...(metadata.topic && metadata.topic !== 'unknown' ? [button(`题材：${metadata.topic}`, 'topicpref')] : []),
        ...(metadata.source ? [button(`来源：${metadata.sourceLabel || metadata.source}`, 'sourcepref')] : []),
      ],
      [button('返回阅读', 'controlback')],
    );
  } else if (position.panel === 'sources') {
    rendered.text += '\n\n选择具体来源：';
    rendered.keyboard.push(...sources.map((source, i) => [button(source.label || source.id, 'sourcepick', i)]));
  } else if (position.panel === 'topic' || position.panel?.startsWith('source:')) {
    const scope = position.panel === 'topic' ? 'topic' : 'source';
    const sourceIndex = scope === 'source' ? Number(position.panel.split(':')[1]) : 99;
    const object = scope === 'source' ? sources[sourceIndex]?.id : metadata.topic;
    const record = db
      .prepare('SELECT choice FROM feed_preferences WHERE user_id=? AND scope=? AND object=? AND revoked_at IS NULL')
      .get(userId, scope, object ?? '') as { choice: string } | undefined;
    rendered.text += `\n\n长期推荐对象：${scope === 'topic' ? '题材' : '来源'}「${scope === 'topic' ? metadata.topic : sources[sourceIndex]?.label || object}」。当前：${record ? ({ more: '更多', less: '更少', stop: '不再推荐' } as Record<string, string>)[record.choice] : '默认'}。`;
    rendered.keyboard.push(
      ['更多', '更少', '不再推荐'].map((label, i) => button(label, `${scope}choice`, base + sourceIndex * 10 + i)),
      [button('撤销偏好', 'preferenceundo', base + sourceIndex * 10 + 9), button('返回阅读', 'controlback')],
    );
  } else rendered.keyboard.push([button('文章评价', 'evaluate'), button('调整推荐', 'preferences')]);
}
export function activeFeedPreferences(
  db: Database.Database,
): Array<{ user_id: string; scope: string; object: string; choice: string }> {
  return db
    .prepare('SELECT user_id,scope,object,choice FROM feed_preferences WHERE revoked_at IS NULL ORDER BY id')
    .all() as Array<{ user_id: string; scope: string; object: string; choice: string }>;
}
