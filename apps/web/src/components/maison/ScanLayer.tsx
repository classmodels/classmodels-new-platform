'use client';

import { useEffect, useState } from 'react';

const STEPS = {
  analyse: ['Foto’s worden gescand', 'Gezichtslijnen bekijken', 'Houding en lichaamslijn bekijken', 'Uitstraling beoordelen', 'Richtingen vergelijken', 'Rapport wordt geschreven'],
  portfolio: ['Foto’s worden gescand', 'Scherpte en licht vergelijken', 'Beste beelden kiezen', 'Volgorde bepalen'],
  studio: ['Foto wordt gescand', 'Gezicht en lichaam vastleggen', 'Licht en sfeer opbouwen', 'Details afwerken', 'Gelijkenis nakijken'],
};
export type ScanKind = keyof typeof STEPS;

/** Laat zien dat er gewerkt wordt. De stappen zijn een indicatie; het resultaat komt zodra de AI klaar is. */
export function ScanLayer({ kind = 'analyse', text }: { kind?: ScanKind; text?: string }) {
  const [n, setN] = useState(0);
  const list = STEPS[kind];
  useEffect(() => {
    if (text) return;
    const t = window.setInterval(() => setN((x) => Math.min(x + 1, list.length - 1)), kind === 'studio' ? 22_000 : 9_000);
    return () => window.clearInterval(t);
  }, [list, kind, text]);
  return (
    <div className="mm-scanlayer" role="status">
      <i className="mm-scan" />
      <u />
      <u />
      <u />
      <u />
      <span className="mm-scan-text">{text ?? list[n]}</span>
    </div>
  );
}
