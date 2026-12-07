import { BookOpen } from 'lucide-react';

export function WikiNavEntry({ size, className }: { size: number; className?: string }) {
  return <BookOpen size={size} aria-hidden className={className} />;
}
