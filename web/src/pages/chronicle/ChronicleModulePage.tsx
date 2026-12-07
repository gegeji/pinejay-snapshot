import { lazy } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';

import { ClarificationDetailRedirect } from '../../components/LegacyRouteRedirects';
import { PreserveQueryRedirect } from '../../components/PreserveQueryRedirect';
import ChronicleLayout from './ChronicleLayout';

const ChronicleChatPage = lazy(() => import('./ChronicleChatPage'));
const ChronicleVoicePage = lazy(() => import('./ChronicleVoicePage'));
const EntityListPage = lazy(() => import('./EntityListPage'));
const EntityDetailPage = lazy(() => import('./EntityDetailPage'));
const TimelinePage = lazy(() => import('./TimelinePage'));
const FragmentsPage = lazy(() => import('./FragmentsPage'));
const FragmentDetailPage = lazy(() => import('./FragmentDetailPage'));
const StatementsPage = lazy(() => import('./StatementsPage'));
const StatementSearchPage = lazy(() => import('./StatementSearchPage'));
const LegacyEventPage = lazy(() => import('./LegacyEventPage'));
const OccurrencePage = lazy(() => import('./OccurrencePage'));
const DayPage = lazy(() => import('./DayPage'));
const DraftsPage = lazy(() => import('./DraftsPage'));
const DraftPastePage = lazy(() => import('./DraftsPage').then((m) => ({ default: m.DraftPastePage })));
const DraftsSkippedPage = lazy(() => import('./DraftsPage').then((m) => ({ default: m.DraftsSkippedPage })));
const AuditPage = lazy(() => import('./AuditPage'));
const ChecksPage = lazy(() => import('./ChecksPage'));
const CheckIssuePage = lazy(() => import('./CheckIssuePage'));

export default function ChronicleModulePage() {
  return (
    <Routes>
      <Route element={<ChronicleLayout />}>
        <Route index element={<Navigate to="/m/chronicle/entities" replace />} />
        <Route path="chat" element={<ChronicleChatPage />} />
        <Route path="voice" element={<ChronicleVoicePage />} />
        <Route path="history" element={<StatementSearchPage />} />
        <Route path="search" element={<StatementSearchPage />} />
        <Route path="browse" element={<PreserveQueryRedirect to="/m/chronicle/timeline" />} />
        <Route path="observations" element={<StatementsPage />} />
        <Route path="statements" element={<StatementsPage />} />
        <Route path="entities" element={<EntityListPage />} />
        <Route path="entity/:id" element={<EntityDetailPage />} />
        <Route path="event/:id" element={<LegacyEventPage />} />
        <Route path="occurrence/:id" element={<OccurrencePage />} />
        <Route path="day/:date" element={<DayPage />} />
        <Route path="timeline" element={<TimelinePage />} />
        <Route path="places" element={<Navigate to="/m/chronicle/entities?type=place" replace />} />
        <Route path="drafts" element={<DraftsPage />} />
        <Route path="drafts/paste" element={<DraftPastePage />} />
        <Route path="drafts/skipped" element={<DraftsSkippedPage />} />
        <Route path="drafts/:articleId" element={<DraftsPage />} />
        <Route path="fragments" element={<FragmentsPage />} />
        <Route path="fragment/:id" element={<FragmentDetailPage />} />
        <Route path="clarifications" element={<AuditPage />} />
        <Route path="clarifications/:id" element={<CheckIssuePage />} />
        <Route path="audit" element={<PreserveQueryRedirect to="/m/chronicle/clarifications" />} />
        <Route path="system-checks" element={<ChecksPage />} />
        <Route path="system-checks/*" element={<Navigate to="/m/chronicle/system-checks" replace />} />
        <Route path="checks" element={<PreserveQueryRedirect to="/m/chronicle/system-checks" />} />
        <Route path="checks/issues/:id" element={<ClarificationDetailRedirect />} />
        <Route path="checks/:id" element={<Navigate to="/m/chronicle/system-checks" replace />} />
        <Route path="auditor-runs" element={<PreserveQueryRedirect to="/m/chronicle/system-checks" />} />
        <Route path="record-audit" element={<PreserveQueryRedirect to="/m/chronicle/system-checks" />} />
        <Route path="relation-audit" element={<PreserveQueryRedirect to="/m/chronicle/system-checks" />} />
        <Route path="auditor-run/:id" element={<Navigate to="/m/chronicle/system-checks" replace />} />
        <Route path="auditor-runs/:id" element={<Navigate to="/m/chronicle/system-checks" replace />} />
      </Route>
      <Route path="*" element={<Navigate to="/problems" replace />} />
    </Routes>
  );
}
