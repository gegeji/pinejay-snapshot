import { createContext, useContext, type ReactNode } from 'react';
import { useSession, type UseSession } from '../hooks/useSession.js';

const SessionContext = createContext<UseSession | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const session = useSession();
  return <SessionContext.Provider value={session}>{children}</SessionContext.Provider>;
}

export function useSessionContext(): UseSession {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSessionContext must be used within <SessionProvider>');
  return ctx;
}

export function useOptionalSessionContext(): UseSession | null {
  return useContext(SessionContext);
}
