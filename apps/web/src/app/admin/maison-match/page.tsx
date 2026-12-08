'use client';

import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '@/context/auth-context';
import { adminDownloadFile, adminFetch } from '@/lib/admin-api';
import { publicMediaUrl } from '@/lib/api';
import { MaisonReport } from '@/components/maison/MaisonReport';
import '@/components/maison/maison.css';

type Kind = 'rapport' | 'portfolio' | 'studio' | 'setkaart';
type Item = { id: string; kind: Kind; createdAt: string; priceCents: number; result: any };
type Person = { id: string; name: string; email: string; balance: number; items: Item[] };
type Data = { settings: { enabled: boolean; prices: Record<Kind, number>; printerEmail?: string }; ready: boolean; paidCount: number; paidCents: number; people: Person[] };

const LABEL: Record<Kind, string> = { rapport: 'Modelrapport', portfolio: 'Portfolio', studio: 'Fotostudio, per foto', setkaart: 'Setkaart' };
const euro = (c: number) => (c / 100).toLocaleString('nl-BE', { style: 'currency', currency: 'EUR' });
const dag = (d: string) => new Date(d).toLocaleDateString('nl-BE');

export default function AdminMaisonMatchPage() {
  const { token, can } = useAuth();
  const [d, setD] = useState<Data | null>(null);
  const [prices, setPrices] = useState<Record<Kind, string> | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [msg, setMsg] = useState('');
  const [print, setPrint] = useState<{ id: string; name: string; email: string; count: string; note: string } | null>(null);
  const [sending, setSending] = useState(false);
  const [key, setKey] = useState('');
  const [checking, setChecking] = useState(false);
  const write = can('admin.users.write') && can('admin.billing.read');

  const load = useCallback(async () => {
    if (!token) return;
    const r = await adminFetch<Data>('/admin/maison', token);
    setD(r);
    setPrices((p) => p ?? (Object.fromEntries(Object.entries(r.settings.prices).map(([k, v]) => [k, String(v / 100).replace('.', ',')])) as Record<Kind, string>));
  }, [token]);

  useEffect(() => {
    load().catch((e) => setMsg(e instanceof Error ? e.message : 'Laden mislukt.'));
  }, [load]);

  const act = async (work: () => Promise<unknown>, done: string) => {
    setMsg('');
    try {
      await work();
      await load();
      setMsg(done);
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'Dat is niet gelukt.');
    }
  };
  const save = (body: unknown, done: string) =>
    act(() => adminFetch('/admin/maison/instellingen', token, { method: 'PATCH', body: JSON.stringify(body) }), done);

  if (!d || !prices) return <p className="text-sm text-muted">{msg || 'Laden…'}</p>;

  const people = d.people.filter((p) => `${p.name} ${p.email}`.toLowerCase().includes(q.trim().toLowerCase()));

  return (
    <div className="space-y-6">
      <h1 className="text-xl font-semibold text-ink">Maison Match</h1>
      {msg ? <p className="rounded border border-line bg-white px-4 py-3 text-sm text-ink" role="status">{msg}</p> : null}
      {!d.ready ? (
        <p className="rounded border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          De AI werkt nog niet. Vul hieronder je OpenAI-sleutel in.
        </p>
      ) : null}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[
          ['Status', d.settings.enabled ? 'Aan' : 'Uit'],
          ['Opgeladen', euro(d.paidCents)],
          ['Betalingen', String(d.paidCount)],
          ['Modellen', String(d.people.length)],
        ].map(([l, v]) => (
          <div key={l} className="rounded-lg border border-line bg-white p-4">
            <p className="text-[13px] text-muted">{l}</p>
            <p className="mt-1 text-2xl font-semibold text-ink">{v}</p>
          </div>
        ))}
      </div>

      {write ? (
        <section className="rounded-lg border border-line bg-white p-4">
          <h2 className="text-[15px] font-semibold text-ink">Prijzen in euro</h2>
          <div className="mt-3 grid grid-cols-2 gap-3 lg:grid-cols-4">
            {(Object.keys(LABEL) as Kind[]).map((k) => (
              <label key={k} className="text-sm text-muted">
                {LABEL[k]}
                <input
                  className="mt-1 w-full border border-line px-3 py-2 text-ink"
                  inputMode="decimal"
                  value={prices[k]}
                  onChange={(e) => setPrices({ ...prices, [k]: e.target.value })}
                />
              </label>
            ))}
          </div>
          <div className="mt-4 flex flex-wrap gap-2">
            <button
              type="button"
              className="rounded bg-burgundy px-4 py-2 text-sm font-semibold text-white"
              onClick={() => {
                const cents = Object.fromEntries((Object.keys(LABEL) as Kind[]).map((k) => [k, Math.round(Number(prices[k].replace(',', '.')) * 100)]));
                if (Object.values(cents).some((c) => !Number.isInteger(c) || c < 0 || c > 50_000)) return setMsg('Controleer de prijzen: een bedrag tussen 0 en 500 euro.');
                void save({ prices: cents }, 'De prijzen zijn bewaard.');
              }}
            >
              Prijzen bewaren
            </button>
            <button
              type="button"
              className="rounded border border-line px-4 py-2 text-sm font-semibold text-ink"
              onClick={() => void save({ enabled: !d.settings.enabled }, d.settings.enabled ? 'Maison Match staat uit.' : 'Maison Match staat aan voor je modellen.')}
            >
              {d.settings.enabled ? 'Uitzetten voor modellen' : 'Aanzetten voor modellen'}
            </button>
          </div>
        </section>
      ) : null}

      {write ? (
        <form
          className="rounded-lg border border-line bg-white p-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (checking || !key.trim()) return;
            setChecking(true);
            void act(
              async () => {
                await adminFetch('/admin/maison/sleutel', token, { method: 'POST', body: JSON.stringify({ key: key.trim() }) });
                setKey('');
              },
              'De sleutel is bewaard.',
            ).finally(() => setChecking(false));
          }}
        >
          <h2 className="text-[15px] font-semibold text-ink">OpenAI-sleutel</h2>
          <p className="mt-1 text-sm text-muted">
            {d.ready ? 'Er is een sleutel ingesteld. Plak een nieuwe om ze te vervangen.' : 'Plak je sleutel van platform.openai.com.'}
          </p>
          <div className="mt-3 flex flex-wrap gap-2">
            <input
              type="password"
              autoComplete="new-password"
              aria-label="OpenAI-sleutel"
              className="min-w-0 flex-1 border border-line px-3 py-2 text-ink"
              placeholder="sk-…"
              value={key}
              onChange={(e) => setKey(e.target.value)}
            />
            <button type="submit" disabled={checking || !key.trim()} className="rounded bg-burgundy px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
              {checking ? 'Controleren…' : 'Bewaren'}
            </button>
          </div>
        </form>
      ) : null}

      <section className="rounded-lg border border-line bg-white">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
          <h2 className="text-[15px] font-semibold text-ink">Modellen</h2>
          <input className="w-full max-w-xs border border-line px-3 py-2 text-sm" placeholder="Naam of mail" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        {people.length === 0 ? <p className="px-4 py-3 text-sm text-muted">Nog niemand.</p> : null}
        {people.map((p) => (
          <div key={p.id} className="border-b border-line last:border-b-0">
            <button type="button" className="cm-b-rij flex w-full items-center justify-between gap-3 px-4 py-3 text-left text-sm" aria-expanded={open === p.id} onClick={() => setOpen(open === p.id ? null : p.id)}>
              <span className="min-w-0 truncate">
                <span className="font-medium text-ink">{p.name}</span> <span className="text-muted">{p.email}</span>
              </span>
              <span className="shrink-0 text-muted">
                {p.items.length} {p.items.length === 1 ? 'resultaat' : 'resultaten'}, tegoed {euro(p.balance)}
              </span>
            </button>
            {open === p.id ? (
              <div className="space-y-4 px-4 pb-5">
                <div className="flex flex-wrap gap-2">
                  {p.items.some((i) => i.kind === 'setkaart') ? (
                    <>
                      <button type="button" className="rounded bg-burgundy px-3 py-2 text-sm font-medium text-white" onClick={() => setPrint({ id: p.id, name: p.name, email: d.settings.printerEmail ?? '', count: '100', note: '' })}>
                        Setkaart naar de drukker
                      </button>
                      <button type="button" className="rounded border border-line px-3 py-2 text-sm text-ink" onClick={() => void act(() => adminDownloadFile(`/admin/maison/setkaart/${p.id}`, token, `setkaart-${p.name.replace(/\s+/g, '-')}.pdf`), 'De PDF is gedownload.')}>
                        Setkaart downloaden (A5)
                      </button>
                    </>
                  ) : null}
                  {write ? (
                    <button
                      type="button"
                      className="rounded border border-line px-3 py-2 text-sm text-ink"
                      onClick={() => {
                        const v = window.prompt(`Hoeveel euro gratis tegoed voor ${p.name}?`, '10');
                        const cents = v ? Math.round(Number(v.replace(',', '.')) * 100) : 0;
                        if (cents > 0) void act(() => adminFetch(`/admin/maison/tegoed/${p.id}`, token, { method: 'POST', body: JSON.stringify({ cents }) }), 'Het tegoed is gegeven.');
                      }}
                    >
                      Gratis tegoed geven
                    </button>
                  ) : null}
                </div>
                {print?.id === p.id ? (
                  <form
                    className="grid max-w-xl gap-3 rounded-lg border border-line bg-panel p-4 text-sm text-muted"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (sending || !window.confirm(`${print.count} setkaarten van ${p.name} naar ${print.email} sturen?`)) return;
                      setSending(true);
                      void act(
                        async () => {
                          await adminFetch(`/admin/maison/drukker/${p.id}`, token, { method: 'POST', body: JSON.stringify({ email: print.email, count: Number(print.count), note: print.note }) });
                          setPrint(null);
                        },
                        'De setkaart is naar de drukker gestuurd.',
                      ).finally(() => setSending(false));
                    }}
                  >
                    <label>
                      Mailadres van de drukker
                      <input type="email" required className="mt-1 w-full border border-line px-3 py-2 text-ink" value={print.email} onChange={(e) => setPrint({ ...print, email: e.target.value })} />
                    </label>
                    <label>
                      Aantal kaarten
                      <input type="number" min={1} max={10000} required className="mt-1 w-full border border-line px-3 py-2 text-ink" value={print.count} onChange={(e) => setPrint({ ...print, count: e.target.value })} />
                    </label>
                    <label>
                      Bericht (mag leeg)
                      <textarea className="mt-1 w-full border border-line px-3 py-2 text-ink" rows={2} value={print.note} onChange={(e) => setPrint({ ...print, note: e.target.value })} />
                    </label>
                    <div className="flex gap-2">
                      <button type="submit" disabled={sending} className="rounded bg-burgundy px-4 py-2 font-semibold text-white disabled:opacity-50">
                        {sending ? 'Bezig…' : 'Versturen'}
                      </button>
                      <button type="button" className="rounded border border-line px-4 py-2 text-ink" onClick={() => setPrint(null)}>
                        Annuleren
                      </button>
                    </div>
                  </form>
                ) : null}
                {p.items.flatMap((i) => (i.kind === 'setkaart' ? ((i.result?.printed ?? []) as { at: string; to: string; count: number }[]) : [])).map((x) => (
                  <p key={x.at} className="text-sm text-muted">
                    {x.count} setkaarten naar {x.to} gestuurd op {dag(x.at)}
                  </p>
                ))}
                {(p.items.find((i) => i.kind === 'setkaart')?.result?.dpi ?? 300) < 200 ? (
                  <p className="text-sm text-amber-800">Een van de foto’s op de setkaart is klein. Bekijk de PDF voor je ze laat drukken.</p>
                ) : null}
                <div className="flex flex-wrap gap-3">
                  {p.items.filter((i) => i.kind === 'studio' && i.result?.photo).map((i) => (
                    <a key={i.id} href={publicMediaUrl(i.result.photo.full)} target="_blank" rel="noreferrer" className="block w-28 text-xs text-muted">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={publicMediaUrl(i.result.photo.key)} alt="Met AI bewerkte foto" loading="lazy" className="h-36 w-28 rounded object-cover" />
                      AI-bewerkt, {dag(i.createdAt)}
                    </a>
                  ))}
                </div>
                {p.items.filter((i) => i.kind === 'portfolio').map((i) => (
                  <p key={i.id} className="text-sm text-ink">
                    <span className="text-muted">Portfolio, {dag(i.createdAt)}:</span> {i.result?.summary}
                  </p>
                ))}
                {p.items.filter((i) => i.kind === 'rapport').map((i) => (
                  <details key={i.id}>
                    <summary className="cursor-pointer text-sm text-ink">
                      Modelrapport, {dag(i.createdAt)}
                      {i.result?.match != null ? `, profielmatch ${i.result.match}%` : ''}
                    </summary>
                    <div className="mm mt-3">
                      <MaisonReport r={i.result} date={i.createdAt} bureau />
                    </div>
                  </details>
                ))}
              </div>
            ) : null}
          </div>
        ))}
      </section>
    </div>
  );
}
