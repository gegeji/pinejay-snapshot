import { Navigate, useLocation } from 'react-router-dom';

export function PreserveQueryRedirect({ to }: { to: string }) {
  const location = useLocation();
  return <Navigate to={`${to}${location.search}`} replace />;
}
