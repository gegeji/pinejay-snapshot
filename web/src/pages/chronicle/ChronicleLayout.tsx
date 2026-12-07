import { Outlet } from 'react-router-dom';

export default function ChronicleLayout() {
  return (
    <section data-lens="chronicle" className="flex h-full flex-col">
      <Outlet />
    </section>
  );
}
