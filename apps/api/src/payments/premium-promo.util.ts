import { Prisma } from '@prisma/client';

export const PREMIUM_YEARLY_EUROS = new Prisma.Decimal(
  process.env.PREMIUM_YEARLY_PRICE_EUROS?.trim() || '99',
);

/** Eenmalige promo: €99 = premium blijft actief (geen jaarlijkse verlenging). */
export const PREMIUM_PROMO_LIFETIME_EUROS = new Prisma.Decimal(
  process.env.PREMIUM_PROMO_LIFETIME_EUROS?.trim() || '99',
);

const DEFAULT_PROMO_END_ISO = '2026-12-12T00:00:00+01:00';

export function premiumPromoDeadlineMs(fromMs = Date.now()): number {
  const fromEnv = process.env.PREMIUM_PROMO_END_ISO?.trim();
  if (fromEnv) {
    const t = new Date(fromEnv).getTime();
    if (!Number.isNaN(t)) return t;
  }
  return new Date(DEFAULT_PROMO_END_ISO).getTime();
}

export function isPremiumPromoActive(nowMs = Date.now()): boolean {
  return nowMs < premiumPromoDeadlineMs(nowMs);
}