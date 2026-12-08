'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import {
  isAdminNavItemActive,
  sectionContainsPath,
  type AdminNavIconId,
} from '@/app/admin/admin-nav';
import { useAdminNavSections } from '@/app/admin/use-admin-nav';

export function AdminNavIcon({ name, className }: { name: AdminNavIconId; className?: string }) {
  const c = className ?? 'h-[18px] w-[18px] shrink-0 opacity-90';
  switch (name) {
    case 'home':
      return (
        <svg className={c} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden>
          <path d="M4 10.5 12 4l8 6.5V20a1 1 0 0 1-1 1h-5v-6H10v6H5a1 1 0 0 1-1-1v-9.5Z" strokeLinejoin="round" />
        </svg>
      );
    case 'layout':
      return (
        <svg className={c} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden>
          <rect x="3" y="3" width="18" height="18" rx="2" />
          <path d="M3 9h18M9 21V9" />
        </svg>
      );
    case 'clipboard':
      return (
        <svg className={c} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden>
          <path d="M9 4h6l1 2h3a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3l1-2Z" />
          <path d="M9 12h6M9 16h6" />
        </svg>
      );
    case 'users':
      return (
        <svg className={c} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden>
          <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
          <circle cx="9" cy="7" r="4" />
          <path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
        </svg>
      );
    case 'credit':
      return (
        <svg className={c} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden>
          <rect x="2" y="5" width="20" height="14" rx="2" />
          <path d="M2 10h20" />
        </svg>
      );
    case 'image':
      return (
        <svg className={c} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden>
          <rect x="3" y="3" width="18" height="18" rx="2" />
          <circle cx="8.5" cy="8.5" r="1.5" />
          <path d="m21 15-5-5L5 21" />
        </svg>
      );
    case 'calendar':
      return (
        <svg className={c} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden>
          <rect x="3" y="4" width="18" height="18" rx="2" />
          <path d="M16 2v4M8 2v4M3 10h18" />
        </svg>
      );
    case 'bell':
      return (
        <svg className={c} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden>
          <path d="M18 8A6 6 0 0 0 6 8c0 7-3 7-3 7h14s-3 0-3-7" />
          <path d="M13.73 21a2 2 0 0 1-3.46 0" />
        </svg>
      );
    case 'wrench':
      return (
        <svg className={c} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden>
          <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
        </svg>
      );
    default:
      return <span className={c} />;
  }
}

type Props = {
  pathname: string;
  can: (permission: string) => boolean;
};

export function AdminSidebarNav({ pathname, can }: Props) {
  const { dashboard, sections } = useAdminNavSections(can);

  const [openIds, setOpenIds] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    const id = sections.find((sec) => sectionContainsPath(sec, pathname))?.id;
    if (!id) return;
    setOpenIds((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
  }, [pathname, sections]);

  const toggle = (id: string) => {
    setOpenIds((prev) => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  };

  const dashActive =
    pathname === dashboard.href ||
    pathname === '/admin' ||
    pathname === '/admin/';

  const rij = 'cm-b-rij flex w-full items-center gap-3 rounded px-3 py-2 text-left text-[13.5px] leading-snug';

  return (
    <nav className="cm-b-scroll min-h-0 flex-1 overflow-y-auto px-2 py-3" aria-label="Admin menu">
      <Link href={dashboard.href} prefetch={false} data-aan={dashActive ? 'ja' : undefined} className={rij}>
        <AdminNavIcon name="home" />
        <span className="min-w-0">{dashboard.label}</span>
      </Link>

      {sections.map((sec) => {
        const open = openIds.has(sec.id);
        const sectionActive = sectionContainsPath(sec, pathname);
        return (
          <div key={sec.id} className="mt-0.5">
            <button
              type="button"
              onClick={() => toggle(sec.id)}
              className={[rij, sectionActive ? 'cm-b-tekst font-semibold' : ''].join(' ')}
              aria-expanded={open}
            >
              <AdminNavIcon
                name={sec.icon}
                className={['h-[18px] w-[18px] shrink-0', sectionActive ? 'cm-b-blauw' : ''].join(' ')}
              />
              <span className="min-w-0 flex-1">{sec.label}</span>
              <svg
                className={['h-4 w-4 shrink-0 opacity-60 transition-transform', open ? 'rotate-180' : ''].join(' ')}
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                aria-hidden
              >
                <path d="M6 9l6 6 6-6" />
              </svg>
            </button>
            {open ? (
              <ul className="cm-b-rand mb-2 ml-[21px] mt-0.5 space-y-0.5 border-l pl-2">
                {sec.items.map((it) => (
                  <li key={it.href}>
                    <Link
                      href={it.href}
                      prefetch={false}
                      data-aan={isAdminNavItemActive(pathname, it.href) ? 'ja' : undefined}
                      className="cm-b-rij block rounded px-3 py-1.5 text-[13px]"
                    >
                      {it.label}
                    </Link>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        );
      })}
    </nav>
  );
}
