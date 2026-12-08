'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiError, apiFetch, getApiBase, publicMediaUrl } from '@/lib/api';
import { adminDownloadFile } from '@/lib/admin-api';
import { goToExternalCheckout, paymentReturnOrigin } from '@/lib/storage';
import { CardPreview, type CardOp } from './CardPreview';
import { MaisonReport, type ReportResult } from './MaisonReport';
import './maison.css';

type Kind = 'rapport' | 'portfolio' | 'studio' | 'setkaart';
type Photo = { id: string; key: string; full: string; place: 'profiel' | 'studio'; main: boolean; ai: boolean };
type Option = { id: string; label: string };
type Choice = { id: string; role?: string; reason?: string };
type Item = { id: string; kind: Kind; status: 'running' | 'done' | 'failed'; priceCents: number; input: any; result: any; error: string | null; createdAt: string };
type Profile = { photos: string[]; mainId: string | null };
type State = {
  enabled: boolean;
  ready: boolean;
  adult: 'ja' | 'nee' | 'onbekend';
  prices: Record<Kind, number>;
  topups: number[];
  balance: number;
  photos: Photo[];
  items: Item[];
  options: { looks: Option[]; backgrounds: Option[]; clothes: Option[] };
  card: {
    saved: { template: string; photos: string[]; dpi?: number } | null;
    templates: Option[];
    stats: { label: string; value: string }[];
  };
};

const GALLERY = 12;
const SECTIONS: { id: Kind; label: string; text: string }[] = [
  { id: 'rapport', label: 'Modelrapport', text: 'Wat past bij jou?' },
  { id: 'portfolio', label: 'Portfolio', text: 'Je beste foto’s gekozen' },
  { id: 'studio', label: 'Fotostudio', text: 'Foto’s professioneel maken' },
  { id: 'setkaart', label: 'Setkaart', text: 'Je kaart met je gegevens' },
];

const euro = (cents: number) => (cents / 100).toLocaleString('nl-BE', { style: 'currency', currency: 'EUR' });
const price = (cents: number) => (cents ? ` · ${euro(cents)}` : '');

/** Eigen nummer per klik: dezelfde opdracht kan nooit twee keer betaald worden. */
function newId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 15) | 64;
  b[8] = (b[8] & 63) | 128;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function Modal({ open, onClose, children }: { open: boolean; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog ref={ref} className="mm-dialog" onClose={onClose} onClick={(e) => e.target === ref.current && onClose()}>
      {open ? <div>{children}</div> : null}
    </dialog>
  );
}

function Img({ p }: { p?: Photo }) {
  // eslint-disable-next-line @next/next/no-img-element
  return p ? <img src={publicMediaUrl(p.key)} alt="" loading="lazy" /> : null;
}

