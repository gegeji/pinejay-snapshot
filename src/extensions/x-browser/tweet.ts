export type XTweet = {
  id: string;
  text: string;
  created_at: string;
  url?: string | null;
  author?: string | null;
  is_retweet?: boolean | null;
  is_reply?: boolean | null;
  in_reply_to_id?: string | null;
  urls?: string[] | null;
};

export function collectTimelineEntries(value: unknown): unknown[] {
  const entries: unknown[] = [];
  const seen = new WeakSet<object>();

  const visit = (node: unknown) => {
    if (node == null || typeof node !== 'object') {
      return;
    }
    if (seen.has(node)) {
      return;
    }
    seen.add(node);

    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }

    const record = node as Record<string, unknown>;
    if (typeof record.entryId === 'string' && Object.hasOwn(record, 'content')) {
      entries.push(record);
    }
    for (const child of Object.values(record)) {
      visit(child);
    }
  };

  visit(value);
  return entries;
}

export function extractTweet(entry: unknown): XTweet | null {
  const result = findTweetResult(entry);
  return result ? tweetFromResult(result) : null;
}

export function tweetFromResult(result: Record<string, unknown>): XTweet | null {
  const legacy = asRecord(result.legacy);
  const id = stringValue(result.rest_id) ?? stringValue(legacy?.id_str);
  const text = extractTweetText(result, legacy);
  const createdAt = stringValue(legacy?.created_at);
  if (!id || !text || !createdAt) return null;

  const author = extractAuthor(result);
  const urls = extractUrls(result, legacy);
  const replyTo = stringValue(legacy?.in_reply_to_status_id_str);

  return {
    id,
    text,
    created_at: normalizeDate(createdAt),
    url: `https://x.com/i/status/${id}`,
    author,
    is_retweet: Boolean(legacy?.retweeted_status_result) || text.startsWith('RT @'),
    is_reply: Boolean(legacy?.in_reply_to_status_id_str || legacy?.in_reply_to_user_id_str),
    urls,
    ...(replyTo ? { in_reply_to_id: replyTo } : {}),
  };
}

export function collectTweetResults(value: unknown): Record<string, unknown>[] {
  const results: Record<string, unknown>[] = [];
  const seen = new WeakSet<object>();
  const visit = (node: unknown) => {
    if (node == null || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const record = node as Record<string, unknown>;
    const result = asRecord(asRecord(record.tweet_results)?.result);
    if (result) {
      const unwrapped = unwrapTweetResult(result);
      if (isTweetResult(unwrapped)) results.push(unwrapped);
      return;
    }
    for (const child of Object.values(record)) visit(child);
  };
  visit(value);
  return results;
}

export function quotedTweetResult(result: Record<string, unknown>): Record<string, unknown> | null {
  const quoted = asRecord(asRecord(result.quoted_status_result)?.result);
  if (!quoted) return null;
  const unwrapped = unwrapTweetResult(quoted);
  return isTweetResult(unwrapped) ? unwrapped : null;
}

export function extractMediaUrls(result: Record<string, unknown>): string[] {
  const legacy = asRecord(result.legacy);
  const media = asRecord(legacy?.extended_entities)?.media ?? asRecord(legacy?.entities)?.media;
  if (!Array.isArray(media)) return [];
  const out: string[] = [];
  for (const item of media) {
    const record = asRecord(item);
    if (!record) continue;
    pushHttpUrl(out, record.type === 'photo' ? stringValue(record.media_url_https) : stringValue(record.expanded_url));
  }
  return Array.from(new Set(out));
}

export function extractAuthorName(result: Record<string, unknown>): string | null {
  const user = asRecord(asRecord(asRecord(result.core)?.user_results)?.result);
  return stringValue(asRecord(user?.core)?.name) ?? stringValue(asRecord(user?.legacy)?.name);
}

function findTweetResult(value: unknown): Record<string, unknown> | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findTweetResult(item);
      if (found) return found;
    }
    return null;
  }
  if (!isRecord(value)) return null;

  const tweetResults = asRecord(value.tweet_results);
  const tweetResult = asRecord(tweetResults?.result);
  if (tweetResult && isTweetResult(tweetResult)) {
    return unwrapTweetResult(tweetResult);
  }
  if (isTweetResult(value)) {
    return unwrapTweetResult(value);
  }

  for (const child of Object.values(value)) {
    const found = findTweetResult(child);
    if (found) return found;
  }
  return null;
}

