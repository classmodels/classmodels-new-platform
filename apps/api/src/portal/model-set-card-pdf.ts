import { PDFDocument, StandardFonts, rgb, type PDFImage, type PDFFont, type PDFPage } from 'pdf-lib';
import sharp from 'sharp';

/** A5 staand (breedte × hoogte in pt). */
export const A5_PORTRAIT_W = 419.53;
export const A5_PORTRAIT_H = 595.28;

/** A5 liggend (breedte × hoogte in pt). */
export const A5_LANDSCAPE_W = 595.28;
export const A5_LANDSCAPE_H = 419.53;

export const VERSO_PHOTO_COUNT = 4;

/** Marges verso (20pt ≈ 20px minder dan 40). */
const VERSO_MARGIN_L = 20;
const VERSO_MARGIN_R = 20;
const VERSO_GAP_THUMB_HERO = 48;
const VERSO_THUMB_GAP = 12;
const SHADOW_FILL = rgb(0.88, 0.88, 0.88);

const BURGUNDY = rgb(0.184, 0.435, 0.706);
const INK = rgb(0.12, 0.12, 0.12);
const MUTED = rgb(0.35, 0.35, 0.35);
const ROW_BG_WHITE = rgb(1, 1, 1);
const ROW_BG_TINT = rgb(0.965, 0.973, 0.984);

const FOOTER_LINE_1 = 'Class-Models  ·  Provinciebaan 3, 2235 Hulshout  ·  www.class-models.be';
const FOOTER_LINE_2 = 'info@class-models.be  ·  gsm +32 (0) 485 322 307';

const BESCHIKBAAR_LABELS: Record<string, string> = {
  Modeshows: 'modeshows',
  'Foto opdrachten': 'Foto opdrachten',
  Reklame: 'Reclame',
  'Host/hostess': 'Host / Hostess',
  'Lingerie/Bikini': 'Lingerie',
  'Artistiek naakt': 'Artistiek naakt',
};

export type StatEntry = { label: string; value: string };

export function computeAgeYears(geboortedatum: unknown): number | null {
  const y = computeBirthYear(geboortedatum);
  if (!y) return null;
  const age = new Date().getFullYear() - Number(y);
  return age >= 0 && age < 120 ? age : null;
}

export function computeBirthYear(geboortedatum: unknown): string | null {
  if (typeof geboortedatum !== 'string' || !geboortedatum.trim()) return null;
  const s = geboortedatum.trim();
  const iso = /^(\d{4})/.exec(s);
  if (iso) return iso[1];
  const dm = /(\d{4})\s*$/.exec(s);
  return dm ? dm[1] : null;
}

export function formatBeschikbaarLine(ms: Record<string, unknown> | null): string {
  const raw = ms?.beschikbaar;
  if (!Array.isArray(raw) || raw.length === 0) return '';
  const parts = raw
    .map((x) => BESCHIKBAAR_LABELS[String(x).trim()] ?? String(x).trim())
    .filter(Boolean);
  if (!parts.length) return '';
  return `${parts.join(' - ')} -`;
}

function readField(ms: Record<string, unknown> | null, ...keys: string[]): string {
  if (!ms) return '';
  for (const key of keys) {
    const v = ms[key];
    if (v == null || v === '') continue;
    const t = typeof v === 'string' || typeof v === 'number' ? String(v).trim() : '';
    if (t) return t;
  }
  return '';
}

function formatMeasure(label: string, raw: string): string {
  const v = raw.trim();
  if (!v) return '—';
  const noCm = new Set(['SCHOENMAAT', 'MAAT', 'CONFECTIEMAAT', 'JEANSMAAT', 'BH-MAAT', 'GEBOORTEJAAR']);
  if (noCm.has(label)) return v;
  if (/cm$/i.test(v)) return v;
  if (/^\d+([.,]\d+)?$/.test(v)) return `${v} cm`;
  return v;
}

/** Alle maten voor achterzijde (volgorde zoals MODEL INFO-voorbeeld). */
export function modelSheetVersoStatEntries(
  ms: Record<string, unknown> | null,
  birthYear: string | null,
): StatEntry[] {
  const rows: StatEntry[] = [
    { label: 'LENGTE', value: formatMeasure('LENGTE', readField(ms, 'lengte')) },
    { label: 'MAAT', value: formatMeasure('MAAT', readField(ms, 'maat')) },
    { label: 'SCHOENMAAT', value: formatMeasure('SCHOENMAAT', readField(ms, 'schoenmaat')) },
    { label: 'BH-MAAT', value: formatMeasure('BH-MAAT', readField(ms, 'bhMaat', 'bh_maat')) },
    { label: 'BORSTOMTREK', value: formatMeasure('BORSTOMTREK', readField(ms, 'borstomtrek', 'borst')) },
    { label: 'CONFECTIEMAAT', value: formatMeasure('CONFECTIEMAAT', readField(ms, 'confectiemaat')) },
    { label: 'HEUPOMTREK', value: formatMeasure('HEUPOMTREK', readField(ms, 'heupomtrek', 'heupen')) },
    { label: 'JEANSMAAT', value: formatMeasure('JEANSMAAT', readField(ms, 'jeansmaat')) },
    { label: 'TAILLE', value: formatMeasure('TAILLE', readField(ms, 'taille')) },
    { label: 'HAARKLEUR', value: formatMeasure('HAARKLEUR', readField(ms, 'haarkleur', 'haar')) },
    { label: 'KLEUR OGEN', value: formatMeasure('KLEUR OGEN', readField(ms, 'kleurOgen', 'ogen')) },
  ];
  return rows;
}

