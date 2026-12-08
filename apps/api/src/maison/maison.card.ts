import { PDFDocument, rgb } from 'pdf-lib';
import sharp from 'sharp';
import { LETTERS } from './maison.letters';

/** Setkaart: A5 staand, voor- en achterkant, met 3 mm afloop voor de drukker. Maten in mm. */
export const CARD = { w: 148, h: 210, bleed: 3 };
export const TEMPLATES: Record<string, string> = { klassiek: 'Klassiek', galerij: 'Galerij', donker: 'Donker' };

export type CardData = { name: string; stats: { label: string; value: string }[]; contact: string[] };
type Photo = { t: 'photo'; i: number; x: number; y: number; w: number; h: number };
export type Op =
  | { t: 'rect'; x: number; y: number; w: number; h: number; c: string }
  | { t: 'shade'; x: number; y: number; w: number; h: number }
  | { t: 'path'; d: string; x: number; y: number; s: number; c: string }
  | Photo;

const INK = '#14171c', GREY = '#5f6776', BLUE = '#2f6fb4', WHITE = '#ffffff', DARK = '#171a1f', LINE = '#d5dae1';

/** Letters die er niet zijn, worden hun basisletter of vallen weg. */
function letters(text: string, font: 'r' | 'b') {
  const set = LETTERS[font];
  return [...text.normalize('NFC')].flatMap((c) => {
    if (set[c]) return [set[c]];
    return [...c.normalize('NFD')].flatMap((x) => (set[x] && !/\p{M}/u.test(x) ? [set[x]] : []));
  });
}

type Style = { size: number; font?: 'r' | 'b'; c?: string; gap?: number; max?: number };

function width(text: string, st: Style) {
  const l = letters(text, st.font ?? 'r');
  return l.reduce((n, g) => n + (g[0] / 1000) * st.size, 0) + Math.max(0, l.length - 1) * (st.gap ?? 0);
}

/** Tekst op een basislijn; krimpt tot ze in [max] past. */
function write(text: string, x: number, y: number, st: Style, align: 'l' | 'm' | 'r' = 'l'): Op[] {
  let size = st.size, gap = st.gap ?? 0;
  const full = width(text, st);
  if (st.max && full > st.max) {
    const f = st.max / full;
    size *= f;
    gap *= f;
  }
  const w = width(text, { ...st, size, gap });
  let at = align === 'l' ? x : align === 'm' ? x - w / 2 : x - w;
  return letters(text, st.font ?? 'r').flatMap((g) => {
    const here = at;
    at += (g[0] / 1000) * size + gap;
    return g[1] ? [{ t: 'path' as const, d: g[1], x: here, y, s: size / 1000, c: st.c ?? INK }] : [];
  });
}

const full = (extra: Partial<Photo> = {}): Photo => ({ t: 'photo', i: 0, x: -CARD.bleed, y: -CARD.bleed, w: CARD.w + 2 * CARD.bleed, h: CARD.h + 2 * CARD.bleed, ...extra });
const paper = (c: string): Op => ({ t: 'rect', x: -CARD.bleed, y: -CARD.bleed, w: CARD.w + 2 * CARD.bleed, h: CARD.h + 2 * CARD.bleed, c });

/** Maten in kolommen. Geeft de tekening en de gebruikte hoogte. */
function table(stats: CardData['stats'], x: number, y: number, w: number, cols: number, rowH: number, label: string, value: string): Op[] {
  const cw = w / cols;
  return stats.slice(0, cols * 4).flatMap((s, i) => {
    const cx = x + (i % cols) * cw, cy = y + Math.floor(i / cols) * rowH;
    return [
      ...write(s.label.toUpperCase(), cx, cy, { size: 2.1, c: label, gap: 0.18, max: cw - 2 }),
      ...write(s.value, cx, cy + 4, { size: 3.3, font: 'b', c: value, max: cw - 2 }),
    ];
  });
}

