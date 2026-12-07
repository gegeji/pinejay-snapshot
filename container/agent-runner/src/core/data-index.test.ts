import { describe, expect, it } from 'bun:test';

import { BOOK_LIBRARY_DIR, buildDataIndex, dataIndexLines, type DataIndexInput } from './data-index.js';
import { lookbackRoutes } from './lookback-instructions.js';

const SOUL_TOOLS = [
  'send_message',
  'search_email',
  'read_email',
  'chronicle_query',
  'search_feed_briefings',
  'read_recent_briefings',
  'read_feed_item',
  'schedule_task',
  'list_tasks',
  'cancel_task',
];
const ALL_SERVICES = {
  NANOCLAW_HOST_EMAIL_URL: 'http://host/email',
  NANOCLAW_HOST_CHRONICLE_URL: 'http://host/chronicle',
  NANOCLAW_HOST_FEED_URL: 'http://host/feed',
};

function input(overrides: Partial<DataIndexInput> = {}): DataIndexInput {
  return {
    selectedTools: SOUL_TOOLS,
    env: ALL_SERVICES,
    disabledExtensions: [],
    lookback: lookbackRoutes(new Set(['thread_search', 'mem_fs', 'memory_search']), false),
    directoryReadable: (dir) => dir === BOOK_LIBRARY_DIR,
    ...overrides,
  };
}

describe('what you can look up', () => {
  it('lists every source this launch can read', () => {
    const text = buildDataIndex(dataIndexLines(input()));
    expect(text.startsWith('## What you can look up')).toBe(true);
    for (const name of [
      'thread_search',
      'memory_search',
      'search_email',
      'chronicle_query',
      'read_feed_item',
      'schedule_task',
      BOOK_LIBRARY_DIR,
    ]) {
      expect(text).toContain(name);
    }
  });

  it('lists topic pages only while the Host gives this container the wiki service', () => {
    const tools = [...SOUL_TOOLS, 'wiki_list_pages', 'wiki_read_page', 'wiki_search_library'];
    const served = dataIndexLines(
      input({ selectedTools: tools, env: { ...ALL_SERVICES, NANOCLAW_HOST_WIKI_URL: 'http://host/wiki' } }),
    );
    expect(served.join('\n')).toContain('`wiki_list_pages`, `wiki_read_page`, `wiki_search_library`');
    expect(dataIndexLines(input({ selectedTools: tools })).join('\n')).not.toContain('wiki_');
  });

  it('lists topic pages as read only for a Chronicle agent given the page service, without the sources', () => {
    const tools = [...SOUL_TOOLS, 'wiki_list_pages', 'wiki_read_page', 'wiki_search_library'];
    const lines = dataIndexLines(
      input({ selectedTools: tools, env: { ...ALL_SERVICES, NANOCLAW_HOST_WIKI_PAGES_URL: 'http://host/wiki-pages' } }),
    ).join('\n');
    expect(lines).toContain('read only: `wiki_list_pages`, `wiki_read_page`.');
    expect(lines).not.toContain('wiki_search_library');
  });

  it('drops a source when its tool leaves the selection', () => {
    const lines = dataIndexLines(input({ selectedTools: SOUL_TOOLS.filter((t) => t !== 'chronicle_query') }));
    expect(lines.join('\n')).not.toContain('chronicle_query');
    expect(lines.join('\n')).toContain('search_email');
  });

  it('needs both mail tools for the mail line', () => {
    const lines = dataIndexLines(input({ selectedTools: SOUL_TOOLS.filter((t) => t !== 'read_email') }));
    expect(lines.join('\n')).not.toContain('search_email');
  });

  it('drops a source the Host gave no service address for', () => {
    const lines = dataIndexLines(input({ env: { NANOCLAW_HOST_FEED_URL: 'http://host/feed' } }));
    const text = lines.join('\n');
    expect(text).not.toContain('search_email');
    expect(text).not.toContain('chronicle_query');
    expect(text).toContain('search_feed_briefings');
  });

  it('drops a source whose extension is disabled', () => {
    expect(dataIndexLines(input({ disabledExtensions: ['email'] })).join('\n')).not.toContain('search_email');
  });

  it('names only the briefing tools that are selected', () => {
    const lines = dataIndexLines(input({ selectedTools: ['search_feed_briefings'] }));
    expect(lines.join('\n')).toContain('search_feed_briefings');
    expect(lines.join('\n')).not.toContain('read_feed_item');
  });

  it('lists the book library only when the folder is mounted', () => {
    expect(dataIndexLines(input({ directoryReadable: () => false })).join('\n')).not.toContain(BOOK_LIBRARY_DIR);
  });

  it('renders nothing for a launch that can read none of them', () => {
    const lines = dataIndexLines(
      input({
        selectedTools: ['send_message'],
        lookback: lookbackRoutes(new Set(), false),
        directoryReadable: () => false,
      }),
    );
    expect(buildDataIndex(lines)).toBe('');
  });
});
