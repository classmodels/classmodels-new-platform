import { BadRequestException, ForbiddenException, HttpException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import sharp from 'sharp';
import { PrismaService } from '../prisma/prisma.service';
import { MediaService } from '../media/media.service';
import { PaymentsService } from '../payments/payments.service';
import { ModelSetCardService } from '../portal/model-set-card.service';
import { modelSheetVersoStatEntries } from '../portal/model-set-card-pdf';
import { sendHtmlMailDetailed } from '../mail/send-html-mail';
import { CardData, TEMPLATES, cardDpi, cardPages, cardPdf } from './maison.card';
import { pushMijnBtwInvoiceForUser } from '../billing/mijnbtw.client';
import { MaisonAi } from './maison.ai';
import { Item, KINDS, Kind, MaisonStore } from './maison.store';
import {
  BACKGROUNDS, CHECK_PROMPT, CHECK_SCHEMA, CLOTHES, LIGHTS, LOOKS, MAKEUP, PORTFOLIO_SCHEMA, REPORT_SCHEMA, SIZES, StudioInput,
  directionScores, heightScore, portfolioPrompt, reportPrompt, studioPrompt,
} from './maison.prompts';

const FOLDER = 'maison-match';
const PLACES = ['models', FOLDER, 'setkaarten', 'tijdelijke-uploads'];
const MAX_UPLOADS = 120;
const GALLERY = 12;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STALE_MS = 25 * 60_000;
const SETCARD_DAYS = 30;
const CARD_PHOTOS = 5;
const CONTACT = ['Class-Models  ·  Provinciebaan 3, 2235 Hulshout  ·  www.class-models.be', 'info@class-models.be  ·  gsm +32 (0) 485 322 307'];
// Op de kaart van een minderjarige staan geen lichaamsmaten.
const ADULT_STATS = new Set(['BH-MAAT', 'BORSTOMTREK', 'HEUPOMTREK', 'TAILLE']);

/** Volle leeftijd, of null als de geboortedatum ontbreekt of onleesbaar is. */
export function exactAge(raw: unknown, today = new Date()): number | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s), eu = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s);
  const compact = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  const [y, m, d] = iso ? [+iso[1], +iso[2], +iso[3]] : eu ? [+eu[3], +eu[2], +eu[1]] : compact ? [+compact[1], +compact[2], +compact[3]] : [0, 0, 0];
  if (!y || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const age = today.getFullYear() - y - (today.getMonth() + 1 < m || (today.getMonth() + 1 === m && today.getDate() < d) ? 1 : 0);
  return age >= 0 && age < 120 ? age : null;
}

type Photo = { id: string; storageKey: string; thumbKey: string | null; webpKey: string | null; folder: { slug: string } | null };

@Injectable()
export class MaisonService implements OnModuleInit {
  private readonly log = new Logger(MaisonService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: MaisonStore,
    private readonly ai: MaisonAi,
    private readonly media: MediaService,
    private readonly payments: PaymentsService,
    private readonly setCard: ModelSetCardService,
  ) {}

  onModuleInit() {
    this.payments.onExtraPayment('maison_match', (id, status) => this.paid(id, status));
  }

  // -------------------------------------------------------------------- model