/** Korte lijst voor API-preview / legacy. */
export function modelSheetStatEntries(ms: Record<string, unknown> | null): StatEntry[] {
  if (!ms) return [];
  const entries: StatEntry[] = [];
  const add = (label: string, key: string, altKeys: string[] = []) => {
    const t = readField(ms, key, ...altKeys);
    if (t) entries.push({ label, value: formatMeasure(label.toUpperCase(), t) });
  };
  add('Lengte', 'lengte');
  add('Borst', 'borstomtrek', ['borst']);
  add('Taille', 'taille');
  add('Heupen', 'heupomtrek', ['heupen']);
  add('Schoenen', 'schoenmaat');
  add('Haar', 'haarkleur', ['haar']);
  add('Ogen', 'kleurOgen', ['ogen', 'kleur_ogen']);
  add('Maat', 'confectiemaat', ['maat']);
  return entries;
}

export function modelSheetStatLines(ms: Record<string, unknown> | null): string[] {
  return modelSheetStatEntries(ms).map((e) => `${e.label}: ${e.value}`);
}

async function prepareJpegForPdf(bytes: Buffer, portrait = false): Promise<Buffer> {
  const maxW = portrait ? 1400 : 1200;
  const maxH = portrait ? 2000 : 1200;
  return sharp(bytes)
    .rotate()
    .resize(maxW, maxH, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 88, mozjpeg: true })
    .toBuffer();
}

async function embedRaster(pdfDoc: PDFDocument, bytes: Buffer, portrait = false): Promise<PDFImage> {
  return pdfDoc.embedJpg(await prepareJpegForPdf(bytes, portrait));
}

function drawImageContain(page: PDFPage, img: PDFImage, x: number, y: number, w: number, h: number) {
  const sc = Math.min(w / img.width, h / img.height);
  const dw = img.width * sc;
  const dh = img.height * sc;
  page.drawImage(img, {
    x: x + (w - dw) / 2,
    y: y + (h - dh) / 2,
    width: dw,
    height: dh,
  });
}

/** Foto in vak + lichte schaduw alleen achter de afbeelding zelf. */
function drawImageInSlot(page: PDFPage, img: PDFImage, x: number, y: number, w: number, h: number) {
  const sc = Math.min(w / img.width, h / img.height);
  const dw = img.width * sc;
  const dh = img.height * sc;
  const ix = x + (w - dw) / 2;
  const iy = y + (h - dh) / 2;
  page.drawRectangle({
    x: ix + 2,
    y: iy - 2,
    width: dw,
    height: dh,
    color: SHADOW_FILL,
  });
  page.drawImage(img, { x: ix, y: iy, width: dw, height: dh });
}

function drawHLine(page: PDFPage, x: number, y: number, w: number, thickness = 0.65, color = MUTED) {
  page.drawLine({ start: { x, y }, end: { x: x + w, y }, thickness, color });
}

function drawCenteredInBox(
  page: PDFPage,
  font: PDFFont,
  text: string,
  boxX: number,
  boxW: number,
  y: number,
  size: number,
  color = INK,
) {
  const tw = font.widthOfTextAtSize(text, size);
  page.drawText(text, { x: boxX + Math.max(0, (boxW - tw) / 2), y, size, font, color });
}

function fitFontSize(font: PDFFont, text: string, maxW: number, startSize: number): number {
  let size = startSize;
  while (size > 5.5 && font.widthOfTextAtSize(text, size) > maxW) size -= 0.25;
  return size;
}

function drawAgencyFooterBetweenLines(
  page: PDFPage,
  font: PDFFont,
  fontBold: PDFFont,
  boxX: number,
  boxW: number,
  yBottom: number,
) {
  const blockH = 30;
  const yTop = yBottom + blockH;
  drawHLine(page, boxX, yTop, boxW);
  const size1 = fitFontSize(fontBold, FOOTER_LINE_1, boxW, 7.5);
  const size2 = fitFontSize(font, FOOTER_LINE_2, boxW, 7.5);
  drawCenteredInBox(page, fontBold, FOOTER_LINE_1, boxX, boxW, yBottom + 16, size1, INK);
  drawCenteredInBox(page, font, FOOTER_LINE_2, boxX, boxW, yBottom + 4, size2, MUTED);
  drawHLine(page, boxX, yBottom, boxW);
}

