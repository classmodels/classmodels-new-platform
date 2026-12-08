'use client';

import { useRef } from 'react';

export type ReportResult = {
  name?: string;
  height?: number | null;
  match: number | null;
  directions: { key: string; label: string; score: number | null }[];
  samenvatting: string;
  eerste_indruk: string;
  sterk: { titel: string; zichtbaar: string; waarde: string }[];
  werkpunten: { titel: string; zichtbaar: string; oefening: string }[];
  criteria: { key: string; score: number | null; bewijs: string }[];
  richtingen: { key: string; uitleg: string; ontbreekt: string }[];
  fotos: { nummer: number; werkt: string; beter: string }[];
  ontbrekende_fotos: string[];
  plan: { week: string; doen: string }[];
  voor_bureau: string;
};

const PRINT = `body{font:14px/1.6 -apple-system,'Segoe UI',sans-serif;color:#14171c;max-width:760px;margin:30px auto;padding:0 20px}
h2{font-size:24px;margin:0}h3{font-size:17px;margin:22px 0 6px;color:#2f6fb4;break-after:avoid}p{margin:0 0 4px}.mm-noprint{display:none}
.mm-match{display:flex;gap:18px;align-items:center;margin:16px 0}.mm-match strong{font-size:44px;color:#2f6fb4}
.mm-bar{display:grid;grid-template-columns:170px 1fr 50px;gap:12px;align-items:center;margin:4px 0}.mm-bar i{display:block;height:9px;background:#e2e5ea}.mm-bar i span{display:block;height:100%;background:#2f6fb4;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.mm-list>div{break-inside:avoid;margin-bottom:10px}.mm-soft{color:#5f6776}`;

export function MaisonReport({ r, date, bureau = false }: { r: ReportResult; date: string; bureau?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const label = new Map(r.directions.map((d) => [d.key, d.label]));

  const print = () => {
    const w = window.open('', '_blank');
    if (!w || !box.current) return;
    w.document.write('<!doctype html><html lang="nl"><head><meta charset="utf-8"><title>Modelrapport</title></head><body></body></html>');
    w.document.close();
    const style = w.document.createElement('style');
    style.textContent = PRINT;
    w.document.head.append(style);
    w.document.body.innerHTML = box.current.innerHTML;
    w.focus();
    window.setTimeout(() => w.print(), 300);
  };

  return (
    <div className="mm-card" ref={box}>
      <div className="mm-row" style={{ justifyContent: 'space-between' }}>
        <div>
          <h2>Modelrapport{r.name ? ` van ${r.name}` : ''}</h2>
          <p className="mm-soft">{new Date(date).toLocaleDateString('nl-BE', { day: 'numeric', month: 'long', year: 'numeric' })}</p>
        </div>
        <button type="button" className="mm-btn ghost small mm-noprint" onClick={print}>
          Afdrukken of PDF
        </button>
      </div>
      {r.match !== null ? (
        <div className="mm-match">
          <strong>{r.match}%</strong>
          <p>
            <b>Profielmatch</b>
            <br />
            <span className="mm-soft">Gemiddelde van je drie sterkste richtingen. Geen kans op werk.</span>
          </p>
        </div>
      ) : null}
      <p>{r.samenvatting}</p>
      <div className="mm-list" style={{ gap: 8 }}>
        {[...r.directions]
          .sort((a, b) => (b.score ?? -1) - (a.score ?? -1))
          .map((d) => (
            <div className="mm-bar" key={d.key}>
              <span>{d.label}</span>
              <i>
                <span style={{ width: `${d.score ?? 0}%` }} />
              </i>
              <b>{d.score === null ? '–' : `${d.score}%`}</b>
            </div>
          ))}
      </div>
      <div>
        <h3>De eerste indruk</h3>
        <p>{r.eerste_indruk}</p>
      </div>
      <div className="mm-two">
        <div>
          <h3>Dit is sterk</h3>
          <div className="mm-list">
            {r.sterk.map((s) => (
              <div key={s.titel}>
                <b>{s.titel}</b>
                <p>{s.zichtbaar}</p>
                <p className="mm-soft">{s.waarde}</p>
              </div>
            ))}
          </div>
        </div>
        <div>
          <h3>Hier kan je groeien</h3>
          <div className="mm-list">
            {r.werkpunten.map((s) => (
              <div key={s.titel}>
                <b>{s.titel}</b>
                <p>{s.zichtbaar}</p>
                <p className="mm-soft">Oefening: {s.oefening}</p>
              </div>
            ))}
          </div>
        </div>
      </div>
      <div>
        <h3>Waar je past</h3>
        <div className="mm-list">
          {r.richtingen.map((d) => (
            <div key={d.key}>
              <b>{label.get(d.key) ?? d.key}</b>
              <p>{d.uitleg}</p>
              {d.ontbreekt ? <p className="mm-soft">Nog nodig: {d.ontbreekt}</p> : null}
            </div>
          ))}
        </div>
      </div>
      <div className="mm-two">
        <div>
          <h3>Je plan voor vier weken</h3>
          <div className="mm-list">
            {r.plan.map((p) => (
              <div key={p.week}>
                <b>{p.week}</b>
                <p>{p.doen}</p>
              </div>
            ))}
          </div>
        </div>
        <div>
          <h3>Foto’s die nog ontbreken</h3>
          <ul>
            {r.ontbrekende_fotos.map((f) => (
              <li key={f}>{f}</li>
            ))}
          </ul>
        </div>
      </div>
      {bureau ? (
        <div>
          <h3>Voor het bureau</h3>
          <p>{r.voor_bureau}</p>
        </div>
      ) : null}
    </div>
  );
}
