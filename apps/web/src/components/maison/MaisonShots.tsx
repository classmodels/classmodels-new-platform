'use client';

import { useEffect, useRef, useState } from 'react';
import { getApiBase, publicMediaUrl } from '@/lib/api';
import type { Shot } from '@/components/guest-portal/ModelIntakeSection';

export type ShotKey = 'volledig' | 'gezicht' | 'profiel';
type Kind = 'full' | 'face' | 'side';

const SHOTS: { key: ShotKey; kind: Kind; title: string; guide: string; hint: string }[] = [
  { key: 'volledig', kind: 'full', title: 'Volledig lichaam', guide: '/maison/gids-body.webp', hint: 'Van kruin tot voeten, recht van voren. Benen gestrekt, armen iets los van het lichaam.' },
  { key: 'gezicht', kind: 'face', title: 'Close-up gezicht', guide: '/maison/gids-face.webp', hint: 'Recht van voren. Haren naar achteren, voorhoofd, oren en kin vrij. Geen filter.' },
  { key: 'profiel', kind: 'side', title: 'Zijaanzicht', guide: '/maison/gids-profile.webp', hint: 'Hoofd recht en blik vooruit. Haren naar achteren, hele profiel vrij.' },
];

type Photo = { id: string; key: string; full: string };
type Found = Pick<Shot, 'points' | 'eyeLine' | 'tips' | 'ok' | 'score'>;

/** Meet de foto op, in de browser zelf. Lukt dat niet, dan blijft gewoon de foto staan. */
async function measure(kind: Kind, photo: Photo, signal: AbortSignal): Promise<Found> {
  const [{ inspect }, res] = await Promise.all([
    import('@/components/guest-portal/ModelIntakeSection'),
    fetch(`${getApiBase()}/media/public/${encodeURIComponent(photo.full)}`, { signal }),
  ]);
  if (!res.ok) throw new Error('foto');
  const url = URL.createObjectURL(await res.blob());
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return await inspect(kind, img, 0);
  } finally {
    URL.revokeObjectURL(url);
  }
}

function Frame({ kind, photo, onFound, found, onLines }: { kind: Kind; photo: Photo; found: Found | null; onFound: (f: Found | null) => void; onLines: () => void }) {
  const img = useRef<HTMLImageElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [photoReady, setPhotoReady] = useState(false);
  const [scanDone, setScanDone] = useState(false);
  const report = useRef(onFound);
  report.current = onFound;
  const lined = useRef(onLines);
  lined.current = onLines;
  const src = publicMediaUrl(photo.full);

  useEffect(() => {
    const stop = new AbortController();
    report.current(null);
    measure(kind, photo, stop.signal)
      .then((f) => !stop.signal.aborted && report.current(f))
      .catch(() => {});
    return () => stop.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, photo.id]);

  useEffect(() => {
    const i = img.current;
    if (!i) return;
    let dead = false;
    const show = () => {
      if (dead || i.naturalWidth < 1) return;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (!dead) setPhotoReady(true);
      }));
    };
    if (i.complete && i.naturalWidth > 0) show();
    else i.addEventListener('load', show);
    return () => {
      dead = true;
      i.removeEventListener('load', show);
    };
  }, [src]);

  useEffect(() => {
    if (!photoReady || scanDone) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setScanDone(true);
      lined.current();
    }
  }, [photoReady, scanDone]);

  useEffect(() => {
    const i = img.current;
    const c = canvas.current;
    if (!scanDone || !i || !c || !found?.points) {
      c?.getContext('2d')?.clearRect(0, 0, c.width, c.height);
      return;
    }
    let off = false;
    let paint = () => {};
    void import('@/components/guest-portal/ModelIntakeSection').then(({ draw }) => {
      if (off) return;
      paint = () => i.naturalWidth && draw(c, i, kind, found.points, found.eyeLine);
      paint();
      i.addEventListener('load', paint);
      window.addEventListener('resize', paint);
    });
    return () => {
      off = true;
      i.removeEventListener('load', paint);
      window.removeEventListener('resize', paint);
    };
  }, [found, kind, scanDone]);

  return (
    <div className="mm-shot-frame has">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img ref={img} src={src} alt="Jouw foto" />
      <canvas ref={canvas} />
      {photoReady && !scanDone ? (
        <i
          className="mm-scan-pass"
          onAnimationEnd={(e) => {
            if (e.animationName !== 'mm-scan-twice') return;
            setScanDone(true);
            lined.current();
          }}
        />
      ) : null}
    </div>
  );
}