export function MaisonMatch({ token, onProfileChanged }: { token: string; onProfileChanged: () => Promise<unknown> }) {
  const returned = useSearchParams().get('betaald') === '1';
  const [s, setS] = useState<State | null>(null);
  const [section, setSection] = useState<Kind>('rapport');
  const [msg, setMsg] = useState<{ bad: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState('');
  const [consent, setConsent] = useState(false);
  const [pay, setPay] = useState<number | null>(null);
  const [picker, setPicker] = useState<{ title: string; from: Photo[]; pick: (id: string) => void; add: boolean } | null>(null);
  const [undo, setUndo] = useState<Profile | null>(null);

  // Keuzes per onderdeel
  const [slots, setSlots] = useState<Record<'gezicht' | 'profiel' | 'volledig', string | null>>({ gezicht: null, profiel: null, volledig: null });
  const [goal, setGoal] = useState('');
  const [pool, setPool] = useState<string[]>([]);
  const [count, setCount] = useState(8);
  const [style, setStyle] = useState('een veelzijdig portfolio voor alle klanten');
  const [edited, setEdited] = useState<Record<string, string[]>>({});
  const [studio, setStudio] = useState<string[]>([]);
  const [opts, setOpts] = useState({ look: 'clean', background: 'houden', clothes: 'houden', size: 'staand', retouch: true, wish: '' });
  const [card, setCard] = useState<(string | null)[] | null>(null);
  const [design, setDesign] = useState<string | null>(null);
  const [pages, setPages] = useState<CardOp[][] | null>(null);

  const load = useCallback(
    async (settle = false) => {
      const next = await apiFetch<State>(`/portal/model/maison${settle ? '?betaald=1' : ''}`, { token });
      setS(next);
      return next;
    },
    [token],
  );

  useEffect(() => {
    let stop = false, tries = 0;
    const go = async () => {
      try {
        const n = await load(returned);
        if (!stop && returned && n.balance <= 0 && tries++ < 5) window.setTimeout(() => !stop && void go(), 3000);
      } catch (e) {
        if (!stop) setMsg({ bad: true, text: e instanceof Error ? e.message : 'Laden mislukt.' });
      }
    };
    void go();
    return () => {
      stop = true;
    };
  }, [load, returned]);

  const running = s?.items.some((i) => i.status === 'running') ?? false;
  useEffect(() => {
    if (!running) return;
    const t = window.setInterval(() => void load().catch(() => {}), 4000);
    return () => window.clearInterval(t);
  }, [running, load]);

  const template = design ?? s?.card.saved?.template ?? 'klassiek';
  const loaded = s !== null;
  useEffect(() => {
    if (section !== 'setkaart' || !loaded) return;
    let stop = false;
    apiFetch<CardOp[][]>(`/portal/model/maison/setkaart/voorbeeld?ontwerp=${encodeURIComponent(template)}`, { token })
      .then((p) => !stop && setPages(p))
      .catch(() => {});
    return () => {
      stop = true;
    };
  }, [section, template, token, loaded]);

  const byId = useMemo(() => new Map((s?.photos ?? []).map((p) => [p.id, p])), [s]);

  if (!s) {
    return <div className="mm">{msg ? <p className="mm-note err">{msg.text}</p> : <div className="mm-busy"><span className="mm-spin" />Maison Match wordt geladen…</div>}</div>;
  }

  const of = (kind: Kind) => s.items.filter((i) => i.kind === kind);

  const run = async (work: () => Promise<unknown>, done?: string) => {
    if (busy) return;
    setBusy(true);
    setMsg(null);
    try {
      await work();
      if (done) setMsg({ bad: false, text: done });
    } catch (e) {
      if (e instanceof ApiError && e.status === 402) setPay(s.prices[section]);
      else setMsg({ bad: true, text: e instanceof Error ? e.message : 'Dat is niet gelukt.' });
    } finally {
      await load().catch(() => {});
      setBusy(false);
    }
  };

  const start = async (kind: Kind, input: unknown) =>
    apiFetch<Item>('/portal/model/maison/start', { method: 'POST', token, body: JSON.stringify({ id: newId(), kind, input, consent }) });

  const upload = async (files: FileList | null): Promise<string[]> => {
    const list = [...(files ?? [])].slice(0, 24);
    const ids: string[] = [];
    setMsg(null);
    for (const [i, file] of list.entries()) {
      setUploading(`Foto ${i + 1} van ${list.length} wordt opgeladen…`);
      const body = new FormData();
      body.append('file', file);
      try {
        const res = await fetch(`${getApiBase()}/portal/model/maison/foto`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body });
        const r = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(typeof r?.message === 'string' ? r.message : 'Deze foto kon niet opgeladen worden.');
        ids.push(r.id);
      } catch (e) {
        setMsg({ bad: true, text: e instanceof Error ? e.message : 'Opladen mislukt.' });
        break;
      }
    }
    setUploading('');
    if (ids.length) await load().catch(() => {});
    return ids;
  };

  const checkout = (amountCents: number) =>
    run(async () => {
      const r = await apiFetch<{ checkoutUrl: string }>('/portal/model/maison/tegoed', {
        method: 'POST', token, body: JSON.stringify({ amountCents, returnOrigin: paymentReturnOrigin() }),
      });
      goToExternalCheckout(r.checkoutUrl);
    });

  // ----------------------------------------------------------- op het profiel

  const profile = s.photos.filter((p) => p.place === 'profiel');
  const gallery = profile.filter((p) => !p.main).map((p) => p.id);
  const mainId = profile.find((p) => p.main)?.id ?? null;

  const applyProfile = (next: Profile, text: string) =>
    run(async () => {
      const r = await apiFetch<{ before: Profile }>('/portal/model/maison/profiel', { method: 'POST', token, body: JSON.stringify(next) });
      setUndo(r.before);
      await onProfileChanged().catch(() => {});
    }, text);

  const addToProfile = (id: string) => {
    if (gallery.length < GALLERY) return void applyProfile({ photos: [...gallery, id], mainId }, 'De foto staat op je profiel.');
    setPicker({
      title: 'Je profiel is vol. Welke foto mag eraf? Ze blijft bewaard in Maison Match.',
      from: profile.filter((p) => !p.main),
      add: false,
      pick: (off) => void applyProfile({ photos: [...gallery.filter((x) => x !== off), id], mainId }, 'De foto staat op je profiel.'),
    });
  };

  const makeMain = (id: string) => {
    // De oude hoofdfoto blijft op het profiel als er plaats is.
    const keep = [...gallery.filter((x) => x !== id), ...(mainId && mainId !== id ? [mainId] : [])].slice(0, GALLERY);
    void applyProfile({ photos: keep, mainId: id }, 'Dit is nu je hoofdfoto.');
  };

  const undoProfile = () => {
    const before = undo;
    if (!before) return;
    setUndo(null);
    void run(async () => {
      await apiFetch('/portal/model/maison/profiel', { method: 'POST', token, body: JSON.stringify(before) });
      await onProfileChanged().catch(() => {});
    }, 'Je vorige profiel staat terug.');
  };

  // ------------------------------------------------------------- bouwstenen

  const addTile = (onAdded?: (ids: string[]) => void) => (
    <label className="mm-photo add">
      <span>{uploading || '+ Foto’s toevoegen'}</span>
      <input
        type="file"
        accept="image/jpeg,image/png,image/webp"
        multiple
        disabled={Boolean(uploading)}
        aria-label="Foto’s toevoegen"
        onChange={async (e) => {
          const input = e.target;
          const ids = await upload(input.files);
          input.value = '';
          if (ids.length) onAdded?.(ids);
        }}
      />
    </label>
  );

  const multi = (value: string[], set: (v: string[]) => void, max: number) => (
    <div className="mm-grid">
      {addTile((ids) => set([...value, ...ids].slice(0, max)))}
      {s.photos.map((p) => {
        const n = value.indexOf(p.id);
        return (
          <div key={p.id} style={{ position: 'relative' }}>
            <button
              type="button"
              className="mm-photo"
              aria-pressed={n >= 0}
              aria-label={n >= 0 ? 'Foto niet meer gebruiken' : 'Foto kiezen'}
              onClick={() => set(n >= 0 ? value.filter((x) => x !== p.id) : value.length < max ? [...value, p.id] : value)}
            >
              <Img p={p} />
              {n >= 0 ? <span className="mm-mark">✓</span> : null}
              <span className="mm-tag">{p.main ? 'Hoofdfoto' : p.place === 'profiel' ? 'Op profiel' : p.ai ? 'Bewerkt' : 'Nieuw'}</span>
            </button>
            {p.place === 'studio' ? (
              <button
                type="button"
                className="mm-x"
                aria-label="Foto wissen"
                onClick={() => {
                  if (!window.confirm('Deze foto wissen?')) return;
                  set(value.filter((x) => x !== p.id));
                  void run(() => apiFetch(`/portal/model/maison/foto/${p.id}`, { method: 'DELETE', token }));
                }}
              >
                ×
              </button>
            ) : null}
          </div>
        );
      })}
    </div>
  );

  const slot = (label: string, id: string | null, set: (id: string) => void) => (
    <div className="mm-slot">
      <span>{label}</span>
      <button
        type="button"
        className={id && byId.has(id) ? 'mm-photo' : 'mm-photo add'}
        onClick={() => setPicker({ title: label, from: s.photos, pick: set, add: true })}
        aria-label={`Foto kiezen: ${label}`}
      >
        {id && byId.has(id) ? <Img p={byId.get(id)} /> : '+ Kies een foto'}
      </button>
    </div>
  );

  const chips = (label: string, list: Option[], value: string, set: (v: string) => void) => (
    <div className="mm-stack" style={{ gap: 8 }}>
      <span className="mm-soft">{label}</span>
      <div className="mm-chips">
        {list.map((o) => (
          <button key={o.id} type="button" className="mm-chip" aria-pressed={value === o.id} onClick={() => set(o.id)}>
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );

  const consentBox = (
    <label className="mm-check">
      <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
      <span>Ik ben 18 of ouder, sta zelf op deze foto’s en ga akkoord dat ze door de AI (OpenAI) verwerkt worden. Class-Models kan het resultaat zien.</span>
    </label>
  );

  const go = (label: string, ok: boolean, cents: number, work: () => Promise<unknown>) => (
    <button type="button" className="mm-btn wide" disabled={busy || !ok || !consent || !s.ready} onClick={() => (s.balance < cents ? setPay(cents) : void run(work))}>
      {label}
      {price(cents)}
    </button>
  );

  const progress = (i: Item, text: string) =>
    i.status === 'running' ? (
      <div className="mm-card" key={i.id} role="status">
        <div className="mm-busy">
          <span className="mm-spin" />
          <span>{text} Je mag deze pagina gerust sluiten.</span>
        </div>
      </div>
    ) : i.status === 'failed' ? (
      <div className="mm-note err mm-row" key={i.id} style={{ justifyContent: 'space-between' }}>
        <span>{i.error}</span>
        <button type="button" className="mm-btn ghost small" onClick={() => void run(() => apiFetch(`/portal/model/maison/opdracht/${i.id}`, { method: 'DELETE', token }))}>
          Sluiten
        </button>
      </div>
    ) : null;

  const blocked =
    section !== 'setkaart' && s.adult === 'onbekend' ? (
      <p className="mm-note warn">
        Vul eerst je geboortedatum in bij <Link href="/modellen?tab=profiel" style={{ color: '#8cc0f0' }}>Mijn profiel</Link>.
      </p>
    ) : section !== 'setkaart' && s.adult === 'nee' ? (
      <p className="mm-note warn">Dit onderdeel is er voor modellen vanaf 18 jaar. Je setkaart kan je wel maken.</p>
    ) : section !== 'setkaart' && !s.ready ? (
      <p className="mm-note warn">Dit onderdeel is binnenkort beschikbaar.</p>
    ) : null;

  // -------------------------------------------------------------- onderdelen

  const rapport = () => {
    const list = of('rapport');
    const ok = Boolean(slots.gezicht && slots.profiel && slots.volledig) && new Set(Object.values(slots)).size === 3;
    return (
      <div className="mm-stack">
        <div className="mm-card">
          <h2>Wat past bij jou als model?</h2>
          <p className="mm-soft">Kies drie foto’s zonder filter. Je krijgt een persoonlijk rapport met je sterke punten, je richtingen en een plan.</p>
          <div className="mm-slots" style={{ maxWidth: 520 }}>
            {slot('Gezicht van voren', slots.gezicht, (id) => setSlots({ ...slots, gezicht: id }))}
            {slot('Gezicht van opzij', slots.profiel, (id) => setSlots({ ...slots, profiel: id }))}
            {slot('Hele lichaam', slots.volledig, (id) => setSlots({ ...slots, volledig: id }))}
          </div>
          <label className="mm-f">
            Wat wil je graag bereiken? (mag leeg)
            <input type="text" maxLength={300} value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="Bijvoorbeeld: modeshows lopen of reclame doen" />
          </label>
          {consentBox}
          <div>{go('Maak mijn rapport', ok, s.prices.rapport, () => start('rapport', { ...slots, goal }))}</div>
        </div>
        {list.map((i) => progress(i, 'Je rapport wordt geschreven, ongeveer een minuut.'))}
        {list.filter((i) => i.status === 'done').map((i, n) =>
          n === 0 ? (
            <MaisonReport key={i.id} r={i.result as ReportResult} date={i.createdAt} />
          ) : (
            <details key={i.id}>
              <summary style={{ cursor: 'pointer', padding: '8px 0' }}>Rapport van {new Date(i.createdAt).toLocaleDateString('nl-BE')}</summary>
              <MaisonReport r={i.result as ReportResult} date={i.createdAt} />
            </details>
          ),
        )}
      </div>
    );
  };

  const portfolio = () => {
    const list = of('portfolio');
    const usable = pool.filter((id) => byId.has(id));
    const n = Math.min(count, usable.length);
    const latest = list.find((i) => i.status === 'done');
    const chosen = (latest ? edited[latest.id] ?? (latest.result.chosen as Choice[]).map((c) => c.id) : []).filter((id) => byId.has(id));
    const info = new Map(((latest?.result.chosen ?? []) as Choice[]).concat(latest?.result.others ?? []).map((c) => [c.id, c]));
    const others = ((latest?.input.photos ?? []) as string[]).filter((id) => !chosen.includes(id) && byId.has(id));
    const set = (ids: string[]) => latest && setEdited({ ...edited, [latest.id]: ids });
    return (
      <div className="mm-stack">
        {latest ? (
          <div className="mm-card">
            <h2>Jouw portfolio</h2>
            <p>{latest.result.summary}</p>
            <div className="mm-grid" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))' }}>
              {chosen.map((id, i) => (
                <div key={id} className="mm-slot">
                  <div style={{ position: 'relative' }}>
                    <div className="mm-photo" style={{ cursor: 'default' }}>
                      <Img p={byId.get(id)} />
                      <span className="mm-mark">{i + 1}</span>
                    </div>
                    <button type="button" className="mm-x" aria-label="Uit de selectie halen" onClick={() => set(chosen.filter((x) => x !== id))}>
                      ×
                    </button>
                  </div>
                  <b>{i === 0 ? 'Hoofdfoto' : info.get(id)?.role}</b>
                  <span className="mm-soft">{info.get(id)?.reason}</span>
                </div>
              ))}
            </div>
            <div className="mm-row">
              <button
                type="button"
                className="mm-btn wide"
                disabled={busy || !chosen.length || chosen.length > GALLERY + 1}
                onClick={() => void applyProfile({ photos: chosen, mainId: chosen[0] }, 'Je nieuwe portfolio staat op je profiel.')}
              >
                Zet op mijn profiel
              </button>
              <button
                type="button"
                className="mm-btn ghost wide"
                disabled={chosen.length < 5}
                onClick={() => {
                  setCard(chosen.slice(0, 5));
                  setSection('setkaart');
                }}
              >
                Maak hiermee een setkaart
              </button>
            </div>
            <p className="mm-soft">Foto’s die nu op je profiel staan maar niet gekozen zijn, blijven bewaard in Maison Match.</p>
            {others.length ? (
              <details>
                <summary style={{ cursor: 'pointer' }}>Niet gekozen ({others.length}): klik om toch toe te voegen</summary>
                <div className="mm-grid" style={{ marginTop: 12 }}>
                  {others.map((id) => (
                    <button key={id} type="button" className="mm-photo" title={info.get(id)?.reason} aria-label="Toevoegen aan de selectie" onClick={() => set([...chosen, id])}>
                      <Img p={byId.get(id)} />
                    </button>
                  ))}
                </div>
              </details>
            ) : null}
            {latest.result.missing?.length ? (
              <div>
                <h3>Deze foto’s ontbreken nog</h3>
                <ul>
                  {(latest.result.missing as string[]).map((m) => (
                    <li key={m}>{m}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}
        {list.map((i) => progress(i, 'Je foto’s worden bekeken en gekozen.'))}
        <div className="mm-card">
          <h2>{latest ? 'Nieuwe keuze maken' : 'Laat je beste foto’s kiezen'}</h2>
          <p className="mm-soft">Duid tot 24 foto’s aan. Je krijgt de sterkste reeks, in de juiste volgorde.</p>
          {multi(usable, setPool, 24)}
          <div className="mm-two">
            <label className="mm-f">
              Hoeveel foto’s wil je in je portfolio?
              <select value={count} onChange={(e) => setCount(Number(e.target.value))}>
                {[4, 6, 8, 10, 12].map((x) => (
                  <option key={x} value={x}>{x}</option>
                ))}
              </select>
            </label>
            <label className="mm-f">
              Waarvoor?
              <select value={style} onChange={(e) => setStyle(e.target.value)}>
                <option value="een veelzijdig portfolio voor alle klanten">Voor alle klanten</option>
                <option value="reclame en commerciële opdrachten">Reclame</option>
                <option value="mode, editorial en modeshows">Mode en modeshow</option>
                <option value="beauty en close-ups">Beauty</option>
              </select>
            </label>
          </div>
          {consentBox}
          <div>{go('Kies mijn beste foto’s', usable.length >= 3, s.prices.portfolio, async () => {
            await start('portfolio', { photos: usable, count: n, goal: style });
          })}</div>
        </div>
      </div>
    );
  };

  const fotostudio = () => {
    const list = of('studio');
    const usable = studio.filter((id) => byId.has(id));
    return (
      <div className="mm-stack">
        <div className="mm-cols">
          <div className="mm-card">
            <h2>1. Kies je foto’s</h2>
            <p className="mm-soft">Tot zes tegelijk. Een scherpe foto geeft het beste resultaat.</p>
            {multi(usable, setStudio, 6)}
          </div>
          <div className="mm-card">
            <h2>2. Kies je stijl</h2>
            {chips('Sfeer', s.options.looks, opts.look, (look) => setOpts({ ...opts, look }))}
            {chips('Achtergrond', s.options.backgrounds, opts.background, (background) => setOpts({ ...opts, background }))}
            {chips('Kleding', s.options.clothes, opts.clothes, (clothes) => setOpts({ ...opts, clothes }))}
            {chips('Formaat', [{ id: 'staand', label: 'Staand' }, { id: 'vierkant', label: 'Vierkant' }, { id: 'liggend', label: 'Liggend' }], opts.size, (size) => setOpts({ ...opts, size }))}
            <label className="mm-check">
              <input type="checkbox" checked={opts.retouch} onChange={(e) => setOpts({ ...opts, retouch: e.target.checked })} />
              <span>Puistjes en storende plooien wegwerken</span>
            </label>
            <label className="mm-f">
              Nog een wens? (mag leeg)
              <input type="text" maxLength={200} value={opts.wish} onChange={(e) => setOpts({ ...opts, wish: e.target.value })} placeholder="Bijvoorbeeld: warmer licht" />
            </label>
            <p className="mm-soft">Je gezicht en lichaam blijven zoals ze zijn. Lijkt het resultaat niet op jou, dan krijg je je tegoed terug.</p>
            {consentBox}
            <div>{go(usable.length > 1 ? `Bewerk ${usable.length} foto’s` : 'Bewerk mijn foto', usable.length > 0, s.prices.studio * Math.max(1, usable.length), async () => {
              for (const assetId of usable) await start('studio', { ...opts, assetId });
              setStudio([]);
            })}</div>
          </div>
        </div>
        {list.map((i) => progress(i, 'Je foto wordt bewerkt, één tot drie minuten.'))}
        {list.filter((i) => i.status === 'done' && byId.has(i.result.assetId)).map((i) => {
          const after = byId.get(i.result.assetId)!, before = byId.get(i.input.assetId);
          return (
            <div className="mm-card" key={i.id}>
              <div className="mm-pair" style={{ maxWidth: 720 }}>
                {before ? (
                  <figure>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={publicMediaUrl(before.full)} alt="Je eigen foto" loading="lazy" />
                    <figcaption>Jouw foto</figcaption>
                  </figure>
                ) : null}
                <figure>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={publicMediaUrl(after.full)} alt="Bewerkte foto" loading="lazy" />
                  <figcaption>Bewerkt met AI</figcaption>
                </figure>
              </div>
              {i.result.check === 'twijfel' ? <p className="mm-note warn">Kijk goed na of je jezelf nog herkent. {i.result.note}</p> : null}
              <div className="mm-row">
                {after.place === 'profiel' ? (
                  <span className="mm-soft">{after.main ? 'Dit is je hoofdfoto.' : 'Staat op je profiel.'}</span>
                ) : (
                  <button type="button" className="mm-btn wide" disabled={busy} onClick={() => addToProfile(after.id)}>
                    Zet op mijn profiel
                  </button>
                )}
                {after.main ? null : (
                  <button type="button" className="mm-btn ghost wide" disabled={busy} onClick={() => makeMain(after.id)}>
                    Maak hoofdfoto
                  </button>
                )}
                <a className="mm-btn ghost wide" href={publicMediaUrl(after.full)} target="_blank" rel="noreferrer">
                  Groot bekijken
                </a>
                {after.place === 'studio' ? (
                  <button
                    type="button"
                    className="mm-btn ghost danger wide"
                    disabled={busy}
                    onClick={() => {
                      if (!window.confirm('Deze bewerkte foto wissen?')) return;
                      void run(async () => {
                        await apiFetch(`/portal/model/maison/foto/${after.id}`, { method: 'DELETE', token });
                        await apiFetch(`/portal/model/maison/opdracht/${i.id}`, { method: 'DELETE', token });
                      });
                    }}
                  >
                    Wissen
                  </button>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    );
  };

  const setkaart = () => {
    const value = Array.from({ length: 5 }, (_, i) => {
      const id = (card ?? s.card.saved?.photos ?? [])[i];
      return id && byId.has(id) ? id : null;
    });
    const ok = value.every(Boolean) && new Set(value).size === 5;
    const made = s.card.saved !== null;
    const changed = made && (card !== null || template !== s.card.saved?.template);
    const auto = () => {
      const best = ((of('portfolio').find((i) => i.status === 'done')?.result.chosen ?? []) as Choice[]).map((c) => c.id);
      const all = [...best, ...(mainId ? [mainId] : []), ...gallery, ...s.photos.map((p) => p.id)].filter((id) => byId.has(id));
      setCard([...new Set(all)].slice(0, 5));
    };
    return (
      <div className="mm-cols">
        <div className="mm-card">
          <h2>Maak je setkaart</h2>
          {chips('1. Kies een ontwerp', s.card.templates, template, setDesign)}
          <div className="mm-row" style={{ justifyContent: 'space-between' }}>
            <span className="mm-soft">2. Kies vijf foto’s</span>
            <button type="button" className="mm-btn ghost small" onClick={auto} disabled={s.photos.length < 5}>
              Vul automatisch in
            </button>
          </div>
          <div className="mm-slots four">
            {['Voorkant', 'Achter 1', 'Achter 2', 'Achter 3', 'Achter 4'].map((l, i) => (
              <div key={l}>{slot(l, value[i], (id) => setCard(value.map((x, n) => (n === i ? id : x === id ? value[i] : x))))}</div>
            ))}
          </div>
          <span className="mm-soft">3. Controleer je gegevens</span>
          <div className="mm-stats">
            {s.card.stats.map((e) => (
              <div key={e.label}>
                <span>{e.label}</span>
                {e.value}
              </div>
            ))}
          </div>
          <p className="mm-soft">
            Deze komen uit je modellenfiche. <Link href="/modellen?tab=profiel" style={{ color: '#8cc0f0' }}>Fiche wijzigen</Link>
          </p>
          <div>
            <button
              type="button"
              className="mm-btn wide"
              disabled={busy || !ok || (made && !changed)}
              onClick={() =>
                s.balance < s.prices.setkaart
                  ? setPay(s.prices.setkaart)
                  : void run(async () => {
                      await start('setkaart', { template, photos: value });
                      setCard(null);
                      setDesign(null);
                    }, 'Je setkaart is bewaard, ook bij Class-Models.')
              }
            >
              {made ? 'Wijzigingen bewaren' : 'Bewaar mijn setkaart'}
              {price(s.prices.setkaart)}
            </button>
          </div>
          <p className="mm-soft">Na aankoop kan je ze 30 dagen gratis wijzigen.</p>
        </div>
        <div className="mm-card">
          <h2>Zo ziet ze eruit</h2>
          {pages ? <CardPreview pages={pages} photos={value.map((id) => (id ? publicMediaUrl(byId.get(id)!.full) : null))} /> : <span className="mm-spin" />}
          {made && s.card.saved?.dpi && s.card.saved.dpi < 150 ? (
            <p className="mm-note warn">Minstens één foto is klein. Op papier kan ze wazig zijn; kies liever een grotere.</p>
          ) : null}
          {made && !changed ? (
            <button type="button" className="mm-btn wide" disabled={busy} onClick={() => void run(() => adminDownloadFile('/portal/model/maison/setkaart.pdf', token, 'setkaart.pdf'))}>
              Download mijn setkaart
            </button>
          ) : null}
        </div>
      </div>
    );
  };

  if (!s.enabled) {
    return (
      <div className="mm">
        <div className="mm-title">
          <h1>Maison Match<span className="mm-new mm-round">Binnenkort</span></h1>
          <p className="mm-soft">Je persoonlijke modelstudio komt eraan.</p>
        </div>
      </div>
    );
  }

  const body = { rapport, portfolio, studio: fotostudio, setkaart }[section];

  return (
    <div className="mm">
      <div className="mm-head">
        <div className="mm-title">
          <h1>Maison Match<span className="mm-new mm-round">Nieuw</span></h1>
          <p className="mm-soft">Je persoonlijke modelstudio van Class-Models</p>
        </div>
        <div className="mm-wallet mm-r">
          <span>
            Tegoed <b>{euro(s.balance)}</b>
          </span>
          <button type="button" className="mm-btn small" onClick={() => setPay(0)}>
            Opladen
          </button>
        </div>
      </div>

      <div className="mm-tabs" role="tablist" aria-label="Onderdelen van Maison Match">
        {SECTIONS.map((x) => (
          <button key={x.id} type="button" role="tab" aria-selected={section === x.id} className="mm-tab" onClick={() => { setSection(x.id); setMsg(null); }}>
            <b>{x.label}</b>
            <span>{x.text}</span>
          </button>
        ))}
      </div>

      <div className="mm-stack">
        <div aria-live="polite" className="mm-stack" style={{ gap: 10 }}>
          {msg ? <p className={msg.bad ? 'mm-note err' : 'mm-note'}>{msg.text}</p> : null}
          {undo && !busy ? (
            <div>
              <button type="button" className="mm-btn ghost small" onClick={undoProfile}>
                Ongedaan maken
              </button>
            </div>
          ) : null}
        </div>
        {blocked ?? body()}
      </div>

      <Modal open={pay !== null} onClose={() => setPay(null)}>
        <h3>Tegoed opladen</h3>
        <p>{pay && pay > s.balance ? `Je hebt ${euro(pay)} nodig en je tegoed is ${euro(s.balance)}.` : `Je tegoed is ${euro(s.balance)}.`} Je betaalt veilig via Mollie.</p>
        <div className="mm-row">
          {s.topups.map((c) => (
            <button key={c} type="button" className="mm-btn" disabled={busy} onClick={() => void checkout(c)}>
              {euro(c)}
            </button>
          ))}
        </div>
        <p className="mm-soft">
          {SECTIONS.map((x) => `${x.label} ${euro(s.prices[x.id])}${x.id === 'studio' ? ' per foto' : ''}`).join(', ')}.
        </p>
        <div>
          <button type="button" className="mm-btn ghost small" onClick={() => setPay(null)}>
            Sluiten
          </button>
        </div>
        {msg?.bad ? <p className="mm-note err">{msg.text}</p> : null}
      </Modal>

      <Modal open={picker !== null} onClose={() => setPicker(null)}>
        <h3>{picker?.title}</h3>
        <div className="mm-grid">
          {picker?.add
            ? addTile((ids) => {
                picker.pick(ids[0]);
                setPicker(null);
              })
            : null}
          {picker?.from.map((p) => (
            <button
              key={p.id}
              type="button"
              className="mm-photo"
              aria-label="Deze foto kiezen"
              onClick={() => {
                picker.pick(p.id);
                setPicker(null);
              }}
            >
              <Img p={p} />
            </button>
          ))}
        </div>
        <div>
          <button type="button" className="mm-btn ghost small" onClick={() => setPicker(null)}>
            Sluiten
          </button>
        </div>
      </Modal>
    </div>
  );
}
