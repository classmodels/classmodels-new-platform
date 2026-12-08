'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { apiFetch } from '@/lib/api';
import { useAuth } from '@/context/auth-context';
import { ADMIN_NAV_SECTIONS, filterNavSections, type AdminNavSection } from '@/app/admin/admin-nav';
import { AdminNavIcon } from '@/app/admin/AdminSidebarNav';
import { useAdminNavSections } from '@/app/admin/use-admin-nav';

function mergeSections(primary: AdminNavSection[], extra: AdminNavSection[]) {
  const sections = primary.map((sec) => ({ ...sec, items: [...sec.items] }));
  for (const sec of extra) {
    const known = new Set(sections.flatMap((item) => item.items.map((leaf) => leaf.href)));
    const fresh = sec.items.filter((leaf) => !known.has(leaf.href));
    if (!fresh.length) continue;
    const target = sections.find((item) => item.id === sec.id);
    if (target) target.items.push(...fresh);
    else sections.push({ ...sec, items: fresh });
  }
  return sections;
}

type Afspraak = {
  id: string;
  startAt: string;
  status?: string | null;
  name?: string | null;
  firstname?: string | null;
  lastname?: string | null;
  calendar?: { title?: string | null; color?: string | null } | null;
};
type Cijfers = {
  bookings?: { total?: number };
  users?: { totalModels?: number; newAccountsInRange?: number };
  traffic?: { uniqueSessions?: number; today?: { uniqueVisitors?: number } };
};

const GEANNULEERD = new Set(['cancelled', 'cancelled_cm', 'geannuleerd']);

function dag(plus: number) {
  const d = new Date();
  d.setDate(d.getDate() + plus);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function Tegel({ label, waarde, hint, href }: { label: string; waarde: number; hint?: string; href: string }) {
  return (
    <Link href={href} className="rounded-lg border border-line bg-white p-4 hover:border-burgundy">
      <p className="text-[13px] text-muted">{label}</p>
      <p className="mt-1 text-2xl font-semibold text-ink">{waarde.toLocaleString('nl-BE')}</p>
      {hint ? <p className="mt-0.5 text-xs text-muted">{hint}</p> : null}
    </Link>
  );
}

export default function AdminDashboardPage() {
  const { can, token } = useAuth();
  const magAgenda = can('admin.agenda.read');
  const [afspraken, setAfspraken] = useState<Afspraak[] | null>(null);
  const [cijfers, setCijfers] = useState<Cijfers | null>(null);

  useEffect(() => {
    if (!token || !magAgenda) return;
    let weg = false;
    apiFetch<Afspraak[]>(`/admin/agenda/bookings-range?from=${dag(0)}&to=${dag(7)}`, { token })
      .then((rows) => {
        if (weg || !Array.isArray(rows)) return;
        const nu = Date.now();
        setAfspraken(
          rows
            .filter((r) => !GEANNULEERD.has(r.status ?? '') && new Date(r.startAt).getTime() >= nu)
            .sort((a, b) => a.startAt.localeCompare(b.startAt)),
        );
      })
      .catch(() => {});
    apiFetch<Cijfers>(`/admin/analytics/dashboard?from=${dag(-29)}&to=${dag(0)}`, { token })
      .then((r) => {
        if (!weg) setCijfers(r);
      })
      .catch(() => {});
    return () => {
      weg = true;
    };
  }, [token, magAgenda]);
  const { sections: menuSections } = useAdminNavSections(can);
  const sections = useMemo(
    () => mergeSections(menuSections, filterNavSections(ADMIN_NAV_SECTIONS, can)),
    [menuSections, can],
  );

  return (
    <div className="space-y-6">
      {afspraken || cijfers ? (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {afspraken ? <Tegel label="Afspraken, 7 dagen" waarde={afspraken.length} href="/admin/agenda/boekingen" /> : null}
          {cijfers ? (
            <>
              <Tegel label="Boekingen, 30 dagen" waarde={cijfers.bookings?.total ?? 0} href="/admin/agenda/boekingen" />
              <Tegel
                label="Bezoekers, 30 dagen"
                waarde={cijfers.traffic?.uniqueSessions ?? 0}
                hint={`Vandaag ${cijfers.traffic?.today?.uniqueVisitors ?? 0}`}
                href="/admin/statistieken"
              />
              <Tegel
                label="Modellen"
                waarde={cijfers.users?.totalModels ?? 0}
                hint={`${cijfers.users?.newAccountsInRange ?? 0} nieuwe accounts`}
                href="/admin/modellen-profielen"
              />
            </>
          ) : null}
        </div>
      ) : null}

      {afspraken ? (
        <section className="rounded-lg border border-line bg-white">
          <h2 className="border-b border-line px-4 py-3 text-[15px] font-semibold text-ink">Komende afspraken</h2>
          {afspraken.length === 0 ? <p className="px-4 py-3 text-sm text-muted">Geen afspraken de komende 7 dagen.</p> : null}
          <ul>
            {afspraken.slice(0, 8).map((a) => (
              <li key={a.id} className="border-b border-line last:border-b-0">
                <Link href="/admin/agenda/boekingen" className="cm-b-rij flex items-center gap-3 px-4 py-2.5">
                  <span
                    className="h-2.5 w-2.5 shrink-0 rounded-full"
                    style={{ backgroundColor: a.calendar?.color || '#4f9be3' }}
                  />
                  <span className="min-w-0 flex-1 truncate">
                    <span className="text-sm font-medium text-ink">
                      {[a.firstname, a.lastname].filter(Boolean).join(' ') || a.name || 'Onbekend'}
                    </span>
                    <span className="ml-2 text-[13px] text-muted">{a.calendar?.title}</span>
                  </span>
                  <span className="shrink-0 text-[13px] text-muted">
                    {new Date(a.startAt).toLocaleString('nl-BE', {
                      weekday: 'short',
                      day: 'numeric',
                      month: 'short',
                      hour: '2-digit',
                      minute: '2-digit',
                      timeZone: 'Europe/Brussels',
                    })}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {sections.map((sec) => (
          <section key={sec.id} className="rounded-lg border border-line bg-white">
            <div className="flex items-center gap-3 border-b border-line px-4 py-3">
              <AdminNavIcon name={sec.icon} className="cm-b-blauw h-[18px] w-[18px] shrink-0" />
              <h2 className="text-[15px] font-semibold text-ink">{sec.label}</h2>
            </div>
            <ul className="p-2">
              {sec.items.map((it) => (
                <li key={it.href}>
                  <Link href={it.href} prefetch={false} className="cm-b-rij block rounded px-3 py-2 text-sm">
                    {it.label}
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
