export type WikiCitationKind = 'library' | 'conversation' | 'web' | 'unsourced' | 'external';

export interface WikiCitationSummary {
  readonly id: string;
  readonly number: number;
  readonly kind: WikiCitationKind;
  readonly title: string;
  readonly status: 'valid' | 'changed' | 'missing';
  readonly at: string | null;
}

export type WikiSegmentView = { readonly text: string } | { readonly citation: WikiCitationSummary | null };

export interface WikiParagraphView {
  readonly id: string;
  readonly version: number;
  readonly handEdited: boolean;
  readonly segments: readonly WikiSegmentView[];
}

export interface WikiSectionView {
  readonly id: string;
  readonly heading: string | null;
  readonly version: number;
  readonly paragraphs: readonly WikiParagraphView[];
}

export interface WikiQuestionView {
  readonly id: string;
  readonly askedOn: string;
  readonly question: string;
  readonly answered: boolean;
  readonly answer: string | null;
  readonly citations: readonly WikiCitationSummary[];
}

export interface WikiRelatedView {
  readonly pageId: string;
  readonly title: string;
  readonly reason: string;
}

export interface WikiPageView {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string | null;
  readonly version: number;
  readonly backfilled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly changeCount: number;
  readonly sections: readonly WikiSectionView[];
  readonly questions: readonly WikiQuestionView[];
  readonly citations: readonly WikiCitationSummary[];
  readonly allCitations: readonly WikiCitationSummary[];
  readonly related: readonly WikiRelatedView[];
}

export interface WikiMentionView {
  readonly at: string;
  readonly channels: readonly string[];
  readonly books: readonly string[];
  readonly summaries: readonly string[];
  readonly conversation: { readonly sessionId: string; readonly messageId: string } | null;
  readonly snapshot?: { readonly snapshotId: string } | null;
}

export interface WikiNeighborView {
  readonly pageId: string;
  readonly title: string;
  readonly talked: number;
  readonly level: 1 | 2;
  readonly via: string | null;
  readonly reason: string;
}

export interface WikiPageEntityView {
  readonly entityId: number;
  readonly kind: 'entity' | 'occurrence';
  readonly type: 'person' | 'group' | 'organization' | 'occurrence';
  readonly name: string;
  readonly note: string;
}

export interface WikiHandoffBoardRow {
  readonly sourceKey: string;
  readonly status: 'held' | 'released' | 'written' | 'dropped' | 'revoked';
  readonly sourceVerified: boolean;
  readonly origin: 'backfill' | 'external' | 'chat';
  readonly sourceLabel: string;
  readonly saidAt: string;
  readonly text: string;
  readonly note: string;
  readonly fragmentId: number | null;
}

export interface WikiHandoffBoardView {
  readonly mode: 'off' | 'review' | 'on';
  readonly held: number;
  readonly rows: readonly WikiHandoffBoardRow[];
}

export interface WikiPageSidebar {
  readonly talked: number;
  readonly mentions: readonly WikiMentionView[];
  readonly neighborhood: readonly WikiNeighborView[];
  readonly entities: readonly WikiPageEntityView[];
}

export interface WikiPageBoardView extends WikiPageView {
  readonly sidebar: WikiPageSidebar;
}

export interface WikiNetworkPage {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly talked: number;
}

export interface WikiNetworkLink {
  readonly a: string;
  readonly b: string;
  readonly reason: string;
}

export interface WikiNetworkResponse {
  readonly pages: readonly WikiNetworkPage[];
  readonly links: readonly WikiNetworkLink[];
}

export interface WikiPageListItem {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string | null;
  readonly summary: string;
  readonly updatedAt: string;
  readonly backfilled: boolean;
}

export interface WikiPageListResponse {
  readonly pages: readonly WikiPageListItem[];
}

export interface WikiConversationTurnView {
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly timestamp: string;
}

export type WikiCitationDetail =
  | {
      readonly kind: 'library';
      readonly citation: WikiCitationSummary;
      readonly docId: string | null;
      readonly book: string;
      readonly docTitle: string;
      readonly n: number | null;
      readonly total: number;
      readonly text: string;
    }
  | {
      readonly kind: 'conversation';
      readonly citation: WikiCitationSummary;
      readonly topic: string;
      readonly at: string;
      readonly turns: readonly WikiConversationTurnView[];
      readonly fullConversation: { readonly sessionId: string; readonly messageId: string } | null;
    }
  | {
      readonly kind: 'web';
      readonly citation: WikiCitationSummary;
      readonly url: string;
      readonly pageTitle: string;
      readonly fetchedAt: string;
      readonly text: string;
    }
  | {
      readonly kind: 'unsourced';
      readonly citation: WikiCitationSummary;
      readonly note: string;
    }
  | {
      readonly kind: 'external';
      readonly citation: WikiCitationSummary;
      readonly channel: string;
      readonly sessionTitle: string;
      readonly at: string;
      readonly turns: readonly WikiExternalTurnView[];
      readonly snapshotId: string;
      readonly link: string;
    };

