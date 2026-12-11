import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import {
  AgendaNotificationService,
  normalizeBelgiumMsisdn,
} from '../agenda/agenda-notifications.service';
import { premiumEffective } from '../auth/permissions.util';
import { isStandaloneEmailHtml } from '../mail/email-layout';
import { appendTrackingPixel, trackingBaseUrl, webPublicBaseUrl, wrapBulkMailHtml } from './bulk-mail-layout';
import type {
  AddBulkListEntryDto,
  BulkCommsPreviewDto,
  BulkCommsSendDto,
  CreateBulkContactListDto,
  ImportBulkListEntriesDto,
  UpdateBulkContactListDto,
} from './dto/bulk-comms.dto';

export type BulkRecipientRow = {
  key: string;
  include: boolean;
  userId?: string;
  listEntryId?: string;
  email?: string;
  phone?: string;
  displayName: string;
  source: 'role' | 'list' | 'adhoc';
  eligible: boolean;
  /** Actief premium-abonnement (voor filters in Assistent). */
  premium?: boolean;
  /** Niet verstuurd: uitgeschreven of dubbel e-mailadres (alleen tonen bij uitschrijving). */
  skipReason?: 'unsubscribed' | 'duplicate';
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/i;

@Injectable()
export class BulkCommsService implements OnModuleInit {
  private readonly log = new Logger(BulkCommsService.name);
  /** Eén verwerker per campagne, ook als Assistent én de server tegelijk process-batch roepen. */
  private readonly campaignLocks = new Map<string, Promise<unknown>>();

  private static backgroundMinRecipients(): number {
    const n = parseInt(process.env.BULK_COMMS_BACKGROUND_MIN || '1', 10);
    return Number.isFinite(n) && n > 0 ? n : 1;
  }

  private static emailDelayMs(): number {
    const n = parseInt(process.env.BULK_EMAIL_DELAY_MS || '400', 10);
    return Number.isFinite(n) && n >= 0 ? n : 400;
  }

  private static emailBatchSize(): number {
    const n = parseInt(process.env.BULK_EMAIL_BATCH_SIZE || '90', 10);
    return Number.isFinite(n) && n > 0 ? n : 90;
  }

  private static emailBatchPauseMs(): number {
    const n = parseInt(process.env.BULK_EMAIL_BATCH_PAUSE_MS || '120000', 10);
    return Number.isFinite(n) && n >= 0 ? n : 120_000;
  }

  private static smtpPoolResetEvery(): number {
    const n = parseInt(process.env.BULK_EMAIL_SMTP_RESET_EVERY || '25', 10);
    return Number.isFinite(n) && n > 0 ? n : 25;
  }

  private static processBatchSize(): number {
    const n = parseInt(process.env.BULK_EMAIL_PROCESS_BATCH_SIZE || '20', 10);
    return Number.isFinite(n) && n > 0 ? Math.min(n, 50) : 20;
  }

  private dtoFromCampaign(c: {
    channel: string;
    subject: string | null;
    bodyHtml: string | null;
    bodySms: string | null;
    listId: string | null;
    roleSlugs: unknown;
    excludedKeys: unknown;
    adhocRecipients?: unknown;
  }): BulkCommsSendDto {
    const slugs = Array.isArray(c.roleSlugs) ? (c.roleSlugs as string[]) : undefined;
    const excluded = Array.isArray(c.excludedKeys) ? (c.excludedKeys as string[]) : undefined;
    const adhocRaw = Array.isArray(c.adhocRecipients)
      ? c.adhocRecipients
      : typeof c.adhocRecipients === 'string'
        ? (() => {
            try {
              const p = JSON.parse(c.adhocRecipients);
              return Array.isArray(p) ? p : [];
            } catch {
              return [];
            }
          })()
        : [];
    const adhoc: { email?: string; phone?: string; displayName?: string }[] = [];
    for (const a of adhocRaw) {
      if (!a || typeof a !== 'object') continue;
      const row = a as Record<string, unknown>;
      adhoc.push({
        email: typeof row.email === 'string' ? row.email : undefined,
        phone: typeof row.phone === 'string' ? row.phone : undefined,
        displayName: typeof row.displayName === 'string' ? row.displayName : undefined,
      });
    }
    return {
      channel: c.channel as 'email' | 'sms',
      subject: c.subject ?? undefined,
      htmlBody: c.bodyHtml ?? undefined,
      smsBody: c.bodySms ?? undefined,
      contactListId: c.listId ?? undefined,
      roleSlugs: slugs?.length ? slugs : undefined,
      excludedKeys: excluded?.length ? excluded : undefined,
      adhoc: adhoc.length ? adhoc : undefined,
    };
  }

  /** Unieke ontvangers (userId eerst) + totaal aantal geslaagde verzendpogingen. */
  private async aggregateUniqueDeliveryStats(campaignId: string, channel: string) {
    const rows = await this.prisma.bulkMessageDelivery.findMany({
      where: { campaignId },
      select: { status: true, email: true, phone: true, userId: true },
    });
    const byRecipient = new Map<string, 'sent' | 'failed' | 'pending'>();
    let totalDeliveredAttempts = 0;
    for (const d of rows) {
      if (d.status === 'sent') totalDeliveredAttempts += 1;
      const key = deliveryRecipientKey(channel, d);
      if (!key) continue;
      const prev = byRecipient.get(key);
      if (prev === 'sent') continue;
      if (d.status === 'sent') byRecipient.set(key, 'sent');
      else if (d.status === 'failed') byRecipient.set(key, 'failed');
      else if (!prev) byRecipient.set(key, 'pending');
    }
    let sent = 0;
    let failed = 0;
    let pending = 0;
    for (const s of byRecipient.values()) {
      if (s === 'sent') sent += 1;
      else if (s === 'failed') failed += 1;
      else pending += 1;
    }
    const uniqueRecipients = byRecipient.size;
    return {
      sent,
      failed,
      pending,
      totalRows: rows.length,
      uniqueRecipients,
      totalDeliveredAttempts,
      duplicateAttempts: Math.max(0, totalDeliveredAttempts - uniqueRecipients),
      extraLogRows: Math.max(0, rows.length - uniqueRecipients),
    };
  }

  /** Eén rij per ontvanger; telt herhaalde pogingen (oude bug of technisch log). */
  private foldDeliveries(
    channel: string,
    rows: Array<{
      id: string;
      displayName: string | null;
      email: string | null;
      phone: string | null;
      status: string;
      sentAt: Date | null;
      openedAt: Date | null;
      openCount: number;
      lastOpenedAt: Date | null;
      clickedAt: Date | null;
      clickCount: number;
      lastClickedAt: Date | null;
      errorMessage: string | null;
      userId: string | null;
      user: {
        id: string;
        email: string;
        firstName: string | null;
        lastName: string | null;
      } | null;
    }>,
  ) {
    type Folded = (typeof rows)[number] & { attemptCount: number; deliveredCount: number };
    const groups = new Map<string, Folded>();
    for (const d of rows) {
      const key = deliveryRecipientKey(channel, d);
      if (!key) continue;
      const prev = groups.get(key);
      if (!prev) {
        groups.set(key, {
          ...d,
          attemptCount: 1,
          deliveredCount: d.status === 'sent' ? 1 : 0,
        });
        continue;
      }
      prev.attemptCount += 1;
      if (d.status === 'sent') {
        prev.deliveredCount += 1;
        prev.status = 'sent';
        if (d.sentAt && (!prev.sentAt || d.sentAt < prev.sentAt)) prev.sentAt = d.sentAt;
        prev.errorMessage = null;
      } else if (prev.status !== 'sent' && d.status === 'failed') {
        prev.status = 'failed';
        prev.errorMessage = prev.errorMessage || d.errorMessage;
      }
      if (!prev.displayName?.trim() && d.displayName?.trim()) prev.displayName = d.displayName;
      if (!prev.phone?.trim() && d.phone?.trim()) prev.phone = d.phone;
      if (!prev.email?.trim() && d.email?.trim()) prev.email = d.email;
      if (d.openCount > prev.openCount) {
        prev.openCount = d.openCount;
        prev.openedAt = d.openedAt;
        prev.lastOpenedAt = d.lastOpenedAt;
      }
      if (d.clickCount > prev.clickCount) {
        prev.clickCount = d.clickCount;
        prev.clickedAt = d.clickedAt;
        prev.lastClickedAt = d.lastClickedAt;
      }
    }
    return [...groups.values()].sort((a, b) => {
      const na = a.displayName || a.user?.lastName || a.phone || a.email || '';
      const nb = b.displayName || b.user?.lastName || b.phone || b.email || '';
      return na.localeCompare(nb, 'nl');
    });
  }

  private async campaignProgress(campaignId: string, extra: Record<string, unknown> = {}) {
    const c = await this.prisma.bulkMessageCampaign.findUnique({
      where: { id: campaignId },
      select: {
        channel: true,
        status: true,
        skippedCount: true,
        targetCount: true,
      },
    });
    if (!c) throw new NotFoundException('Campagne niet gevonden');
    const agg = await this.aggregateUniqueDeliveryStats(campaignId, c.channel);
    await this.prisma.bulkMessageCampaign.update({
      where: { id: campaignId },
      data: { sentCount: agg.sent, failedCount: agg.failed },
    });
    const processed = agg.sent + agg.failed + c.skippedCount;
    const planned = c.targetCount > 0 ? c.targetCount : Math.max(processed, agg.uniqueRecipients);
    const remaining = Math.max(0, planned - processed);
    const duplicateAttempts = agg.duplicateAttempts;
    return {
      campaignId,
      status: c.status,
      sentCount: agg.sent,
      failedCount: agg.failed,
      skippedCount: c.skippedCount,
      pendingCount: agg.pending,
      planned,
      processed,
      remaining,
      deliveryRows: agg.totalRows,
      totalDeliveredAttempts: agg.totalDeliveredAttempts,
      duplicateAttempts,
      done: c.status === 'completed' || (planned > 0 && remaining === 0),
      ...extra,
    };
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: AgendaNotificationService,
  ) {}

  async onModuleInit() {
    const since = new Date(Date.now() - 6 * 60 * 60 * 1000);
    const open = await this.prisma.bulkMessageCampaign.findMany({
      where: { status: { in: ['queued', 'running'] }, createdAt: { gte: since } },
      select: { id: true },
    });
    for (const row of open) this.drainCampaign(row.id);
  }

  private withCampaignLock<T>(campaignId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.campaignLocks.get(campaignId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.campaignLocks.set(
      campaignId,
      prev.then(() => gate),
    );
    return prev.then(fn, fn).finally(() => release());
  }

  private readonly draining = new Set<string>();

  /** Blijft batches draaien tot de campagne klaar is, ook als Elyra Assistent sluit. */
  drainCampaign(campaignId: string) {
    if (this.draining.has(campaignId)) return;
    this.draining.add(campaignId);
    void (async () => {
      let errors = 0;
      for (let i = 0; i < 5000 && errors < 5; i++) {
        try {
          const progress = await this.processCampaignBatch(campaignId);
          if (progress.done) return;
          errors = 0;
        } catch (e) {
          errors++;
          this.log.warn(`Campagne ${campaignId} batchfout ${errors}/5: ${e instanceof Error ? e.message : e}`);
          await new Promise((resolve) => setTimeout(resolve, 5000 * errors));
        }
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
    })().finally(() => this.draining.delete(campaignId));
  }

  rolesForPicker() {
    return this.prisma.role.findMany({
      orderBy: { label: 'asc' },
      select: { slug: true, label: true, _count: { select: { users: true } } },
    });
  }

  listContactLists() {
    return this.prisma.bulkContactList.findMany({
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        description: true,
        createdAt: true,
        _count: { select: { entries: true, campaigns: true } },
      },
    });
  }

  async getContactList(id: string) {
    const list = await this.prisma.bulkContactList.findUnique({
      where: { id },
      include: {
        entries: {
          orderBy: { createdAt: 'asc' },
          include: {
            user: {
              select: {
                id: true,
                email: true,
                phone: true,
                firstName: true,
                lastName: true,
              },
            },
          },
        },
      },
    });
    if (!list) throw new NotFoundException('Lijst niet gevonden');
    return list;
  }

  createContactList(dto: CreateBulkContactListDto, adminUserId: string) {
    return this.prisma.bulkContactList.create({
      data: {
        name: dto.name.trim(),
        description: dto.description?.trim() || null,
        createdById: adminUserId,
      },
    });
  }

  async updateContactList(id: string, dto: UpdateBulkContactListDto) {
    await this.ensureList(id);
    return this.prisma.bulkContactList.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.description !== undefined ? { description: dto.description?.trim() || null } : {}),
      },
    });
  }

  async deleteContactList(id: string) {
    await this.ensureList(id);
    await this.prisma.bulkContactList.delete({ where: { id } });
    return { ok: true };
  }

  async addListEntry(listId: string, dto: AddBulkListEntryDto) {
    await this.ensureList(listId);
    const email = dto.email?.trim() || null;
    const phone = dto.phone?.trim() || null;
    if (!dto.userId && !email && !phone) {
      throw new BadRequestException('Geef een gebruiker, e-mail of gsm op.');
    }
    return this.prisma.bulkContactListEntry.create({
      data: {
        listId,
        userId: dto.userId || null,
        email,
        phone,
        displayName: dto.displayName?.trim() || null,
      },
    });
  }

  async removeListEntry(listId: string, entryId: string) {
    const row = await this.prisma.bulkContactListEntry.findFirst({
      where: { id: entryId, listId },
    });
    if (!row) throw new NotFoundException('Contact niet gevonden');
    await this.prisma.bulkContactListEntry.delete({ where: { id: entryId } });
    return { ok: true };
  }

  async importListEntries(listId: string, dto: ImportBulkListEntriesDto) {
    await this.ensureList(listId);
    const parsed = parseImportLines(dto.text);
    if (!parsed.length) throw new BadRequestException('Geen geldige regels gevonden.');
    const seenEmail = new Set<string>();
    const seenPhone = new Set<string>();
    const unique = parsed.filter((p) => {
      const email = normalizeBulkEmail(p.email);
      const phone = p.phone?.replace(/\s/g, '') || null;
      if (email) {
        if (seenEmail.has(email)) return false;
        seenEmail.add(email);
      } else if (phone) {
        if (seenPhone.has(phone)) return false;
        seenPhone.add(phone);
      }
      return !!(email || phone);
    });
    const created = await this.prisma.bulkContactListEntry.createMany({
      data: unique.map((p) => ({
        listId,
        email: normalizeBulkEmail(p.email) || p.email,
        phone: p.phone,
        displayName: p.displayName,
      })),
    });
    return { imported: created.count, skippedDuplicates: parsed.length - unique.length };
  }

  /** Ontvangers voor verzenden (server-side selectie; geen grote recipients-array nodig). */
  private async recipientsToSend(dto: BulkCommsSendDto): Promise<BulkRecipientRow[]> {
    const rows = await this.resolveRecipients(dto);
    if (dto.excludedKeys?.length) {
      const excluded = new Set(dto.excludedKeys);
      return rows.filter((r) => r.eligible && !excluded.has(r.key));
    }
    if (dto.recipients?.length) {
      const selection = new Map(dto.recipients.map((r) => [r.key, r.include]));
      return rows
        .map((r) => ({
          ...r,
          include: selection.has(r.key) ? selection.get(r.key)! : r.include,
        }))
        .filter((r) => r.include && r.eligible);
    }
    return rows.filter((r) => r.eligible);
  }

  async preview(dto: BulkCommsPreviewDto) {
    const rows = await this.resolveRecipients(dto);
    const selection = new Map((dto.recipients ?? []).map((r) => [r.key, r.include]));
    const withSelection = rows.map((r) => ({
      ...r,
      include: selection.has(r.key) ? selection.get(r.key)! : true,
    }));
    const eligible = withSelection.filter((r) => r.eligible);
    const included = withSelection.filter((r) => r.include && r.eligible);
    const unsubscribed = withSelection.filter((r) => r.skipReason === 'unsubscribed').length;
    return {
      channel: dto.channel,
      recipients: withSelection,
      total: withSelection.length,
      eligible: eligible.length,
      included: included.length,
      unsubscribed,
    };
  }

  /** Start campagne (geen mail) — frontend roept daarna herhaaldelijk process-batch aan. */
  async send(dto: BulkCommsSendDto, adminUserId: string) {
    if (dto.channel === 'email' && (!dto.subject?.trim() || !dto.htmlBody?.trim())) {
      throw new BadRequestException('Onderwerp en inhoud zijn verplicht.');
    }
    if (dto.channel === 'sms' && !dto.smsBody?.trim()) {
      throw new BadRequestException('SMS-tekst is verplicht.');
    }
    if (!dto.roleSlugs?.length && !dto.contactListId?.trim() && !(dto.adhoc?.length)) {
      throw new BadRequestException('Kies rollen, een lijst of handmatige ontvangers.');
    }

    const adhoc = (dto.adhoc ?? [])
      .map((a) => ({
        email: a.email?.trim() || undefined,
        phone: a.phone?.trim() || undefined,
        displayName: a.displayName?.trim() || undefined,
      }))
      .filter((a) => !!(a.email || a.phone));

    const campaign = await this.prisma.bulkMessageCampaign.create({
      data: {
        channel: dto.channel,
        name: dto.name?.trim() || null,
        source: dto.channel === 'sms' ? 'bulksms' : 'smtp',
        subject: dto.channel === 'email' ? dto.subject?.trim() : null,
        bodyHtml: dto.channel === 'email' ? dto.htmlBody?.trim() : null,
        bodySms: dto.channel === 'sms' ? dto.smsBody?.trim() : null,
        listId: dto.contactListId || null,
        roleSlugs: dto.roleSlugs?.length ? dto.roleSlugs : undefined,
        excludedKeys: dto.excludedKeys?.length ? dto.excludedKeys : undefined,
        adhocRecipients: adhoc.length ? adhoc : undefined,
        sentById: adminUserId,
        targetCount: 0,
        status: 'queued',
      },
    });

    // Fallback als Prisma-client de kolom nog niet kent maar MySQL hem wel heeft.
    if (adhoc.length) {
      try {
        await this.prisma.$executeRawUnsafe(
          'UPDATE `BulkMessageCampaign` SET `adhocRecipients` = ? WHERE `id` = ?',
          JSON.stringify(adhoc),
          campaign.id,
        );
      } catch (e) {
        this.log.warn(
          `adhocRecipients opslaan mislukt (kolom ontbreekt?): ${e instanceof Error ? e.message : e}`,
        );
      }
    }

    this.drainCampaign(campaign.id);

    return {
      campaignId: campaign.id,
      background: true as const,
      sent: 0,
      failed: 0,
      skipped: 0,
      total: 0,
      message: 'Verzending gestart. De server verwerkt de wachtrij, ook als je de app sluit.',
    };
  }

  getCampaignStatus(campaignId: string) {
    return this.campaignProgress(campaignId);
  }

  private async loadCampaignForBatch(campaignId: string) {
    const c = await this.prisma.bulkMessageCampaign.findUnique({ where: { id: campaignId } });
    if (!c) throw new NotFoundException('Campagne niet gevonden');
    let adhocRecipients = (c as { adhocRecipients?: unknown }).adhocRecipients;
    if (adhocRecipients == null) {
      try {
        const rows = await this.prisma.$queryRawUnsafe<Array<{ adhocRecipients: unknown }>>(
          'SELECT `adhocRecipients` AS adhocRecipients FROM `BulkMessageCampaign` WHERE `id` = ? LIMIT 1',
          campaignId,
        );
        adhocRecipients = rows[0]?.adhocRecipients ?? null;
      } catch {
        adhocRecipients = null;
      }
    }
    return { ...c, adhocRecipients };
  }

  async processCampaignBatch(campaignId: string, opts?: { retryFailed?: boolean }) {
    return this.withCampaignLock(campaignId, () => this.runProcessCampaignBatch(campaignId, opts));
  }

  private async runProcessCampaignBatch(campaignId: string, opts?: { retryFailed?: boolean }) {
    const c = await this.loadCampaignForBatch(campaignId);
    const dto = this.dtoFromCampaign(c);
    const batchSize = BulkCommsService.processBatchSize();

    if (opts?.retryFailed) {
      return this.processFailedBatch(campaignId, dto, batchSize);
    }

    if (c.status === 'completed') {
      return this.campaignProgress(campaignId, { done: true });
    }

    let all = await this.recipientsToSend(dto);
    if (!all.length) {
      await this.prisma.bulkMessageCampaign.update({
        where: { id: campaignId },
        data: { status: 'completed', targetCount: 0 },
      });
      return this.campaignProgress(campaignId, {
        done: true,
        error: 'Geen ontvangers (controleer groepen of of adhocRecipients is opgeslagen).',
      });
    }

    if (c.targetCount === 0) {
      await this.prisma.bulkMessageCampaign.update({
        where: { id: campaignId },
        data: { targetCount: all.length, status: 'running' },
      });
    } else {
      await this.prisma.bulkMessageCampaign.update({
        where: { id: campaignId },
        data: { status: 'running' },
      });
    }

    const existing = await this.prisma.bulkMessageDelivery.findMany({
      where: { campaignId },
      select: { email: true, phone: true, userId: true },
    });
    const doneKeys = new Set<string>();
    for (const d of existing) {
      const k = deliveryRecipientKey(dto.channel, d);
      if (k) doneKeys.add(k);
    }

    const pending = all.filter((r) => {
      const k = deliveryRecipientKey(dto.channel, r);
      return k && !doneKeys.has(k);
    });

    if (!pending.length) {
      await this.prisma.bulkMessageCampaign.update({
        where: { id: campaignId },
        data: { status: 'completed' },
      });
      return this.campaignProgress(campaignId, { done: true });
    }

    const batch = pending.slice(0, batchSize);
    await this.runCampaignDispatch(campaignId, dto, batch);

    const progress = await this.campaignProgress(campaignId, {
      batchProcessed: batch.length,
    });
    if (progress.done) {
      await this.prisma.bulkMessageCampaign.update({
        where: { id: campaignId },
        data: { status: 'completed' },
      });
    }
    return progress;
  }

  private async processFailedBatch(campaignId: string, dto: BulkCommsSendDto, batchSize: number) {
    const failed = await this.prisma.bulkMessageDelivery.findMany({
      where: { campaignId, status: 'failed' },
      take: batchSize,
      orderBy: { createdAt: 'asc' },
    });
    if (!failed.length) {
      return this.campaignProgress(campaignId, { done: true, retried: 0 });
    }

    await this.prisma.bulkMessageCampaign.update({
      where: { id: campaignId },
      data: { status: 'running' },
    });

    const emailDelay = BulkCommsService.emailDelayMs();
    const subject = dto.subject?.trim()!;
    const htmlRaw = dto.htmlBody?.trim()!;
    const baseUrl = trackingBaseUrl();

    for (const d of failed) {
      const to = d.email?.trim();
      if (!to) continue;
      const token = d.trackingToken || randomUUID();
      const displayName = d.displayName?.trim() || 'Model';
      const html = this.buildBulkEmailHtml(htmlRaw, displayName, token);
      const mail = await this.notifications.sendHtmlMailDetailed(to, subject, html);
      if (mail.ok) {
        await this.prisma.bulkMessageDelivery.update({
          where: { id: d.id },
          data: { status: 'sent', sentAt: new Date(), errorMessage: null },
        });
      } else {
        await this.prisma.bulkMessageDelivery.update({
          where: { id: d.id },
          data: { errorMessage: mail.error?.slice(0, 500) || 'SMTP mislukt' },
        });
      }
      if (emailDelay > 0) await new Promise((res) => setTimeout(res, emailDelay));
    }

    const [sentTotal, failedLeft] = await Promise.all([
      this.prisma.bulkMessageDelivery.count({ where: { campaignId, status: 'sent' } }),
      this.prisma.bulkMessageDelivery.count({ where: { campaignId, status: 'failed' } }),
    ]);
    await this.prisma.bulkMessageCampaign.update({
      where: { id: campaignId },
      data: {
        sentCount: sentTotal,
        failedCount: failedLeft,
        status: failedLeft === 0 ? 'completed' : 'running',
      },
    });

    return this.campaignProgress(campaignId, {
      retried: failed.length,
      retryFailedRemaining: failedLeft,
      done: failedLeft === 0,
    });
  }

  /** Null als een ander proces deze ontvanger al heeft geclaimd (unieke index campaignId + recipientKey). */
  private async claimDelivery(data: {
    campaignId: string;
    recipientKey: string | null;
    userId: string | null;
    email: string | null;
    phone: string | null;
    displayName: string | null;
    trackingToken?: string;
  }) {
    try {
      return await this.prisma.bulkMessageDelivery.create({ data: { ...data, status: 'pending' } });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') return null;
      throw e;
    }
  }

  private async runCampaignDispatch(
    campaignId: string,
    dto: BulkCommsSendDto,
    toSend: BulkRecipientRow[],
  ) {
    let sent = 0;
    let failed = 0;
    let skipped = 0;
    const emailDelay = BulkCommsService.emailDelayMs();

    if (dto.channel === 'email') {
      const subject = dto.subject?.trim();
      const htmlRaw = dto.htmlBody?.trim();
      if (!subject || !htmlRaw) throw new BadRequestException('Onderwerp en inhoud zijn verplicht.');
      const baseUrl = trackingBaseUrl();
      const batchSize = BulkCommsService.emailBatchSize();
      const batchPause = BulkCommsService.emailBatchPauseMs();
      const poolResetEvery = BulkCommsService.smtpPoolResetEvery();
      let sinceBatchPause = 0;

      for (let i = 0; i < toSend.length; i++) {
        const r = toSend[i]!;
        const to = r.email?.trim();
        if (!to) {
          skipped += 1;
          continue;
        }
        if (batchSize > 0 && sinceBatchPause >= batchSize && batchPause > 0) {
          this.log.log(
            `Bulk campagne ${campaignId}: pauze ${batchPause}ms na ${sinceBatchPause} mails (hosting rate limit)`,
          );
          this.notifications.resetSmtpPool();
          await new Promise((res) => setTimeout(res, batchPause));
          sinceBatchPause = 0;
        }
        if (poolResetEvery > 0 && i > 0 && i % poolResetEvery === 0) {
          this.notifications.resetSmtpPool();
        }

        const token = randomUUID();
        const delivery = await this.claimDelivery({
          campaignId,
          recipientKey: deliveryRecipientKey('email', r),
          userId: r.userId || null,
          email: to,
          phone: r.phone || null,
          displayName: r.displayName || null,
          trackingToken: token,
        });
        if (!delivery) continue;
        const html = this.buildBulkEmailHtml(htmlRaw, r.displayName, token);
        const mail = await this.notifications.sendHtmlMailDetailed(to, subject, html);
        await this.prisma.bulkMessageDelivery.update({
          where: { id: delivery.id },
          data: mail.ok
            ? { status: 'sent', sentAt: new Date() }
            : { status: 'failed', errorMessage: mail.error?.slice(0, 500) || 'SMTP-verzending mislukt' },
        });
        if (mail.ok) {
          sent += 1;
          sinceBatchPause += 1;
        } else failed += 1;
        if (emailDelay > 0) await new Promise((res) => setTimeout(res, emailDelay));
        if ((sent + failed + skipped) % 25 === 0) {
          if (skipped) {
            await this.prisma.bulkMessageCampaign.update({
              where: { id: campaignId },
              data: { skippedCount: { increment: skipped } },
            });
          }
          await this.campaignProgress(campaignId);
          sent = 0;
          failed = 0;
          skipped = 0;
        }
      }
      this.notifications.resetSmtpPool();
    } else {
      const text = dto.smsBody?.trim();
      if (!text) throw new BadRequestException('SMS-tekst is verplicht.');
      for (const r of toSend) {
        const msisdn = normalizeBelgiumMsisdn(r.phone);
        if (!msisdn) {
          skipped += 1;
          continue;
        }
        const delivery = await this.claimDelivery({
          campaignId,
          recipientKey: deliveryRecipientKey('sms', { ...r, phone: msisdn }),
          userId: r.userId || null,
          email: r.email || null,
          phone: msisdn,
          displayName: r.displayName || null,
        });
        if (!delivery) continue;
        const smsText = this.personalizeBody(text, r.displayName);
        const ok = await this.notifications.sendConfiguredSms(msisdn, smsText);
        await this.prisma.bulkMessageDelivery.update({
          where: { id: delivery.id },
          data: ok
            ? { status: 'sent', sentAt: new Date() }
            : {
                status: 'failed',
                errorMessage:
                  'SMS niet verstuurd (controleer BulkSMS-gebruikersnaam/wachtwoord in Agenda mail/SMS).',
              },
        });
        if (ok) {
          sent += 1;
          await new Promise((res) => setTimeout(res, 120));
        } else failed += 1;
      }
    }

    if (skipped) {
      await this.prisma.bulkMessageCampaign.update({
        where: { id: campaignId },
        data: { skippedCount: { increment: skipped } },
      });
    }
    await this.campaignProgress(campaignId);

    return { campaignId, sent, failed, skipped, total: toSend.length, background: false as const };
  }

  /**
   * Eén testmail via dezelfde SMTP-laag als bulk, zonder groepen.
   * Verstuurt synchroon en geeft een technische diagnose terug.
   */
  async sendTestMail(
    adminUserId: string,
    input: { email: string; subject: string; htmlBody: string; displayName?: string },
  ) {
    const to = String(input.email || '')
      .trim()
      .toLowerCase();
    const subject = String(input.subject || '').trim();
    const htmlBody = String(input.htmlBody || '').trim();
    if (!EMAIL_RE.test(to)) throw new BadRequestException('Ongeldig e-mailadres.');
    if (!subject || !htmlBody) throw new BadRequestException('Onderwerp en inhoud zijn verplicht.');

    const displayName = String(input.displayName || 'Test').trim() || 'Test';
    const adhoc = [{ email: to, displayName }];
    const campaign = await this.prisma.bulkMessageCampaign.create({
      data: {
        channel: 'email',
        subject: subject.startsWith('[Test]') ? subject : `[Test] ${subject}`,
        bodyHtml: htmlBody,
        bodySms: null,
        listId: null,
        roleSlugs: undefined,
        excludedKeys: undefined,
        adhocRecipients: adhoc,
        sentById: adminUserId,
        targetCount: 1,
        status: 'running',
      },
    });
    try {
      await this.prisma.$executeRawUnsafe(
        'UPDATE `BulkMessageCampaign` SET `adhocRecipients` = ? WHERE `id` = ?',
        JSON.stringify(adhoc),
        campaign.id,
      );
    } catch {
      /* kolom volgt bij ensure op boot */
    }

    const token = randomUUID();
    const delivery = await this.prisma.bulkMessageDelivery.create({
      data: {
        campaignId: campaign.id,
        recipientKey: deliveryRecipientKey('email', { email: to }),
        email: to,
        displayName,
        trackingToken: token,
        status: 'pending',
      },
    });
    const html = this.buildBulkEmailHtml(htmlBody, displayName, token);
    const mail = await this.notifications.sendHtmlMailDetailed(to, campaign.subject!, html);
    await this.prisma.bulkMessageDelivery.update({
      where: { id: delivery.id },
      data: mail.ok
        ? { status: 'sent', sentAt: new Date(), errorMessage: null }
        : { status: 'failed', errorMessage: mail.error?.slice(0, 500) || 'SMTP-verzending mislukt' },
    });
    await this.prisma.bulkMessageCampaign.update({
      where: { id: campaign.id },
      data: {
        status: 'completed',
        sentCount: mail.ok ? 1 : 0,
        failedCount: mail.ok ? 0 : 1,
        targetCount: 1,
      },
    });

    return {
      ok: mail.ok,
      campaignId: campaign.id,
      deliveryId: delivery.id,
      to,
      smtpAccepted: mail.ok,
      deliveryConfirmed: false,
      smtpSource: mail.smtpSource ?? null,
      error: mail.ok ? null : mail.error?.slice(0, 500) || 'SMTP-verzending mislukt',
      diagnosis: {
        connection: mail.ok || !!mail.smtpSource ? 'geprobeerd' : 'mislukt',
        authentication: mail.ok ? 'geslaagd' : mail.error?.includes('wachtwoord') ? 'mislukt' : 'onbekend',
        senderAllowed: mail.ok ? 'ja' : 'onbekend',
        messageAccepted: mail.ok ? 'ja' : 'nee',
        inboxDelivery: 'onbekend (SMTP-acceptatie ≠ inbox)',
      },
      message: mail.ok
        ? 'Mailserver heeft het bericht geaccepteerd. Controleer inbox/spam — aflevering is niet bevestigd.'
        : `Testmail mislukt: ${mail.error || 'onbekende SMTP-fout'}`,
    };
  }

  /**
   * Registreert een sms-campagne die via SIM/Berichten is geopend.
   * Verstuurt zelf niets — alleen geschiedenis + rapport in Assistent.
   */
  async recordSimSms(
    adminUserId: string,
    input: {
      name?: string;
      smsBody: string;
      recipients: { phone?: string; displayName?: string; email?: string }[];
    },
  ) {
    const body = String(input.smsBody || '').trim();
    if (!body) throw new BadRequestException('Sms-tekst ontbreekt');
    const rows: { phone: string; displayName: string; email?: string }[] = [];
    const seen = new Set<string>();
    for (const r of input.recipients ?? []) {
      const phone = normalizeBelgiumMsisdn(String(r.phone || '').trim()) || String(r.phone || '').trim();
      const digits = phone.replace(/\D/g, '');
      if (digits.length < 8 || seen.has(digits)) continue;
      seen.add(digits);
      rows.push({
        phone,
        displayName: String(r.displayName || '').trim() || phone,
        email: r.email?.trim() || undefined,
      });
    }
    if (!rows.length) throw new BadRequestException('Geen geldige gsm-nummers');
    const now = new Date();
    const campaign = await this.prisma.bulkMessageCampaign.create({
      data: {
        channel: 'sms',
        name: input.name?.trim() || 'Sms via SIM',
        source: 'sim',
        bodySms: body,
        sentById: adminUserId,
        targetCount: rows.length,
        sentCount: rows.length,
        failedCount: 0,
        status: 'completed',
      },
    });
    for (const r of rows) {
      const recipientKey = `sms:${r.phone.replace(/\D/g, '')}`;
      await this.prisma.bulkMessageDelivery.create({
        data: {
          campaignId: campaign.id,
          phone: r.phone,
          email: r.email || null,
          displayName: r.displayName,
          status: 'sent',
          sentAt: now,
          recipientKey,
          trackingToken: randomUUID().replace(/-/g, ''),
          errorMessage: 'Via SIM / Berichten (geen leesrapport)',
        },
      });
    }
    return {
      campaignId: campaign.id,
      sent: rows.length,
      source: 'sim' as const,
      note: 'Geen leesrapport bij sms via SIM — alleen wie in Berichten stond en wanneer.',
    };
  }

  /** Compacte maildiagnose voor beheerders (geen geheimen). */
  async mailDiagnose() {
    const queued = await this.prisma.bulkMessageCampaign.count({
      where: { status: { in: ['queued', 'running'] } },
    });
    const lastOk = await this.prisma.bulkMessageDelivery.findFirst({
      where: { status: 'sent' },
      orderBy: { sentAt: 'desc' },
      select: { sentAt: true, email: true, campaignId: true },
    });
    const lastFail = await this.prisma.bulkMessageDelivery.findFirst({
      where: { status: 'failed' },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true, email: true, errorMessage: true, campaignId: true },
    });
    const pending = await this.prisma.bulkMessageDelivery.count({ where: { status: 'pending' } });
    let smtpConfigured = false;
    let smtpHost: string | null = null;
    let smtpFrom: string | null = null;
    try {
      const settings = await this.prisma.$queryRawUnsafe<
        Array<{ smtpHost: string | null; smtpFrom: string | null; smtpUser: string | null; smtpPass: string | null }>
      >(`SELECT smtpHost, smtpFrom, smtpUser, smtpPass FROM ModelIntakeSettings WHERE id = 1 LIMIT 1`);
      const row = settings[0];
      smtpHost = row?.smtpHost?.trim() || process.env.SMTP_HOST || null;
      smtpFrom = row?.smtpFrom?.trim() || process.env.MAIL_FROM || process.env.SMTP_FROM || null;
      const hasUser = !!(row?.smtpUser?.trim() || process.env.SMTP_USER);
      const hasPass = !!(row?.smtpPass?.trim() || process.env.SMTP_PASS);
      smtpConfigured = !!(smtpHost && hasUser && hasPass);
    } catch {
      smtpHost = process.env.SMTP_HOST || null;
      smtpFrom = process.env.MAIL_FROM || process.env.SMTP_FROM || null;
      smtpConfigured = !!(smtpHost && process.env.SMTP_USER && process.env.SMTP_PASS);
    }
    return {
      api: 'ok',
      smtpConfigured,
      smtpHost: smtpHost ? smtpHost.replace(/^(.{2}).*(.{3})$/, '$1…$2') : null,
      smtpFrom,
      campaignsQueuedOrRunning: queued,
      deliveriesPending: pending,
      lastSuccessfulSendAt: lastOk?.sentAt?.toISOString() ?? null,
      lastSuccessfulEmail: lastOk?.email ?? null,
      lastFailedAt: lastFail?.createdAt?.toISOString() ?? null,
      lastFailedEmail: lastFail?.email ?? null,
      lastFailedError: lastFail?.errorMessage?.slice(0, 300) ?? null,
      note: 'SPF/DKIM/DMARC vereisen DNS-controle buiten de API.',
    };
  }

  async listCampaigns(limit = 200) {
    // Campagnes die klaar zijn maar nog op «bezig» staan (bv. na een herstart) afsluiten.
    const open = await this.prisma.bulkMessageCampaign.findMany({
      where: { status: { in: ['queued', 'running'] } },
      select: { id: true, createdAt: true },
      take: 50,
    });
    for (const o of open) {
      const p = await this.campaignProgress(o.id).catch(() => null);
      if (!p || this.draining.has(o.id)) continue;
      const ageMs = Date.now() - o.createdAt.getTime();
      const empty = p.planned === 0 && p.pendingCount === 0;
      if (p.done || (empty && ageMs > 10 * 60_000)) {
        await this.prisma.bulkMessageCampaign.update({ where: { id: o.id }, data: { status: 'completed' } });
      } else if (ageMs > 6 * 3600_000) {
        // Niet automatisch herstarten: als gepauzeerd tonen; «Mislukte opnieuw» / hervatten blijft handmatig.
        await this.prisma.bulkMessageCampaign.update({ where: { id: o.id }, data: { status: 'paused' } });
      }
    }
    const rows = await this.prisma.bulkMessageCampaign.findMany({
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 500),
      select: {
        id: true,
        name: true,
        source: true,
        channel: true,
        subject: true,
        bodyHtml: true,
        bodySms: true,
        sentCount: true,
        failedCount: true,
        skippedCount: true,
        targetCount: true,
        status: true,
        createdAt: true,
        list: { select: { id: true, name: true } },
        sentBy: { select: { id: true, email: true, firstName: true, lastName: true } },
        _count: { select: { deliveries: true } },
      },
    });
    const ids = rows.map((r) => r.id);
    const [opened, clicked] = ids.length
      ? await Promise.all([
          this.prisma.bulkMessageDelivery.groupBy({
            by: ['campaignId'],
            where: { campaignId: { in: ids }, openedAt: { not: null } },
            _count: { _all: true },
          }),
          this.prisma.bulkMessageDelivery.groupBy({
            by: ['campaignId'],
            where: { campaignId: { in: ids }, clickedAt: { not: null } },
            _count: { _all: true },
          }),
        ])
      : [[], []];
    const openedBy = new Map(opened.map((g) => [g.campaignId, g._count._all]));
    const clickedBy = new Map(clicked.map((g) => [g.campaignId, g._count._all]));
    return rows.map((r) => ({ ...r, openedCount: openedBy.get(r.id) ?? 0, clickedCount: clickedBy.get(r.id) ?? 0 }));
  }

  /** Verwijdert verzendingen uit de geschiedenis (leveringen gaan mee via cascade). */
  async deleteCampaigns(ids: string[]) {
    const unique = [...new Set(ids.map((id) => String(id || '').trim()).filter(Boolean))];
    if (!unique.length) throw new BadRequestException('Kies minstens één verzending.');
    const result = await this.prisma.bulkMessageCampaign.deleteMany({ where: { id: { in: unique } } });
    return { deleted: result.count };
  }

  /** Opnieuw proberen in batches (zelfde patroon als verzenden). */
  async retryFailedCampaign(campaignId: string) {
    const c = await this.prisma.bulkMessageCampaign.findUnique({ where: { id: campaignId } });
    if (!c) throw new NotFoundException('Campagne niet gevonden');
    if (c.channel !== 'email') throw new BadRequestException('Alleen e-mailcampagnes.');
    return this.processFailedBatch(campaignId, this.dtoFromCampaign(c), BulkCommsService.processBatchSize());
  }

  async getCampaign(
    id: string,
    deliveriesPage = 1,
    deliveriesTake = 80,
    view: 'unique' | 'all' = 'unique',
  ) {
    const page = Math.max(1, deliveriesPage);
    const take = Math.min(Math.max(deliveriesTake, 1), 200);
    const skip = (page - 1) * take;

    const c = await this.prisma.bulkMessageCampaign.findUnique({
      where: { id },
      include: {
        list: { select: { id: true, name: true } },
        sentBy: { select: { id: true, email: true, firstName: true, lastName: true } },
      },
    });
    if (!c) throw new NotFoundException('Campagne niet gevonden');

    const deliveryInclude = {
      user: {
        select: { id: true, email: true, firstName: true, lastName: true },
      },
    } as const;

    const [rawTotal, opened, clicked] = await Promise.all([
      this.prisma.bulkMessageDelivery.count({ where: { campaignId: id } }),
      this.prisma.bulkMessageDelivery.count({
        where: { campaignId: id, openedAt: { not: null } },
      }),
      this.prisma.bulkMessageDelivery.count({
        where: { campaignId: id, clickedAt: { not: null } },
      }),
    ]);

    let deliveries: Awaited<
      ReturnType<typeof this.prisma.bulkMessageDelivery.findMany<{ include: typeof deliveryInclude }>>
    > | ReturnType<BulkCommsService['foldDeliveries']>;
    let deliveriesTotal: number;

    if (view === 'all') {
      deliveries = await this.prisma.bulkMessageDelivery.findMany({
        where: { campaignId: id },
        orderBy: [{ openedAt: 'desc' }, { sentAt: 'desc' }],
        skip,
        take,
        include: deliveryInclude,
      });
      deliveriesTotal = rawTotal;
    } else {
      const allRows = await this.prisma.bulkMessageDelivery.findMany({
        where: { campaignId: id },
        orderBy: [{ sentAt: 'asc' }, { createdAt: 'asc' }],
        include: deliveryInclude,
      });
      const folded = this.foldDeliveries(c.channel, allRows);
      deliveriesTotal = folded.length;
      deliveries = folded.slice(skip, skip + take);
    }

    const planned = c.targetCount > 0 ? c.targetCount : deliveriesTotal;
    const progress = await this.campaignProgress(id);
    const agg = await this.aggregateUniqueDeliveryStats(id, c.channel);

    return {
      ...c,
      sentCount: agg.sent,
      failedCount: agg.failed,
      deliveriesView: view,
      deliveries,
      deliveriesPage: page,
      deliveriesTake: take,
      deliveriesTotal,
      rawLogRows: rawTotal,
      stats: {
        sent: agg.sent,
        failed: agg.failed,
        pending: agg.pending,
        opened,
        clicked,
        deliveryRows: agg.totalRows,
        rawLogRows: rawTotal,
        totalDeliveredAttempts: agg.totalDeliveredAttempts,
        duplicateAttempts: agg.duplicateAttempts,
        uniqueRecipients: agg.uniqueRecipients,
        planned,
        done: progress.done,
      },
    };
  }

  async recordEmailOpen(token: string, meta: Record<string, unknown>) {
    const delivery = await this.prisma.bulkMessageDelivery.findUnique({
      where: { trackingToken: token },
    });
    if (!delivery) return false;
    const now = new Date();
    const prev = (delivery.openMeta as { opens?: { at: string; userAgent?: string | null; referer?: string | null }[] } | null) ?? {};
    const opens = [...(prev.opens ?? [])];
    opens.push({ at: now.toISOString(), userAgent: (meta.userAgent as string) ?? null, referer: (meta.referer as string) ?? null });
    await this.prisma.bulkMessageDelivery.update({
      where: { id: delivery.id },
      data: {
        openCount: { increment: 1 },
        openedAt: delivery.openedAt ?? now,
        lastOpenedAt: now,
        openMeta: { opens },
      },
    });
    return true;
  }

  /** Registreert een klik en geeft de doel-URL terug — alleen als die link echt in de campagne staat. */
  async recordEmailClick(token: string, url: string, meta: Record<string, unknown>): Promise<string | null> {
    const target = String(url || '').trim();
    if (!/^https?:\/\//i.test(target)) return null;
    const delivery = await this.prisma.bulkMessageDelivery.findUnique({
      where: { trackingToken: token },
      include: { campaign: { select: { bodyHtml: true } } },
    });
    if (!delivery) return null;
    const body = (delivery.campaign?.bodyHtml ?? '').replace(/&amp;/g, '&');
    if (!body.includes(target)) return null;
    const now = new Date();
    const prev = (delivery.clickMeta as { clicks?: { at: string; url: string }[] } | null) ?? {};
    const clicks = [...(prev.clicks ?? []), { at: now.toISOString(), url: target.slice(0, 500) }].slice(-50);
    await this.prisma.bulkMessageDelivery.update({
      where: { id: delivery.id },
      data: {
        clickCount: { increment: 1 },
        clickedAt: delivery.clickedAt ?? now,
        lastClickedAt: now,
        clickMeta: { clicks, userAgent: (meta.userAgent as string) ?? null },
        // Een klik bewijst dat de mail geopend werd (ook als afbeeldingen geblokkeerd zijn).
        openedAt: delivery.openedAt ?? now,
        lastOpenedAt: delivery.lastOpenedAt ?? now,
      },
    });
    return target;
  }

  private async ensureList(id: string) {
    const list = await this.prisma.bulkContactList.findUnique({ where: { id }, select: { id: true } });
    if (!list) throw new NotFoundException('Lijst niet gevonden');
  }

  private async resolveRecipients(dto: BulkCommsPreviewDto): Promise<BulkRecipientRow[]> {
    const hasRoles = (dto.roleSlugs?.length ?? 0) > 0;
    const hasList = !!dto.contactListId?.trim();
    const hasAdhoc = (dto.adhoc?.length ?? 0) > 0;
    if (!hasRoles && !hasList && !hasAdhoc) {
      throw new BadRequestException('Kies rollen, een contactlijst of voeg handmatige ontvangers toe.');
    }

    const map = new Map<string, BulkRecipientRow>();

    if (hasRoles) {
      const users = await this.prisma.user.findMany({
        where: {
          status: 'active',
          roles: { some: { role: { slug: { in: dto.roleSlugs! } } } },
        },
        select: {
          id: true,
          email: true,
          phone: true,
          firstName: true,
          lastName: true,
          isPremium: true,
          premiumUntil: true,
          premiumOverride: true,
        },
      });
      for (const u of users) {
        const key = `user:${u.id}`;
        map.set(key, {
          key,
          include: true,
          userId: u.id,
          email: u.email?.trim() || undefined,
          phone: u.phone?.trim() || undefined,
          displayName: displayNameFromUser(u),
          source: 'role',
          eligible: dto.channel === 'email' ? !!u.email?.trim() : !!u.phone?.trim(),
          premium: premiumEffective(u),
        });
      }
    }

    if (hasList) {
      const list = await this.prisma.bulkContactList.findUnique({
        where: { id: dto.contactListId },
        include: {
          entries: {
            include: {
              user: {
                select: {
                  id: true,
                  email: true,
                  phone: true,
                  firstName: true,
                  lastName: true,
                  isPremium: true,
                  premiumUntil: true,
                  premiumOverride: true,
                },
              },
            },
          },
        },
      });
      if (!list) throw new NotFoundException('Contactlijst niet gevonden');
      for (const e of list.entries) {
        const u = e.user;
        const email = (e.email || u?.email)?.trim() || undefined;
        const phone = (e.phone || u?.phone)?.trim() || undefined;
        const displayName =
          e.displayName?.trim() || (u ? displayNameFromUser(u) : email || phone || 'Contact');
        const key = e.userId ? `user:${e.userId}` : `entry:${e.id}`;
        if (map.has(key)) {
          const existing = map.get(key)!;
          if (!existing.listEntryId) existing.listEntryId = e.id;
          if (u && existing.premium == null) existing.premium = premiumEffective(u);
          continue;
        }
        map.set(key, {
          key,
          include: true,
          userId: e.userId || undefined,
          listEntryId: e.id,
          email,
          phone,
          displayName,
          source: 'list',
          eligible: dto.channel === 'email' ? !!email : !!phone,
          premium: u ? premiumEffective(u) : undefined,
        });
      }
    }

    if (hasAdhoc) {
      dto.adhoc!.forEach((a, i) => {
        const email = a.email?.trim() || undefined;
        const phone = a.phone?.trim() || undefined;
        if (!email && !phone) return;
        const key = `adhoc:${i}`;
        map.set(key, {
          key,
          include: true,
          email,
          phone,
          displayName: a.displayName?.trim() || email || phone || `Ontvanger ${i + 1}`,
          source: 'adhoc',
          eligible: dto.channel === 'email' ? !!email : !!phone,
        });
      });
    }

    return this.finalizeRecipients([...map.values()], dto.channel);
  }

  /** Vervang {{naam}} / {{name}} in bulk-mail of -sms. */
  private personalizeBody(text: string, displayName: string | null | undefined): string {
    const name = displayName?.trim() || 'Model';
    return text.replace(/\{\{\s*(naam|name)\s*\}\}/gi, name);
  }

  private buildBulkEmailHtml(htmlRaw: string, displayName: string | null | undefined, token: string): string {
    const baseUrl = trackingBaseUrl();
    const unsubUrl = `${webPublicBaseUrl()}/uitschrijven?t=${encodeURIComponent(token)}`;
    const body = trackLinks(this.personalizeBody(htmlRaw, displayName), `${baseUrl}/bulk-mail/click/${token}`);
    // Assistent / geïmporteerde templates zijn al een volledige HTML-mail: geen Class-Models-shell eromheen.
    let html: string;
    if (isStandaloneEmailHtml(body)) {
      html = body;
      if (unsubUrl && !/uitschrijven/i.test(html)) {
        const unsub = `<p style="margin:24px 16px;font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#857f74;"><a href="${unsubUrl.replace(/"/g, '&quot;')}" style="color:#857f74;">Uitschrijven van deze e-mails</a></p>`;
        html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, `${unsub}</body>`) : `${html}${unsub}`;
      }
    } else {
      html = wrapBulkMailHtml(body, displayName, unsubUrl);
    }
    return appendTrackingPixel(html, `${baseUrl}/bulk-mail/track/${token}.gif`);
  }

  private async loadUnsubscribedEmails(): Promise<Set<string>> {
    const rows = await this.prisma.bulkMailUnsubscribe.findMany({ select: { email: true } });
    return new Set(rows.map((r) => normalizeBulkEmail(r.email)).filter((x): x is string => !!x));
  }

  private async finalizeRecipients(rows: BulkRecipientRow[], channel: string): Promise<BulkRecipientRow[]> {
    if (channel === 'sms') {
      const seen = new Set<string>();
      const out: BulkRecipientRow[] = [];
      for (const r of rows) {
        const msisdn = normalizeBelgiumMsisdn(r.phone);
        if (!msisdn || seen.has(msisdn)) continue;
        seen.add(msisdn);
        out.push({ ...r, phone: msisdn, eligible: true });
      }
      return out.sort((a, b) => a.displayName.localeCompare(b.displayName, 'nl'));
    }
    const unsub = await this.loadUnsubscribedEmails();
    const seen = new Set<string>();
    const out: BulkRecipientRow[] = [];
    for (const r of rows) {
      const norm = normalizeBulkEmail(r.email);
      if (norm && unsub.has(norm)) {
        out.push({ ...r, eligible: false, include: false, skipReason: 'unsubscribed' });
        continue;
      }
      if (norm && seen.has(norm)) continue;
      if (norm) seen.add(norm);
      out.push(r);
    }
    return out.sort((a, b) => a.displayName.localeCompare(b.displayName, 'nl'));
  }

  async listUnsubscribes(limit = 500) {
    return this.prisma.bulkMailUnsubscribe.findMany({
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 2000),
      include: {
        user: { select: { id: true, email: true, firstName: true, lastName: true } },
      },
    });
  }

  async removeUnsubscribe(id: string) {
    const row = await this.prisma.bulkMailUnsubscribe.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Uitschrijving niet gevonden');
    await this.prisma.bulkMailUnsubscribe.delete({ where: { id } });
    return { ok: true, email: row.email };
  }

  async dedupeContactList(listId: string) {
    await this.ensureList(listId);
    const entries = await this.prisma.bulkContactListEntry.findMany({
      where: { listId },
      orderBy: { createdAt: 'asc' },
    });
    const seenEmail = new Set<string>();
    const seenPhone = new Set<string>();
    const toDelete: string[] = [];
    for (const e of entries) {
      const email = normalizeBulkEmail(e.email);
      const phone = e.phone?.replace(/\s/g, '') || null;
      if (email) {
        if (seenEmail.has(email)) toDelete.push(e.id);
        else seenEmail.add(email);
      } else if (phone) {
        if (seenPhone.has(phone)) toDelete.push(e.id);
        else seenPhone.add(phone);
      }
    }
    if (toDelete.length) {
      await this.prisma.bulkContactListEntry.deleteMany({ where: { id: { in: toDelete } } });
    }
    return { removed: toDelete.length, kept: entries.length - toDelete.length };
  }

  async unsubscribeInfo(token: string) {
    const delivery = await this.prisma.bulkMessageDelivery.findUnique({
      where: { trackingToken: token.trim() },
      select: { email: true, displayName: true },
    });
    if (!delivery?.email?.trim()) throw new NotFoundException('Link ongeldig of verlopen.');
    const email = normalizeBulkEmail(delivery.email);
    if (!email) throw new NotFoundException('Geen e-mail gekoppeld aan deze link.');
    const already = await this.prisma.bulkMailUnsubscribe.findUnique({ where: { email } });
    return {
      emailMasked: maskEmail(email),
      displayName: delivery.displayName?.trim() || null,
      alreadyUnsubscribed: !!already,
    };
  }

  async unsubscribeByToken(token: string) {
    const delivery = await this.prisma.bulkMessageDelivery.findUnique({
      where: { trackingToken: token.trim() },
      select: { email: true, userId: true, displayName: true },
    });
    if (!delivery?.email?.trim()) throw new NotFoundException('Link ongeldig of verlopen.');
    const email = normalizeBulkEmail(delivery.email);
    if (!email) throw new BadRequestException('Geen geldig e-mailadres.');
    await this.prisma.bulkMailUnsubscribe.upsert({
      where: { email },
      create: {
        email,
        userId: delivery.userId,
        displayName: delivery.displayName?.trim() || null,
        source: 'link',
      },
      update: {},
    });
    return { ok: true, emailMasked: maskEmail(email) };
  }
}