/** Twee bladzijden: voorkant en achterkant. */
export function cardPages(template: string, d: CardData): Op[][] {
  const W = CARD.w, H = CARD.h, name = d.name.toUpperCase();
  const brand = (y: number, c: string): Op[] => write('CLASS-MODELS', W / 2, y, { size: 3, font: 'b', c, gap: 1.1 }, 'm');
  const contact = (y: number, a: string, b: string): Op[] => [
    ...write(d.contact[0], W / 2, y, { size: 2.5, font: 'b', c: a, max: W - 20 }, 'm'),
    ...write(d.contact[1], W / 2, y + 4.4, { size: 2.5, c: b, max: W - 20 }, 'm'),
  ];

  if (template === 'galerij') {
    // Wit kader rond de foto, veel rust; achteraan één groot beeld en drie kleine.
    return [
      [
        paper(WHITE),
        ...brand(14, BLUE),
        { t: 'photo', i: 0, x: 12, y: 21, w: W - 24, h: 154 },
        ...write(name, W / 2, 193, { size: 9, font: 'b', gap: 1.6, max: W - 28 }, 'm'),
      ],
      [
        paper(WHITE),
        { t: 'photo', i: 1, x: 10, y: 48, w: 38, h: 50 },
        { t: 'photo', i: 2, x: 10, y: 100.5, w: 38, h: 50 },
        { t: 'photo', i: 3, x: 10, y: 153, w: 38, h: 35 },
        { t: 'photo', i: 4, x: 50.5, y: 48, w: W - 60.5, h: 140 },
        ...write(name, 10, 17, { size: 6.4, font: 'b', gap: 0.8, max: W - 20 }),
        { t: 'rect', x: 10, y: 20.5, w: 16, h: 0.7, c: BLUE },
        ...table(d.stats, 10, 27, W - 20, 6, 10, GREY, INK).filter((o) => o.t !== 'path' || o.y < 46),
        ...contact(196.5, BLUE, GREY),
      ],
    ];
  }

  if (template === 'donker') {
    return [
      [full(), { t: 'shade', x: -3, y: 120, w: W + 6, h: H - 117 }, { t: 'rect', x: 12, y: 182, w: 22, h: 1, c: '#4f9be3' }, ...write(name, 12, 195, { size: 10, font: 'b', c: WHITE, gap: 0.8, max: W - 24 }), ...write('CLASS-MODELS', 12, 201.5, { size: 2.9, c: WHITE, gap: 1 })],
      [
        paper(DARK),
        { t: 'photo', i: 4, x: -3, y: -3, w: 92, h: 141 },
        { t: 'photo', i: 1, x: 91, y: -3, w: 60, h: 46 },
        { t: 'photo', i: 2, x: 91, y: 45, w: 60, h: 46 },
        { t: 'photo', i: 3, x: 91, y: 93, w: 60, h: 45 },
        ...write(name, 10, 150, { size: 6, font: 'b', c: WHITE, gap: 0.6, max: W - 20 }),
        { t: 'rect', x: 10, y: 153.5, w: 16, h: 0.8, c: '#4f9be3' },
        ...table(d.stats, 10, 161, W - 20, 4, 10, '#a4abb7', WHITE).filter((o) => o.t !== 'path' || o.y < 190),
        ...contact(197, '#8cc0f0', '#a4abb7'),
      ],
    ];
  }

  // Klassiek: groot portret vooraan; achteraan vier gelijke beelden met de maten eronder.
  const pw = (W - 22.5) / 2;
  return [
    [full(), { t: 'shade', x: -3, y: 130, w: W + 6, h: H - 127 }, ...write(name, W / 2, 190, { size: 10, font: 'b', c: WHITE, gap: 1.6, max: W - 24 }, 'm'), ...brand(199, WHITE)],
    [
      paper(WHITE),
      ...[1, 2, 3, 4].map((i): Op => ({ t: 'photo', i, x: 10 + ((i - 1) % 2) * (pw + 2.5), y: 10 + Math.floor((i - 1) / 2) * 71.5, w: pw, h: 69 })),
      ...write(name, 10, 162, { size: 6, font: 'b', gap: 0.6, max: W - 20 }),
      { t: 'rect', x: 10, y: 165, w: 16, h: 0.7, c: BLUE },
      ...table(d.stats, 10, 171, W - 20, 6, 9.5, GREY, INK).filter((o) => o.t !== 'path' || o.y < 190),
      { t: 'rect', x: 10, y: 191.5, w: W - 20, h: 0.25, c: LINE },
      ...contact(197, BLUE, GREY),
    ],
  ];
}

const color = (hex: string) => rgb(...([1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number]));

/** Kleinste resolutie op de kaart, om te waarschuwen voor wazige druk. */
export async function cardDpi(template: string, d: CardData, sizes: { width: number; height: number }[]): Promise<number> {
  let low = Infinity;
  for (const o of cardPages(template, d).flat()) {
    if (o.t !== 'photo') continue;
    low = Math.min(low, Math.min(sizes[o.i].width / (o.w / 25.4), sizes[o.i].height / (o.h / 25.4)));
  }
  return Math.round(low);
}

/** Met [print] krijgt elke bladzijde 3 mm afloop en een snijkader. */
export async function cardPdf(template: string, d: CardData, photos: Buffer[], print: boolean): Promise<Buffer> {
  const K = 72 / 25.4, B = CARD.bleed;
  const pdf = await PDFDocument.create();
  pdf.setTitle(`Setkaart ${d.name}`);
  pdf.setProducer('Class-Models');
  const shade = await pdf.embedPng(
    await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="400"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-opacity="0"/><stop offset="1" stop-opacity="0.8"/></linearGradient></defs><rect width="8" height="400" fill="url(#g)"/></svg>')).png().toBuffer(),
  );
  for (const ops of cardPages(template, d)) {
    const W = CARD.w + 2 * B, H = CARD.h + 2 * B;
    const page = pdf.addPage([W * K, H * K]);
    const X = (x: number) => (x + B) * K, Y = (y: number) => (H - B - y) * K;
    for (const o of ops) {
      if (o.t === 'rect') page.drawRectangle({ x: X(o.x), y: Y(o.y + o.h), width: o.w * K, height: o.h * K, color: color(o.c) });
      else if (o.t === 'shade') page.drawImage(shade, { x: X(o.x), y: Y(o.y + o.h), width: o.w * K, height: o.h * K });
      else if (o.t === 'path') page.drawSvgPath(o.d, { x: X(o.x), y: Y(o.y), scale: o.s * K, color: color(o.c) });
      else {
        const dpi = print ? 300 : 150;
        const jpg = await sharp(photos[o.i])
          .rotate()
          .resize(Math.round((o.w / 25.4) * dpi), Math.round((o.h / 25.4) * dpi), { fit: 'cover', position: 'top' })
          .toColourspace('srgb').flatten({ background: '#ffffff' })
          .jpeg({ quality: print ? 93 : 85, chromaSubsampling: print ? '4:4:4' : '4:2:0' })
          .toBuffer();
        page.drawImage(await pdf.embedJpg(jpg), { x: X(o.x), y: Y(o.y + o.h), width: o.w * K, height: o.h * K });
      }
    }
    const trim = [B * K, B * K, CARD.w * K, CARD.h * K] as const;
    page.setTrimBox(...trim);
    if (print) page.setBleedBox(0, 0, W * K, H * K);
    else {
      page.setMediaBox(...trim);
      page.setCropBox(...trim);
      page.setBleedBox(...trim);
    }
  }
  return Buffer.from(await pdf.save());
}
