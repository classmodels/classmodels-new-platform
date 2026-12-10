'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiError, apiFetch, getApiBase, publicMediaUrl } from '@/lib/api';
import { adminDownloadFile } from '@/lib/admin-api';
import { goToExternalCheckout, paymentReturnOrigin } from '@/lib/storage';
import { CardPreview, type CardOp } from './CardPreview';
import { ScanLayer } from './ScanLayer';
import { MaisonShots } from './MaisonShots';
import { MaisonReport, type ReportResult } from './MaisonReport';
import './maison.css';

type Kind = 'rapport' | 'portfolio' | 'studio' | 'setkaart';
type View = Kind | 'dossier' | 'methode';
type Photo = { id: string; key: string; full: string; place: 'profiel' | 'studio'; main: boolean; ai: boolean };
type Option = { id: string; label: string };
type Choice = { id: string; role?: string; reason?: string };
type Item = { id: string; kind: Kind; status: 'running' | 'done' | 'failed'; priceCents: number; input: any; result: any; error: string | null; createdAt: string };
type Profile = { photos: string[]; mainId: string | null };
type State = {
  enabled: boolean;
  free?: boolean;
  ready: boolean;
  adult: 'ja' | 'nee' | 'onbekend';
  prices: Record<Kind, number>;
  topups: number[];
  balance: number;
  photos: Photo[];
  items: Item[];
  options: { looks: Option[]; backgrounds: Option[]; clothes: Option[]; lights?: Option[]; makeup?: Option[] };
  card: {
    saved: { template: string; photos: string[]; dpi?: number } | null;
    templates: Option[];
    stats: { label: string; value: string }[];
  };
};

const GALLERY = 12;
const SECTIONS: { id: View; no: string; label: string }[] = [
  { id: 'rapport', no: '01', label: 'Intake & analyse' },
  { id: 'portfolio', no: '02', label: 'Portfolioselectie' },
  { id: 'studio', no: '03', label: 'Fotostudio' },
  { id: 'setkaart', no: '04', label: 'Setkaart' },
  { id: 'dossier', no: '', label: 'Mijn dossier' },
  { id: 'methode', no: '', label: 'Methode' },
];
const NAMES: Record<Kind, string> = { rapport: 'Modelrapport', portfolio: 'Portfolioselectie', studio: 'Fotostudio', setkaart: 'Setkaart' };
const METHOD: [string, string][] = [
  ['Jouw eigen beelden', 'Drie vaste foto’s: je hele lichaam, een close-up van voren en een zijaanzicht. Er wordt niet vergeleken met andere modellen.'],
  ['Meten en bekijken', 'Je foto’s worden eerst opgemeten: houding, gezichtslijnen en of alles goed in beeld staat. Daarna bespreekt de AI de drie beelden samen.'],
  ['Match per richting', 'Je krijgt per modelrichting een onderbouwde score. Is iets niet te zien op je foto’s, dan blijft het open.'],
  ['Algemene match', 'Het gemiddelde van je drie sterkste richtingen. Het is geen kans op een contract en geen automatische selectie.'],
  ['Altijd jezelf', 'In de Fotostudio blijven je gezicht en lichaam zoals ze zijn. Elk resultaat wordt nagekeken voor je het krijgt.'],
  ['Grenzen van foto’s', 'Foto’s geven geen exacte lichaamsmaten. Het bureau kijkt altijd zelf en beslist.'],
];

const euro = (cents: number) => (cents / 100).toLocaleString('nl-BE', { style: 'currency', currency: 'EUR' });
const price = (cents: number) => (cents ? ` · ${euro(cents)}` : '');

/** Voorbeelden: zelfde model, zelfde houding — alleen de gekozen aanpassing verschilt. */
const EXAMPLE: Record<string, Record<string, string>> = {
  look: {
    clean: '/maison/examples/look-clean.jpg',
    editorial: '/maison/examples/look-editorial.jpg',
    luxe: '/maison/examples/look-luxe.jpg',
    daglicht: '/maison/examples/look-daglicht.jpg',
    film: '/maison/examples/look-film.jpg',
    zwartwit: '/maison/examples/look-zwartwit.jpg',
  },
  light: {
    zacht: '/maison/examples/light-zacht.jpg',
    daglicht: '/maison/examples/light-daglicht.jpg',
    zijlicht: '/maison/examples/light-zijlicht.jpg',
    golden: '/maison/examples/light-golden.jpg',
    highkey: '/maison/examples/light-highkey.jpg',
  },
  makeup: {
    naturel: '/maison/examples/makeup-naturel.jpg',
    editorial: '/maison/examples/makeup-editorial.jpg',
    glamour: '/maison/examples/makeup-glamour.jpg',
    mat: '/maison/examples/makeup-mat.jpg',
    glow: '/maison/examples/makeup-glow.jpg',
  },
};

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