function unwrapTweetResult(result: Record<string, unknown>): Record<string, unknown> {
  const tweet = asRecord(result.tweet);
  if (tweet && isTweetResult(tweet)) {
    return tweet;
  }
  return result;
}

function isTweetResult(result: Record<string, unknown>): boolean {
  const legacy = asRecord(result.legacy);
  if (!legacy) return false;
  return Boolean((result.rest_id || legacy.id_str) && extractTweetText(result, legacy) && legacy.created_at);
}

function extractTweetText(result: Record<string, unknown>, legacy: Record<string, unknown> | null): string | null {
  const noteTweet = asRecord(result.note_tweet);
  const noteTweetResults = asRecord(noteTweet?.note_tweet_results);
  const noteTweetResult = asRecord(noteTweetResults?.result);
  return stringValue(noteTweetResult?.text) ?? stringValue(legacy?.full_text) ?? stringValue(legacy?.text);
}

function extractAuthor(result: Record<string, unknown>): string | null {
  const core = asRecord(result.core);
  const userResults = asRecord(core?.user_results);
  const userResult = asRecord(userResults?.result);
  return stringValue(asRecord(userResult?.core)?.screen_name) ?? stringValue(asRecord(userResult?.legacy)?.screen_name);
}

function extractUrls(result: Record<string, unknown>, legacy: Record<string, unknown> | null): string[] {
  const extracted: string[] = [];

  const entities = asRecord(legacy?.entities);
  collectUrlEntities(extracted, entities?.urls);

  const noteTweet = asRecord(result.note_tweet);
  const noteTweetResults = asRecord(noteTweet?.note_tweet_results);
  const noteTweetResult = asRecord(noteTweetResults?.result);
  const noteEntitySet = asRecord(noteTweetResult?.entity_set);
  collectUrlEntities(extracted, noteEntitySet?.urls);

  collectCardBindingUrls(extracted, result.card);

  return Array.from(new Set(extracted));
}

function collectUrlEntities(out: string[], value: unknown): void {
  if (!Array.isArray(value)) return;

  for (const item of value) {
    const record = asRecord(item);
    if (!record) continue;
    pushHttpUrl(
      out,
      stringValue(record.expanded_url) ?? stringValue(asRecord(record.unwound)?.url) ?? stringValue(record.url),
    );
  }
}

function collectCardBindingUrls(out: string[], cardValue: unknown): void {
  const card = asRecord(cardValue);
  const legacy = asRecord(card?.legacy);
  const bindingValues = legacy?.binding_values;

  if (Array.isArray(bindingValues)) {
    for (const binding of bindingValues) {
      collectCardBindingValueUrl(out, binding);
    }
    return;
  }

  if (isRecord(bindingValues)) {
    for (const [key, value] of Object.entries(bindingValues)) {
      collectCardBindingValueUrl(out, { key, value });
    }
  }
}

function collectCardBindingValueUrl(out: string[], bindingValue: unknown): void {
  const binding = asRecord(bindingValue);
  if (!binding) return;

  const key = stringValue(binding.key)?.toLowerCase() ?? '';
  if (!key.includes('url')) return;

  const value = asRecord(binding.value) ?? binding;
  const urlValue = asRecord(value.url_value);
  pushHttpUrl(
    out,
    stringValue(urlValue?.expanded_url) ??
      stringValue(urlValue?.url) ??
      stringValue(value.expanded_url) ??
      stringValue(value.url) ??
      stringValue(value.string_value),
  );
}

function pushHttpUrl(out: string[], value: string | null): void {
  if (value && /^https?:\/\//i.test(value)) {
    out.push(value);
  }
}

function normalizeDate(value: string): string {
  const timestamp = Date.parse(value);
  if (Number.isNaN(timestamp)) {
    return value;
  }
  return new Date(timestamp).toISOString();
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}