function deliveryRecipientKey(
  channel: string,
  row: {
    userId?: string | null;
    email?: string | null;
    phone?: string | null;
    id?: string;
  },
): string | null {
  if (row.userId) return `user:${row.userId}`;
  const contact = bulkRecipientKey(channel, row);
  if (contact) return contact;
  const rawPhone = row.phone?.replace(/\s/g, '') || '';
  if (channel === 'sms' && rawPhone) return `rawphone:${rawPhone}`;
  const e = normalizeBulkEmail(row.email);
  if (channel === 'email' && e) return `email:${e}`;
  return row.id ? `row:${row.id}` : null;
}

function bulkRecipientKey(
  channel: string,
  row: { email?: string | null; phone?: string | null },
): string | null {
  if (channel === 'email') {
    const e = normalizeBulkEmail(row.email);
    return e ? `email:${e}` : null;
  }
  const p = normalizeBelgiumMsisdn(row.phone);
  return p ? `phone:${p}` : null;
}

/** http(s)-links in de mail via de klik-teller laten lopen; mailto/tel/anker blijven ongemoeid. */
function trackLinks(html: string, clickBase: string): string {
  return html.replace(/(<a\b[^>]*?\bhref\s*=\s*)(["'])(https?:\/\/[^"']+)\2/gi, (_m, pre: string, q: string, url: string) => {
    const target = url.replace(/&amp;/g, '&');
    return `${pre}${q}${clickBase}?u=${encodeURIComponent(target)}${q}`;
  });
}

function normalizeBulkEmail(raw: string | null | undefined): string | null {
  const e = raw?.trim().toLowerCase();
  if (!e || !EMAIL_RE.test(e)) return null;
  return e;
}

function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!local || !domain) return '***@***';
  const vis = local.length <= 2 ? '*' : `${local.slice(0, 2)}***`;
  return `${vis}@${domain}`;
}

function displayNameFromUser(u: {
  firstName: string | null;
  lastName: string | null;
  email?: string | null;
}): string {
  const n = [u.firstName, u.lastName].filter(Boolean).join(' ').trim();
  return n || u.email?.trim() || 'Model';
}

function parseImportLines(text: string): { email: string | null; phone: string | null; displayName: string | null }[] {
  const out: { email: string | null; phone: string | null; displayName: string | null }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.includes(';') ? line.split(';').map((p) => p.trim()) : [line];
    let displayName: string | null = null;
    let email: string | null = null;
    let phone: string | null = null;
    for (const p of parts) {
      if (EMAIL_RE.test(p)) email = p;
      else if (/^\+?[\d\s()./-]{8,}$/.test(p)) phone = p.replace(/\s/g, '');
      else if (p && !displayName) displayName = p;
    }
    if (!email && !phone && parts.length === 1) {
      const v = parts[0]!;
      if (EMAIL_RE.test(v)) email = v;
      else if (/^\+?[\d\s()./-]{8,}$/.test(v)) phone = v.replace(/\s/g, '');
    }
    if (email || phone) out.push({ email, phone, displayName });
  }
  return out;
}
