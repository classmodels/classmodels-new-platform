/** GEZOCHT-regels: elke leeftijdsrij apart (Assistent multi-range). */

export type GezochtBrief = {
  wantedMen?: number | null;
  wantedWomen?: number | null;
  wantedChildren?: number | null;
  wantedTeenagers?: number | null;
  ageManFrom?: number | null;
  ageManTo?: number | null;
  ageWomanFrom?: number | null;
  ageWomanTo?: number | null;
  ageChildFrom?: number | null;
  ageChildTo?: number | null;
  ageTeenFrom?: number | null;
  ageTeenTo?: number | null;
  extraInfo?: string | null;
  details?: Record<string, unknown> | null;
  portalDisplay?: { hideGezochtCriteria?: boolean };
};

const GEZOCHT_BLOCK = /\[GEZOCHT\]([\s\S]*?)\[\/GEZOCHT\]/;

/** Haalt het Assistent-blok uit extraInfo (zichtbare tekst zonder markers). */
export function stripGezochtBlock(extra?: string | null): string {
  return (extra || '').replace(GEZOCHT_BLOCK, '').trim();
}

function linesFromExtraInfo(extra?: string | null): string[] {
  const m = (extra || '').match(GEZOCHT_BLOCK);
  if (!m) return [];
  return m[1]
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}

type Range = { count: number | null; from: number | null; to: number | null; gender: string | null };

function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function parseRanges(raw: unknown): Range[] {
  if (!Array.isArray(raw)) return [];
  const out: Range[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const m = item as Record<string, unknown>;
    const count = num(m.count);
    const from = num(m.from);
    const to = num(m.to);
    const gender = typeof m.gender === 'string' && m.gender.trim() ? m.gender.trim() : null;
    if (count == null && from == null && to == null && !gender) continue;
    out.push({ count, from, to, gender });
  }
  return out;
}

function ageSuffix(from?: number | null, to?: number | null): string {
  if (from == null && to == null) return '';
  return ` (${from ?? '—'}–${to ?? '—'} jaar)`;
}

function labelFor(base: string, gender: string | null): string {
  if (gender === 'boy') return base === 'Kinderen' || base === 'Tieners' ? 'Jongens' : base;
  if (gender === 'girl') return base === 'Kinderen' || base === 'Tieners' ? 'Meisjes' : base;
  return base;
}

function linesFromRanges(base: string, ranges: Range[]): string[] {
  return ranges.map((r) => {
    const label = labelFor(base, r.gender);
    const n = r.count != null && r.count > 0 ? String(r.count) : '—';
    return `${label}: ${n}${ageSuffix(r.from, r.to)}`;
  });
}

function fallbackLine(
  base: string,
  count: number,
  from?: number | null,
  to?: number | null,
): string | null {
  if (count <= 0) return null;
  return `${base}: ${count}${ageSuffix(from, to)}`;
}

export function gezochtLines(b: GezochtBrief): string[] {
  if (b.portalDisplay?.hideGezochtCriteria) {
    return ['Criteria worden niet publiek getoond. Zie de omschrijving of neem contact met Class-Models.'];
  }
  const d = b.details && typeof b.details === 'object' && !Array.isArray(b.details) ? b.details : {};
  const fromExtra = linesFromExtraInfo(b.extraInfo);
  if (fromExtra.length) return fromExtra;
  if (Array.isArray(d.gezochtLines)) {
    const preset = d.gezochtLines.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
    if (preset.length) return preset;
  }
  const lines: string[] = [];

  const men = parseRanges(d.wantedMenRanges);
  const women = parseRanges(d.wantedWomenRanges);
  const children = parseRanges(d.wantedChildrenRanges);
  const teens = parseRanges(d.wantedTeenRanges);

  if (men.length) lines.push(...linesFromRanges('Mannen', men));
  else {
    const l = fallbackLine('Mannen', b.wantedMen ?? 0, b.ageManFrom, b.ageManTo);
    if (l) lines.push(l);
  }

  if (women.length) lines.push(...linesFromRanges('Vrouwen', women));
  else {
    const l = fallbackLine('Vrouwen', b.wantedWomen ?? 0, b.ageWomanFrom, b.ageWomanTo);
    if (l) lines.push(l);
  }

  if (children.length) lines.push(...linesFromRanges('Kinderen', children));
  else {
    const l = fallbackLine('Kinderen', b.wantedChildren ?? 0, b.ageChildFrom, b.ageChildTo);
    if (l) lines.push(l);
  }

  if (teens.length) lines.push(...linesFromRanges('Tieners', teens));
  else {
    const l = fallbackLine('Tieners', b.wantedTeenagers ?? 0, b.ageTeenFrom, b.ageTeenTo);
    if (l) lines.push(l);
  }

  if (!lines.length) return ['Geen specifieke profielen — iedereen komt in aanmerking.'];
  return lines;
}
