/** Meerder leeftijdsrijen uit Assistent (`details.wanted*Ranges`). */

export type WantedRange = {
  count: number | null;
  from: number | null;
  to: number | null;
  gender: string | null;
};

function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function parseDetails(details: unknown): Record<string, unknown> {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return {};
  return details as Record<string, unknown>;
}

export function parseWantedRanges(raw: unknown): WantedRange[] {
  if (!Array.isArray(raw)) return [];
  const out: WantedRange[] = [];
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

export function wantedRangesFromDetails(
  details: unknown,
  key: 'wantedMenRanges' | 'wantedWomenRanges' | 'wantedChildrenRanges' | 'wantedTeenRanges',
): WantedRange[] {
  return parseWantedRanges(parseDetails(details)[key]);
}

export function ageInAnyRange(
  age: number | null,
  ranges: WantedRange[],
  fallbackFrom: number | null,
  fallbackTo: number | null,
): boolean {
  if (ranges.length) {
    if (age == null) return false;
    return ranges.some((r) => {
      const lo = r.from ?? 0;
      const hi = r.to ?? 150;
      return age >= lo && age <= hi;
    });
  }
  const needs = fallbackFrom != null || fallbackTo != null;
  if (!needs) return true;
  if (age == null) return false;
  const lo = fallbackFrom ?? 0;
  const hi = fallbackTo ?? 150;
  return age >= lo && age <= hi;
}
