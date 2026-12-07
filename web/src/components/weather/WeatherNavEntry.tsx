import { CloudSun } from 'lucide-react';

export function WeatherNavEntry({ size, className }: { size: number; className?: string }) {
  return <CloudSun size={size} aria-hidden className={className} />;
}