type VersoLayout = {
  contentTop: number;
  photoBottom: number;
  thumbH: number;
  thumbW: number;
  thumbXs: number[];
  heroX: number;
  heroW: number;
  leftW: number;
  statsBottom: number;
  statsTop: number;
};

/** Bijlage 4: MODEL INFO linksboven, 3 gelijke foto’s linksonder, grote foto rechts. */
function computeVersoLayout(): VersoLayout {
  const padTop = 12;
  const footerH = 40;
  const contentTop = A5_LANDSCAPE_H - padTop;
  const photoBottom = 12 + footerH;
  const thumbH = 118;
  const thumbW = 78;

  const leftW = 3 * thumbW + 2 * VERSO_THUMB_GAP;
  const leftEnd = VERSO_MARGIN_L + leftW;
  const heroX = leftEnd + VERSO_GAP_THUMB_HERO;
  const heroW = A5_LANDSCAPE_W - VERSO_MARGIN_R - heroX;

  const thumbTop = photoBottom + thumbH;
  const headerBlockH = 48;
  /** Ruimte tussen matentabel en fotori (voorkomt overlap in PDF). */
  const statsBottom = thumbTop + 10;
  const statsTop = contentTop - 4;

  return {
    contentTop,
    photoBottom,
    thumbH,
    thumbW,
    thumbXs: [
      VERSO_MARGIN_L,
      VERSO_MARGIN_L + thumbW + VERSO_THUMB_GAP,
      VERSO_MARGIN_L + 2 * (thumbW + VERSO_THUMB_GAP),
    ],
    heroX,
    heroW,
    leftW,
    statsBottom,
    statsTop: Math.max(statsBottom + headerBlockH + 36, statsTop),
  };
}

/** MODEL INFO + maten tussen statsBottom en statsTop (bijlage 2). */
function drawModelInfoBlock(
  page: PDFPage,
  font: PDFFont,
  fontBold: PDFFont,
  boxX: number,
  boxW: number,
  statsBottom: number,
  statsTop: number,
  statRows: StatEntry[],
) {
  const headerSize = 9.5;
  const rowSize = 7;
  const labelSize = 6.5;
  const textPad = 10;

  let y = statsTop - 6;

  page.drawText('MODEL INFO', {
    x: boxX,
    y: y - headerSize,
    size: headerSize,
    font: fontBold,
    color: BURGUNDY,
  });
  y -= headerSize + 4;
  drawHLine(page, boxX, y, boxW, 0.6, BURGUNDY);
  y -= 8;

  const tableBottom = statsBottom;
  const tableTop = y;
  const rowCount = Math.max(statRows.length, 1);
  const rowH = (tableTop - tableBottom - 4) / rowCount;
  let rowTop = tableTop - 2;

  for (let i = 0; i < statRows.length; i++) {
    const entry = statRows[i]!;
    rowTop -= rowH;
    page.drawRectangle({
      x: boxX,
      y: rowTop,
      width: boxW,
      height: rowH,
      color: i % 2 === 0 ? ROW_BG_WHITE : ROW_BG_TINT,
    });
    const baseline = rowTop + (rowH - rowSize) / 2 - 1;
    const label = `${entry.label}:`;
    page.drawText(label, {
      x: boxX + textPad,
      y: baseline,
      size: labelSize,
      font,
      color: MUTED,
    });
    const vw = font.widthOfTextAtSize(entry.value, rowSize);
    page.drawText(entry.value, {
      x: boxX + boxW - textPad - vw,
      y: baseline + 0.5,
      size: rowSize,
      font,
      color: INK,
    });
  }
}

function drawVersoBottomFooter(
  page: PDFPage,
  font: PDFFont,
  fontBold: PDFFont,
  x: number,
  w: number,
  yBase: number,
  beschikbaarLine: string,
) {
  const labelSize = 7.5;
  page.drawText('Beschikbaar voor', {
    x: x + 2,
    y: yBase + 24,
    size: labelSize,
    font: fontBold,
    color: BURGUNDY,
  });
  drawHLine(page, x, yBase + 18, w, 0.55, BURGUNDY);
  const line = beschikbaarLine.trim() || '—';
  const lineSize = fitFontSize(font, line, w - 4, 7);
  page.drawText(line, { x: x + 2, y: yBase + 6, size: lineSize, font, color: BURGUNDY });
  drawHLine(page, x, yBase, w, 0.55, BURGUNDY);
}

/**
 * Recto — A5 staand: naam tussen lijnen, foto zonder kader, bureau tussen lijnen.
 */
