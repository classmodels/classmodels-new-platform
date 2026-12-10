'use client';

import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '@/context/auth-context';
import { adminFetch } from '@/lib/admin-api';

type Data = {
  links: { id: string; name: string; createdAt: string; lastUsedAt: string | null }[];
  social: {
    connected: boolean;
    page: string | null;
    pageHandle: string | null;
    facebookUrl: string | null;
    instagram: string | null;
    instagramUrl: string | null;
    instagramConnectUrl: string | null;
    adAccount: string | null;
  };
};
type Choice = {
  pages: { id: string; name: string; instagram: string | null }[];
  adAccounts: { id: string; name: string; currency?: string }[];
};

const box = 'space-y-3 rounded-md border border-line bg-white p-4 shadow-sm';
const button = 'rounded bg-burgundy px-4 py-2 text-sm font-medium text-white disabled:opacity-50';
const plain = 'rounded border border-zinc-300 px-3 py-1.5 text-sm disabled:opacity-50';
const field = 'mt-1 w-full rounded border border-zinc-300 px-3 py-2 text-sm';
const date = (v: string) => new Date(v).toLocaleString('nl-BE');

/** Standaard Class-Models-pagina (niet Elyra Move / Assistent). */
const defaultPageId = (pages: { id: string; name: string }[]) =>
  pages.find((p) => /class-?models/i.test(p.name))?.id ??
  pages.find((p) => p.id === '1412311701975857')?.id ??
  pages[0]?.id ??
  '';

const defaultEurAdId = (accounts: Choice['adAccounts']) =>
  accounts.find((a) => a.currency === 'EUR')?.id ?? accounts[0]?.id;

/** Zelfde ids als in de API — Ververs werkt ook als productie nog geen meta/refresh heeft. */
const CLASS_MODELS_PAGE_ID = '1412311701975857';
const CLASS_MODELS_EUR_AD_ID = 'act_1642633593580451';

const refreshMeta = async (post: <T,>(path: string, body?: unknown) => Promise<T>) => {
  try {
    await post('/admin/assistant/meta/refresh');
  } catch (e) {
    const msg = e instanceof Error ? e.message : '';
    if (!/cannot post|404|not found/i.test(msg)) throw e;
    await post('/admin/assistant/meta/choose', {
      pageId: CLASS_MODELS_PAGE_ID,
      adAccountId: CLASS_MODELS_EUR_AD_ID,
    });
  }
};

const linkMeta = async (
  post: <T,>(path: string, body?: unknown) => Promise<T>,
  found: Choice,
) => {
  const pageId = defaultPageId(found.pages);
  const adAccountId = defaultEurAdId(found.adAccounts);
  await post('/admin/assistant/meta/choose', { pageId, adAccountId });
};