  private async model(userId: string) {
    const u = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, firstName: true, lastName: true, email: true, modelSheet: true, profilePhotoAssetId: true },
    });
    if (!u) throw new NotFoundException();
    const sheet = u.modelSheet && typeof u.modelSheet === 'object' && !Array.isArray(u.modelSheet) ? (u.modelSheet as Record<string, unknown>) : {};
    const age = exactAge(sheet.geboortedatum);
    const cm = Number(String(sheet.lengte ?? '').replace(',', '.').replace(/[^\d.]/g, ''));
    return {
      ...u,
      age,
      first: u.firstName?.trim() || 'het model',
      gender: String(sheet.geslacht ?? sheet.gender ?? '').trim(),
      // Soms staat de lengte in meter.
      height: cm > 1 && cm < 2.5 ? Math.round(cm * 100) : cm >= 120 && cm <= 230 ? Math.round(cm) : null,
    };
  }

  private async photos(userId: string): Promise<Photo[]> {
    return this.prisma.mediaAsset.findMany({
      where: { uploadedById: userId, hardDeleted: false, mimeType: { startsWith: 'image/' }, folder: { slug: { in: PLACES } } },
      select: { id: true, storageKey: true, thumbKey: true, webpKey: true, folder: { select: { slug: true } } },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }

  private async own(userId: string, ids: unknown, min: number, max: number): Promise<Photo[]> {
    const list = Array.isArray(ids) ? [...new Set(ids.filter((x): x is string => typeof x === 'string' && UUID.test(x)))] : [];
    if (list.length < min || list.length > max) {
      throw new BadRequestException(min === max ? `Kies ${min} verschillende foto’s.` : `Kies tussen ${min} en ${max} foto’s.`);
    }
    const known = new Map((await this.photos(userId)).map((p) => [p.id, p]));
    return list.map((id) => {
      const p = known.get(id);
      if (!p) throw new BadRequestException('Een van deze foto’s is niet van jou of bestaat niet meer.');
      return p;
    });
  }

  private async folderId(slug: string) {
    const f = await this.prisma.mediaFolder.upsert({ where: { slug }, create: { slug, label: 'Maison Match' }, update: {} });
    return f.id;
  }

  async state(userId: string, opts: { settle: boolean; admin: boolean }) {
    if (opts.settle) {
      for (const p of await this.store.openPayments(userId)) {
        await this.payments.handleMollieWebhook(p.id).catch((e) => this.log.warn(`Betaling nakijken: ${e?.message}`));
      }
    }
    const m = await this.model(userId);
    const settings = await this.store.settings();
    const items = await this.items(userId);
    const made = new Set(items.flatMap((i) => (i.kind === 'studio' && i.result?.assetId ? [i.result.assetId] : [])));
    return {
      enabled: settings.enabled || opts.admin,
      ready: Boolean(await this.ai.key()),
      adult: m.age === null ? 'onbekend' : m.age >= 18 ? 'ja' : 'nee',
      // De beheerder test gratis.
      free: opts.admin,
      prices: opts.admin
        ? Object.fromEntries(KINDS.map((k) => [k, 0]))
        : { ...settings.prices, setkaart: this.setCardPaid(items) ? 0 : settings.prices.setkaart },
      topups: settings.topups,
      balance: await this.store.balance(userId),
      photos: (await this.photos(userId)).map((p) => ({
        id: p.id,
        key: p.thumbKey ?? p.webpKey ?? p.storageKey,
        full: p.webpKey ?? p.storageKey,
        place: p.folder?.slug === 'models' ? 'profiel' : 'studio',
        main: p.id === m.profilePhotoAssetId,
        ai: made.has(p.id),
      })),
      items,
      options: {
        looks: Object.entries(LOOKS).map(([id, v]) => ({ id, label: v.label })),
        backgrounds: Object.entries(BACKGROUNDS).map(([id, v]) => ({ id, label: v.label })),
        clothes: Object.entries(CLOTHES).map(([id, v]) => ({ id, label: v.label })),
        lights: Object.entries(LIGHTS).map(([id, v]) => ({ id, label: v.label })),
        makeup: Object.entries(MAKEUP).map(([id, v]) => ({ id, label: v.label })),
      },
      card: {
        saved: items.find((i) => i.kind === 'setkaart' && i.status === 'done' && Array.isArray(i.result?.photos))?.result ?? null,
        templates: Object.entries(TEMPLATES).map(([id, label]) => ({ id, label })),
        stats: (await this.cardData(userId)).stats,
      },
    };
  }

  private async items(userId: string): Promise<Item[]> {
    const list = await this.store.items(userId);
    const old = list.filter((i) => i.status === 'running' && Date.now() - Date.parse(i.updatedAt) > STALE_MS);
    if (!old.length) return list;
    // De server is herstart tijdens het werk.
    for (const i of old) await this.store.fail(i, 'Onderbroken. Je tegoed staat terug.');
    return this.store.items(userId);
  }

  async upload(userId: string, file?: Express.Multer.File) {
    if (!file || !/^image\/(jpeg|png|webp|heic|heif)$/.test(file.mimetype)) throw new BadRequestException('Kies een foto (JPG, PNG of WebP).');
    const n = (await this.photos(userId)).filter((p) => p.folder?.slug === FOLDER).length;
    if (n >= MAX_UPLOADS) throw new BadRequestException(`Je hebt al ${MAX_UPLOADS} foto’s in Maison Match. Wis er eerst enkele.`);
    await this.folderId(FOLDER);
    const a = await this.media.saveForPortalUser(file, userId, FOLDER);
    return { id: a.id };
  }

  async deletePhoto(userId: string, id: string) {
    const [p] = await this.own(userId, [id], 1, 1);
    if (p.folder?.slug !== FOLDER) throw new BadRequestException('Deze foto staat op je profiel. Haal ze daar eerst af.');
    if ((await this.lastCard(userId))?.result.photos.includes(p.id)) throw new BadRequestException('Deze foto staat op je setkaart. Kies daar eerst een andere.');
    if ((await this.cardPhotos(userId)).has(p.id)) throw new BadRequestException('Deze foto staat op een bestelde setkaart.');
    await this.media.moveAssetsToTrash([p.id]);
    return { ok: true };
  }

  async removeItem(userId: string, id: string) {
    await this.store.remove(id, userId);
    return { ok: true };
  }

  // ----------------------------------------------------------------- betalen

  async checkout(userId: string, body: any, resumeToken: string | null) {
    const s = await this.store.settings();
    const cents = Number(body?.amountCents);
    if (!s.enabled) throw new BadRequestException('Maison Match is nog niet geopend.');
    if (!s.topups.includes(cents)) throw new BadRequestException('Kies een bedrag.');
    const r = await this.payments.startExtraCheckout(userId, {
      kind: 'maison_match', service: 'Maison Match tegoed', cents, returnPath: 'maison', returnOrigin: body?.returnOrigin, resumeToken,
    });
    await this.store.newPayment(r.paymentId, userId, cents);
    return r;
  }

  private async paid(id: string, status: string) {
    const done = await this.store.settlePayment(id, status);
    if (!done) return;
    const user = await this.prisma.user.findUnique({ where: { id: done.userId } });
    if (!user) return;
    await this.prisma.auditLog
      .create({ data: { userId: user.id, action: 'maison_match.mollie_paid', meta: { paymentId: id, amountCents: done.amountCents } } })
      .catch(() => {});
    void pushMijnBtwInvoiceForUser({
      user, description: 'Maison Match Class-Models', amountInclEur: done.amountCents / 100,
      externalRef: `class-models:maison:${id}`, notes: `Mollie ${id}`,
    });
  }

  // ---------------------------------------------------------------- opdrachten

  private setCardPaid(items: Item[]) {
    const since = Date.now() - SETCARD_DAYS * 86_400_000;
    // Alleen een betaalde kaart opent de gratis periode, anders schuift ze eeuwig op.
    return items.some((i) => i.kind === 'setkaart' && i.status === 'done' && i.priceCents > 0 && Date.parse(i.createdAt) > since);
  }

  async start(userId: string, body: any, opts: { admin: boolean }): Promise<Item> {
    const kind = body?.kind as Kind, id = String(body?.id ?? '').toLowerCase();
    if (!KINDS.includes(kind) || !UUID.test(id)) throw new BadRequestException('Ongeldige opdracht.');
    // Dezelfde klik kan nooit twee keer betaald worden.
    const known = await this.store.item(id, userId);
    if (known) return known;

    const settings = await this.store.settings();
    if (!settings.enabled && !opts.admin) throw new BadRequestException('Maison Match is nog niet geopend.');
    const m = await this.model(userId);
    if (kind === 'setkaart') return this.startSetCard(userId, id, body?.input, opts.admin ? 0 : settings.prices.setkaart);

    if (m.age === null) throw new ForbiddenException('Vul eerst je geboortedatum in bij Mijn profiel.');
    if (m.age < 18) throw new ForbiddenException('De AI-onderdelen zijn er alleen voor modellen vanaf 18 jaar.');
    if (body?.consent !== true) throw new BadRequestException('Vink eerst aan dat je foto’s door de AI verwerkt mogen worden.');
    if (!(await this.ai.key())) throw new BadRequestException('Maison Match is nog niet klaar voor gebruik.');
    if ((await this.items(userId)).filter((i) => i.status === 'running').length >= 12) throw new BadRequestException('Er zijn al twaalf opdrachten bezig. Wacht even.');

    const input = await this.check(userId, kind, body?.input);
    const price = opts.admin ? 0 : settings.prices[kind];
    let ok: boolean;
    try {
      ok = await this.store.open({ id, userId, kind, priceCents: price, input: { ...input, consentAt: new Date().toISOString() } });
    } catch (e) {
      const twin = await this.store.item(id, userId);
      if (twin) return twin;
      throw e;
    }
    if (!ok) {
      const twin = await this.store.item(id, userId);
      if (twin) return twin;
      throw new HttpException('Je tegoed is te laag.', 402);
    }
    void this.work({ id, userId, kind, priceCents: price }, input);
    return (await this.store.item(id, userId))!;
  }

  private async check(userId: string, kind: Kind, input: any): Promise<any> {
    const text = (v: unknown, max: number) => String(v ?? '').replace(/["\u0000-\u001f]+/g, ' ').trim().slice(0, max);
    if (kind === 'rapport') {
      const photos = { gezicht: input?.gezicht, profiel: input?.profiel, volledig: input?.volledig };
      await this.own(userId, Object.values(photos), 3, 3);
      return { ...photos, goal: text(input?.goal, 300) };
    }
    if (kind === 'portfolio') {
      const photos = await this.own(userId, input?.photos, 3, 50);
      const count = Number(input?.count);
      if (!Number.isInteger(count) || count < 3 || count > GALLERY || count > photos.length) throw new BadRequestException('Kies een aantal dat past bij je foto’s.');
      return { photos: photos.map((p) => p.id), count, goal: text(input?.goal, 120) || 'een veelzijdig portfolio' };
    }
    const [photo] = await this.own(userId, [input?.assetId], 1, 1);
    const pick = (v: unknown, from: object, fallback: string) => (typeof v === 'string' && Object.hasOwn(from, v) ? v : fallback);
    const refs = async (v: unknown, max: number) => (Array.isArray(v) && v.length ? (await this.own(userId, v, 1, max)).map((p) => p.id) : []);
    const clothesRefs = await refs(input?.clothesRefs, 3);
    const out: StudioInput = {
      assetId: photo.id,
      clothesRefs,
      styleRefs: await refs(input?.styleRefs, 2),
      bgRefs: await refs(input?.bgRefs, 2),
      light: pick(input?.light, LIGHTS, 'houden'),
      makeup: pick(input?.makeup, MAKEUP, 'houden'),
      color: /^#[0-9a-f]{6}$/i.test(String(input?.color)) ? String(input.color) : '#d5d8dc',
      skin: input?.skin === true,
      face: input?.face === true,
      creases: input?.creases === true,
      look: pick(input?.look, LOOKS, 'clean'),
      background: pick(input?.background, BACKGROUNDS, 'houden'),
      clothes: input?.clothes === 'voorbeeld' && !clothesRefs.length ? 'houden' : clothesRefs.length ? 'voorbeeld' : pick(input?.clothes, CLOTHES, 'houden'),
      retouch: input?.retouch !== false,
      size: pick(input?.size, SIZES, 'auto'),
      wish: text(input?.wish, 200),
    };
    return out;
  }

  private async bytes(p: Photo, edge: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    for await (const c of await this.media.openAssetReadStream(p.storageKey)) parts.push(Buffer.from(c as Buffer));
    return sharp(Buffer.concat(parts)).rotate().resize(edge, edge, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 88 }).toBuffer();
  }

  private slots = 4;
  private waiting: (() => void)[] = [];

  private async work(it: Pick<Item, 'id' | 'userId' | 'kind' | 'priceCents'>, input: any) {
    // Een hele reeks tegelijk zou de server en OpenAI overbelasten.
    if (this.slots > 0) this.slots--;
    else await new Promise<void>((go) => this.waiting.push(go));
    try {
      const result = it.kind === 'rapport' ? await this.report(it.userId, input) : it.kind === 'portfolio' ? await this.portfolio(it.userId, input) : await this.studio(it.userId, input);
      await this.store.finish(it.id, result);
    } catch (e) {
      const detail = !it.priceCents && (e as any)?.detail ? ` (${(e as any).detail})` : ''; // Alleen bij een gratis test door de beheerder.
      const message = (e instanceof HttpException ? e.message : 'Dat is niet gelukt. Probeer later opnieuw.') + detail;
      if (!(e instanceof HttpException)) this.log.error(`Maison Match ${it.kind}: ${e instanceof Error ? e.message : e}`);
      await this.store.fail(it, it.priceCents ? `${message} Je tegoed staat terug.` : message).catch((x) => this.log.error(x));
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.slots++;
    }
  }

  private async report(userId: string, input: any) {
    const m = await this.model(userId);
    const photos = await this.own(userId, [input.gezicht, input.profiel, input.volledig], 3, 3);
    const images = await Promise.all(photos.map((p) => this.bytes(p, 1400)));
    const prompt = reportPrompt({
      first: m.first, age: m.age ?? 18, gender: m.gender, height: m.height, goal: input.goal,
      photos: ['een close-up van voren', 'een zijaanzicht van het gezicht', 'een foto van het hele lichaam'],
    });
    const r = await this.ai.json<any>(prompt, images, REPORT_SCHEMA);
    const scores = directionScores(r.criteria ?? [], heightScore(m.height, m.gender));
    return { ...r, match: scores.overall, directions: scores.list, name: [m.firstName, m.lastName].filter(Boolean).join(' '), height: m.height };
  }

  private async portfolio(userId: string, input: any) {
    const photos = await this.own(userId, input.photos, 3, 50);
    const images: Buffer[] = [];
    for (const p of photos) images.push(await this.bytes(p, photos.length > 24 ? 640 : 900));
    const r = await this.ai.json<any>(portfolioPrompt({ count: input.count, photos: photos.length, goal: input.goal }), images, PORTFOLIO_SCHEMA);
    const seen = new Set<number>();
    const named = (list: any[]) => (list ?? []).flatMap((c) => {
      const n = Number(c.nummer);
      if (!photos[n - 1] || seen.has(n)) return [];
      seen.add(n);
      return [{ id: photos[n - 1].id, role: c.rol, reason: c.reden }];
    });
    const chosen = named(r.keuze).slice(0, input.count);
    if (chosen.length < 3) throw new BadRequestException('De AI kon geen goede reeks samenstellen. Voeg andere foto’s toe.');
    return { summary: r.samenvatting, chosen, others: named(r.niet_gekozen), missing: r.ontbreekt };
  }

  private async studio(userId: string, input: StudioInput) {
    const [photo] = await this.own(userId, [input.assetId], 1, 1);
    const source = await this.bytes(photo, 2000);
    const extra: Buffer[] = [];
    for (const id of [...input.clothesRefs, ...input.styleRefs, ...(input.bgRefs ?? [])]) {
      extra.push(await this.bytes((await this.own(userId, [id], 1, 1))[0], 1200));
    }
    const { width = 2, height = 3 } = await sharp(source).metadata();
    const fit = width / height > 1.2 ? SIZES.liggend : width / height < 0.83 ? SIZES.staand : SIZES.vierkant;
    const edited = await this.ai.edit([source, ...extra], studioPrompt(input), SIZES[input.size] || fit);
    // Nakijken of het nog dezelfde persoon is, vóór het model de foto kan gebruiken.
    const small = (b: Buffer) => sharp(b).resize(1100, 1100, { fit: 'inside' }).jpeg({ quality: 88 }).toBuffer();
    const check = await this.ai.json<any>(CHECK_PROMPT, [await small(source), await small(edited)], CHECK_SCHEMA);
    if (check.gekleed === false) throw new BadRequestException('Dit resultaat voldoet niet aan onze regels. Kies een andere foto of stijl.');
    if (check.zelfde_persoon === 'nee') throw new BadRequestException('De bewerking leek niet genoeg op jou. Kies een rustiger stijl of een scherpere foto.');
    await this.folderId(FOLDER);
    const buffer = await sharp(edited).jpeg({ quality: 93 }).toBuffer();
    const file = { fieldname: 'file', originalname: 'ai-bewerkt.jpg', encoding: '7bit', mimetype: 'image/jpeg', size: buffer.length, buffer } as Express.Multer.File;
    const saved = await this.media.saveForPortalUser(file, userId, FOLDER);
    return { assetId: saved.id, check: check.zelfde_persoon, note: check.opmerking };
  }

  // ----------------------------------------------------------------- resultaat

  /**
   * Zet precies deze foto's op het profiel. Wat er af gaat, blijft bewaard in
   * Maison Match. Geeft de vorige toestand terug, om ongedaan te kunnen maken.
   */
  async toProfile(userId: string, body: any) {
    const m = await this.model(userId);
    const all = await this.photos(userId);
    const main = typeof body?.mainId === 'string' ? body.mainId : m.profilePhotoAssetId;
    const ids: string[] = Array.isArray(body?.photos) ? body.photos : [];
    const wanted = await this.own(userId, [...ids, ...(main && all.some((p) => p.id === main) ? [main] : [])], 1, GALLERY + 1);
    const keep = new Set(wanted.map((p) => p.id));
    if (wanted.filter((p) => p.id !== main).length > GALLERY) throw new BadRequestException(`Er passen ${GALLERY} foto’s op je profiel, naast je hoofdfoto.`);

    const before = { photos: all.filter((p) => p.folder?.slug === 'models').map((p) => p.id), mainId: m.profilePhotoAssetId };
    const models = await this.prisma.mediaFolder.findUnique({ where: { slug: 'models' } });
    if (!models) throw new BadRequestException('De map met modellenfoto’s ontbreekt. Neem contact op met Class-Models.');
    const maison = await this.folderId(FOLDER);
    const used = await this.cardPhotos(userId);
    const off = before.photos.filter((id) => !keep.has(id));
    const card = await this.prisma.mediaFolder.findUnique({ where: { slug: 'setkaarten' } });
    // Foto's van de setkaart moeten in een map blijven die de setkaart kent.
    const toCard = card ? off.filter((id) => used.has(id)) : [];
    if (toCard.length) await this.media.moveAssetsToFolder(toCard, card!.id);
    const rest = off.filter((id) => !toCard.includes(id));
    if (rest.length) await this.media.moveAssetsToFolder(rest, maison);
    const on = wanted.filter((p) => p.folder?.slug !== 'models').map((p) => p.id);
    if (on.length) await this.media.moveAssetsToFolder(on, models.id);
    if (main && keep.has(main) && main !== m.profilePhotoAssetId) {
      await this.prisma.user.update({ where: { id: userId }, data: { profilePhotoAssetId: main } });
    }
    return { before };
  }

  private async cardPhotos(userId: string): Promise<Set<string>> {
    const d = await this.setCard.getDraft(userId);
    return new Set([d.frontHeroAssetId, ...d.versoPhotoAssetIds].filter((x): x is string => !!x));
  }

  // ----------------------------------------------------------------- setkaart

  private async cardData(userId: string): Promise<CardData> {
    const m = await this.model(userId);
    const sheet = m.modelSheet && typeof m.modelSheet === 'object' && !Array.isArray(m.modelSheet) ? (m.modelSheet as Record<string, unknown>) : null;
    const stats = modelSheetVersoStatEntries(sheet, null)
      .filter((e) => e.value.trim() && !/^[-–—]+$/.test(e.value.trim()) && ((m.age !== null && m.age >= 18) || !ADULT_STATS.has(e.label)))
      .map((e) => ({ label: e.label, value: e.value.trim() }));
    return { name: [m.firstName, m.lastName].filter(Boolean).join(' ').trim() || 'Model', stats, contact: CONTACT };
  }

  private async cardInput(userId: string, input: any) {
    const template = typeof input?.template === 'string' && Object.hasOwn(TEMPLATES, input.template) ? input.template : 'klassiek';
    const photos = await this.own(userId, input?.photos, CARD_PHOTOS, CARD_PHOTOS);
    return { template, photos };
  }

  /** De tekening van de kaart; de browser toont precies wat de drukker krijgt. */
  async cardPreview(userId: string, template: string) {
    return cardPages(Object.hasOwn(TEMPLATES, template) ? template : 'klassiek', await this.cardData(userId));
  }

  private async original(p: Photo): Promise<Buffer> {
    const parts: Buffer[] = [];
    for await (const c of await this.media.openAssetReadStream(p.storageKey)) parts.push(Buffer.from(c as Buffer));
    return Buffer.concat(parts);
  }

  private async startSetCard(userId: string, id: string, input: any, fullPrice: number): Promise<Item> {
    const { template, photos } = await this.cardInput(userId, input);
    const price = this.setCardPaid(await this.items(userId)) ? 0 : fullPrice;
    if (price > 0 && (await this.store.balance(userId)) < price) throw new HttpException('Je tegoed is te laag.', 402);
    const data = await this.cardData(userId);
    const files = await Promise.all(photos.map((p) => this.original(p)));
    // Eerst zeker weten dat de kaart echt gemaakt kan worden, dan pas betalen.
    await cardPdf(template, data, files, false);
    const sizes = await Promise.all(files.map(async (f) => {
      const x = await sharp(f).metadata();
      const turned = (x.orientation ?? 1) >= 5;
      return { width: (turned ? x.height : x.width) ?? 1, height: (turned ? x.width : x.height) ?? 1 };
    }));
    const result = { template, photos: photos.map((p) => p.id), dpi: await cardDpi(template, data, sizes) };
    let ok: boolean;
    try {
      ok = await this.store.open({ id, userId, kind: 'setkaart', priceCents: price, input: result, status: 'done', result });
    } catch (e) {
      const twin = await this.store.item(id, userId);
      if (twin) return twin;
      throw e;
    }
    const twin = await this.store.item(id, userId);
    if (!ok && !twin) throw new HttpException('Je tegoed is te laag.', 402);
    return twin!;
  }

  private async lastCard(userId: string): Promise<Item | null> {
    return (await this.store.items(userId)).find((i) => i.kind === 'setkaart' && i.status === 'done' && Array.isArray(i.result?.photos)) ?? null;
  }

  async setCardPdf(userId: string, print: boolean): Promise<{ pdf: Buffer; name: string }> {
    const card = await this.lastCard(userId);
    if (!card) throw new NotFoundException('Er is nog geen setkaart gemaakt.');
    const photos = await this.own(userId, card.result.photos, CARD_PHOTOS, CARD_PHOTOS);
    const data = await this.cardData(userId);
    const pdf = await cardPdf(card.result.template, data, await Promise.all(photos.map((p) => this.original(p))), print);
    return { pdf, name: `setkaart-${data.name.normalize('NFD').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'model'}.pdf` };
  }

  /** Mailt de drukklare kaart naar de drukker. */
  async sendToPrinter(userId: string, body: any, adminId: string) {
    const to = String(body?.email ?? '').trim(), count = Number(body?.count), note = String(body?.note ?? '').trim().slice(0, 1000);
    if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(to)) throw new BadRequestException('Vul het mailadres van de drukker in.');
    if (!Number.isInteger(count) || count < 1 || count > 10_000) throw new BadRequestException('Vul het aantal kaarten in.');
    const card = await this.lastCard(userId);
    if (!card) throw new NotFoundException('Er is nog geen setkaart gemaakt.');
    const { pdf, name } = await this.setCardPdf(userId, true);
    const data = await this.cardData(userId);
    const esc = (v: string) => v.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!).replace(/\n/g, '<br/>');
    const html = `<p>Beste,</p><p>In bijlage vindt u de setkaart van <strong>${esc(data.name)}</strong>. Graag <strong>${count} stuks</strong>.</p>
<ul><li>Formaat: A5 staand, 148 x 210 mm</li><li>Recto verso, full colour</li><li>3 mm afloop rondom, snijkader in de PDF</li><li>Bladzijde 1 is de voorkant, bladzijde 2 de achterkant</li></ul>
${note ? `<p>${esc(note)}</p>` : ''}<p>Met vriendelijke groeten,<br/>Class-Models</p>`;
    const sent: any = await sendHtmlMailDetailed(this.prisma, to, `Drukopdracht setkaart ${data.name}, ${count} stuks`, html, {
      replyTo: 'info@class-models.be',
      attachments: [{ filename: name, content: pdf, contentType: 'application/pdf' }],
    });
    if (!sent || sent.ok === false) throw new BadRequestException(`De mail is niet vertrokken. ${sent?.error ?? ''}`.trim());
    const printed = [...(Array.isArray(card.result.printed) ? card.result.printed : []), { at: new Date().toISOString(), to, count }];
    await this.store.update(card.id, { ...card.result, printed });
    await this.store.saveSettings({ printerEmail: to });
    await this.prisma.auditLog.create({ data: { userId: adminId, action: 'maison_match.drukker', meta: { userId, to, count } } }).catch(() => {});
    return { ok: true };
  }

  // ------------------------------------------------------------------- beheer

  async adminOverview() {
    const items = await this.store.allItems();
    const wallets = await this.store.rows<{ userId: string; balanceCents: number }>('SELECT userId, balanceCents FROM MaisonWallet WHERE balanceCents > 0');
    const [paid] = await this.store.rows<{ n: unknown; total: unknown }>("SELECT COUNT(*) AS n, SUM(amountCents) AS total FROM MaisonPayment WHERE status = 'paid'");
    const ids = [...new Set([...items.map((i) => i.userId), ...wallets.map((w) => w.userId)])];
    const users = await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true, lastName: true, email: true } });
    const assetIds = items.flatMap((i) => (i.kind === 'studio' && i.result?.assetId ? [i.result.assetId] : []));
    const assets = await this.prisma.mediaAsset.findMany({ where: { id: { in: assetIds }, hardDeleted: false }, select: { id: true, thumbKey: true, webpKey: true, storageKey: true } });
    const key = new Map(assets.map((a) => [a.id, { key: a.thumbKey ?? a.webpKey ?? a.storageKey, full: a.webpKey ?? a.storageKey }]));
    return {
      settings: await this.store.settings(),
      ready: Boolean(await this.ai.key()),
      paidCount: Number(paid?.n ?? 0),
      paidCents: Number(paid?.total ?? 0),
      people: users.map((u) => ({
        id: u.id,
        name: [u.firstName, u.lastName].filter(Boolean).join(' ') || u.email,
        email: u.email,
        balance: Number(wallets.find((w) => w.userId === u.id)?.balanceCents ?? 0),
        items: items.filter((i) => i.userId === u.id).map((i) => ({
          id: i.id, kind: i.kind, createdAt: i.createdAt, priceCents: i.priceCents,
          result: i.kind === 'studio' ? { ...i.result, photo: key.get(i.result?.assetId) ?? null } : i.result,
        })),
      })).sort((a, b) => (b.items[0]?.createdAt ?? '').localeCompare(a.items[0]?.createdAt ?? '')),
    };
  }

  async adminCredit(userId: string, cents: unknown, adminId: string) {
    const n = Number(cents);
    if (!Number.isInteger(n) || n === 0 || Math.abs(n) > 50_000) throw new BadRequestException('Ongeldig bedrag.');
    await this.model(userId);
    await this.store.credit(userId, n);
    await this.prisma.auditLog.create({ data: { userId: adminId, action: 'maison_match.credit', meta: { userId, cents: n } } }).catch(() => {});
    return { balance: await this.store.balance(userId) };
  }
}
