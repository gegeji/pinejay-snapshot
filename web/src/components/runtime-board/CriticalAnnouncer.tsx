import type { FC } from 'react';

export const CriticalAnnouncer: FC<{ message?: string }> = ({ message }) => (
  <div role="status" aria-live="polite" className="sr-only">
    {message ?? ''}
  </div>
);
