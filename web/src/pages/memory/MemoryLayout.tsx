import { Outlet } from 'react-router-dom';

export default function MemoryLayout() {
  return (
    <section data-lens="memory" className="flex h-full flex-col">
      <Outlet />
    </section>
  );
}
