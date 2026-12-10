import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import sharp from 'sharp';
import { MaisonAi } from '../maison/maison.ai';
import { MediaService } from '../media/media.service';
import { PrismaService } from '../prisma/prisma.service';
import { AssistantStore, cryptoId, now, seal, signAsset, unseal } from './assistant.store';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

export type SocialSettings = {
  token?: string;
  pageToken?: string;
  pageId?: string;
  pageName?: string;
  /** Vanity-URL van de pagina (facebook.com/…), geen numeriek id. */
  pageUsername?: string;
  instagramId?: string;
  instagramName?: string;
  adAccountId?: string;
  adAccountName?: string;
  /** De assistent plant zelf berichten. */
  autopilot: boolean;
  postsPerWeek: number;
  /** De assistent mag zelf advertenties starten, binnen het maandbedrag. */
  adsAutopilot: boolean;
  monthlyCapCents: number;
  /** Vrije notities voor de toon/genre van gegenereerde advertenties. */
  adStyleNotes: string;
};

const DEFAULTS: SocialSettings = { autopilot: false, postsPerWeek: 3, adsAutopilot: false, monthlyCapCents: 0, adStyleNotes: '' };
export const SOCIAL_FOLDER = 'reclame';
const MAIL_MOCKUP_FOLDER = 'mail-mockups';
const SITE = /^https:\/\/(www\.)?class-models\.be(\/|$)/i;
const CLASS_MODELS_PAGE_ID = '1412311701975857';
/** Facebook-profiel-id van de pagina (niet de Graph page id) — nodig voor instellingen-URL’s. */
const CLASS_MODELS_FB_PROFILE_ID = '61597334524927';

/** Publieke handles (zelfde logica als meta-sleutels.env). */
const PAGE_HANDLES: Record<string, { facebook: string; instagram: string }> = {
  [CLASS_MODELS_PAGE_ID]: { facebook: 'ClassModelsAgency', instagram: 'class.models.agency' },
  '1476761225527001': { facebook: 'ElyraAssistent', instagram: 'ElyraAssistent' },
  '1520543154466705': { facebook: 'ElyraMove', instagram: 'ElyraMove' },
};

const pageHandle = (pageId?: string, fromGraph?: string | null) => {
  const clean = String(fromGraph ?? '').replace(/^@/, '').trim();
  if (clean) return clean;
  return pageId ? PAGE_HANDLES[pageId]?.facebook : undefined;
};

const pickEurAd = (accounts: Json[]): Json | undefined =>
  accounts.find((a) => a.currency === 'EUR') ?? accounts[0];

class MetaError extends Error {}

