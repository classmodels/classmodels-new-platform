'use client';

export type CardOp =
  | { t: 'rect'; x: number; y: number; w: number; h: number; c: string }
  | { t: 'shade'; x: number; y: number; w: number; h: number }
  | { t: 'path'; d: string; x: number; y: number; s: number; c: string }
  | { t: 'photo'; i: number; x: number; y: number; w: number; h: number };

/** Tekent de setkaart met dezelfde maten als de PDF (A5, in mm). */
export function CardPreview({ pages, photos }: { pages: CardOp[][]; photos: (string | null)[] }) {
  return (
    <div className="mm-pair">
      {pages.map((ops, n) => (
        <figure key={n}>
          <svg viewBox="0 0 148 210" role="img" aria-label={n ? 'Achterkant van de setkaart' : 'Voorkant van de setkaart'} style={{ width: '100%', display: 'block', background: '#fff', boxShadow: '0 6px 24px rgba(0,0,0,.35)' }}>
            <defs>
              <linearGradient id="mm-shade" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" stopOpacity="0" />
                <stop offset="1" stopOpacity="0.8" />
              </linearGradient>
            </defs>
            {ops.map((o, i) =>
              o.t === 'rect' ? (
                <rect key={i} x={o.x} y={o.y} width={o.w} height={o.h} fill={o.c} />
              ) : o.t === 'shade' ? (
                <rect key={i} x={o.x} y={o.y} width={o.w} height={o.h} fill="url(#mm-shade)" />
              ) : o.t === 'path' ? (
                <path key={i} d={o.d} fill={o.c} transform={`translate(${o.x} ${o.y}) scale(${o.s})`} />
              ) : photos[o.i] ? (
                <svg key={i} x={o.x} y={o.y} width={o.w} height={o.h}>
                  <image href={photos[o.i]!} width="100%" height="100%" preserveAspectRatio="xMidYMin slice" />
                </svg>
              ) : (
                <rect key={i} x={o.x} y={o.y} width={o.w} height={o.h} fill="#c4c8ce" />
              ),
            )}
          </svg>
          <figcaption>{n ? 'Achterkant' : 'Voorkant'}</figcaption>
        </figure>
      ))}
    </div>
  );
}
