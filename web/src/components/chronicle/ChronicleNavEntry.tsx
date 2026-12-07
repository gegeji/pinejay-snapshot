import { ScrollText } from 'lucide-react';

export function ChronicleNavEntry({ size, className }: { size: number; className?: string }) {
  return <ScrollText size={size} aria-hidden className={className} />;
}
