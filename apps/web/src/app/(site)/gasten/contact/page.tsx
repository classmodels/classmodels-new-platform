import type { Metadata } from 'next';
import { NieuwShell } from '@/components/nieuw/NieuwShell';
import { GUEST_CONTACT_INFO } from '@/components/guest-portal/guest-portal-data';

export const metadata: Metadata = {
  title: 'Contact Class-Models',
  description:
    'Contacteer Class-Models in Hulshout voor vragen over model worden, castings, gratis testshoots en inschrijvingen.',
  alternates: {
    canonical: '/gasten/contact',
  },
};

export default function ContactPage() {
  const c = GUEST_CONTACT_INFO;
  return (
    <NieuwShell portal="gasten">
      <section className="nieuw-sectie">
        <div className="nieuw-wrap" style={{ display: 'grid', gridTemplateColumns: '1fr 1.2fr', gap: 36 }}>
          <div>
            <h1
              className="nieuw-h1"
              style={{
                fontSize: 'clamp(22px, 2.8vw, 34px)',
                lineHeight: 1.2,
                whiteSpace: 'nowrap',
                maxWidth: 'none',
              }}
            >
              Neem <em>contact</em> op
            </h1>
            <div className="nieuw-panel" style={{ marginTop: 28 }}>
              <p>
                <strong className="nieuw-contact-brand">{c.company}</strong>
                <br />
                {c.street}
                <br />
                {c.cityLine}
              </p>
              <p style={{ marginTop: 16 }}>
                <a className="nieuw-link" href={`mailto:${c.email}`}>
                  {c.email}
                </a>
                <br />
                <a className="nieuw-link" href={`tel:${c.phoneTel}`}>
                  {c.phoneDisplay}
                </a>
              </p>
              <p style={{ marginTop: 16, color: 'var(--n-mut)', fontSize: 13.5 }}>
                Bank: {c.bankLabel}
                <br />
                IBAN: {c.iban}
                <br />
                BTW: {c.vat}
              </p>
              <a
                className="nieuw-btn"
                style={{ marginTop: 22 }}
                href={c.mapsOpenUrl}
                target="_blank"
                rel="noreferrer"
              >
                Open in Google Maps
              </a>
              <p style={{ marginTop: 22, marginBottom: 8, color: 'var(--n-mut)', fontSize: 13.5 }}>
                Volg Class-Models — dan ziet u castings, shows en nieuwe gezichten.
              </p>
              <div className="nieuw-follow-btns">
                <a href="https://www.facebook.com/ClassModelsAgency" target="_blank" rel="noopener noreferrer">
                  Facebook
                </a>
                <a href="https://www.instagram.com/class.models.agency/" target="_blank" rel="noopener noreferrer">
                  Instagram
                </a>
              </div>
            </div>
          </div>
          <div className="nieuw-panel" style={{ padding: 0, overflow: 'hidden', minHeight: 380 }}>
            <iframe
              title="Kaart Class-Models"
              src={c.mapsEmbedUrl}
              style={{ width: '100%', height: '100%', minHeight: 380, border: 0 }}
              loading="lazy"
              referrerPolicy="no-referrer-when-downgrade"
            />
          </div>
        </div>
      </section>
    </NieuwShell>
  );
}