export interface WikiExternalTurnView {
  readonly role: 'user' | 'assistant';
  readonly author: string;
  readonly text: string;
  readonly timestamp: string;
}

export interface WikiExternalTurnUse {
  readonly citationId: string;
  readonly pageId: string;
  readonly pageTitle: string;
  readonly section: string | null;
  readonly sentence: string;
  readonly question?: boolean;
}

export interface WikiLodyTokenView {
  readonly id: string;
  readonly caller: 'lody';
  readonly label: string;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly revokedAt: string | null;
  readonly lastUsedAt: string | null;
}

export interface WikiLodyIngestView {
  readonly ingestId: string;
  readonly status: 'queued' | 'running' | 'done' | 'failed' | 'stopped' | 'reverted';
  readonly snapshotId: string;
  readonly topic: string;
  readonly sessionTitle: string;
  readonly request: string;
  readonly queuedAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly pagesCreated: readonly { readonly pageId: string; readonly title: string }[];
  readonly pagesUpdated: readonly { readonly pageId: string; readonly title: string }[];
  readonly error: string | null;
}

export interface WikiExternalSnapshotView {
  readonly snapshotId: string;
  readonly channel: string;
  readonly sessionTitle: string;
  readonly link: string;
  readonly version: number;
  readonly submittedAt: string;
  readonly turns: readonly {
    readonly position: number;
    readonly role: 'user' | 'assistant';
    readonly author: string;
    readonly text: string;
    readonly at: string;
    readonly basis: boolean;
    readonly skippedBefore: number;
    readonly citedBy: readonly WikiExternalTurnUse[];
  }[];
  readonly uses: readonly WikiExternalTurnUse[];
}

export interface WikiLibraryParagraph {
  readonly docId: string;
  readonly n: number;
  readonly total: number;
  readonly text: string;
}

export interface WikiSourceUse {
  readonly citationId: string;
  readonly pageId: string;
  readonly pageTitle: string;
  readonly section: string | null;
  readonly sentence: string;
  readonly n: number | null;
}

export interface WikiSourceDoc {
  readonly docId: string;
  readonly book: string;
  readonly title: string;
  readonly paragraphs: readonly string[];
  readonly uses: readonly WikiSourceUse[];
}

export interface WikiProposalView {
  readonly id: string;
  readonly before: string;
  readonly after: string;
  readonly summary: string;
  readonly citations: readonly WikiCitationSummary[];
  readonly stale: boolean;
}

export interface WikiSuggestionView {
  readonly id: string;
  readonly kind: 'comment' | 'find-source';
  readonly status: 'working' | 'proposed' | 'failed' | 'accepted' | 'rejected';
  readonly sectionId: string | null;
  readonly sectionHeading: string | null;
  readonly paragraphId: string | null;
  readonly quote: string;
  readonly start: number | null;
  readonly end: number | null;
  readonly citationId: string | null;
  readonly comment: string;
  readonly createdAt: string;
  readonly attempts: number;
  readonly error: string | null;
  readonly note: string | null;
  readonly proposal: WikiProposalView | null;
}

export interface WikiSuggestionsResponse {
  readonly suggestions: readonly WikiSuggestionView[];
  readonly enabled: boolean;
}

export type WikiEditSegment = { readonly t: string } | { readonly c: string };

export type WikiChangeCause =
  'discussion' | 'suggestion' | 'hand-edit' | 'revert' | 'create' | 'backfill' | 'viewpoint';

export type WikiChangeBecause =
  | {
      readonly kind: 'discussion' | 'backfill' | 'agreed' | 'requested';
      readonly topic: string | null;
    }
  | { readonly kind: 'suggestion'; readonly comment: string | null }
  | { readonly kind: 'hand-edit' }
  | { readonly kind: 'revert'; readonly revertOfAt: string | null };

export interface WikiChangeView {
  readonly id: string;
  readonly at: string;
  readonly sectionId: string | null;
  readonly section: string | null;
  readonly lead: boolean;
  readonly summary: string;
  readonly because: WikiChangeBecause;
  readonly before: string | null;
  readonly after: string | null;
  readonly sectionVersion: number | null;
  readonly revertible: boolean;
}

export interface WikiChangesResponse {
  readonly changes: readonly WikiChangeView[];
}

export interface WikiWebFetchResult {
  readonly snapshotId: string;
  readonly url: string;
  readonly finalUrl: string;
  readonly title: string;
  readonly fetchedAt: string;
  readonly truncated: boolean;
  readonly paragraphs: readonly { readonly n: number; readonly text: string }[];
}

export interface WikiLibraryHitView {
  readonly docId: string;
  readonly book: string;
  readonly title: string | null;
  readonly n: number;
  readonly text: string;
}

export interface WikiConversationHitView {
  readonly sessionId: string;
  readonly topic: string;
  readonly dir: 'in' | 'out';
  readonly seq: number;
  readonly role: 'user' | 'assistant';
  readonly timestamp: string;
  readonly text: string;
}
