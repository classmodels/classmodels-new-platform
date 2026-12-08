'use client';

import Link from 'next/link';
import { sectionContainsPath } from '@/app/admin/admin-nav';
import { useAdminNavSections } from '@/app/admin/use-admin-nav';

export function AdminSectionTabs({
  pathname,
  can,
}: {
  pathname: string;
  can: (permission: string) => boolean;
}) {
  const { sections } = useAdminNavSections(can);
  const section = sections.find((item) => sectionContainsPath(item, pathname));
  if (!section || section.items.length < 2) return null;

  const active = section.items.reduce<(typeof section.items)[number] | null>((best, item) => {
    const hit = pathname === item.href || pathname.startsWith(`${item.href}/`);
    if (!hit) return best;
    if (!best || item.href.length > best.href.length) return item;
    return best;
  }, null);

  return (
    <nav className="cm-b-scroll mb-5 flex gap-2 overflow-x-auto pb-1 lg:flex-wrap" aria-label={section.label}>
      {section.items.map((item) => {
        const on = item.href === active?.href;
        return (
          <Link
            key={item.href}
            href={item.href}
            data-aan={on ? 'ja' : undefined}
            className="cm-b-chip rounded-full px-3.5 py-1.5 text-[13px]"
            aria-current={on ? 'page' : undefined}
          >
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}
