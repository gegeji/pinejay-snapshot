import { useSearchParams } from 'react-router-dom';

import { WikiArticle } from './WikiArticle';
import { WikiList } from './WikiList';
import { LodySettings } from './LodySettings';
import { SnapshotReader } from './SnapshotReader';
import { SourceReader } from './SourceReader';

export default function WikiPage() {
  const [params] = useSearchParams();
  const page = params.get('page');
  const doc = params.get('doc');
  const snapshot = params.get('snapshot');
  if (page) return <WikiArticle pageId={page} />;
  if (doc) return <SourceReader docId={doc} />;
  if (snapshot) return <SnapshotReader snapshotId={snapshot} />;
  if (params.get('view') === 'lody') return <LodySettings />;
  return <WikiList />;
}