export function MaisonShots({ value, photos, uploading, scanning, onUpload, onPick, onClear }: {
  value: Record<ShotKey, string | null>;
  photos: Map<string, Photo>;
  uploading: boolean;
  scanning: boolean;
  onUpload: (key: ShotKey, files: FileList | null) => Promise<void>;
  onPick: (key: ShotKey, title: string) => void;
  onClear: (key: ShotKey) => void;
}) {
  const [found, setFound] = useState<Record<string, Found | null>>({});
  const [linesOn, setLinesOn] = useState<Record<string, boolean>>({});
  const [target, setTarget] = useState<ShotKey | null>(null);

  return (
    <div className="mm-shots">
      {SHOTS.map((x, n) => {
        const photo = value[x.key] ? photos.get(value[x.key]!) : undefined;
        const f = photo ? found[x.key] : null;
        return (
          <article key={x.key} className="mm-shot">
            <header>
              <span>0{n + 1}</span>
              <h3>{x.title}</h3>
              {photo && linesOn[x.key] && f ? (
                <b className="mm-shot-pct">
                  <em>Kwaliteit gebruikte foto</em>
                  {f.score == null ? '—' : `${f.score}%`}
                </b>
              ) : null}
            </header>
            <div className="mm-shot-box">
              {photo ? (
                <>
                  <Frame
                    key={photo.id}
                    kind={x.kind}
                    photo={photo}
                    found={f ?? null}
                    onFound={(v) => {
                      setFound((o) => ({ ...o, [x.key]: v }));
                      if (!v) setLinesOn((o) => ({ ...o, [x.key]: false }));
                    }}
                    onLines={() => setLinesOn((o) => ({ ...o, [x.key]: true }))}
                  />
                  <button type="button" className="mm-x" disabled={scanning} style={scanning ? { display: 'none' } : undefined} aria-label={`Foto ${x.title} weghalen`} onClick={() => onClear(x.key)}>
                    ×
                  </button>
                </>
              ) : (
                <div className="mm-shot-frame">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={x.guide} alt={`Voorbeeld: ${x.hint}`} />
                </div>
              )}
              {photo ? (
                <div className="mm-shot-split">
                  <button type="button" className="mm-shot-add" disabled={uploading || scanning}>
                    Deze foto gebruiken
                  </button>
                  <label className="mm-shot-add">
                    {scanning ? 'Analyse bezig…' : uploading && target === x.key ? 'Foto wordt opgeladen…' : 'Andere foto uploaden'}
                    <input
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      disabled={uploading || scanning}
                      aria-label={`Andere foto uploaden: ${x.title}`}
                      onChange={async (e) => {
                        const input = e.target;
                        setTarget(x.key);
                        await onUpload(x.key, input.files);
                        input.value = '';
                      }}
                    />
                  </label>
                </div>
              ) : (
                <label className="mm-shot-add">
                  <b aria-hidden>+</b>
                  {uploading && target === x.key ? 'Foto wordt opgeladen…' : 'Foto toevoegen'}
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    disabled={uploading || scanning}
                    aria-label={`Foto toevoegen: ${x.title}`}
                    onChange={async (e) => {
                      const input = e.target;
                      setTarget(x.key);
                      await onUpload(x.key, input.files);
                      input.value = '';
                    }}
                  />
                </label>
              )}
            </div>
            <div className="mm-shot-foot">
            {f ? (
              f.tips.length ? (
                <ul className="mm-shot-tips">
                  {f.tips.slice(0, 3).map((t) => (
                    <li key={t}>{t}</li>
                  ))}
                </ul>
              ) : (
                <p className="mm-shot-ok">✓ Goede opname</p>
              )
            ) : (
              <p className="mm-soft">{x.hint}</p>
            )}
            {!photo && photos.size && !scanning ? (
              <button type="button" className="mm-link" onClick={() => onPick(x.key, x.title)}>
                Kies uit mijn foto’s
              </button>
            ) : null}
            </div>
          </article>
        );
      })}
    </div>
  );
}
