import { lazy, Suspense } from 'react';
import { Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import AppLayout from './components/AppLayout';
import LoginPage from './pages/LoginPage';
import { PreserveQueryRedirect } from './components/PreserveQueryRedirect';
import { useSessionContext } from './lib/session-context';
import { wasSignedIn } from './hooks/useSession';
import { ShellSkeleton } from './components/ShellSkeleton';
import { GroupConfigRedirect, ModulePathRedirect, SessionsRedirect } from './components/LegacyRouteRedirects';
import { moduleRoute } from './panel/moduleRoute';
import OverviewPage from './pages/OverviewPage';

const DevelopmentPage = lazy(() => import('./pages/DevelopmentPage'));
const DevelopmentDetailPage = lazy(() =>
  import('./pages/DevelopmentPage').then((m) => ({ default: m.DevelopmentDetailPage })),
);
const DevelopmentApprovalsPage = lazy(() => import('./pages/DevelopmentApprovalsPage'));
const PasskeyEnrollPage = lazy(() => import('./pages/PasskeyEnrollPage'));
const PasskeysPage = lazy(() => import('./pages/PasskeysPage'));
const ClaudeDesktopPage = lazy(() => import('./pages/ClaudeDesktopPage'));
const ProblemsPage = lazy(() => import('./pages/ProblemsPage'));
const ProblemDetailPage = lazy(() => import('./pages/ProblemDetailPage'));
const AgentsLayout = lazy(() => import('./pages/agents/AgentsLayout'));
const AgentsIndex = lazy(() => import('./pages/agents/AgentsLayout').then((m) => ({ default: m.AgentsIndex })));
const AgentHome = lazy(() => import('./pages/agents/AgentsLayout').then((m) => ({ default: m.AgentHome })));
const AgentConversationPage = lazy(() => import('./pages/agents/AgentConversationPage'));
const AgentRunsPage = lazy(() => import('./pages/agents/AgentRunsPage'));
const AgentRunPage = lazy(() => import('./pages/agents/AgentRunPage'));
const WordPage = lazy(() => import('./pages/WordPage'));
const ViewpointsPage = lazy(() => import('./pages/ViewpointsPage'));
const WidgetsPage = lazy(() => import('./pages/WidgetsPage'));
const WidgetDetailPage = lazy(() => import('./pages/WidgetDetailPage'));
const UsagePage = lazy(() => import('./pages/UsagePage'));
const AccessRequestsPage = lazy(() => import('./pages/AccessRequestsPage'));
const GroupConfigPage = lazy(() => import('./pages/GroupConfigPage'));
const GroupsPage = lazy(() => import('./pages/GroupsPage'));
const GroupDetailPage = lazy(() => import('./pages/groups/GroupDetailPage'));
const MemoryLayout = lazy(() => import('./pages/memory/MemoryLayout'));
const MemoryLibraryPage = lazy(() => import('./pages/memory/MemoryLibraryPage'));
const MemoryDetailPage = lazy(() => import('./pages/memory/MemoryDetailPage'));
const MemorySettingsPage = lazy(() => import('./pages/memory/MemorySettingsPage'));
const CoursesPage = lazy(() => import('./pages/courses/CoursesPage'));
const CourseDetailPage = lazy(() => import('./pages/courses/CourseDetailPage'));
const HandbookPage = lazy(() => import('./pages/handbook/HandbookPage'));
const ReviewRunsPage = lazy(() => import('./pages/review-runs/ReviewRunsPage'));
const ReviewRunPage = lazy(() => import('./pages/review-runs/ReviewRunPage'));
const ServerLoginPage = lazy(() => import('./pages/ServerLoginPage'));

function RequireAuth() {
  const session = useSessionContext();
  const location = useLocation();
  if (session.loading && !wasSignedIn()) {
    return <ShellSkeleton />;
  }
  if (!session.loading && !session.authenticated) {
    return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
  }
  return <Outlet />;
}

export default function App() {
  return (
    <Suspense fallback={<ShellSkeleton />}>
      <AppRoutes />
    </Suspense>
  );
}

function AppRoutes() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/passkey/enroll" element={<PasskeyEnrollPage />} />
      <Route element={<RequireAuth />}>
        <Route element={<AppLayout />}>
          <Route path="/" element={<OverviewPage />} />
          <Route path="/problems" element={<ProblemsPage />} />
          <Route path="/problems/:issueKey" element={<ProblemDetailPage />} />
          <Route path="/issues" element={<PreserveQueryRedirect to="/problems" />} />
          <Route path="/incidents" element={<PreserveQueryRedirect to="/problems" />} />
          <Route path="/outcomes" element={<Navigate to="/problems" replace />} />
          <Route path="/outcomes/:runId" element={<Navigate to="/problems" replace />} />
          <Route path="/reviews" element={<Navigate to="/problems" replace />} />
          <Route path="/review-runs" element={<ReviewRunsPage />} />
          <Route path="/review-runs/:runId" element={<ReviewRunPage />} />
          <Route path="/agents" element={<AgentsLayout />}>
            <Route index element={<AgentsIndex />} />
            <Route path=":groupId" element={<AgentHome />} />
            <Route path=":groupId/sessions/:sessionId" element={<AgentConversationPage />} />
            <Route path=":groupId/runs" element={<AgentRunsPage />} />
            <Route path=":groupId/runs/:sessionId/:taskId?" element={<AgentRunPage />} />
          </Route>
          <Route path="/sessions" element={<SessionsRedirect />} />
          <Route path="/sessions/:sessionId" element={<SessionsRedirect />} />
          <Route path="/tasks" element={<PreserveQueryRedirect to="/" />} />
          <Route path="/word" element={<WordPage />} />
          <Route path="/view" element={<ViewpointsPage />} />
          <Route path="/widgets" element={<WidgetsPage />} />
          <Route path="/widgets/:id" element={<WidgetDetailPage />} />
          {moduleRoute()}
          <Route path="/usage" element={<UsagePage />} />
          <Route path="/access-requests" element={<AccessRequestsPage />} />
          <Route path="/settings/passkeys" element={<PasskeysPage />} />
          <Route path="/server-login" element={<ServerLoginPage />} />
          <Route path="/server-login/claude-desktop" element={<ClaudeDesktopPage />} />
          <Route path="/courses" element={<CoursesPage />} />
          <Route path="/courses/:courseKey" element={<CourseDetailPage />} />
          <Route path="/docs" element={<HandbookPage />} />
          <Route path="/development" element={<DevelopmentPage />} />
          <Route path="/development/approvals" element={<DevelopmentApprovalsPage />} />
          <Route path="/development/:id" element={<DevelopmentDetailPage />} />
          <Route path="/docs/:collection/:slug" element={<HandbookPage />} />
          <Route path="/docs/:legacySlug" element={<HandbookPage legacy />} />
          <Route path="/groups" element={<GroupsPage />} />
          <Route path="/groups/:id" element={<GroupDetailPage />} />
          <Route path="/groups/:id/config" element={<GroupConfigPage />} />
          <Route path="/group-config" element={<GroupConfigRedirect />} />
          <Route path="/memory" element={<MemoryLayout />}>
            <Route index element={<MemoryLibraryPage />} />
            <Route path="memories/:id" element={<MemoryDetailPage />} />
            <Route path="audits" element={<PreserveQueryRedirect to="/memory" />} />
            <Route path="audits/:taskId" element={<PreserveQueryRedirect to="/memory" />} />
            <Route path="settings" element={<MemorySettingsPage />} />
          </Route>
          <Route path="/chronicle/*" element={<ModulePathRedirect from="/chronicle" to="/m/chronicle" />} />
          <Route path="/audit" element={<Navigate to="/problems" replace />} />
          <Route path="/errors" element={<Navigate to="/problems" replace />} />
          <Route path="/delivery" element={<Navigate to="/problems" replace />} />
          <Route path="*" element={<Navigate to="/problems" replace />} />
        </Route>
      </Route>
    </Routes>
  );
}
