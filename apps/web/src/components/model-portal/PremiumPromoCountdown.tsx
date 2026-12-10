'use client';

import { useEffect, useState } from 'react';
import { formatPromoCountdown, isPremiumPromoActive, premiumPromoDeadlineMs } from '@/lib/premium-promo';

export function PremiumPromoCountdown({
  className = '',
  size = 'sm',
}: {
  className?: string;
  /** `md` = iets groter, bv. rechts uitgelijnd op premium-banner */
  size?: 'sm' | 'md';
}) {
  const [left, setLeft] = useState(() => premiumPromoDeadlineMs() - Date.now());

  useEffect(() => {
    if (!isPremiumPromoActive()) return;
    const id = window.setInterval(() => {
      setLeft(premiumPromoDeadlineMs() - Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, []);

  if (!isPremiumPromoActive()) return null;

  const textClass = size === 'md' ? 'text-sm' : 'text-[10px]';

  return (
    <p className={`${textClass} font-bold uppercase tracking-wide ${className}`} style={{ color: '#5c4a00' }}>
      Eenmalige promo — nog {formatPromoCountdown(left)} (afgelopen vannacht)
    </p>
  );
}