'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useAuth } from '@/context/auth-context';
import { AdminSectionTabs } from '@/app/admin/AdminSectionTabs';
import { AdminSidebarNav } from '@/app/admin/AdminSidebarNav';
import { useAdminNavSections } from '@/app/admin/use-admin-nav';
import { sectionContainsPath } from '@/app/admin/admin-nav';
import { MobileAppBar } from '@/components/MobileAppBar';
import './beheer.css';

type Thema = 'donker' | 'licht';
const THEMA_SLEUTEL = 'cm-beheer-thema';

export default function AdminLayout({ children }: { children: ReactNode }) {
  const { user, loading, canAccessAdminShell, can, logout } = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  const { dashboard, sections } = useAdminNavSections(can);
  const [thema, setThema] = useState<Thema>('donker');

  useEffect(() => {
    try {
      if (window.localStorage.getItem(THEMA_SLEUTEL) === 'licht') setThema('licht');
    } catch {
      /* geen opslag: donker */
    }
  }, []);

  // Op <html>, zodat ook vensters buiten deze layout de juiste kleuren hebben.
  useEffect(() => {
    document.documentElement.dataset.cmBeheer = thema;
    return () => {
      delete document.documentElement.dataset.cmBeheer;
    };
  }, [thema]);

  const wisselThema = () => {
    const nieuw: Thema = thema === 'donker' ? 'licht' : 'donker';
    setThema(nieuw);
    try {
      window.localStorage.setItem(THEMA_SLEUTEL, nieuw);
    } catch {
      /* niet bewaard */
    }
  };

  useEffect(() => {
    if (loading) return;
    // Ingelogd zonder backsite-rechten: blijf hier met uitleg (niet stil terug naar home).
    if (user && !canAccessAdminShell) return;
    if (!user) {
      const next = pathname ? `/?m=model&next=${encodeURIComponent(pathname)}` : '/?m=model';
      router.replace(next);
    }
  }, [user, loading, canAccessAdminShell, router, pathname]);

  if (loading) {
    return (
      <div className="notranslate flex min-h-screen items-center justify-center bg-[#171a1f] text-sm text-zinc-300">
        Laden…
      </div>
    );
  }

  if (user && !canAccessAdminShell) {
    return (
      <div className="notranslate flex min-h-screen flex-col items-center justify-center gap-4 bg-[#171a1f] px-6 text-center text-zinc-200">
        <p className="text-sm font-semibold text-white">Geen toegang tot de backsite</p>
        <p className="max-w-md text-sm text-zinc-400">
          Je bent nu ingelogd als <span className="text-zinc-200">{user.email}</span>
          {user.roles?.length ? ` (${user.roles.join(', ')})` : ''}. Dit account heeft geen
          administratorrechten. Log eerst uit en log opnieuw in met je admin-account.
        </p>
        <div className="flex flex-wrap items-center justify-center gap-3">
          <button
            type="button"
            className="rounded bg-white px-4 py-2 text-sm font-medium text-zinc-900"
            onClick={() => {
              logout();
              const next = pathname ? `/?m=model&next=${encodeURIComponent(pathname)}` : '/?m=model';
              router.replace(next);
            }}
          >
            Uitloggen en als admin inloggen
          </button>
          <Link href="/" className="text-sm text-zinc-400 underline-offset-2 hover:underline">
            Naar home
          </Link>
        </div>
      </div>
    );
  }

  if (!user || !canAccessAdminShell) {
    return (
      <div className="notranslate flex min-h-screen items-center justify-center bg-[#171a1f] text-sm text-zinc-300">
        Laden…
      </div>
    );
  }

  const sectie = sections.find((sec) => sectionContainsPath(sec, pathname));
  const naam = [user.firstName, user.lastName].filter(Boolean).join(' ') || user.email;
  const knop = 'cm-b-rij rounded px-3 py-2 text-[13px]';

  return (
    <div className="notranslate cm-b-vlak min-h-screen">
      <MobileAppBar
        title="Backsite"
        subtitle={sectie?.label ?? dashboard.label}
        menuTitle="Backsite"
        tone="dark"
        menuContent={
          <div className="cm-b-balk">
            <AdminSidebarNav pathname={pathname} can={can} />
            <div className="px-2 pb-3">
              <button type="button" onClick={wisselThema} className={`${knop} w-full text-left`}>
                {thema === 'donker' ? 'Lichte kleuren' : 'Donkere kleuren'}
              </button>
            </div>
          </div>
        }
      />
      <div className="flex min-h-screen">
        <aside className="cm-b-balk sticky top-10 hidden h-[calc(100vh-40px)] w-[248px] shrink-0 flex-col border-r lg:flex">
          <Link href={dashboard.href} className="cm-b-rand flex h-14 shrink-0 items-center border-b px-5">
            <span className="cm-b-tekst text-[15px] font-semibold">Class-Models</span>
          </Link>
          <AdminSidebarNav pathname={pathname} can={can} />
        </aside>
        <div className="min-w-0 flex-1">
          <header className="cm-b-balk sticky top-10 z-20 hidden h-14 items-center gap-1 border-b px-6 lg:flex">
            <p className="min-w-0 flex-1 truncate text-[15px] font-semibold">{sectie?.label ?? dashboard.label}</p>
            <a href="/" target="_blank" rel="noreferrer" className={knop}>
              Site bekijken
            </a>
            <button type="button" onClick={wisselThema} className={knop}>
              {thema === 'donker' ? 'Licht' : 'Donker'}
            </button>
            <span className="cm-b-zacht max-w-[220px] truncate px-3 text-[13px]">{naam}</span>
            <button
              type="button"
              className={knop}
              onClick={() => {
                logout();
                router.replace('/');
              }}
            >
              Uitloggen
            </button>
          </header>
          <main className="cm-b-inhoud mx-auto w-full max-w-[1480px] px-3 py-4 md:px-6 md:py-6">
            <AdminSectionTabs pathname={pathname} can={can} />
            {children}
          </main>
        </div>
      </div>
    </div>
  );
}