export default function AdminAssistentPage() {
  const { token, can } = useAuth();
  const [data, setData] = useState<Data | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [meta, setMeta] = useState('');
  const [choice, setChoice] = useState<Choice | null>(null);
  const [page, setPage] = useState('');
  const [account, setAccount] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (token) setData(await adminFetch<Data>('/admin/assistant', token));
  }, [token]);

  useEffect(() => {
    load().catch((e) => setError(e instanceof Error ? e.message : 'Laden mislukt'));
  }, [load]);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Dat is niet gelukt');
    } finally {
      setBusy(false);
    }
  };
  const post = <T,>(path: string, body?: unknown) => adminFetch<T>(path, token, { method: 'POST', body: JSON.stringify(body ?? {}) });

  if (!token) return <p className="text-sm text-muted">Inloggen vereist.</p>;
  if (!can('*')) return <p className="text-sm text-muted">Alleen voor de hoofdbeheerder.</p>;

  return (
    <div className="max-w-2xl space-y-6">
      <h1 className="text-xl font-semibold text-ink">Elyra Assistent</h1>
      {error ? <p className="rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-900">{error}</p> : null}

      <section className={box}>
        <h2 className="font-medium text-ink">Assistent koppelen</h2>
        <p className="text-sm text-muted">Maak een code en typ ze in Assistent bij Class-Models. De code werkt tien minuten.</p>
        {code ? <p className="font-mono text-3xl tracking-widest text-ink">{`${code.slice(0, 4)} ${code.slice(4)}`}</p> : null}
        <button type="button" className={button} disabled={busy} onClick={() => run(async () => setCode((await post<{ code: string }>('/admin/assistant/code')).code))}>
          {code ? 'Nieuwe code' : 'Code maken'}
        </button>
        {data?.links.map((l) => (
          <div key={l.id} className="flex items-center justify-between gap-3 border-t border-line pt-3 text-sm">
            <span>
              {l.name}
              <span className="block text-xs text-muted">{l.lastUsedAt ? `Laatst gebruikt: ${date(l.lastUsedAt)}` : `Gekoppeld: ${date(l.createdAt)}`}</span>
            </span>
            <button
              type="button"
              className={plain}
              disabled={busy}
              onClick={() => {
                if (!window.confirm('Deze koppeling intrekken?')) return;
                void run(async () => {
                  await adminFetch(`/admin/assistant/links/${l.id}`, token, { method: 'DELETE' });
                  await load();
                });
              }}
            >
              Intrekken
            </button>
          </div>
        ))}
      </section>

      <section className={box}>
        <h2 className="font-medium text-ink">Facebook en Instagram</h2>
        {data?.social.connected ? (
          <>
            <p className="text-sm">
              Pagina: <strong>{data.social.page}</strong>
              {data.social.facebookUrl ? (
                <>
                  {' '}
                  (
                  <a className="text-burgundy underline" href={data.social.facebookUrl} target="_blank" rel="noopener noreferrer">
                    facebook.com/{data.social.pageHandle}
                  </a>
                  )
                </>
              ) : null}
              <br />
              Instagram:{' '}
              {data.social.instagramUrl ? (
                <a className="font-semibold text-burgundy underline" href={data.social.instagramUrl} target="_blank" rel="noopener noreferrer">
                  instagram.com/{data.social.instagram}
                </a>
              ) : (
                <>
                  <strong>niet gekoppeld</strong>
                  {data.social.instagramConnectUrl ? (
                    <>
                      {' '}
                      —{' '}
                      <a className="text-burgundy underline" href={data.social.instagramConnectUrl} target="_blank" rel="noopener noreferrer">
                        Koppel in Meta (ClassModelsAgency)
                      </a>
                    </>
                  ) : null}
                </>
              )}
              <br />
              Advertenties: <strong>{data.social.adAccount ?? 'niet gekoppeld'}</strong>
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className={button}
                disabled={busy}
                onClick={() => void run(async () => {
                  await refreshMeta(post);
                  await load();
                })}
              >
                Ververs van Meta
              </button>
              <button
                type="button"
                className={plain}
                disabled={busy}
                onClick={() => {
                  if (!window.confirm('Facebook en Instagram ontkoppelen? Geplande berichten vervallen. Lopende advertenties stop je in Meta zelf.')) return;
                  void run(async () => {
                    await adminFetch('/admin/assistant/meta', token, { method: 'DELETE' });
                    await load();
                  });
                }}
              >
                Ontkoppelen
              </button>
            </div>
          </>
        ) : choice ? (
          <>
            <label className="block text-sm">
              Pagina
              <select className={field} value={page} onChange={(e) => setPage(e.target.value)}>
                {choice.pages.map((p) => (
                  <option key={p.id} value={p.id}>{`${p.name}${p.instagram ? ` (Instagram: ${p.instagram})` : ''}`}</option>
                ))}
              </select>
            </label>
            <label className="block text-sm">
              Advertentieaccount
              <select className={field} value={account} onChange={(e) => setAccount(e.target.value)}>
                <option value="">Geen advertenties</option>
                {choice.adAccounts.map((a) => (
                  <option key={a.id} value={a.id}>{a.name}</option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className={button}
              disabled={busy || !page}
              onClick={() =>
                run(async () => {
                  await post('/admin/assistant/meta/choose', {
                    pageId: page,
                    adAccountId: account || defaultEurAdId(choice.adAccounts),
                  });
                  setChoice(null);
                  await load();
                })
              }
            >
              Koppelen
            </button>
          </>
        ) : (
          <>
            <label className="block text-sm">
              Sleutel van Meta
              <input className={field} type="password" autoComplete="off" value={meta} onChange={(e) => setMeta(e.target.value)} />
            </label>
            <button
              type="button"
              className={button}
              disabled={busy || !meta.trim()}
              onClick={() =>
                run(async () => {
                  const found = await post<Choice>('/admin/assistant/meta/token', { token: meta });
                  setMeta('');
                  await linkMeta(post, found);
                  setChoice(null);
                  await load();
                })
              }
            >
              Verder
            </button>
          </>
        )}
        <p className="text-sm text-muted">De assistent gebruikt alleen foto’s uit de map Reclame in de Media Library.</p>
      </section>
    </div>
  );
}