export async function buildSetCardRectoPdf(opts: {
  heroBytes: Buffer;
  displayName: string;
}): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([A5_PORTRAIT_W, A5_PORTRAIT_H]);
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const heroImg = await embedRaster(pdfDoc, opts.heroBytes, true);

  const margin = 14;
  const contentW = A5_PORTRAIT_W - 2 * margin;
  const nameUpper = opts.displayName.trim().toUpperCase() || 'NAAM MODEL';
  const nameSize = nameUpper.length > 26 ? 11 : 13;

  const nameBlockH = 28;
  const footerBlockH = 36;
  const gap = 6;

  const photoX = margin;
  const photoW = contentW;
  const photoBottom = margin + footerBlockH + gap;
  const photoTop = A5_PORTRAIT_H - margin - nameBlockH - gap;
  const photoH = photoTop - photoBottom;

  const nameY = A5_PORTRAIT_H - margin - nameSize - 6;
  const nameW = fontBold.widthOfTextAtSize(nameUpper, nameSize);
  const nameX = photoX + (photoW - nameW) / 2;

  drawHLine(page, photoX, nameY + nameSize + 5, photoW, 0.7, INK);
  page.drawText(nameUpper, {
    x: nameX,
    y: nameY,
    size: nameSize,
    font: fontBold,
    color: BURGUNDY,
  });
  drawHLine(page, photoX, nameY - 5, photoW, 0.7, INK);

  drawImageContain(page, heroImg, photoX, photoBottom, photoW, photoH);
  drawAgencyFooterBetweenLines(page, font, fontBold, photoX, photoW, margin + 2);

  return pdfDoc.save();
}

/**
 * Verso — A5 liggend zoals bijlage 2: maten linksboven, 3 foto’s onderaan links, grote foto rechts.
 */
export async function buildSetCardVersoPdf(opts: {
  versoBytes: Buffer[];
  versoStatEntries: StatEntry[];
  birthYear: string | null;
  beschikbaarLine: string;
}): Promise<Uint8Array> {
  const { versoBytes, versoStatEntries, birthYear, beschikbaarLine } = opts;
  if (versoBytes.length !== VERSO_PHOTO_COUNT) {
    throw new Error(`Precies ${VERSO_PHOTO_COUNT} foto’s nodig voor de achterzijde.`);
  }

  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([A5_LANDSCAPE_W, A5_LANDSCAPE_H]);
  const font = await pdfDoc.embedFont(StandardFonts.TimesRoman);
  const fontBold = await pdfDoc.embedFont(StandardFonts.TimesRomanBold);
  const thumbs: PDFImage[] = [];
  for (const b of versoBytes) thumbs.push(await embedRaster(pdfDoc, b));

  const L = computeVersoLayout();

  drawModelInfoBlock(
    page,
    font,
    fontBold,
    VERSO_MARGIN_L,
    L.leftW,
    L.statsBottom,
    L.statsTop,
    versoStatEntries,
  );

  for (let i = 0; i < 3; i++) {
    drawImageInSlot(page, thumbs[i]!, L.thumbXs[i]!, L.photoBottom, L.thumbW, L.thumbH);
  }

  const heroH = L.contentTop - L.photoBottom;
  drawImageInSlot(page, thumbs[3]!, L.heroX, L.photoBottom, L.heroW, heroH);

  const gebY = L.photoBottom - 10;
  page.drawText('geboortejaar', { x: L.heroX, y: gebY, size: 6.5, font, color: MUTED });
  if (birthYear) {
    const yw = font.widthOfTextAtSize(birthYear, 7);
    page.drawText(birthYear, {
      x: L.heroX + L.heroW - yw,
      y: gebY,
      size: 7,
      font,
      color: INK,
    });
  }

  drawVersoBottomFooter(
    page,
    font,
    fontBold,
    VERSO_MARGIN_L,
    A5_LANDSCAPE_W - VERSO_MARGIN_L - VERSO_MARGIN_R,
    12,
    beschikbaarLine,
  );

  return pdfDoc.save();
}

export async function buildModelSetCardPdfPair(opts: {
  heroBytes: Buffer;
  versoBytes: Buffer[];
  displayName: string;
  versoStatEntries: StatEntry[];
  birthYear: string | null;
  beschikbaarLine: string;
}): Promise<{ recto: Uint8Array; verso: Uint8Array }> {
  const recto = await buildSetCardRectoPdf({
    heroBytes: opts.heroBytes,
    displayName: opts.displayName,
  });
  const verso = await buildSetCardVersoPdf({
    versoBytes: opts.versoBytes,
    versoStatEntries: opts.versoStatEntries,
    birthYear: opts.birthYear,
    beschikbaarLine: opts.beschikbaarLine,
  });
  return { recto, verso };
}