function Drop({ title, text, busy, count, onFiles }: { title: string; text: string; busy: string; count: string; onFiles: (f: FileList | null) => Promise<void> }) {
  const [over, setOver] = useState(false);
  return (
    <label className={over ? 'mm-drop over' : 'mm-drop'} onDragEnter={() => setOver(true)} onDragLeave={() => setOver(false)} onDrop={() => setOver(false)}>
      <i aria-hidden />
      <span>
        <b>{busy || title}</b>
        {text}
      </span>
      <em>{count}</em>
      <input
        type="file"
        accept="image/jpeg,image/png,image/webp"
        multiple
        disabled={Boolean(busy)}
        aria-label={title}
        onChange={async (e) => {
          const input = e.target;
          await onFiles(input.files);
          input.value = '';
        }}
      />
    </label>
  );
}

function Silhouette({ lit = false }: { lit?: boolean }) {
  return (
    <svg viewBox="0 0 300 400" preserveAspectRatio="xMidYMax meet" aria-hidden>
      <g fill={lit ? '#25466a' : '#262c34'} stroke={lit ? '#4f9be3' : '#3a424d'} strokeWidth="1.5">
        <path d="M20 400c0-92 44-132 130-132s130 40 130 132z" />
        <ellipse cx="150" cy="170" rx="66" ry="84" />
      </g>
    </svg>
  );
}