/** Facebook, Instagram en advertenties. Draait op de server, dus ook als Assistent dicht is. */
@Injectable()
export class SocialService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(SocialService.name);
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  private adQueue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: AssistantStore,
    private readonly media: MediaService,
    private readonly ai: MaisonAi,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.tick().catch((e) => this.log.warn(`Berichten plaatsen: ${e instanceof Error ? e.message : e}`)), 60_000);
    this.timer.unref?.();
    void this.healMetaConnectionOnBoot().catch((e) =>
      this.log.warn(`Meta-koppeling bijstart: ${e instanceof Error ? e.message : e}`),
    );
  }

  /** Bestaande koppeling: altijd Class-Models + EUR-advertenties na deploy/herstart. */
  private async healMetaConnectionOnBoot() {
    await new Promise((r) => setTimeout(r, 4_000));
    const s = await this.settings();
    if (!s.token) return;
    const wrongPage = Boolean(s.pageId && s.pageId !== CLASS_MODELS_PAGE_ID);
    const missingAd = Boolean(s.pageToken && !s.adAccountId);
    if (!wrongPage && !missingAd) return;
    this.log.log('Meta-koppeling herstellen: Class-Models-pagina en advertentieaccount.');
    await this.refreshConnection();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  // ---------------------------------------------------------- instellingen

  async settings(): Promise<SocialSettings> {
    const [row] = await this.store.rows<{ data: string }>('SELECT data FROM SocialSettings WHERE id = 1');
    return { ...DEFAULTS, ...(row ? JSON.parse(row.data) : {}) };
  }

  private async saveSettings(s: SocialSettings) {
    const data = JSON.stringify(s);
    if ((await this.store.rows('SELECT id FROM SocialSettings WHERE id = 1')).length) await this.store.run('UPDATE SocialSettings SET data = ? WHERE id = 1', data);
    else await this.store.run('INSERT INTO SocialSettings (id, data) VALUES (1, ?)', data);
  }

  /** Zonder sleutels. */
  async view() {
    const s = await this.settings();
    const handle = pageHandle(s.pageId, s.pageUsername);
    const ig =
      s.instagramName?.replace(/^@/, '') ??
      (s.pageId === CLASS_MODELS_PAGE_ID ? PAGE_HANDLES[CLASS_MODELS_PAGE_ID]?.instagram : null) ??
      null;
    return {
      connected: Boolean(s.pageToken),
      page: s.pageName ?? null,
      pageHandle: handle ?? null,
      facebookUrl: handle ? `https://www.facebook.com/${handle}` : null,
      instagram: ig,
      instagramUrl: ig ? `https://www.instagram.com/${ig}/` : null,
      instagramConnectUrl:
        s.pageId === CLASS_MODELS_PAGE_ID
          ? `https://www.facebook.com/settings/?tab=linked_instagram&profile_id=${CLASS_MODELS_FB_PROFILE_ID}`
          : handle
            ? `https://www.facebook.com/${handle}/settings/?tab=instagram`
            : null,
      adAccount: s.adAccountName ?? null,
      autopilot: s.autopilot,
      postsPerWeek: s.postsPerWeek,
      adsAutopilot: s.adsAutopilot,
      monthlyCapCents: s.monthlyCapCents,
      monthPlannedCents: await this.planned(),
      adStyleNotes: s.adStyleNotes ?? '',
    };
  }

  async configure(input: Json) {
    const s = await this.settings();
    if (typeof input.autopilot === 'boolean') s.autopilot = input.autopilot;
    if (typeof input.adsAutopilot === 'boolean') s.adsAutopilot = input.adsAutopilot;
    if (Number.isInteger(input.postsPerWeek)) s.postsPerWeek = Math.min(14, Math.max(0, input.postsPerWeek));
    if (Number.isInteger(input.monthlyCapCents)) s.monthlyCapCents = Math.min(500_000, Math.max(0, input.monthlyCapCents));
    if (typeof input.adStyleNotes === 'string') s.adStyleNotes = input.adStyleNotes.trim().slice(0, 2000);
    await this.saveSettings(s);
    return this.view();
  }

  /** Welke pagina's en advertentieaccounts hoort bij deze sleutel? */
  async connect(token: string) {
    const clean = token.trim();
    if (clean.length < 40) throw new BadRequestException('Plak de volledige sleutel van Meta.');
    let pages = (await this.graph('GET', 'me/accounts', { fields: 'id,name,username,access_token,instagram_business_account{id,username}', limit: 50 }, clean)).data ?? [];
    if (!pages.length) throw new BadRequestException('Met deze sleutel is geen Facebookpagina te vinden.');
    pages = [...pages].sort((a: Json, b: Json) => {
      const aCm = /class-?models/i.test(String(a.name ?? '')) ? 0 : 1;
      const bCm = /class-?models/i.test(String(b.name ?? '')) ? 0 : 1;
      return aCm - bCm || String(a.name).localeCompare(String(b.name), 'nl');
    });
    const accounts = (await this.graph('GET', 'me/adaccounts', { fields: 'id,name,currency,account_status', limit: 50 }, clean).catch(() => ({ data: [] }))).data ?? [];
    const s = await this.settings();
    s.token = seal(clean);
    await this.saveSettings(s);
    return {
      pages: pages.map((p: Json) => ({ id: p.id, name: p.name, instagram: p.instagram_business_account?.username ?? null })),
      adAccounts: accounts.map((a: Json) => ({ id: a.id, name: a.name, currency: a.currency })),
    };
  }

  async choose(pageId: string, adAccountId?: string) {
    const s = await this.settings();
    const token = s.token ? unseal(s.token) : null;
    if (!token) throw new BadRequestException('Geef eerst de sleutel van Meta in.');
    const pages = (await this.graph('GET', 'me/accounts', { fields: 'id,name,username,access_token,instagram_business_account{id,username}', limit: 50 }, token)).data ?? [];
    const page = pages.find((p: Json) => p.id === pageId);
    if (!page?.access_token) throw new BadRequestException('Deze pagina hoort niet bij de sleutel.');
    s.pageToken = seal(page.access_token);
    s.pageId = page.id;
    s.pageName = page.name;
    s.pageUsername = pageHandle(page.id, page.username) ?? undefined;
    s.instagramId = page.instagram_business_account?.id;
    s.instagramName = page.instagram_business_account?.username;
    if (!s.instagramName && page.id === CLASS_MODELS_PAGE_ID) {
      s.instagramName = PAGE_HANDLES[CLASS_MODELS_PAGE_ID]?.instagram;
    }
    s.adAccountId = undefined;
    s.adAccountName = undefined;
    const accounts = (await this.graph('GET', 'me/adaccounts', { fields: 'id,name,currency', limit: 50 }, token)).data ?? [];
    const adPick = adAccountId
      ? accounts.find((x: Json) => x.id === adAccountId)
      : pickEurAd(accounts);
    if (adPick) {
      if (adPick.currency !== 'EUR') throw new BadRequestException('Het advertentieaccount moet in euro zijn.');
      s.adAccountId = adPick.id;
      s.adAccountName = adPick.name;
    }
    await this.saveSettings(s);
    return this.view();
  }

  /** Huidige pagina opnieuw inlezen bij Meta (Instagram + advertentieaccount). */
  async refreshConnection() {
    const s = await this.settings();
    if (!s.pageId) throw new BadRequestException('Koppel eerst een Facebookpagina.');
    let pageId = s.pageId;
    if (pageId !== CLASS_MODELS_PAGE_ID) {
      const token = s.token ? unseal(s.token) : null;
      if (token) {
        const pages = (await this.graph('GET', 'me/accounts', { fields: 'id,name', limit: 50 }, token)).data ?? [];
        const cm = pages.find((p: Json) => p.id === CLASS_MODELS_PAGE_ID || /class-?models/i.test(String(p.name ?? '')));
        if (cm) pageId = cm.id;
      }
    }
    return this.choose(pageId, s.adAccountId);
  }

  async disconnect() {
    const s = await this.settings();
    await this.saveSettings({ ...DEFAULTS, postsPerWeek: s.postsPerWeek });
    await this.store.run("UPDATE SocialPost SET status = 'cancelled', updatedAt = ? WHERE status IN ('draft', 'scheduled')", now());
    return this.view();
  }

  // ----------------------------------------------------------------- foto's

  /** Alleen foto's uit de map Reclame: die heeft de beheerder zelf vrijgegeven. */
  async photos() {
    const folder = await this.prisma.mediaFolder.upsert({
      where: { slug: SOCIAL_FOLDER },
      update: {},
      create: { slug: SOCIAL_FOLDER, label: 'Reclame (mag op Facebook en Instagram)' },
    });
    const assets = await this.prisma.mediaAsset.findMany({
      where: { folderId: folder.id, hardDeleted: false, mimeType: { startsWith: 'image/' } },
      orderBy: { createdAt: 'desc' },
      take: 300,
      select: { id: true, originalName: true, createdAt: true },
    });
    return assets.map((a) => ({ id: a.id, name: a.originalName, url: this.photoUrl(a.id) }));
  }

  photoUrl(assetId: string) {
    const base = (process.env.API_PUBLIC_URL || 'https://api.class-models.be').replace(/\/+$/, '');
    return `${base}/assistant-photo/${signAsset(assetId)}/${assetId}.jpg`;
  }

  /** Als JPEG met een verhouding die Instagram aanvaardt (4:5 tot 1,91:1). */
  async photo(assetId: string): Promise<Buffer> {
    const asset = await this.prisma.mediaAsset.findFirst({ where: { id: assetId, hardDeleted: false, folder: { slug: SOCIAL_FOLDER } } });
    if (!asset || !asset.mimeType.startsWith('image/')) throw new NotFoundException();
    const stream = await this.media.openAssetReadStream(await this.media.resolveDetailFilenameAsync(asset));
    const chunks: Buffer[] = [];
    for await (const c of stream) chunks.push(Buffer.from(c as Buffer));
    const upright = await sharp(Buffer.concat(chunks)).rotate().resize(1440, 1800, { fit: 'inside', withoutEnlargement: true }).toBuffer({ resolveWithObject: true });
    const { width: w, height: h } = upright.info;
    const ratio = w / h;
    const image = sharp(upright.data);
    if (ratio < 0.8) image.resize(Math.ceil(h * 0.8), h, { fit: 'contain', background: '#ffffff' });
    else if (ratio > 1.91) image.resize(w, Math.ceil(w / 1.91), { fit: 'contain', background: '#ffffff' });
    return image.flatten({ background: '#ffffff' }).jpeg({ quality: 88 }).toBuffer();
  }

  private async assertPhoto(id: unknown): Promise<string> {
    const asset = typeof id === 'string' ? await this.prisma.mediaAsset.findFirst({ where: { id, hardDeleted: false, folder: { slug: SOCIAL_FOLDER } }, select: { id: true } }) : null;
    if (!asset) throw new BadRequestException('Deze foto staat niet in de map Reclame.');
    return asset.id;
  }

  private async assertMailAsset(id: unknown): Promise<string> {
    const asset =
      typeof id === 'string'
        ? await this.prisma.mediaAsset.findFirst({
            where: { id, hardDeleted: false, folder: { slug: { in: [SOCIAL_FOLDER, MAIL_MOCKUP_FOLDER] } } },
            select: { id: true },
          })
        : null;
    if (!asset) throw new BadRequestException('Deze foto staat niet bij Class-Models.');
    return asset.id;
  }

  private async mediaFolder(slug: string, label: string) {
    return this.prisma.mediaFolder.upsert({
      where: { slug },
      update: {},
      create: { slug, label },
    });
  }

  private async reclameFolder() {
    return this.mediaFolder(SOCIAL_FOLDER, 'Reclame (mag op Facebook en Instagram)');
  }

  private async mailMockupFolder() {
    return this.mediaFolder(MAIL_MOCKUP_FOLDER, 'Mail-ontwerpen (assistent)');
  }

  private async storeJpeg(buffer: Buffer, originalName: string, folderSlug = SOCIAL_FOLDER) {
    const folder =
      folderSlug === MAIL_MOCKUP_FOLDER ? await this.mailMockupFolder() : await this.reclameFolder();
    const jpeg = await sharp(buffer).rotate().resize(1440, 1800, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 88 }).toBuffer();
    const file = {
      fieldname: 'file',
      originalname: originalName.replace(/\.[^.]+$/, '') + '.jpg',
      encoding: '7bit',
      mimetype: 'image/jpeg',
      size: jpeg.length,
      buffer: jpeg,
      destination: '',
      filename: '',
      path: '',
      stream: undefined as never,
    };
    const saved = await this.media.saveFile(file as Express.Multer.File, null, folder.id);
    const id = String(saved.id ?? '');
    if (!id) throw new BadRequestException('De foto kon niet bewaard worden.');
    return { id, name: originalName, url: this.photoUrl(id) };
  }

  /** Upload (base64) of AI-foto maken; komt in map Reclame. */
  async savePhoto(input: Json) {
    const prompt = String(input.prompt ?? '').trim();
    const raw = String(input.imageBase64 ?? input.image ?? '').replace(/^data:image\/[a-zA-Z+]+;base64,/, '').trim();
    if (raw) {
      let buf: Buffer;
      try {
        buf = Buffer.from(raw, 'base64');
      } catch {
        throw new BadRequestException('Deze foto kon niet gelezen worden.');
      }
      if (buf.length < 100 || buf.length > 12_000_000) throw new BadRequestException('Kies een foto tussen 1 KB en 12 MB.');
      const name = String(input.name ?? 'upload-reclame.jpg').trim().slice(0, 120) || 'upload-reclame.jpg';
      return this.storeJpeg(buf, name);
    }
    if (!prompt) throw new BadRequestException('Geef een prompt of upload een foto.');
    const branch = String(input.branch ?? '').trim();
    const full =
      `Fotorealistische reclamefoto voor Class-Models (Belgisch modellenbureau). ` +
      `Geen tekst in beeld, geen logo, geen watermerk, geen naaktheid. ` +
      `Onderwerp: ${branch || 'model worden'}. Wens: ${prompt}`.slice(0, 1200);
    const made = await this.ai.generate(full, '1024x1536');
    return this.storeJpeg(made, `ai-${Date.now()}.jpg`);
  }

  /** Schrijft Facebook/Instagram-tekst (en optioneel advertentietitel) bij een foto. */
  async captionFromPhoto(input: Json) {
    const photoId = await this.assertPhoto(input.photoId);
    const branch = String(input.branch ?? 'Model worden').trim() || 'Model worden';
    const wish = String(input.wish ?? '').trim();
    const earlier = Array.isArray(input.earlier) ? input.earlier.map((x: unknown) => String(x ?? '').trim()).filter(Boolean).slice(0, 5) : [];
    const ad = input.ad === true;
    const bytes = await this.photo(photoId);
    const small = await sharp(bytes).resize(900, 1125, { fit: 'inside' }).jpeg({ quality: 80 }).toBuffer();
    const result = await this.ai.json<{ text: string; headline?: string }>(
      {
        system:
          'Je schrijft voor Class-Models, Belgisch modellenbureau (class-models.be), in het Nederlands van Vlaanderen. ' +
          'Warm, eerlijk, ruim opgezet. Verzin nooit prijzen, data, beloftes, namen of resultaten. ' +
          'Geen lichaam, gewicht of afkomst. Kopieer nooit eerdere berichten; openingszin en invalshoek moeten anders zijn. ' +
          (ad
            ? 'Antwoord alleen JSON: {"headline":"max 40 tekens","text":"max 90 woorden met witregels"}. '
            : 'Antwoord alleen JSON: {"text":"max 60 woorden, daarna 2-4 hashtags"}. Verwijs naar class-models.be.'),
        user: [
          `Onderwerp: ${branch}.`,
          wish ? `Extra prompt / richting: ${wish}` : '',
          earlier.length ? `Maak iets anders dan:\n${earlier.join('\n---\n')}` : '',
          'Schrijf bij wat je op de foto ziet; laat tekst en beeld bij elkaar passen.',
        ]
          .filter(Boolean)
          .join('\n'),
      },
      [small],
      ad
        ? {
            type: 'object',
            additionalProperties: false,
            required: ['headline', 'text'],
            properties: { headline: { type: 'string' }, text: { type: 'string' } },
          }
        : {
            type: 'object',
            additionalProperties: false,
            required: ['text'],
            properties: { text: { type: 'string' } },
          },
    );
    const text = String(result.text ?? '').trim();
    if (!text) throw new BadRequestException('Er kwam geen tekst uit de foto.');
    let headline = String(result.headline ?? '').trim();
    if (headline.length > 60) headline = headline.slice(0, 60);
    return { photoId, text, ...(ad ? { headline: headline || branch } : {}) };
  }

  /** Upload van een screenshot/mockup; bewaard op de server (geen base64 in de app). */
  private async saveMockupBytes(buffer: Buffer, originalName: string) {
    if (buffer.length < 100 || buffer.length > 12_000_000) {
      throw new BadRequestException('Kies een foto tussen 1 KB en 12 MB.');
    }
    return this.storeJpeg(buffer, originalName, MAIL_MOCKUP_FOLDER);
  }

  /**
   * Maakt uit een mockup-afbeelding bruikbare mail-HTML met gehoste foto-URL (licht in geheugen).
   * Body: { imageBase64?, name?, wish?, photoId? }
   */
  async mailTemplateFromMockup(input: Json) {
    const wish = String(input.wish ?? '').trim();
    let photoId: string;
    let heroUrl: string;

    const raw = String(input.imageBase64 ?? input.image ?? '').replace(/^data:image\/[a-zA-Z+]+;base64,/, '').trim();
    if (raw) {
      let buf: Buffer;
      try {
        buf = Buffer.from(raw, 'base64');
      } catch {
        throw new BadRequestException('Deze foto kon niet gelezen worden.');
      }
      const name = String(input.name ?? 'mail-ontwerp.jpg').trim().slice(0, 120) || 'mail-ontwerp.jpg';
      const stored = await this.saveMockupBytes(buf, name);
      photoId = stored.id;
      heroUrl = stored.url;
    } else if (input.photoId) {
      photoId = await this.assertMailAsset(input.photoId);
      heroUrl = this.photoUrl(photoId);
    } else {
      throw new BadRequestException('Upload een foto van je mailontwerp of kies een opgeslagen foto.');
    }

    const bytes = await this.photo(photoId);
    const small = await sharp(bytes).resize(720, 900, { fit: 'inside' }).jpeg({ quality: 78 }).toBuffer();
    const result = await this.ai.json<{ subject: string; html: string }>(
      {
        system:
          'Je bouwt HTML voor een nieuwsbrief van Class-Models (Belgisch modellenbureau, class-models.be). ' +
          'Antwoord alleen JSON: {"subject":"korte onderwerpregel","html":"…"}. ' +
          'De html is alleen de binneninhoud (geen html/head/body): table-based lay-out, max-width ~560px, inline stijlen, werkt in e-mailclients. ' +
          'Gebruik {{naam}} waar je de voornaam van de ontvanger personaliseert. ' +
          'Zet de hoofdafbeelding exact één keer als <img src="…" width="560" style="max-width:100%;height:auto;display:block" alt=""> ' +
          'met de hero-URL die de gebruiker krijgt — geen base64, geen andere afbeelding-URL’s verzinnen. ' +
          'Tekst in het Nederlands (Vlaanderen), feestelijk/warm waar passend. Geen valse beloftes of prijzen.',
        user: [
          `Hero-afbeelding (gebruik exact deze src): ${heroUrl}`,
          wish ? `Extra wensen: ${wish}` : 'Maak de mail zo dicht mogelijk bij het ontwerp op de afbeelding.',
          'Voeg korte alinea\'s, CTA-knop of link naar https://www.class-models.be waar logisch.',
        ].join('\n'),
      },
      [small],
      {
        type: 'object',
        additionalProperties: false,
        required: ['subject', 'html'],
        properties: { subject: { type: 'string' }, html: { type: 'string' } },
      },
    );

    const subject = String(result.subject ?? '').trim().slice(0, 200);
    let html = String(result.html ?? '').trim();
    if (!html || html.length < 40) throw new BadRequestException('Er kwam geen bruikbare HTML uit het ontwerp.');
    if (html.length > 120_000) html = html.slice(0, 120_000);
    if (!html.includes(heroUrl)) {
      html = `<p style="margin:0 0 16px"><img src="${heroUrl}" width="560" alt="" style="max-width:100%;height:auto;display:block;border:0" /></p>\n${html}`;
    }
    return { subject, html, photoId, photoUrl: heroUrl };
  }

  // --------------------------------------------------------------- berichten

  private post(row: Json) {
    const d = JSON.parse(row.data);
    return { id: row.id, status: row.status, scheduledAt: row.scheduledAt, createdAt: row.createdAt, ...d, photo: d.photoId ? this.photoUrl(d.photoId) : null };
  }

  async posts() {
    return (await this.store.rows('SELECT * FROM SocialPost ORDER BY COALESCE(scheduledAt, createdAt) DESC LIMIT 200')).map((r) => this.post(r));
  }

  private async postRow(id: string): Promise<Json> {
    const [row] = await this.store.rows<Json>('SELECT * FROM SocialPost WHERE id = ?', id);
    if (!row) throw new NotFoundException('Dit bericht bestaat niet meer.');
    return row;
  }

  async savePost(input: Json, id?: string) {
    const text = String(input.text ?? '').trim();
    if (!text || text.length > 2200) throw new BadRequestException('De tekst moet tussen 1 en 2200 tekens zijn.');
    const channels = ['facebook', 'instagram'].filter((c) => Array.isArray(input.channels) && input.channels.includes(c));
    if (!channels.length) throw new BadRequestException('Kies Facebook of Instagram.');
    const photoId = input.photoId ? await this.assertPhoto(input.photoId) : null;
    if (channels.includes('instagram') && !photoId) throw new BadRequestException('Instagram heeft altijd een foto nodig.');
    const at = input.scheduledAt ? new Date(input.scheduledAt) : null;
    if (at && Number.isNaN(at.getTime())) throw new BadRequestException('Ongeldig tijdstip.');
    if (at && (await this.settings()).pageToken === undefined) throw new BadRequestException('Koppel eerst Facebook in de backsite van Class-Models.');
    const status = at ? 'scheduled' : 'draft';
    // Wat al geplaatst is (bijvoorbeeld wel op Instagram, niet op Facebook), mag niet dubbel.
    const old = id ? JSON.parse((await this.postRow(id)).data) : {};
    const data = JSON.stringify({ text, channels, photoId, branch: String(input.branch ?? '').slice(0, 60), by: input.by === 'agent' ? 'agent' : 'user', facebookId: old.facebookId, instagramId: old.instagramId });
    if (id) {
      const changed = await this.store.run(
        "UPDATE SocialPost SET status = ?, scheduledAt = ?, data = ?, updatedAt = ? WHERE id = ? AND status IN ('draft', 'scheduled', 'failed', 'cancelled')",
        status, at?.toISOString() ?? null, data, now(), id,
      );
      if (!changed) throw new BadRequestException('Dit bericht is al geplaatst.');
      return this.post(await this.postRow(id));
    }
    const fresh = cryptoId();
    await this.store.run('INSERT INTO SocialPost (id, status, scheduledAt, data, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)', fresh, status, at?.toISOString() ?? null, data, now(), now());
    return this.post(await this.postRow(fresh));
  }

  async removePost(id: string) {
    await this.store.run("DELETE FROM SocialPost WHERE id = ? AND status <> 'publishing'", id);
    return { ok: true };
  }

  /** Elke minuut: plaatsen wat aan de beurt is. */
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      // Bleef iets hangen, dan is onzeker of het geplaatst is: nooit opnieuw proberen.
      const stuck = new Date(Date.now() - 15 * 60_000).toISOString();
      for (const row of await this.store.rows<Json>("SELECT * FROM SocialPost WHERE status = 'publishing' AND updatedAt < ?", stuck)) {
        await this.mark(row.id, 'failed', { ...JSON.parse(row.data), error: 'Onderbroken. Kijk op Facebook en Instagram na of het bericht er staat.' });
      }
      for (const row of await this.store.rows<Json>("SELECT * FROM SocialPost WHERE status = 'scheduled' AND scheduledAt <= ? ORDER BY scheduledAt LIMIT 3", now())) {
        const mine = await this.store.run("UPDATE SocialPost SET status = 'publishing', updatedAt = ? WHERE id = ? AND status = 'scheduled'", now(), row.id);
        if (mine === 1) await this.publish(row);
      }
    } finally {
      this.busy = false;
    }
  }

  private mark(id: string, status: string, data: Json) {
    return this.store.run('UPDATE SocialPost SET status = ?, data = ?, updatedAt = ? WHERE id = ?', status, JSON.stringify(data), now(), id);
  }

  private async publish(row: Json) {
    const d = JSON.parse(row.data);
    const s = await this.settings();
    const token = s.pageToken ? unseal(s.pageToken) : null;
    const errors: string[] = [];
    delete d.error;
    if (!token || !s.pageId) errors.push('Facebook is niet gekoppeld.');
    else {
      if (d.channels.includes('facebook') && !d.facebookId) {
        try {
          const r = d.photoId
            ? await this.graph('POST', `${s.pageId}/photos`, { url: this.photoUrl(d.photoId), message: d.text }, token)
            : await this.graph('POST', `${s.pageId}/feed`, { message: d.text }, token);
          d.facebookId = r.post_id ?? r.id;
          await this.mark(row.id, 'publishing', d);
        } catch (e) {
          errors.push(`Facebook: ${(e as Error).message}`);
        }
      }
      if (d.channels.includes('instagram') && !d.instagramId) {
        try {
          if (!s.instagramId) throw new MetaError('er is geen Instagram-account aan de pagina gekoppeld.');
          const box = await this.graph('POST', `${s.instagramId}/media`, { image_url: this.photoUrl(d.photoId), caption: d.text }, token);
          for (let i = 0; i < 10; i++) {
            const state = await this.graph('GET', box.id, { fields: 'status_code' }, token);
            if (state.status_code === 'FINISHED') break;
            if (state.status_code === 'ERROR' || state.status_code === 'EXPIRED' || i === 9) throw new MetaError('de foto werd niet aanvaard.');
            await new Promise((r) => setTimeout(r, 3000));
          }
          const publishedId = (await this.graph('POST', `${s.instagramId}/media_publish`, { creation_id: box.id }, token)).id;
          d.instagramId = publishedId;
          try {
            await this.graph('POST', publishedId, { comment_enabled: false }, token);
          } catch {
            /* geen instagram_manage_comments op token → handmatig in Instagram-instellingen */
          }
          await this.mark(row.id, 'publishing', d);
        } catch (e) {
          errors.push(`Instagram: ${(e as Error).message}`);
        }
      }
    }
    if (errors.length) d.error = errors.join(' ');
    else d.publishedAt = now();
    await this.mark(row.id, errors.length ? 'failed' : 'published', d);
  }

  // ------------------------------------------------------------- advertenties

  private ad(row: Json) {
    const d = JSON.parse(row.data);
    return { id: row.id, status: row.status, budgetCents: Number(row.budgetCents), createdAt: row.createdAt, ...d, photo: this.photoUrl(d.photoId) };
  }

  private async adRow(id: string): Promise<Json> {
    const [row] = await this.store.rows<Json>('SELECT * FROM SocialAd WHERE id = ?', id);
    if (!row) throw new NotFoundException('Deze advertentie bestaat niet meer.');
    return row;
  }

  async ads() {
    const rows = await this.store.rows<Json>('SELECT * FROM SocialAd ORDER BY createdAt DESC LIMIT 100');
    const s = await this.settings();
    const token = s.token ? unseal(s.token) : null;
    const out = [];
    for (const row of rows) {
      const ad = this.ad(row);
      if (token && ad.campaignId && ['active', 'paused'].includes(row.status) && Date.now() - Date.parse(ad.statsAt ?? 0) > 30 * 60_000) {
        try {
          const r = (await this.graph('GET', `${ad.campaignId}/insights`, { fields: 'spend,impressions,clicks,reach', date_preset: 'maximum' }, token)).data?.[0] ?? {};
          const stats = { spend: Number(r.spend ?? 0), impressions: Number(r.impressions ?? 0), clicks: Number(r.clicks ?? 0), reach: Number(r.reach ?? 0) };
          const data = { ...JSON.parse(row.data), stats, statsAt: now() };
          const done = row.status === 'active' && data.endAt && data.endAt < now();
          await this.store.run('UPDATE SocialAd SET data = ?, status = ? WHERE id = ?', JSON.stringify(data), done ? 'done' : row.status, row.id);
          Object.assign(ad, { stats, status: done ? 'done' : row.status });
        } catch {
          // Cijfers komen een volgende keer.
        }
      }
      out.push(ad);
    }
    return out;
  }

  /** Wat deze maand al vastligt, in eurocent. */
  async planned(month = now().slice(0, 7)): Promise<number> {
    const rows = await this.store.rows<{ budgetCents: number }>("SELECT budgetCents FROM SocialAd WHERE monthKey = ? AND status NOT IN ('draft', 'failed')", month);
    return rows.reduce((n, r) => n + Number(r.budgetCents), 0);
  }

  async saveAd(input: Json, id?: string) {
    const text = String(input.text ?? '').trim();
    const headline = String(input.headline ?? '').trim();
    const link = String(input.link ?? 'https://www.class-models.be').trim();
    const days = Number(input.days);
    const budgetCents = Number(input.budgetCents);
    if (!text || text.length > 1000 || !headline || headline.length > 60) throw new BadRequestException('Geef een tekst en een titel van hoogstens 60 tekens.');
    if (!SITE.test(link)) throw new BadRequestException('De advertentie moet naar class-models.be gaan.');
    if (!Number.isInteger(days) || days < 1 || days > 30) throw new BadRequestException('Kies 1 tot 30 dagen.');
    if (!Number.isInteger(budgetCents) || budgetCents < days * 200) throw new BadRequestException('Reken minstens € 2 per dag.');
    const photoId = await this.assertPhoto(input.photoId);
    const data = JSON.stringify({ text, headline, link, days, photoId, branch: String(input.branch ?? '').slice(0, 60), by: input.by === 'agent' ? 'agent' : 'user' });
    if (id) {
      if (!(await this.store.run("UPDATE SocialAd SET status = 'draft', data = ?, budgetCents = ?, updatedAt = ? WHERE id = ? AND status = 'draft'", data, budgetCents, now(), id))) throw new BadRequestException('Deze advertentie loopt al.');
      return this.ad(await this.adRow(id));
    }
    const fresh = cryptoId();
    await this.store.run("INSERT INTO SocialAd (id, status, budgetCents, data, createdAt, updatedAt) VALUES (?, 'draft', ?, ?, ?, ?)", fresh, budgetCents, data, now(), now());
    return this.ad(await this.adRow(fresh));
  }

  /** Start een advertentie. Kost geld: nooit boven het maandbedrag, één tegelijk. */
  startAd(id: string, options: { automatic: boolean }) {
    const run = this.adQueue.then(() => this.launch(id, options));
    this.adQueue = run.catch(() => null);
    return run;
  }

  private async launch(id: string, options: { automatic: boolean }) {
    const s = await this.settings();
    const token = s.token ? unseal(s.token) : null;
    if (!token || !s.adAccountId || !s.pageId) throw new BadRequestException('Koppel eerst een advertentieaccount in de backsite van Class-Models.');
    if (options.automatic && !s.adsAutopilot) throw new BadRequestException('Zelf advertenties starten staat uit.');
    const row = await this.adRow(id);
    const month = now().slice(0, 7);
    const budget = Number(row.budgetCents);
    if (s.monthlyCapCents <= 0) throw new BadRequestException('Stel eerst een maximumbedrag per maand in.');
    const planned = await this.planned(month);
    if (planned + budget > s.monthlyCapCents) {
      throw new BadRequestException(`Dit gaat boven je maandbedrag van € ${(s.monthlyCapCents / 100).toFixed(2)} (al vastgelegd: € ${(planned / 100).toFixed(2)}).`);
    }
    if ((await this.store.run("UPDATE SocialAd SET status = 'starting', monthKey = ?, updatedAt = ? WHERE id = ? AND status = 'draft'", month, now(), id)) !== 1) {
      throw new BadRequestException('Deze advertentie is al gestart.');
    }
    const d = JSON.parse(row.data);
    const save = (status: string) => this.store.run('UPDATE SocialAd SET status = ?, data = ?, updatedAt = ? WHERE id = ?', status, JSON.stringify(d), now(), id);
    try {
      const act = s.adAccountId;
      const name = `Elyra ${d.branch || 'Class-Models'} ${now().slice(0, 10)}`;
      const image = await this.graph('POST', `${act}/adimages`, { bytes: (await this.photo(d.photoId)).toString('base64') }, token);
      const hash = (Object.values(image.images ?? {})[0] as Json)?.hash;
      if (!hash) throw new MetaError('De foto kon niet opgeladen worden.');
      const campaign = await this.graph('POST', `${act}/campaigns`, { name, objective: 'OUTCOME_TRAFFIC', status: 'PAUSED', special_ad_categories: [], is_adset_budget_sharing_enabled: false }, token);
      d.campaignId = campaign.id;
      await save('starting');
      const start = new Date(Date.now() + 10 * 60_000);
      const end = new Date(start.getTime() + d.days * 86_400_000);
      const set = await this.graph('POST', `${act}/adsets`, {
        name, campaign_id: campaign.id, status: 'ACTIVE', lifetime_budget: budget, start_time: start.toISOString(), end_time: end.toISOString(),
        billing_event: 'IMPRESSIONS', optimization_goal: 'LINK_CLICKS', bid_strategy: 'LOWEST_COST_WITHOUT_CAP', destination_type: 'WEBSITE',
        targeting: { geo_locations: { countries: ['BE'] }, age_min: 18, age_max: 65, targeting_automation: { advantage_audience: 0 } },
        dsa_beneficiary: s.pageName, dsa_payor: s.pageName,
      }, token);
      const creative = await this.graph('POST', `${act}/adcreatives`, {
        name,
        object_story_spec: { page_id: s.pageId, link_data: { link: d.link, message: d.text, name: d.headline, image_hash: hash, call_to_action: { type: 'LEARN_MORE', value: { link: d.link } } } },
      }, token);
      await this.graph('POST', `${act}/ads`, { name, adset_id: set.id, creative: { creative_id: creative.id }, status: 'ACTIVE' }, token);
      await this.graph('POST', campaign.id, { status: 'ACTIVE' }, token);
      d.startAt = start.toISOString();
      d.endAt = end.toISOString();
      delete d.error;
      await save('active');
    } catch (e) {
      d.error = (e as Error).message;
      // Wat half klaar is, mag nooit geld kosten.
      let removed = !d.campaignId;
      if (d.campaignId) removed = await this.graph('DELETE', d.campaignId, {}, token).then(() => true, () => false);
      // Kon het niet gewist worden, dan blijft het bedrag meetellen.
      if (removed) d.campaignId = undefined;
      else d.error += ' Kijk in Meta na of de campagne stilstaat.';
      await save(removed ? 'failed' : 'paused');
      throw new BadRequestException(`Meta weigerde de advertentie: ${d.error}`);
    }
    return this.ad(await this.adRow(id));
  }

  async pauseAd(id: string, pause: boolean) {
    const row = await this.adRow(id);
    const d = JSON.parse(row.data);
    const s = await this.settings();
    const token = s.token ? unseal(s.token) : null;
    if (!token || !d.campaignId) throw new BadRequestException('Deze advertentie loopt niet.');
    await this.graph('POST', d.campaignId, { status: pause ? 'PAUSED' : 'ACTIVE' }, token).catch((e) => {
      throw new BadRequestException(`Meta: ${(e as Error).message}`);
    });
    await this.store.run('UPDATE SocialAd SET status = ?, updatedAt = ? WHERE id = ?', pause ? 'paused' : 'active', now(), id);
    return this.ad(await this.adRow(id));
  }

  async removeAd(id: string) {
    const row = await this.adRow(id);
    if (['active', 'starting'].includes(row.status)) throw new BadRequestException('Pauzeer de advertentie eerst.');
    // Een advertentie die al geld vastlegde, blijft in de boekhouding van de maand.
    if (row.status === 'draft' || row.status === 'failed') await this.store.run('DELETE FROM SocialAd WHERE id = ?', id);
    else throw new BadRequestException('Een gestarte advertentie blijft in de lijst staan.');
    return { ok: true };
  }

  // -------------------------------------------------------------------- Meta

  private async graph(method: string, path: string, params: Record<string, unknown>, token: string): Promise<Json> {
    const version = process.env.META_GRAPH_VERSION || 'v25.0';
    const url = new URL(`https://graph.facebook.com/${version}/${path}`);
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) form.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    if (method !== 'POST') form.forEach((v, k) => url.searchParams.set(k, v));
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: { authorization: `Bearer ${token}` },
        body: method === 'POST' ? form : undefined,
        signal: AbortSignal.timeout(45_000),
      });
    } catch {
      throw new MetaError('Meta antwoordt niet.');
    }
    const data: Json = await response.json().catch(() => null);
    if (!response.ok || data?.error) throw new MetaError(String(data?.error?.error_user_msg || data?.error?.message || `fout ${response.status}`).slice(0, 300));
    return data;
  }
}
