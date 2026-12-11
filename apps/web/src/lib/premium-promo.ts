/** Premium: normaal €99/jaar. Tijdens promo: €99 eenmalig = premium blijft actief. */

export const PREMIUM_YEARLY_PRICE = 99;
/** Eenmalige promo-prijs (zelfde bedrag, andere voorwaarden). */
export const PREMIUM_PROMO_PRICE = 99;

const DEFAULT_PROMO_END_ISO = '2026-12-12T00:00:00+01:00';

export function premiumPromoDeadlineMs(fromMs = Date.now()): number {
  const hardEnd = new Date(DEFAULT_PROMO_END_ISO).getTime();
  const fromEnv =
    typeof process !== 'undefined'
      ? process.env.NEXT_PUBLIC_PREMIUM_PROMO_END?.trim()
      : '';
  if (fromEnv) {
    const t = new Date(fromEnv).getTime();
    if (!Number.isNaN(t) && t > fromMs) return t;
  }
  return hardEnd;
}

export function isPremiumPromoActive(nowMs = Date.now()): boolean {
  return nowMs < premiumPromoDeadlineMs(nowMs);
}

export function formatPromoCountdown(msLeft: number): string {
  if (msLeft <= 0) return '0:00:00';
  const s = Math.floor(msLeft / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}