export function MaisonMatch({ token, onProfileChanged }: { token: string; onProfileChanged: () => Promise<unknown> }) {
  const returned = useSearchParams().get('betaald') === '1';
  const [s, setS] = useState<State | null>(null);
  const [section, setSection] = useState<View>('rapport');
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
  const [opts, setOpts] = useState({ look: 'clean', light: 'houden', background: 'houden', color: '#d5d8dc', makeup: 'houden', clothes: 'houden', size: 'auto', skin: true, retouch: true, face: false, creases: true, wish: '' });
  const [clothesRefs, setClothesRefs] = useState<string[]>([]);
  const [moodRefs, setMoodRefs] = useState<string[]>([]);
  const [bgRefs, setBgRefs] = useState<string[]>([]);
  const [follow, setFollow] = useState(false);
  const [shown, setShown] = useState<string | null>(null);
  const [handled, setHandled] = useState<string[]>([]);
  const [preview, setPreview] = useState<{ src: string; label: string } | null>(null);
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
      if (e instanceof ApiError && e.status === 402) setPay(s.prices[section as Kind] ?? 0);
      else setMsg({ bad: true, text: e instanceof Error ? e.message : 'Dat is niet gelukt.' });
    } finally {
      await load().catch(() => {});
      setBusy(false);
    }
  };

  const start = async (kind: Kind, input: unknown) =>
    apiFetch<Item>('/portal/model/maison/start', { method: 'POST', token, body: JSON.stringify({ id: newId(), kind, input, consent }) });

  const upload = async (files: FileList | null): Promise<string[]> => {
    const list = [...(files ?? [])].slice(0, 50);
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

  const multi = (value: string[], set: (v: string[]) => void, max: number, title: string, text: string) => (
    <div className="mm-stack" style={{ gap: 14 }}>
    <Drop title={title} text={text} busy={uploading} count={`${value.length} / ${max}`} onFiles={async (files) => {
      const ids = await upload(files);
      if (ids.length) set([...value, ...ids].slice(0, max));
    }} />
    {s.photos.length ? (
    <div className="mm-row between">
      <span className="mm-soft">Klik op de foto’s die je wil gebruiken.</span>
      <button type="button" className="mm-link" onClick={() => set(value.length ? [] : s.photos.slice(0, max).map((p) => p.id))}>
        {value.length ? 'Keuze wissen' : max >= 50 ? 'Alles kiezen' : `Eerste ${Math.min(max, s.photos.length)} kiezen`}
      </button>
    </div>
    ) : null}
    <div className="mm-grid scroll mm-photo-wide">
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

  const examples = (group: keyof typeof EXAMPLE, list: Option[], value: string, set: (v: string) => void) => {
    const map = EXAMPLE[group];
    const rows = list.filter((o) => map[o.id]);
    if (!rows.length) return null;
    return (
      <div className="mm-examples" role="list">
        {rows.map((o) => (
          <button
            key={o.id}
            type="button"
            role="listitem"
            className={`mm-example${value === o.id ? ' is-on' : ''}`}
            aria-pressed={value === o.id}
            title={o.label}
            onClick={() => set(o.id)}
            onDoubleClick={() => setPreview({ src: map[o.id], label: o.label })}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={map[o.id]} alt="" />
            <span>{o.label}</span>
            <em
              role="presentation"
              onClick={(e) => {
                e.stopPropagation();
                setPreview({ src: map[o.id], label: o.label });
              }}
            >
              ⌕
            </em>
          </button>
        ))}
      </div>
    );
  };

  // Elke rij loopt helemaal vol, ook de laatste.
  const chips = (label: string, list: Option[], value: string, set: (v: string) => void, group?: keyof typeof EXAMPLE) => {
    const per = list.length <= 4 ? Math.max(1, list.length) : list.length % 3 === 1 ? 4 : 3;
    const rest = list.length % per;
    return (
      <div className="mm-field" role="group" aria-label={label}>
        <span>{label}</span>
        <div className="mm-seg">
          {list.map((o, n) => (
            <button key={o.id} type="button" aria-pressed={value === o.id} style={{ gridColumn: `span ${12 / (rest && n >= list.length - rest ? rest : per)}` }} onClick={() => set(o.id)}>
              {o.label}
            </button>
          ))}
        </div>
        {group ? examples(group, list, value, set) : null}
      </div>
    );
  };

  const select = (label: string, list: Option[], value: string, set: (v: string) => void) => (
    <label className="mm-f">
      {label}
      <select value={value} onChange={(e) => set(e.target.value)}>
        {list.map((o) => (
          <option key={o.id} value={o.id}>{o.label}</option>
        ))}
      </select>
    </label>
  );

  const refs = (label: string, value: string[], set: (v: string[]) => void, max: number) => (
    <div className="mm-field">
      <span>{label}</span>
      <div className="mm-refs">
        {value.filter((id) => byId.has(id)).map((id) => (
          <div key={id} style={{ position: 'relative' }}>
            <div className="mm-photo"><Img p={byId.get(id)} /></div>
            <button type="button" className="mm-x" aria-label="Voorbeeld weghalen" onClick={() => set(value.filter((x) => x !== id))}>×</button>
          </div>
        ))}
        {value.length < max ? (
          <>
            <button type="button" className="mm-photo add" aria-label={`${label}: kies uit jouw beelden`} onClick={() => setPicker({ title: label, from: s.photos.filter((p) => !value.includes(p.id)), pick: (id) => set([...value, id].slice(0, max)), add: true })}>
              +
            </button>
            <label className="mm-photo add mm-ref-upload" aria-label={`${label}: afbeelding opladen`}>
              <span>{uploading ? '…' : '↑'}</span>
              <input
                type="file"
                accept="image/jpeg,image/png,image/webp"
                disabled={Boolean(uploading)}
                onChange={async (e) => {
                  const input = e.target;
                  const ids = await upload(input.files);
                  input.value = '';
                  if (ids.length) set([...value, ...ids].slice(0, max));
                }}
              />
            </label>
          </>
        ) : null}
      </div>
    </div>
  );

  const heading = (eyebrow: string, title: ReactNode, text: string, badge?: string) => (
    <div className="mm-title">
      <div>
        <p className="mm-eyebrow">{eyebrow}</p>
        <h2>{title}</h2>
        <p>{text}</p>
      </div>
      {badge ? <span className="mm-badge">{badge}</span> : null}
    </div>
  );

  const consentBox = (
    <label className="mm-check">
      <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
      <span>Ik ben 18 of ouder, sta zelf op deze foto’s en ga akkoord dat ze door de AI (OpenAI) verwerkt worden. Class-Models kan het resultaat zien.</span>
    </label>
  );

  const go = (label: string, ok: boolean, cents: number, work: () => Promise<unknown>) => (
    <button type="button" className="mm-btn main" disabled={busy || !ok || !consent || !s.ready} onClick={() => (s.balance < cents ? setPay(cents) : void run(work))}>
      <span>
        {label}
        {price(cents)}
      </span>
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

  const needsAi = section === 'rapport' || section === 'portfolio' || section === 'studio';
  const blocked =
    needsAi && s.adult === 'onbekend' ? (
      <p className="mm-note warn">
        Vul eerst je geboortedatum in bij <Link href="/modellen?tab=profiel" style={{ color: '#8cc0f0' }}>Mijn profiel</Link>.
      </p>
    ) : needsAi && s.adult === 'nee' ? (
      <p className="mm-note warn">Dit onderdeel is er voor modellen vanaf 18 jaar. Je setkaart kan je wel maken.</p>
    ) : needsAi && !s.ready ? (
      <p className="mm-note warn">Dit onderdeel is binnenkort beschikbaar.</p>
    ) : null;

  // -------------------------------------------------------------- onderdelen

  const rapport = () => {
    const list = of('rapport');
    const scan = list.find((i) => i.status === 'running');
    const ok = Boolean(slots.gezicht && slots.profiel && slots.volledig) && new Set(Object.values(slots)).size === 3;
    return (
      <div className="mm-stack">
        {heading('Fase 01 / Jouw modelanalyse', <>Jouw eerste stap.<br />Drie foto’s. Eén compleet dossier.</>, 'Een meting en een AI-modelanalyse samen, volledig op basis van jouw eigen beelden. Voor jou én voor het bureau.', 'Start hier')}
        <ol className="mm-steps">
          {['Drie vaste foto’s', 'Meting & beeldanalyse', 'Rapport bekijken & afdrukken'].map((x, n) => (
            <li key={x} className={n === (list.some((i) => i.status === 'running') ? 1 : list[0]?.status === 'done' && !ok ? 2 : 0) ? 'on' : ''}>
              <b>0{n + 1}</b>
              {x}
            </li>
          ))}
        </ol>
        <div className="mm-stack mm-analyse">
        <MaisonShots
          value={scan ? { volledig: scan.input.volledig, gezicht: scan.input.gezicht, profiel: scan.input.profiel } : slots}
          scanning={Boolean(scan)}
          photos={byId}
          uploading={Boolean(uploading)}
          onUpload={async (key, files) => {
            const [id] = await upload(files);
            if (id) setSlots((o) => ({ ...o, [key]: id }));
          }}
          onPick={(key, title) => setPicker({ title, from: s.photos, pick: (id) => setSlots((o) => ({ ...o, [key]: id })), add: true })}
          onClear={(key) => setSlots((o) => ({ ...o, [key]: null }))}
        />
        <div className="mm-cols">
          <div className="mm-card">
            <h3 className="mm-caps">Jouw profiel</h3>
            <div className="mm-stats">
              {s.card.stats.map((x) => (
                <div key={x.label}>
                  <span>{x.label}</span>
                  {x.value}
                </div>
              ))}
            </div>
            <Link href="/modellen?tab=profiel" className="mm-link">Aanpassen bij Mijn profiel</Link>
            <label className="mm-f">
              Wat wil je graag bereiken? (mag leeg)
              <input type="text" maxLength={300} value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="Bijvoorbeeld: modeshows lopen of reclame doen" />
            </label>
          </div>
          <div className="mm-card">
            <h3 className="mm-caps">Jouw analyse</h3>
            {consentBox}
            {go('Maak mijn gecombineerde analyse', ok, s.prices.rapport, () => start('rapport', { ...slots, goal }))}
            {!ok ? <p className="mm-soft">Voeg eerst drie verschillende foto’s toe.</p> : !consent ? <p className="mm-soft">Vink eerst het akkoord aan.</p> : null}
            <p className="mm-soft">De percentages zijn richtinggevend en geen kans op een contract.</p>
          </div>
        </div>
        </div>
        {list.filter((i) => i.status !== 'done').map((i) => progress(i, 'Je foto’s worden gescand en je rapport wordt geschreven, ongeveer een minuut.'))}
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
        {heading('Fase 02 / Jouw boek', <>Vijftig beelden.<br />De reeks die samen meer vertelt.</>, 'De AI bekijkt elke foto en stelt een afwisselende reeks samen, van close-up tot hele lichaam. Jij houdt het laatste woord.', '50 → 12')}
        <div className="mm-card">
          <div className="mm-bar3">
            <label className="mm-f">
              Richting
              <select value={style} onChange={(e) => setStyle(e.target.value)}>
                <option value="een veelzijdig portfolio voor alle klanten">Veelzijdig modellenportfolio</option>
                <option value="reclame en commerciële opdrachten">Reclame en commercieel</option>
                <option value="mode, editorial en modeshows">Mode en modeshow</option>
                <option value="beauty en close-ups">Beauty</option>
              </select>
            </label>
            <label className="mm-f">
              Gewenst aantal
              <select value={count} onChange={(e) => setCount(Number(e.target.value))}>
                {[4, 6, 8, 10, 12].map((x) => (
                  <option key={x} value={x}>{x} foto’s</option>
                ))}
              </select>
            </label>
            {go('Laat de AI mijn portfolio kiezen', usable.length >= 3, s.prices.portfolio, async () => {
              await start('portfolio', { photos: usable, count: n, goal: style });
            })}
          </div>
          {consentBox}
          {multi(usable, setPool, 50, 'Upload tot 50 foto’s', 'JPG, PNG of WebP. Je originelen blijven bewaard.')}
        </div>
        {list.map((i) => progress(i, 'Je foto’s worden gescand en gekozen.'))}
        {list.filter((i) => i.status === 'running').map((i) => (
          <div className="mm-grid" key={`scan-${i.id}`}>
            {((i.input.photos ?? []) as string[]).filter((id) => byId.has(id)).map((id) => (
              <div className="mm-photo" key={id} style={{ cursor: 'default' }}>
                <Img p={byId.get(id)} />
                <ScanLayer kind="portfolio" />
              </div>
            ))}
          </div>
        ))}
        {latest ? (
          <div className="mm-card">
            <h2>Jouw portfolio</h2>
            <p>{latest.result.summary}</p>
            <div className="mm-chosen">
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
                className="mm-btn"
                disabled={busy || !chosen.length || chosen.length > GALLERY + 1}
                onClick={() => void applyProfile({ photos: chosen, mainId: chosen[0] }, 'Je nieuwe portfolio staat op je profiel.')}
              >
                Zet op mijn profiel
              </button>
              <button
                type="button"
                className="mm-btn ghost"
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
      </div>
    );
  };

  const fotostudio = () => {
    const list = of('studio');
    const usable = studio.filter((id) => byId.has(id));
    const done = list.filter((i) => i.status === 'done' && byId.has(i.result.assetId));
    const pending = done.filter((i) => !handled.includes(i.id));
    const scan = shown ? undefined : list.filter((i) => i.status === 'running').at(-1);
    const cur = scan
      ? undefined
      : done.find((i) => i.id === shown) ?? pending[0] ?? done[0];
    const after = cur ? byId.get(cur.result.assetId)! : null;
    const before = byId.get(scan ? scan.input.assetId : cur ? cur.input.assetId : usable[0] ?? '');
    const left = list.filter((i) => i.status === 'running').length;
    const nextAfter = (id: string) => {
      const mark = handled.includes(id) ? handled : [...handled, id];
      setHandled(mark);
      const nxt = done.find((i) => i.id !== id && !mark.includes(i.id));
      if (nxt) setShown(nxt.id);
    };
    const saveAs = async (p: Photo) => {
      const href = publicMediaUrl(p.full);
      try {
        const res = await fetch(href);
        if (!res.ok) throw new Error('Download lukte niet.');
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `maison-match-${Date.now()}.jpg`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      } catch {
        const a = document.createElement('a');
        a.href = href;
        a.download = `maison-match-${Date.now()}.jpg`;
        a.target = '_blank';
        a.rel = 'noreferrer';
        a.click();
      }
    };
    const edit = async (ids: string[]) => {
      const mood = [...moodRefs.filter((id) => byId.has(id)), ...(follow && after ? [after.id] : [])].slice(0, 2);
      const backgrounds = bgRefs.filter((id) => byId.has(id)).slice(0, 2);
      const clothes = clothesRefs.filter((id) => byId.has(id));
      const errors: string[] = [];
      for (const assetId of ids) {
        try {
          await start('studio', { ...opts, assetId, clothesRefs: clothes, styleRefs: mood, bgRefs: backgrounds });
        } catch (e) {
          errors.push(e instanceof Error ? e.message : 'Mislukt');
          if (e instanceof ApiError && e.status === 402) break;
        }
      }
      setShown(null);
      setHandled([]);
      setStudio((o) => o.filter((id) => !ids.includes(id)));
      if (errors.length && errors.length === ids.length) throw new Error(errors[0]);
      if (errors.length) setMsg({ bad: true, text: `${ids.length - errors.length} gestart, ${errors.length} niet: ${errors[0]}` });
    };
    const check = (key: 'skin' | 'retouch' | 'face' | 'creases', label: string) => (
      <label className="mm-check">
        <input type="checkbox" checked={opts[key]} onChange={(e) => setOpts({ ...opts, [key]: e.target.checked })} />
        <span>{label}</span>
      </label>
    );
    const without = (o: Option[] | undefined) => o ?? [{ id: 'houden', label: 'Behouden' }];
    return (
      <div className="mm-stack">
        {heading('Fase 03 / De fotostudio', <>Jouw gezicht.<br />Eén herkenbare stijl.</>, 'Kies tot twaalf foto’s, bepaal de sfeer en voeg eigen voorbeelden toe. Al je beelden worden in dezelfde richting bewerkt.', '01—12 foto’s')}
        <div className="mm-studio">
          <div className="mm-stack mm-left">
            <div className="mm-card">
              <header><h3 className="mm-caps">Jouw beelden</h3><span className="mm-soft">Tot 12 foto’s</span></header>
              {multi(usable, setStudio, 12, 'Voeg je studiobeelden toe', 'Een scherpe foto geeft het beste resultaat.')}
            </div>
            <div className="mm-stack" style={{ alignContent: 'start' }}>
              {left ? <p className="mm-note">{left === 1 ? 'Je foto wordt bewerkt' : `${left} foto’s worden bewerkt`}, één tot drie minuten per foto. Je mag deze pagina gerust sluiten.</p> : null}
              {list.filter((i) => i.status === 'failed').map((i) => progress(i, ''))}
              <div className="mm-card">
                <div className="mm-compare">
                  <figure>
                    <figcaption>Origineel</figcaption>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <div className="mm-pic">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      {before ? <img src={publicMediaUrl(before.full)} alt="Je eigen foto" /> : <Silhouette />}
                      {scan ? <ScanLayer key={scan.id} kind="studio" /> : null}
                    </div>
                  </figure>
                  <b aria-hidden>↗</b>
                  <figure>
                    <figcaption>Jouw modebeeld</figcaption>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    {after ? <img src={publicMediaUrl(after.full)} alt="Bewerkte foto" /> : scan && before ? <div className="mm-pic dim"><img src={publicMediaUrl(before.full)} alt="" /><ScanLayer key={scan.id} kind="studio" text="Resultaat volgt" /></div> : <Silhouette lit />}
                  </figure>
                </div>
                {cur && after ? (
                  <>
                    {cur.result.check === 'twijfel' ? <p className="mm-note warn">Kijk goed na of je jezelf nog herkent. {cur.result.note}</p> : null}
                    {pending.length > 1 ? (
                      <p className="mm-soft" style={{ textAlign: 'center' }}>
                        Resultaat {done.indexOf(cur) + 1} van {done.length}
                        {pending.length > 1 ? ` · nog ${pending.length - (handled.includes(cur.id) ? 0 : 1)} te bekijken` : ''}
                      </p>
                    ) : null}
                    <div className="mm-acts">
                      {after.place === 'profiel' ? null : (
                        <button
                          type="button"
                          className="mm-btn"
                          disabled={busy}
                          onClick={() => {
                            addToProfile(after.id);
                            nextAfter(cur.id);
                          }}
                        >
                          Zet op mijn profiel
                        </button>
                      )}
                      {after.main ? null : (
                        <button
                          type="button"
                          className="mm-btn ghost"
                          disabled={busy}
                          onClick={() => {
                            makeMain(after.id);
                            nextAfter(cur.id);
                          }}
                        >
                          Maak hoofdfoto
                        </button>
                      )}
                      <button
                        type="button"
                        className="mm-btn ghost"
                        disabled={busy}
                        onClick={() =>
                          void run(async () => {
                            await saveAs(after);
                            nextAfter(cur.id);
                          }, 'Opgeslagen op je computer. Volgende foto staat klaar.')
                        }
                      >
                        Opslaan als…
                      </button>
                      <a className="mm-btn ghost" href={publicMediaUrl(after.full)} target="_blank" rel="noreferrer">
                        Groot bekijken
                      </a>
                      {after.place === 'studio' ? (
                        <button
                          type="button"
                          className="mm-btn ghost danger"
                          disabled={busy}
                          onClick={() => {
                            if (!window.confirm('Deze bewerkte foto wissen?')) return;
                            void run(async () => {
                              await apiFetch(`/portal/model/maison/foto/${after.id}`, { method: 'DELETE', token });
                              await apiFetch(`/portal/model/maison/opdracht/${cur.id}`, { method: 'DELETE', token });
                              nextAfter(cur.id);
                            });
                          }}
                        >
                          Wissen
                        </button>
                      ) : null}
                    </div>
                    {after.place === 'profiel' ? <p className="mm-soft">{after.main ? 'Dit is je hoofdfoto.' : 'Staat op je profiel.'}</p> : null}
                    {done.length > 1 ? (
                      <div className="mm-strip">
                        {done.map((i) => (
                          <button key={i.id} type="button" className="mm-photo" aria-pressed={i.id === cur.id} aria-label="Dit resultaat bekijken" onClick={() => setShown(i.id)}>
                            <Img p={byId.get(i.result.assetId)} />
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </>
                ) : (
                  <p className="mm-soft" style={{ textAlign: 'center' }}>Je origineel en je resultaat verschijnen hier naast elkaar.</p>
                )}
              </div>
            </div>
          </div>
          <div className="mm-card">
            <header><h3 className="mm-caps">Art direction</h3><span className="mm-soft">Voor de hele reeks</span></header>
            <div className="mm-groups">
              <div className="mm-group">
                <h3>01 / Sfeer en licht</h3>
                {chips('Sfeer', s.options.looks, opts.look, (look) => setOpts({ ...opts, look }), 'look')}
                {refs('Sfeer afbeelding, maximaal 2 — de AI volgt deze sfeer', moodRefs, setMoodRefs, 2)}
                {chips('Belichting', without(s.options.lights), opts.light, (light) => setOpts({ ...opts, light }), 'light')}
              </div>
              <div className="mm-group">
                <h3>02 / Achtergrond</h3>
                {chips('Achtergrond', s.options.backgrounds, opts.background, (background) => setOpts({ ...opts, background }))}
                {opts.background === 'kleur' ? (
                  <label className="mm-f">
                    Kleur van de achtergrond
                    <input type="color" value={opts.color} onChange={(e) => setOpts({ ...opts, color: e.target.value })} />
                  </label>
                ) : null}
                {refs('Achtergrond voorbeeld, maximaal 2', bgRefs, setBgRefs, 2)}
              </div>
              <div className="mm-group">
                <h3>03 / Kleding en styling</h3>
                {chips('Kleding', s.options.clothes.filter((o) => o.id !== 'voorbeeld'), clothesRefs.length ? '' : opts.clothes, (clothes) => {
                  setClothesRefs([]);
                  setOpts({ ...opts, clothes });
                })}
                {refs('Of je eigen kledingvoorbeelden, maximaal 3', clothesRefs, setClothesRefs, 3)}
              </div>
              <div className="mm-group">
                <h3>04 / Huid, gezicht en make-up</h3>
                {chips('Make-up', without(s.options.makeup), opts.makeup, (makeup) => setOpts({ ...opts, makeup }), 'makeup')}
                <div className="mm-checks">
                  {check('skin', 'Subtiele huidretouche')}
                  {check('retouch', 'Puistjes wegwerken')}
                  {check('face', 'Licht op gezicht verfijnen')}
                  {check('creases', 'Storende plooien wegwerken')}
                </div>
                <p className="mm-soft">Je gezicht en lichaam blijven zoals ze zijn. Lijkt het resultaat niet op jou, dan krijg je je tegoed terug.</p>
              </div>
            </div>
            <div className="mm-group">
              <h3>05 / Afwerking</h3>
              {chips('Formaat', [{ id: 'auto', label: 'Automatisch' }, { id: 'staand', label: 'Staand' }, { id: 'vierkant', label: 'Vierkant' }, { id: 'liggend', label: 'Liggend' }], opts.size, (size) => setOpts({ ...opts, size }))}
              {after ? (
                <label className="mm-check">
                  <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
                  <span>Gebruik het getoonde resultaat als sfeervoorbeeld</span>
                </label>
              ) : null}
              <label className="mm-f">
                Eigen instructie (mag leeg)
                <textarea maxLength={200} value={opts.wish} onChange={(e) => setOpts({ ...opts, wish: e.target.value })} placeholder="Bijvoorbeeld: warme beige tinten en zachte schaduwen" />
              </label>
              {consentBox}
              {go(usable.length > 1 ? `Start bewerking van ${usable.length} foto’s` : 'Start fotobewerking', usable.length > 0, s.prices.studio * Math.max(1, usable.length), () => edit(usable))}
              {usable.length > 1 ? (
                <button type="button" className="mm-btn ghost" disabled={busy || !consent} onClick={() => (s.balance < s.prices.studio ? setPay(s.prices.studio) : void run(() => edit(usable.slice(0, 1))))}>
                  Bewerk eerst één proefbeeld{price(s.prices.studio)}
                </button>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    );
  };

  const dossier = () => {
    const done = s.items.filter((i) => i.status === 'done');
    return (
      <div className="mm-stack">
        {heading('Jouw modellendossier', 'Al je werk bij elkaar.', 'Je rapporten, selecties, bewerkte foto’s en setkaart worden automatisch bewaard bij je profiel.')}
        <div className="mm-kpis">
          {(Object.keys(NAMES) as Kind[]).map((k) => (
            <button key={k} type="button" onClick={() => setSection(k)}>
              <b>{done.filter((i) => i.kind === k).length}</b>
              {NAMES[k]}
            </button>
          ))}
        </div>
        {done.length ? (
          <div className="mm-table">
            {done.map((i) => (
              <div key={i.id}>
                <span>{new Date(i.createdAt).toLocaleDateString('nl-BE')}</span>
                <span>{NAMES[i.kind]}{i.kind === 'rapport' && i.result?.match != null ? `, profielmatch ${i.result.match}%` : ''}</span>
                <button type="button" className="mm-link" onClick={() => { if (i.kind === 'studio') setShown(i.id); setSection(i.kind); }}>
                  Openen
                </button>
              </div>
            ))}
          </div>
        ) : (
          <p className="mm-empty">Nog geen resultaten. Begin met je modelanalyse.</p>
        )}
      </div>
    );
  };

  const methode = () => (
    <div className="mm-stack">
      {heading('Zo werkt het', <>Van drie foto’s<br />naar één dossier.</>, 'Wat er met je foto’s gebeurt, en wat een foto wel en niet kan zeggen.')}
      <div className="mm-method">
        {METHOD.map(([t, x], n) => (
          <article key={t}>
            <span>0{n + 1}</span>
            <h3>{t}</h3>
            <p className="mm-soft">{x}</p>
          </article>
        ))}
      </div>
    </div>
  );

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
      <div className="mm-stack">
      {heading('Fase 04 / Jouw visitekaart', <>Eén kaart.<br />Alles wat een klant wil zien.</>, 'Kies een ontwerp en vijf foto’s. Je gegevens komen uit je modellenfiche. Klaar voor druk op A5, voor- en achterkant.', 'A5 recto verso')}
      <div className="mm-cols">
        <div className="mm-card">
          <header><h3 className="mm-caps">Samenstellen</h3></header>
          {chips('1. Kies een ontwerp', s.card.templates, template, setDesign)}
          <div className="mm-row" style={{ justifyContent: 'space-between' }}>
            <span className="mm-soft">2. Kies vijf foto’s</span>
            <button type="button" className="mm-btn ghost small" onClick={auto} disabled={s.photos.length < 5}>
              Vul automatisch in
            </button>
          </div>
          <div className="mm-slots">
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
              className="mm-btn main"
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
          <header><h3 className="mm-caps">Voorbeeld</h3></header>
          {pages ? <CardPreview pages={pages} photos={value.map((id) => (id ? publicMediaUrl(byId.get(id)!.full) : null))} /> : <span className="mm-spin" />}
          {made && s.card.saved?.dpi && s.card.saved.dpi < 150 ? (
            <p className="mm-note warn">Minstens één foto is klein. Op papier kan ze wazig zijn; kies liever een grotere.</p>
          ) : null}
          {made && !changed ? (
            <button type="button" className="mm-btn" disabled={busy} onClick={() => void run(() => adminDownloadFile('/portal/model/maison/setkaart.pdf', token, 'setkaart.pdf'))}>
              Download mijn setkaart
            </button>
          ) : null}
        </div>
      </div>
      </div>
    );
  };

  if (!s.enabled) {
    return (
      <div className="mm">
        <div className="mm-title">
          <p className="mm-eyebrow">Binnenkort</p>
          <h1>Maison Match</h1>
          <p className="mm-soft">Je persoonlijke modelstudio komt eraan.</p>
        </div>
      </div>
    );
  }

  const body = { rapport, portfolio, studio: fotostudio, setkaart, dossier, methode }[section];

  return (
    <div className="mm">
      <div className="mm-hero">
        <div>
          <p className="mm-eyebrow">Maison Match / Jouw modelprofiel</p>
          <h1>Jouw talent.<br /> Een complete <em>AI-fotostudio.</em></h1>
          <p>Begin met je eigen modeldossier: drie foto’s, een meting en één uitgebreid rapport. Bouw daarna verder aan je portfolio en modebeelden.</p>
        </div>
        <div className="mm-side">
          {s.free ? (
            <span>Beheerder<b>Gratis testen</b></span>
          ) : (
            <>
              <span>Jouw tegoed<b>{euro(s.balance)}</b></span>
              <button type="button" className="mm-btn small" onClick={() => setPay(0)}>
                Tegoed opladen
              </button>
            </>
          )}
        </div>
      </div>

      <div className="mm-tabs" role="tablist" aria-label="Onderdelen van Maison Match">
        {SECTIONS.map((x) => (
          <button key={x.id} type="button" role="tab" aria-selected={section === x.id} className="mm-tab" onClick={() => { setSection(x.id); setMsg(null); }}>
            {x.no ? <span>{x.no}</span> : null}
            {x.label}
          </button>
        ))}
      </div>

      <div className="mm-stack">
        <div aria-live="polite" className="mm-stack" style={{ gap: 10, display: msg || undo ? undefined : 'none' }}>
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
          {(Object.keys(NAMES) as Kind[]).map((k) => `${NAMES[k]} ${euro(s.prices[k])}${k === 'studio' ? ' per foto' : ''}`).join(', ')}.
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

      <Modal open={preview !== null} onClose={() => setPreview(null)}>
        <h3>{preview?.label}</h3>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {preview ? <img className="mm-preview-img" src={preview.src} alt={preview.label} /> : null}
        <div>
          <button type="button" className="mm-btn ghost small" onClick={() => setPreview(null)}>
            Sluiten
          </button>
        </div>
      </Modal>
    </div>
  );
}
