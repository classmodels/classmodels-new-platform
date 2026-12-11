import { AGENDA_DEFAULT_BOOKING_EMAIL_HTML, AGENDA_DEFAULT_BOOKING_UPDATED_EMAIL_HTML } from './agenda-booking-email-template';
import {
  applyAgendaMailPlaceholders,
  buildAgendaMailPlaceholderVars,
  buildCancelReasonBlockHtml,
  coerceOutgoingEmailHtml,
} from './agenda-mail-placeholders';
import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import * as nodemailer from 'nodemailer';
import { resolveSmtpConfig, smtpTransportOptions } from '../mail/mail-smtp-resolve';
import { sendHtmlMailDetailed } from '../mail/send-html-mail';
import {
  MODEL_WORDEN_OFFICE_EMAIL,
  buildModelWordenOfficeMail,
  isModelWordenOfficeCalendar,
  yn,
  type OfficeMailKind,
} from './model-worden-office-mail';
import { PrismaService } from '../prisma/prisma.service';
import { CLASS_MODELS_OFFICE, formatGuestAddressFromFields, googleMapsDirectionsUrl, officeOnlyStaticMapImageUrl } from './class-models-office';
import { fetchTimeoutMs, withFetchTimeout } from './agenda-fetch-timeout';
import { embedRouteMapInEmailHtml, type SmtpInlineAttachment } from './agenda-mail-route-map';

type SmtpAttachment = SmtpInlineAttachment | { filename: string; content: Buffer; contentType?: string };
import { AgendaTravelService } from './agenda-travel.service';
import { isAgendaBookingEnrolled, isGuestIntakeCalendarSlug } from './guest-intake-calendars';
import { formatBulksmsError } from './agenda-phone';
import {
  MODEL_WORDEN_PKG_TARGET_INTAKE,
  MODEL_WORDEN_PKG_TARGET_TESTSHOOT,
  detectModelWordenPackage,
  modelWordenConfirmationIntroHtml,
  modelWordenConfirmationSubject,
  modelWordenExtraBlocksHtml,
  modelWordenFollowupIntroHtml,
  modelWordenFollowupSubject,
  modelWordenReminderIntroHtml,
  modelWordenReminderSubject,
  resolveMailCalendarTitle,
  templateAppliesToBooking,
  type ModelWordenPackage,
} from './model-worden-mail';

export type AgendaConfirmationPayload = {
  toEmail: string | null;
  phone: string | null;
  displayName: string;
  calendarTitle: string;
  dateLabel: string;
  timeLabel: string;
  cancelUrl: string;
  confirmUrl: string;
};

export type AgendaLifecycleTrigger =
  | 'booking_created'
  | 'booking_cancelled'
  | 'booking_confirmed'
  | 'booking_updated'
  | 'reminder'
  | 'followup';

export type DispatchBookingCtx = AgendaConfirmationPayload & {
  calendarSlug: string;
  /** Huidige reserveringsstatus (o.a. voor opvolg-/herinneringssjablonen). */
  bookingStatus?: string;
  bookingId?: string;
  officeAddress?: string;
  distanceLabel?: string;
  mapsDirectionsUrl?: string;
  staticMapImageUrl?: string;
  mapFrom?: { lat: number; lon: number };
  mapTo?: { lat: number; lon: number };
  changeSummaryPlain?: string;
  changeSummaryHtml?: string;
  /** Reden van annulatie — komt in de annulatiemail/SMS terecht. */
  cancelReason?: string;
  /** Gekozen pakket (model-worden). */
  modelWordenPackage?: ModelWordenPackage | null;
};

export type DispatchBookingResult = {
  emailSent: boolean;
  smsSent: boolean;
  /** Laatste SMTP-fout (indien e-mailadres aanwezig maar niet verzonden). */
  emailError?: string;
};

/** Opvolging/herinnering: filter op ingeschreven ja/nee (status `confirmed` = ingeschreven). */
export function templateMatchesEnrollmentFilter(
  filter: string | null | undefined,
  bookingStatus: string | undefined,
): boolean {
  const f = filter?.trim();
  if (!f || f === 'all') return true;
  const status = bookingStatus ?? '';
  const enrolled = isAgendaBookingEnrolled(status);
  if (f === 'enrolled') return enrolled;
  if (f === 'not_enrolled') return !enrolled;
  return true;
}

export function parseSlugList(raw: unknown): string[] {
  if (raw == null) return [];
  let v: unknown = raw;
  if (typeof v === 'string') {
    const t = v.trim();
    if (!t) return [];
    try {
      v = JSON.parse(t) as unknown;
    } catch {
      return [];
    }
  }
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  return [];
}

/** Alleen aangevinkte agenda-slugs in het sjabloon; lege lijst = nergens.
 *  @deprecated gebruik templateAppliesToBooking (pakket-aware).
 */
export function templateAppliesToCalendar(templateSlugsRaw: unknown, calendarSlug: string): boolean {
  return templateAppliesToBooking(templateSlugsRaw, calendarSlug, null);
}

/** Belgische, Nederlandse of Franse GSM → E.164 (+32… / +31… / +33…) voor BulkSMS. */
export function normalizeBelgiumMsisdn(raw: string | null | undefined): string | null {
  if (!raw?.trim()) return null;
  let d = raw.replace(/\s+/g, '').replace(/[^\d+]/g, '');
  if (d.startsWith('00')) d = `+${d.slice(2)}`;
  if (d.startsWith('0') && d.length >= 9) {
    const cc = d.startsWith('07') ? '33' : d.startsWith('06') ? '31' : '32';
    d = `+${cc}${d.slice(1)}`;
  }
  if ((d.startsWith('32') || d.startsWith('31') || d.startsWith('33')) && !d.startsWith('+')) d = `+${d}`;
  if (!d.startsWith('+')) return null;
  if (!/^\+[1-9]\d{7,14}$/.test(d)) return null;
  return d;
}

@Injectable()
export class AgendaNotificationService {
  private readonly log = new Logger(AgendaNotificationService.name);
  private smtpCache: {
    key: string;
    transporter: nodemailer.Transporter;
    from: string;
  } | null = null;

  constructor(
    private prisma: PrismaService,
    private travel: AgendaTravelService,
  ) {}

  /** Voorbeeld-HTML voor admin (zelfde template als echte mail). */
  previewBookingConfirmationHtml(): string {
    return this.buildEmailHtml({
      toEmail: 'voorbeeld@example.com',
      phone: '+32 470 00 00 00',
      displayName: 'Jan Janssens',
      calendarTitle: 'Portfolio afspraak',
      dateLabel: 'dinsdag 13 mei 2026',
      timeLabel: '10:00 – 10:30',
      cancelUrl: 'https://voorbeeld.be/gasten/annuleer?token=demo-token',
      confirmUrl: 'https://voorbeeld.be/gasten/bevestig?token=demo-token',
    });
  }

  /** Zelfde SMTP (`SMTP_HOST`, …). Retourneert false als niet geconfigureerd of geen adres. */
  async sendHtmlMail(to: string, subject: string, html: string): Promise<boolean> {
    const r = await this.sendHtmlMailDetailed(to, subject, html);
    return r.ok;
  }

  /** Met fouttekst (bulk-mail, logging). */
  async sendHtmlMailDetailed(
    to: string,
    subject: string,
    html: string,
  ): Promise<{ ok: boolean; error?: string; smtpSource?: string }> {
    return this.trySendSmtpDetailed(to, subject, html);
  }

  /** Sluit SMTP-pool (na rate limit of na batch bulk-mail). */
  resetSmtpPool(): void {
    const t = this.smtpCache?.transporter;
    this.smtpCache = null;
    if (t) {
      try {
        t.close();
      } catch {
        /* negeer */
      }
    }
  }

  async sendHtmlMailWithAttachments(
    to: string,
    subject: string,
    html: string,
    attachments: { filename: string; content: Buffer }[],
  ): Promise<boolean> {
    return this.trySendSmtp(to, subject, html, attachments);
  }

  /**
   * Actieve sjablonen (offset 0 = meteen). Bij `booking_created` en mislukte/geen sjabloon-mail:
   * standaard bevestigingsmail als fallback.
   */
  async dispatchBookingLifecycle(
    trigger: AgendaLifecycleTrigger,
    ctx: DispatchBookingCtx,
    opts?: { channels?: Array<'email' | 'sms'> },
  ): Promise<DispatchBookingResult> {
    const result: DispatchBookingResult = { emailSent: false, smsSent: false };
    try {
      const rows = await this.prisma.agendaNotificationTemplate.findMany({
        where: { enabled: true, trigger },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      });

      const vars = buildAgendaMailPlaceholderVars(
        {
          displayName: ctx.displayName,
          calendarTitle: ctx.calendarTitle,
          dateLabel: ctx.dateLabel,
          timeLabel: ctx.timeLabel,
          cancelUrl: ctx.cancelUrl,
          confirmUrl: ctx.confirmUrl,
          officeAddress: ctx.officeAddress,
          distanceLabel: ctx.distanceLabel,
          mapsDirectionsUrl: ctx.mapsDirectionsUrl,
          staticMapImageUrl: ctx.staticMapImageUrl,
          changeSummaryPlain: ctx.changeSummaryPlain,
          changeSummaryHtml: ctx.changeSummaryHtml,
          cancelReason: ctx.cancelReason,
        },
        'html',
      );

      const matches = rows.filter(
        (t) =>
          templateAppliesToBooking(t.calendarSlugs, ctx.calendarSlug, {
            pakket: ctx.modelWordenPackage ?? undefined,
          }) && templateMatchesEnrollmentFilter(t.enrollmentFilter, ctx.bookingStatus),
      );

      const dueNow = matches.filter((t) => t.offsetMinutes === 0);
      const deferred = matches.filter((t) => t.offsetMinutes !== 0);
      if (deferred.length) {
        this.log.debug(`${deferred.length} sjabloon(nen) met offset≠0: geplande herinnering volgt later (cron).`);
      }

      let emailSent = false;
      let lastEmailError: string | undefined;
      const emailTemplates = dueNow.filter((x) => x.channel === 'email');
      const sendEmail = !opts?.channels || opts.channels.includes('email');

      // Admin-wijziging: altijd standaardmail met "van … naar …"-blok (betrouwbaarder dan losse sjablonen).
      if (trigger === 'booking_updated' && sendEmail && ctx.toEmail?.trim()) {
        const fallbackOk = await this.sendDefaultBookingUpdated(ctx);
        if (fallbackOk) {
          emailSent = true;
          await this.recordBookingNotificationLog({
            bookingId: ctx.bookingId,
            channel: 'email',
            trigger,
            templateId: null,
            templateName: 'Standaard wijzigingsmail',
            subject: `Afspraak gewijzigd: ${ctx.calendarTitle} — Class Models`,
            recipient: ctx.toEmail.trim(),
            bodyPreview: (ctx.changeSummaryPlain || 'Afspraak gewijzigd').slice(0, 4000),
            sent: true,
          });
        } else {
          lastEmailError = 'SMTP niet geconfigureerd of verzending mislukt';
          await this.recordBookingNotificationLog({
            bookingId: ctx.bookingId,
            channel: 'email',
            trigger,
            templateId: null,
            templateName: 'Standaard wijzigingsmail',
            subject: `Afspraak gewijzigd: ${ctx.calendarTitle} — Class Models`,
            recipient: ctx.toEmail.trim(),
            bodyPreview: ctx.changeSummaryPlain ?? 'Afspraak gewijzigd',
            sent: false,
            errorMessage: lastEmailError,
          });
        }
      } else if (
        trigger === 'booking_created' &&
        ctx.calendarSlug === 'model-worden' &&
        sendEmail &&
        ctx.toEmail?.trim()
      ) {
        /** Model-worden: altijd pakket-specifieke bevestiging (niet generiek admin-sjabloon). */
        const fallbackOk = await this.sendDefaultBookingConfirmation(ctx);
        const subject = modelWordenConfirmationSubject(ctx.modelWordenPackage ?? null);
        if (fallbackOk) {
          emailSent = true;
          await this.recordBookingNotificationLog({
            bookingId: ctx.bookingId,
            channel: 'email',
            trigger,
            templateId: null,
            templateName: 'Bevestiging model worden',
            subject,
            recipient: ctx.toEmail.trim(),
            bodyPreview: `${ctx.calendarTitle} · ${ctx.dateLabel} ${ctx.timeLabel}`.slice(0, 4000),
            sent: true,
          });
        } else {
          lastEmailError = 'SMTP niet geconfigureerd of verzending mislukt';
          await this.recordBookingNotificationLog({
            bookingId: ctx.bookingId,
            channel: 'email',
            trigger,
            templateId: null,
            templateName: 'Bevestiging model worden',
            subject,
            recipient: ctx.toEmail.trim(),
            bodyPreview: ctx.calendarTitle,
            sent: false,
            errorMessage: lastEmailError,
          });
        }
      } else {
      for (const t of emailTemplates) {
        if (!sendEmail) break;
        const to = ctx.toEmail?.trim();
        if (!to) continue;
        const subject =
          applyAgendaMailPlaceholders(t.subject?.trim() || `Melding: ${ctx.calendarTitle}`, vars) ||
          `Melding: ${ctx.calendarTitle}`;
        let bodyTemplate = t.body;
        // Annulatiemail: reden altijd meesturen, ook als het sjabloon de placeholder niet kent.
        if (
          trigger === 'booking_cancelled' &&
          ctx.cancelReason?.trim() &&
          !t.body.includes('cancel_reason')
        ) {
          bodyTemplate = `${t.body}\n${buildCancelReasonBlockHtml(ctx.cancelReason)}`;
        }
        if (
          ctx.calendarSlug === 'model-worden' &&
          (trigger === 'reminder' || trigger === 'followup')
        ) {
          const pkg = ctx.modelWordenPackage ?? null;
          const intro =
            trigger === 'reminder'
              ? modelWordenReminderIntroHtml(pkg)
              : modelWordenFollowupIntroHtml(pkg);
          const extra = modelWordenExtraBlocksHtml(pkg);
          bodyTemplate = `<p style="margin:0 0 16px;text-align:left;">Beste {{client_name}},</p><p style="margin:0 0 16px;text-align:left;">${intro}</p>${extra}\n${bodyTemplate}`;
        }
        const html = coerceOutgoingEmailHtml(applyAgendaMailPlaceholders(bodyTemplate, vars));
        const smtpFast = trigger === 'booking_created';
        const sendResult = await this.sendAgendaEmail(to, subject, html, ctx, {
          smtpFast,
          skipMap: trigger === 'booking_created',
          reliable: trigger === 'booking_created',
        });
        if (sendResult.ok) emailSent = true;
        else {
          lastEmailError = sendResult.error;
          this.log.error(
            `Agenda-mail mislukt (${ctx.calendarSlug}, sjabloon "${t.name}") → ${to}: ${sendResult.error ?? 'onbekend'}`,
          );
        }
        await this.recordBookingNotificationLog({
          bookingId: ctx.bookingId,
          channel: 'email',
          trigger,
          templateId: t.id,
          templateName: t.name,
          subject:
            ctx.calendarSlug === 'model-worden' && trigger === 'reminder'
              ? modelWordenReminderSubject(ctx.modelWordenPackage ?? null)
              : ctx.calendarSlug === 'model-worden' && trigger === 'followup'
                ? modelWordenFollowupSubject(ctx.modelWordenPackage ?? null)
                : subject,
          recipient: to,
          bodyPreview: html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
          sent: sendResult.ok,
          errorMessage: sendResult.ok ? undefined : sendResult.error,
        });
      }
      }

      if (!emailSent && trigger === 'booking_created' && ctx.toEmail?.trim()) {
        if (!emailTemplates.length) {
          this.log.warn(
            `Agenda "${ctx.calendarSlug}": geen actief e-mailsjabloon (offset 0) — standaard bevestigingsmail proberen.`,
          );
        } else {
          this.log.warn(
            `Agenda "${ctx.calendarSlug}": sjabloon-mail mislukt (${lastEmailError ?? 'onbekend'}) — standaard bevestigingsmail proberen.`,
          );
        }
        const fallbackOk = await this.sendDefaultBookingConfirmation(ctx);
        if (fallbackOk) {
          emailSent = true;
          lastEmailError = undefined;
          await this.recordBookingNotificationLog({
            bookingId: ctx.bookingId,
            channel: 'email',
            trigger,
            templateId: null,
            templateName: 'Standaard bevestigingsmail',
            subject: `Bevestiging: ${ctx.calendarTitle} — Class Models`,
            recipient: ctx.toEmail.trim(),
            bodyPreview: `${ctx.calendarTitle} · ${ctx.dateLabel} ${ctx.timeLabel}`.slice(0, 4000),
            sent: true,
          });
        } else if (!lastEmailError) {
          lastEmailError = 'SMTP niet geconfigureerd of verzending mislukt';
          await this.recordBookingNotificationLog({
            bookingId: ctx.bookingId,
            channel: 'email',
            trigger,
            templateId: null,
            templateName: 'Standaard bevestigingsmail',
            subject: `Bevestiging: ${ctx.calendarTitle} — Class Models`,
            recipient: ctx.toEmail.trim(),
            bodyPreview: ctx.calendarTitle,
            sent: false,
            errorMessage: lastEmailError,
          });
        }
      }
      result.emailSent = emailSent;
      result.emailError = emailSent ? undefined : lastEmailError;
      if (!emailSent && trigger === 'booking_created' && ctx.toEmail?.trim()) {
        this.log.error(
          `Geen bevestigingsmail verstuurd voor boeking ${ctx.bookingId ?? '?'} → ${ctx.toEmail}: ${lastEmailError ?? 'onbekend'}`,
        );
      }

      const settings = await this.prisma.agendaMessagingSettings.findUnique({ where: { id: 1 } });
      const buUser = settings?.bulksmsUsername?.trim() || process.env.BULKSMS_USERNAME?.trim();
      const buPass = settings?.bulksmsPassword ?? process.env.BULKSMS_PASSWORD ?? '';

      let smsSent = false;
      const smsTemplates = dueNow.filter((x) => x.channel === 'sms');
      const sendSms = !opts?.channels || opts.channels.includes('sms');
      for (const t of smsTemplates) {
        if (!sendSms) break;
        const msisdn = normalizeBelgiumMsisdn(ctx.phone);
        if (!msisdn) continue;
        let text = applyAgendaMailPlaceholders(
          t.body,
          buildAgendaMailPlaceholderVars(
            {
              displayName: ctx.displayName,
              calendarTitle: ctx.calendarTitle,
              dateLabel: ctx.dateLabel,
              timeLabel: ctx.timeLabel,
              cancelUrl: ctx.cancelUrl,
              confirmUrl: ctx.confirmUrl,
              officeAddress: ctx.officeAddress,
              distanceLabel: ctx.distanceLabel,
              mapsDirectionsUrl: ctx.mapsDirectionsUrl,
              staticMapImageUrl: ctx.staticMapImageUrl,
              changeSummaryPlain: ctx.changeSummaryPlain,
              changeSummaryHtml: ctx.changeSummaryHtml,
              cancelReason: ctx.cancelReason,
            },
            'plain',
          ),
        );
        if (
          trigger === 'booking_cancelled' &&
          ctx.cancelReason?.trim() &&
          !t.body.includes('cancel_reason')
        ) {
          text = `${text} Reden: ${ctx.cancelReason.trim()}`;
        }
        const smsResult = await this.trySendBulksms(buUser, buPass, msisdn, text);
        if (smsResult.ok) smsSent = true;
        await this.recordBookingNotificationLog({
          bookingId: ctx.bookingId,
          channel: 'sms',
          trigger,
          templateId: t.id,
          templateName: t.name,
          recipient: msisdn,
          bodyPreview: text,
          sent: smsResult.ok,
          errorMessage: smsResult.ok ? undefined : smsResult.error ?? 'SMS niet verstuurd.',
        });
      }
      result.smsSent = smsSent;
      if (!smsSent && trigger === 'booking_updated' && sendSms) {
        const msisdn = normalizeBelgiumMsisdn(ctx.phone);
        if (msisdn) {
          const changePart = ctx.changeSummaryPlain?.trim();
          const text = changePart
            ? `Class-Models: uw afspraak "${ctx.calendarTitle}" is gewijzigd. ${changePart}. Nieuwe afspraak: ${ctx.dateLabel} om ${ctx.timeLabel}.`
            : `Class-Models: uw afspraak "${ctx.calendarTitle}" is gewijzigd naar ${ctx.dateLabel} om ${ctx.timeLabel}.`;
          const smsResult = await this.trySendBulksms(buUser, buPass, msisdn, text);
          if (smsResult.ok) {
            smsSent = true;
            result.smsSent = true;
          }
          await this.recordBookingNotificationLog({
            bookingId: ctx.bookingId,
            channel: 'sms',
            trigger,
            templateId: null,
            templateName: 'Standaard wijzigings-SMS',
            recipient: msisdn,
            bodyPreview: text,
            sent: smsResult.ok,
            errorMessage: smsResult.ok ? undefined : smsResult.error ?? 'SMS niet verstuurd.',
          });
        }
      }
      if (!smsSent && trigger === 'booking_created') {
        const msisdn = normalizeBelgiumMsisdn(ctx.phone);
        if (msisdn) {
          if (!smsTemplates.length) {
            const activeSms = rows.filter((t) => t.offsetMinutes === 0 && t.channel === 'sms');
            this.log.warn(
              activeSms.length
                ? `Agenda "${ctx.calendarSlug}": geen SMS-sjabloon van toepassing (${activeSms.length} actief maar deze agenda niet aangevinkt). Vink de agenda aan bij het sjabloon.`
                : `Agenda "${ctx.calendarSlug}": geen actief SMS-sjabloon bij nieuwe boeking (offset 0).`,
            );
          } else {
            this.log.warn(
              `Agenda "${ctx.calendarSlug}": SMS niet verstuurd naar ${msisdn} (BulkSMS-account of API-fout).`,
            );
          }
        } else if (ctx.phone?.trim()) {
          this.log.warn(
            `Agenda "${ctx.calendarSlug}": GSM ongeldig voor SMS (${ctx.phone.trim()}).`,
          );
        }
      }
      return result;
    } catch (e) {
      this.log.error(
        `Agenda "${trigger}" (${ctx.calendarSlug}): melding/SMS-pad gefaald — boeking of actie blijft geldig: ${e instanceof Error ? e.message : String(e)}`,
        e instanceof Error ? e.stack : undefined,
      );
      return result;
    }
  }

  /** Standaard HTML-bevestiging (fallback bij booking_created). */
  async sendDefaultBookingConfirmation(ctx: DispatchBookingCtx): Promise<boolean> {
    const to = ctx.toEmail?.trim();
    if (!to) return false;
    try {
      const isModelWorden = ctx.calendarSlug === 'model-worden';
      const pkg =
        ctx.modelWordenPackage ??
        (isModelWorden
          ? detectModelWordenPackage({ pakket: ctx.calendarTitle })
          : null);
      const subject = isModelWorden
        ? modelWordenConfirmationSubject(pkg)
        : `Bevestiging: ${ctx.calendarTitle} — Class Models`;
      const intro = isModelWorden
        ? modelWordenConfirmationIntroHtml(pkg)
        : 'Uw afspraak is ingepland. Hieronder vindt u de gegevens en knoppen om te annuleren of — op de dag vóór uw bezoek — uw komst te bevestigen.';
      let htmlTemplate = AGENDA_DEFAULT_BOOKING_EMAIL_HTML.replace(
        'Uw afspraak is ingepland. Hieronder vindt u de gegevens en knoppen om te annuleren of — op de dag vóór uw bezoek — uw komst te bevestigen.',
        intro,
      );
      if (isModelWorden) {
        htmlTemplate = htmlTemplate.replace(
          '</p>\n<table role="presentation"',
          `</p>\n${modelWordenExtraBlocksHtml(pkg)}\n<table role="presentation"`,
        );
      }
      const html = coerceOutgoingEmailHtml(
        applyAgendaMailPlaceholders(
          htmlTemplate,
          buildAgendaMailPlaceholderVars(
            {
              displayName: ctx.displayName,
              calendarTitle: ctx.calendarTitle,
              dateLabel: ctx.dateLabel,
              timeLabel: ctx.timeLabel,
              cancelUrl: ctx.cancelUrl,
              confirmUrl: ctx.confirmUrl,
              officeAddress: ctx.officeAddress ?? CLASS_MODELS_OFFICE.fullAddress,
              distanceLabel: ctx.distanceLabel ?? '',
              mapsDirectionsUrl: ctx.mapsDirectionsUrl ?? '',
              staticMapImageUrl: ctx.staticMapImageUrl ?? '',
            },
            'html',
          ),
        ),
      );
      const sendResult = await this.sendAgendaEmail(to, subject, html, ctx, {
        smtpFast: true,
        skipMap: true,
        reliable: true,
      });
      if (!sendResult.ok) {
        this.log.error(
          `Standaard bevestigingsmail mislukt → ${to}: ${sendResult.error ?? 'onbekende fout'}`,
        );
      }
      return sendResult.ok;
    } catch (e) {
      this.log.error(
        `Standaard bevestigingsmail kon niet worden opgebouwd: ${e instanceof Error ? e.message : String(e)}`,
        e instanceof Error ? e.stack : undefined,
      );
      return false;
    }
  }

  /** Standaard HTML bij admin-wijziging (fallback bij booking_updated). */
  async sendDefaultBookingUpdated(ctx: DispatchBookingCtx): Promise<boolean> {
    const to = ctx.toEmail?.trim();
    if (!to) return false;
    try {
      const subject = `Afspraak gewijzigd: ${ctx.calendarTitle} — Class Models`;
      const html = coerceOutgoingEmailHtml(
        applyAgendaMailPlaceholders(
          AGENDA_DEFAULT_BOOKING_UPDATED_EMAIL_HTML,
          buildAgendaMailPlaceholderVars(
            {
              displayName: ctx.displayName,
              calendarTitle: ctx.calendarTitle,
              dateLabel: ctx.dateLabel,
              timeLabel: ctx.timeLabel,
              cancelUrl: ctx.cancelUrl,
              confirmUrl: ctx.confirmUrl,
              officeAddress: ctx.officeAddress ?? CLASS_MODELS_OFFICE.fullAddress,
              distanceLabel: ctx.distanceLabel ?? '',
              mapsDirectionsUrl: ctx.mapsDirectionsUrl ?? '',
              staticMapImageUrl: ctx.staticMapImageUrl ?? '',
              changeSummaryPlain: ctx.changeSummaryPlain,
              changeSummaryHtml: ctx.changeSummaryHtml,
            },
            'html',
          ),
        ),
      );
      const sendResult = await this.sendAgendaEmail(to, subject, html, ctx, {
        smtpFast: false,
        skipMap: false,
        reliable: true,
      });
      if (!sendResult.ok) {
        this.log.error(
          `Standaard wijzigingsmail mislukt → ${to}: ${sendResult.error ?? 'onbekende fout'}`,
        );
      }
      return sendResult.ok;
    } catch (e) {
      this.log.error(
        `Standaard wijzigingsmail kon niet worden opgebouwd: ${e instanceof Error ? e.message : String(e)}`,
        e instanceof Error ? e.stack : undefined,
      );
      return false;
    }
  }

  /** Handmatige bevestigingsmail (admin). */
  async sendBookingConfirmation(p: AgendaConfirmationPayload): Promise<void> {
    await this.sendDefaultBookingConfirmation({
      ...p,
      calendarSlug: '',
      officeAddress: CLASS_MODELS_OFFICE.fullAddress,
    });
  }

  private async trySendBulksms(
    username: string | undefined,
    password: string,
    to: string,
    body: string,
  ): Promise<{ ok: boolean; error?: string }> {
    if (!username?.trim() || !password) {
      return { ok: false, error: 'BulkSMS niet geconfigureerd (gebruikersnaam/wachtwoord).' };
    }
    const auth = Buffer.from(`${username.trim()}:${password}`, 'utf8').toString('base64');
    try {
      const res = await fetch('https://api.bulksms.com/v1/messages', {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          to,
          body: body.slice(0, 640),
          encoding: 'UNICODE',
        }),
      });
      if (!res.ok) {
        const t = await res.text().catch(() => '');
        const err = formatBulksmsError(res.status, t);
        this.log.warn(`BulkSMS HTTP ${res.status}: ${err}`);
        return { ok: false, error: err };
      }
      this.log.log(`BulkSMS verstuurd naar ${to}`);
      return { ok: true };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.log.warn(`BulkSMS mislukt: ${msg}`);
      return { ok: false, error: msg.slice(0, 200) };
    }
  }

  private async getSmtpTransport(): Promise<{
    transporter: nodemailer.Transporter;
    from: string;
  } | null> {
    let cfg: Awaited<ReturnType<typeof resolveSmtpConfig>>;
    try {
      cfg = await resolveSmtpConfig(this.prisma);
    } catch (e) {
      this.log.warn(`SMTP-config lezen mislukt: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
    if (!cfg) return null;
    const key = `${cfg.host}:${cfg.port}:${cfg.user}:${cfg.from}`;
    if (this.smtpCache?.key === key) {
      return { transporter: this.smtpCache.transporter, from: this.smtpCache.from };
    }
    try {
      const rateDelta = parseInt(process.env.SMTP_RATE_DELTA_MS || '1000', 10);
      const rateLimit = parseInt(process.env.SMTP_RATE_LIMIT || '3', 10);
      const transporter = nodemailer.createTransport({
        ...smtpTransportOptions(cfg),
        pool: true,
        maxConnections: 2,
        maxMessages: parseInt(process.env.SMTP_POOL_MAX_MESSAGES || '25', 10) || 25,
        rateDelta: Number.isFinite(rateDelta) && rateDelta > 0 ? rateDelta : 1000,
        rateLimit: Number.isFinite(rateLimit) && rateLimit > 0 ? rateLimit : 3,
      });
      this.smtpCache = { key, transporter, from: cfg.from };
      return { transporter, from: cfg.from };
    } catch (e) {
      this.log.warn(`SMTP-transport ongeldig: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  private smtpErrorMessage(e: unknown): string {
    if (e instanceof Error) return e.message.slice(0, 500);
    return String(e).slice(0, 500);
  }

  private async recordBookingNotificationLog(input: {
    bookingId?: string;
    channel: 'email' | 'sms';
    trigger: AgendaLifecycleTrigger;
    templateId: string | null;
    templateName: string;
    subject?: string;
    recipient?: string;
    bodyPreview?: string;
    sent: boolean;
    errorMessage?: string;
  }): Promise<void> {
    if (!input.bookingId) return;
    try {
      await this.prisma.agendaBookingNotificationLog.create({
        data: {
          bookingId: input.bookingId,
          channel: input.channel,
          trigger: input.trigger,
          templateId: input.templateId,
          templateName: input.templateName,
          subject: input.subject ?? null,
          recipient: input.recipient ?? null,
          bodyPreview: input.bodyPreview?.slice(0, 4000) ?? null,
          sent: input.sent,
          sentAt: input.sent ? new Date() : null,
          errorMessage: input.errorMessage ?? null,
        },
      });
    } catch (e) {
      this.log.warn(
        `Notification log opslaan mislukt (${input.bookingId}): ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  private isSmtpRateOrQuotaError(msg: string): boolean {
    const m = msg.toLowerCase();
    return (
      m.includes('rate') ||
      m.includes('limit') ||
      m.includes('quota') ||
      m.includes('too many') ||
      m.includes('throttl') ||
      m.includes('421') ||
      m.includes('450') ||
      m.includes('452') ||
      m.includes('454') ||
      m.includes('exceeded')
    );
  }

  /** Verstuur agenda-e-mail; bij `reliable` geen SMTP-pool (transactionele mail). */
  private async sendAgendaEmail(
    to: string,
    subject: string,
    html: string,
    ctx: Pick<DispatchBookingCtx, 'staticMapImageUrl' | 'mapFrom' | 'mapTo'>,
    opts?: { smtpFast?: boolean; skipMap?: boolean; reliable?: boolean },
  ): Promise<{ ok: boolean; error?: string }> {
    const prepared = opts?.skipMap
      ? { html, inlineAttachments: [] as SmtpInlineAttachment[] }
      : await embedRouteMapInEmailHtml(html, {
          staticMapImageUrl: ctx.staticMapImageUrl,
          mapFrom: ctx.mapFrom,
          mapTo: ctx.mapTo,
        });

    if (opts?.reliable && prepared.inlineAttachments.length === 0) {
      return sendHtmlMailDetailed(this.prisma, to, subject, prepared.html, {
        fast: opts.smtpFast,
      });
    }

    return this.trySendSmtpDetailed(to, subject, prepared.html, prepared.inlineAttachments, {
      maxAttempts: opts?.smtpFast ? 2 : undefined,
    });
  }

  private async trySendSmtp(
    to: string | null,
    subject: string,
    html: string,
    attachments?: SmtpAttachment[],
  ): Promise<boolean> {
    const r = await this.trySendSmtpDetailed(to, subject, html, attachments);
    return r.ok;
  }

  private async trySendSmtpDetailed(
    to: string | null,
    subject: string,
    html: string,
    attachments?: SmtpAttachment[],
    opts?: { maxAttempts?: number },
  ): Promise<{ ok: boolean; error?: string }> {
    const addr = to?.trim();
    if (!addr) return { ok: false, error: 'Geen e-mailadres' };

    const maxAttempts =
      opts?.maxAttempts ?? (parseInt(process.env.SMTP_SEND_MAX_ATTEMPTS || '5', 10) || 5);
    let lastErr = 'SMTP niet geconfigureerd';

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) {
        const rateBase = opts?.maxAttempts === 2 ? 2000 : parseInt(process.env.SMTP_RATE_LIMIT_RETRY_MS || '8000', 10);
        const waitMs = this.isSmtpRateOrQuotaError(lastErr)
          ? Math.min(120_000, rateBase * Math.pow(2, attempt - 1))
          : 1500 * attempt;
        await new Promise((r) => setTimeout(r, waitMs));
        this.resetSmtpPool();
      }

      const smtp = await this.getSmtpTransport();
      if (!smtp) {
        lastErr = 'SMTP niet geconfigureerd (Admin → E-mail of SMTP_HOST in .env)';
        return { ok: false, error: lastErr };
      }

      try {
        await smtp.transporter.sendMail({
          from: smtp.from,
          to: addr,
          subject,
          html: coerceOutgoingEmailHtml(html),
          ...(attachments?.length
            ? {
                attachments: attachments.map((a) => ({
                  filename: a.filename,
                  content: a.content,
                  ...('cid' in a && a.cid
                    ? {
                        cid: a.cid,
                        contentDisposition: 'inline' as const,
                        contentType: a.contentType ?? 'image/png',
                      }
                    : { contentType: a.contentType ?? 'application/pdf' }),
                })),
              }
            : {}),
        });
        if (attempt > 0) {
          this.log.log(`SMTP retry ${attempt + 1} geslaagd → ${addr}`);
        } else {
          this.log.log(
            attachments?.length
              ? `E-mail met ${attachments.length} bijlage(n) verstuurd naar ${addr}`
              : `E-mail verstuurd naar ${addr}`,
          );
        }
        return { ok: true };
      } catch (e) {
        lastErr = this.smtpErrorMessage(e);
        this.log.warn(`SMTP poging ${attempt + 1}/${maxAttempts} → ${addr}: ${lastErr}`);
        if (!this.isSmtpRateOrQuotaError(lastErr) && attempt >= 1) break;
      }
    }

    return { ok: false, error: lastErr };
  }

  /**
   * Verstuurt herinneringen/opvolging met offset ≠ 0 (bv. −12 uur vóór start).
   * Wordt elke 5 minuten aangeroepen door AgendaReminderScheduler.
   */
  async processScheduledNotifications(): Promise<number> {
    const windowMin = Math.max(
      5,
      parseInt(process.env.AGENDA_REMINDER_WINDOW_MIN || '12', 10) || 12,
    );
    const templates = await this.prisma.agendaNotificationTemplate.findMany({
      where: {
        enabled: true,
        trigger: { in: ['reminder', 'followup'] },
        offsetMinutes: { not: 0 },
      },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
    if (!templates.length) return 0;

    const now = Date.now();
    const bookings = await this.prisma.agendaBooking.findMany({
      where: {
        status: { in: ['pending', 'confirmed', 'acknowledged'] },
        startAt: {
          gte: new Date(now - 7 * 24 * 60 * 60 * 1000),
          lte: new Date(now + 14 * 24 * 60 * 60 * 1000),
        },
      },
      include: {
        slot: { include: { calendar: true } },
      },
    });

    let sentCount = 0;
    for (const template of templates) {
      const offset = template.offsetMinutes;
      if (offset === 0) continue;
      const target = Math.abs(offset);
      const isBefore = offset < 0;

      for (const b of bookings) {
        const cal = b.slot.calendar;
        const fj =
          b.fieldsJson && typeof b.fieldsJson === 'object' && !Array.isArray(b.fieldsJson)
            ? (b.fieldsJson as Record<string, unknown>)
            : null;
        if (!templateAppliesToBooking(template.calendarSlugs, cal.slug, fj)) continue;
        if (!templateMatchesEnrollmentFilter(template.enrollmentFilter, b.status)) continue;

        const already = await this.prisma.agendaBookingNotificationLog.findFirst({
          where: { bookingId: b.id, templateId: template.id },
        });
        if (already) continue;

        const diffMin = (b.startAt.getTime() - now) / 60_000;
        let due = false;
        if (template.trigger === 'reminder' && isBefore) {
          due = diffMin > 0 && diffMin >= target - windowMin && diffMin <= target + windowMin;
        } else if (template.trigger === 'followup' && !isBefore) {
          const sinceStart = -diffMin;
          due = sinceStart >= target - windowMin && sinceStart <= target + windowMin;
        }
        if (!due) continue;

        const ctx = await this.buildDispatchCtxFromBooking(b, cal.slug);
        const ok = await this.sendSingleTemplate(template, template.trigger as AgendaLifecycleTrigger, ctx);
        if (ok) sentCount++;
      }
    }
    return sentCount;
  }

  private async buildDispatchCtxFromBooking(
    b: {
      id: string;
      status: string;
      name: string | null;
      firstname: string | null;
      lastname: string | null;
      email: string | null;
      phone: string | null;
      fieldsJson: unknown;
      cancelToken: string | null;
      startAt: Date;
      endAt: Date;
      slot: {
        startTime: string;
        endTime: string;
        slotDate: Date;
        calendar: { slug: string; title: string; showEndTimeOnPublic: boolean };
      };
    },
    calendarSlug: string,
  ): Promise<DispatchBookingCtx> {
    const cal = b.slot.calendar;
    const hideCancel = process.env.AGENDA_HIDE_CANCEL_LINK === '1';
    const token = b.cancelToken ?? '';
    const webBase = (
      process.env.WEB_PUBLIC_URL ||
      process.env.WEB_APP_URL ||
      process.env.APP_PUBLIC_URL ||
      'https://www.class-models.be'
    ).replace(/\/$/, '');
    const cancelUrl = hideCancel || !token ? '' : `${webBase}/gasten/annuleer?token=${encodeURIComponent(token)}`;
    const confirmUrl = token ? `${webBase}/gasten/bevestig?token=${encodeURIComponent(token)}` : '';

    let dateLabel: string;
    try {
      dateLabel = new Intl.DateTimeFormat('nl-BE', {
        weekday: 'long',
        day: 'numeric',
        month: 'long',
        year: 'numeric',
      }).format(b.slot.slotDate);
    } catch {
      dateLabel = b.slot.slotDate.toISOString().slice(0, 10);
    }
    const st = String(b.slot.startTime ?? '').slice(0, 5);
    const et = String(b.slot.endTime ?? '').slice(0, 5);
    const timeLabel =
      cal.showEndTimeOnPublic === true ? `${st} – ${et}` : st;

    const displayName =
      (b.name ?? '').trim() ||
      [b.firstname, b.lastname].filter(Boolean).join(' ').trim() ||
      'klant';

    const fj =
      b.fieldsJson && typeof b.fieldsJson === 'object' && !Array.isArray(b.fieldsJson)
        ? (b.fieldsJson as Record<string, string>)
        : {};
    const mailCalendarTitle = resolveMailCalendarTitle(cal.slug, cal.title, fj);
    const modelWordenPackage = detectModelWordenPackage(fj);
    const cancelReason = (fj.annulatie_reden ?? '').toString().trim() || undefined;
    const visitorAddress = formatGuestAddressFromFields(fj);
    let distanceLabel = '';
    let mapsDirectionsUrl = visitorAddress ? googleMapsDirectionsUrl(visitorAddress) : '';
    let staticMapImageUrl = '';
    if (visitorAddress) {
      try {
        const t = await withFetchTimeout(
          this.travel.travelInfoForGuestFields(fj),
          fetchTimeoutMs('AGENDA_GEOCODE_TIMEOUT_MS', 5000) + fetchTimeoutMs('AGENDA_ROUTE_TIMEOUT_MS', 5000),
          null,
        );
        if (t) {
          distanceLabel = t.distanceLabel;
          mapsDirectionsUrl = t.mapsDirectionsUrl;
          staticMapImageUrl = t.staticMapImageUrl || officeOnlyStaticMapImageUrl();
          return {
            bookingId: b.id,
            bookingStatus: b.status,
            calendarSlug: cal.slug,
            calendarTitle: mailCalendarTitle,
            modelWordenPackage,
            displayName,
            toEmail: b.email,
            phone: b.phone,
            dateLabel,
            timeLabel,
            cancelUrl,
            confirmUrl,
            officeAddress: CLASS_MODELS_OFFICE.fullAddress,
            distanceLabel,
            mapsDirectionsUrl,
            staticMapImageUrl,
            mapFrom: t.mapFrom,
            mapTo: t.mapTo,
            cancelReason,
          };
        }
      } catch {
        /* route optioneel */
      }
    }

    return {
      bookingId: b.id,
      bookingStatus: b.status,
      calendarSlug: cal.slug,
      calendarTitle: mailCalendarTitle,
      modelWordenPackage,
      displayName,
      toEmail: b.email,
      phone: b.phone,
      dateLabel,
      timeLabel,
      cancelUrl,
      confirmUrl,
      officeAddress: CLASS_MODELS_OFFICE.fullAddress,
      distanceLabel,
      mapsDirectionsUrl,
      staticMapImageUrl,
      cancelReason,
    };
  }

  private async sendSingleTemplate(
    template: {
      id: string;
      name: string;
      channel: string;
      subject: string | null;
      body: string;
    },
    trigger: AgendaLifecycleTrigger,
    ctx: DispatchBookingCtx,
  ): Promise<boolean> {
    const varsHtml = buildAgendaMailPlaceholderVars(
      {
        displayName: ctx.displayName,
        calendarTitle: ctx.calendarTitle,
        dateLabel: ctx.dateLabel,
        timeLabel: ctx.timeLabel,
        cancelUrl: ctx.cancelUrl,
        confirmUrl: ctx.confirmUrl,
        officeAddress: ctx.officeAddress,
        distanceLabel: ctx.distanceLabel,
        mapsDirectionsUrl: ctx.mapsDirectionsUrl,
        staticMapImageUrl: ctx.staticMapImageUrl,
        cancelReason: ctx.cancelReason,
      },
      'html',
    );
    const varsPlain = buildAgendaMailPlaceholderVars(
      {
        displayName: ctx.displayName,
        calendarTitle: ctx.calendarTitle,
        dateLabel: ctx.dateLabel,
        timeLabel: ctx.timeLabel,
        cancelUrl: ctx.cancelUrl,
        confirmUrl: ctx.confirmUrl,
        officeAddress: ctx.officeAddress,
        distanceLabel: ctx.distanceLabel,
        mapsDirectionsUrl: ctx.mapsDirectionsUrl,
        staticMapImageUrl: ctx.staticMapImageUrl,
        cancelReason: ctx.cancelReason,
      },
      'plain',
    );

    if (template.channel === 'email') {
      const to = ctx.toEmail?.trim();
      if (!to) return false;
      const subject =
        applyAgendaMailPlaceholders(template.subject?.trim() || `Herinnering: ${ctx.calendarTitle}`, varsPlain) ||
        `Herinnering: ${ctx.calendarTitle}`;
      const html = coerceOutgoingEmailHtml(applyAgendaMailPlaceholders(template.body, varsHtml));
      const result = await this.sendAgendaEmail(to, subject, html, ctx);
      await this.recordBookingNotificationLog({
        bookingId: ctx.bookingId,
        channel: 'email',
        trigger,
        templateId: template.id,
        templateName: template.name,
        subject,
        recipient: to,
        bodyPreview: html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
        sent: result.ok,
        errorMessage: result.ok ? undefined : result.error,
      });
      return result.ok;
    }

    if (template.channel === 'sms') {
      const msisdn = normalizeBelgiumMsisdn(ctx.phone);
      if (!msisdn) return false;
      const settings = await this.prisma.agendaMessagingSettings.findUnique({ where: { id: 1 } });
      const buUser = settings?.bulksmsUsername?.trim() || process.env.BULKSMS_USERNAME?.trim();
      const buPass = settings?.bulksmsPassword ?? process.env.BULKSMS_PASSWORD ?? '';
      const text = applyAgendaMailPlaceholders(template.body, varsPlain);
      const smsResult = await this.trySendBulksms(buUser, buPass, msisdn, text);
      await this.recordBookingNotificationLog({
        bookingId: ctx.bookingId,
        channel: 'sms',
        trigger,
        templateId: template.id,
        templateName: template.name,
        recipient: msisdn,
        bodyPreview: text,
        sent: smsResult.ok,
        errorMessage: smsResult.ok ? undefined : smsResult.error ?? 'SMS niet verstuurd.',
      });
      return smsResult.ok;
    }

    return false;
  }

  private buildEmailHtml(p: AgendaConfirmationPayload): string {
    return applyAgendaMailPlaceholders(
      AGENDA_DEFAULT_BOOKING_EMAIL_HTML,
      buildAgendaMailPlaceholderVars(
        {
          displayName: p.displayName,
          calendarTitle: p.calendarTitle,
          dateLabel: p.dateLabel,
          timeLabel: p.timeLabel,
          cancelUrl: p.cancelUrl,
          confirmUrl: p.confirmUrl,
        },
        'html',
      ),
    );
  }

  /** BulkSMS via geconfigureerde account (DB of env), o.a. bulk-backoffice. */
  async sendConfiguredSms(toPhone: string | null | undefined, body: string): Promise<boolean> {
    const msisdn = normalizeBelgiumMsisdn(toPhone);
    if (!msisdn || !body.trim()) return false;
    const settings = await this.prisma.agendaMessagingSettings.findUnique({ where: { id: 1 } });
    const buUser = settings?.bulksmsUsername?.trim() || process.env.BULKSMS_USERNAME?.trim();
    const buPass = settings?.bulksmsPassword ?? process.env.BULKSMS_PASSWORD ?? '';
    return this.trySendBulksms(buUser, buPass, msisdn, body.trim()).then((r) => r.ok);
  }

  /** Admin: annulatie melden naar model/bezoeker (optioneel e-mail en/of SMS). */
  async notifyBookingCancelled(bookingId: string, opts: { email?: boolean; sms?: boolean }) {
    const channels: Array<'email' | 'sms'> = [];
    if (opts.email) channels.push('email');
    if (opts.sms) channels.push('sms');
    if (!channels.length) return { emailSent: false, smsSent: false };

    const b = await this.prisma.agendaBooking.findUnique({
      where: { id: bookingId },
      include: { slot: { include: { calendar: true } } },
    });
    if (!b) return { emailSent: false, smsSent: false };

    const ctx = await this.buildDispatchCtxFromBooking(b, b.slot.calendar.slug);
    return this.dispatchBookingLifecycle('booking_cancelled', ctx, { channels });
  }

  /** Kopie naar inschrijving@class-models.be bij model-worden inschrijving of annulatie. */
  async sendModelWordenOfficeCopy(bookingId: string, kind: OfficeMailKind): Promise<void> {
    const b = await this.prisma.agendaBooking.findUnique({
      where: { id: bookingId },
      include: { slot: true, calendar: { select: { slug: true, title: true } } },
    });
    if (!b || !isModelWordenOfficeCalendar(b.calendar.slug)) return;

    const fj =
      b.fieldsJson && typeof b.fieldsJson === 'object' && !Array.isArray(b.fieldsJson)
        ? (b.fieldsJson as Record<string, unknown>)
        : {};
    const str = (key: string) => String(fj[key] ?? '').trim();
    const strAny = (...keys: string[]) => {
      for (const key of keys) {
        const v = str(key);
        if (v) return v;
      }
      return '';
    };
    const pkg =
      str('pakket') ||
      (b.calendar.slug === 'gratis-fotoshoot'
        ? 'Gratis testshoot + intake-gesprek'
        : b.calendar.slug === 'intake-gesprek'
          ? 'Alleen intake-gesprek'
          : b.calendar.title);
    const ymd = b.slot.slotDate.toISOString().slice(0, 10);
    const appointmentLabel = new Intl.DateTimeFormat('nl-BE', {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'Europe/Brussels',
    }).format(new Date(`${ymd}T12:00:00`));
    const stamp = (d: Date | null | undefined) =>
      d
        ? new Intl.DateTimeFormat('nl-BE', {
            dateStyle: 'full',
            timeStyle: 'short',
            timeZone: 'Europe/Brussels',
          }).format(d)
        : '';
    const birthYear = str('geboortejaar') || str('geboortedatum').slice(0, 4);
    const birthNum = Number.parseInt(birthYear, 10);
    const minor = Number.isFinite(birthNum) && new Date().getFullYear() - birthNum < 18;
    const parentName =
      str('ouder_naam') ||
      [str('ouder_naam_vader'), str('ouder_naam_moeder')].filter(Boolean).join(' / ');
    const parentPhone =
      str('ouder_gsm') ||
      [str('ouder_gsm_vader'), str('ouder_gsm_moeder')].filter(Boolean).join(' / ');

    const { subject, html } = buildModelWordenOfficeMail({
      kind,
      packageLabel: pkg,
      appointmentLabel,
      timeLabel: `${b.slot.startTime.slice(0, 5)} – ${b.slot.endTime.slice(0, 5)}`,
      registeredAtLabel: stamp(b.createdAt),
      cancelledAtLabel: kind === 'cancelled' ? stamp(b.cancelledAt ?? new Date()) : null,
      firstName: (b.firstname || str('voornaam')).trim(),
      lastName: (b.lastname || str('achternaam') || str('familienaam')).trim(),
      email: (b.email || str('email')).trim(),
      phone: (b.phone || str('telefoon') || str('gsm')).trim(),
      street: strAny('straat', 'adres', 'address', 'straatnaam', 'street'),
      number: strAny('nr', 'huisnummer', 'huisnr', 'number'),
      postcode: strAny('postcode', 'zip', 'post_code'),
      city: strAny('gemeente', 'plaats', 'woonplaats', 'city'),
      birthYear,
      student: yn(fj.student),
      livesAtHome: yn(fj.thuiswonend),
      minor,
      parentName,
      parentPhone,
      cancelReason: str('annulatie_reden'),
      wantsNewAppointment: yn(fj.annulatie_nieuwe_afspraak_gewenst),
    });

    const sent = await sendHtmlMailDetailed(this.prisma, MODEL_WORDEN_OFFICE_EMAIL, subject, html, {
      fast: true,
    });
    if (!sent.ok) {
      this.log.warn(`Kopie inschrijving niet verstuurd (${kind}, ${bookingId}): ${sent.error ?? 'onbekend'}`);
    }
  }

  /** Admin: wijziging melden naar model/bezoeker (optioneel e-mail en/of SMS). */
  async notifyBookingUpdated(
    bookingId: string,
    opts: { email?: boolean; sms?: boolean; changeSummaryPlain?: string; changeSummaryHtml?: string },
  ) {
    const channels: Array<'email' | 'sms'> = [];
    if (opts.email) channels.push('email');
    if (opts.sms) channels.push('sms');
    if (!channels.length) return { emailSent: false, smsSent: false };

    const b = await this.prisma.agendaBooking.findUnique({
      where: { id: bookingId },
      include: { slot: { include: { calendar: true } } },
    });
    if (!b) return { emailSent: false, smsSent: false };

    const ctx = await this.buildDispatchCtxFromBooking(b, b.slot.calendar.slug);
    ctx.changeSummaryPlain = opts.changeSummaryPlain;
    ctx.changeSummaryHtml = opts.changeSummaryHtml;
    return this.dispatchBookingLifecycle('booking_updated', ctx, { channels });
  }

  /** Demo-context voor testmails (voorbeeldwaarden; type volgt het sjabloon). */
  private buildDemoDispatchCtx(opts?: {
    calendarTitle?: string;
    calendarSlug?: string;
    modelWordenPackage?: ModelWordenPackage | null;
  }): DispatchBookingCtx {
    return {
      toEmail: null,
      phone: '+32 470 00 00 00',
      displayName: 'Jan Janssens (TEST)',
      calendarTitle: opts?.calendarTitle?.trim() || 'Voorbeeld afspraak',
      calendarSlug: opts?.calendarSlug?.trim() || 'test',
      dateLabel: 'dinsdag 13 mei 2026',
      timeLabel: '10:00 – 10:30',
      cancelUrl: 'https://www.class-models.be/gasten/annuleer?token=demo-token',
      confirmUrl: 'https://www.class-models.be/gasten/bevestig?token=demo-token',
      officeAddress: CLASS_MODELS_OFFICE.fullAddress,
      distanceLabel: 'ca. 12 km',
      cancelReason: 'Voorbeeldreden van annulatie (testmail)',
      modelWordenPackage: opts?.modelWordenPackage ?? null,
    };
  }

  /**
   * Bepaal demotitel/slug voor een testmail op basis van sjabloon-agenda’s + naam.
   * (Vroeger stond overal hardcoded «Portfolio afspraak».)
   */
  private resolveDemoCalendarForTemplate(
    template: { name: string; calendarSlugs: unknown },
    titleBySlug: Map<string, string>,
  ): { calendarTitle: string; calendarSlug: string; modelWordenPackage: ModelWordenPackage | null } {
    const slugs = parseSlugList(template.calendarSlugs);
    const name = template.name.toLowerCase();

    if (slugs.includes(MODEL_WORDEN_PKG_TARGET_TESTSHOOT) || slugs.includes('gratis-fotoshoot')) {
      return {
        calendarTitle: 'Gratis testshoot + intake-gesprek',
        calendarSlug: 'model-worden',
        modelWordenPackage: 'testshoot_intake',
      };
    }
    if (slugs.includes(MODEL_WORDEN_PKG_TARGET_INTAKE) || slugs.includes('intake-gesprek')) {
      return {
        calendarTitle: 'Alleen intake-gesprek',
        calendarSlug: 'model-worden',
        modelWordenPackage: 'intake_only',
      };
    }
    if (slugs.includes('model-worden') || slugs.includes('casting')) {
      return {
        calendarTitle: 'Model worden',
        calendarSlug: 'model-worden',
        modelWordenPackage: null,
      };
    }

    for (const slug of slugs) {
      const title = titleBySlug.get(slug);
      if (title) {
        return { calendarTitle: title, calendarSlug: slug, modelWordenPackage: null };
      }
    }

    if (/portfolio/i.test(name)) {
      return {
        calendarTitle: titleBySlug.get('portfolio') || 'Portfolio afspraak',
        calendarSlug: 'portfolio',
        modelWordenPackage: null,
      };
    }
    if (/opleiding/i.test(name)) {
      return {
        calendarTitle: titleBySlug.get('opleiding') || 'Opleiding afspraak',
        calendarSlug: 'opleiding',
        modelWordenPackage: null,
      };
    }
    if (/fotoshoot|testshoot|foto/i.test(name)) {
      return {
        calendarTitle: 'Gratis testshoot + intake-gesprek',
        calendarSlug: 'model-worden',
        modelWordenPackage: 'testshoot_intake',
      };
    }
    if (/intake|model worden|casting/i.test(name)) {
      return {
        calendarTitle: 'Alleen intake-gesprek',
        calendarSlug: 'model-worden',
        modelWordenPackage: 'intake_only',
      };
    }

    return {
      calendarTitle: 'Voorbeeld afspraak',
      calendarSlug: 'test',
      modelWordenPackage: null,
    };
  }

  /** Render één sjabloon naar onderwerp + HTML (testmail; SMS-sjabloon als platte tekst). */
  private renderTemplateForTest(
    template: { channel: string; name: string; subject: string | null; body: string },
    ctx: DispatchBookingCtx,
  ): { subject: string; html: string } {
    const varsHtml = buildAgendaMailPlaceholderVars(
      {
        displayName: ctx.displayName,
        calendarTitle: ctx.calendarTitle,
        dateLabel: ctx.dateLabel,
        timeLabel: ctx.timeLabel,
        cancelUrl: ctx.cancelUrl,
        confirmUrl: ctx.confirmUrl,
        officeAddress: ctx.officeAddress,
        distanceLabel: ctx.distanceLabel,
        mapsDirectionsUrl: ctx.mapsDirectionsUrl,
        staticMapImageUrl: ctx.staticMapImageUrl,
        cancelReason: ctx.cancelReason,
      },
      'html',
    );
    if (template.channel === 'sms') {
      const varsPlain = buildAgendaMailPlaceholderVars(
        {
          displayName: ctx.displayName,
          calendarTitle: ctx.calendarTitle,
          dateLabel: ctx.dateLabel,
          timeLabel: ctx.timeLabel,
          cancelUrl: ctx.cancelUrl,
          confirmUrl: ctx.confirmUrl,
          officeAddress: ctx.officeAddress,
          distanceLabel: ctx.distanceLabel,
          mapsDirectionsUrl: ctx.mapsDirectionsUrl,
          staticMapImageUrl: ctx.staticMapImageUrl,
          cancelReason: ctx.cancelReason,
        },
        'plain',
      );
      const text = applyAgendaMailPlaceholders(template.body, varsPlain);
      const esc = (s: string) =>
        s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      return {
        subject: `[TEST – SMS-sjabloon] ${template.name}`,
        html: coerceOutgoingEmailHtml(
          `<p style="margin:0 0 12px;">Inhoud van het SMS-sjabloon «${esc(template.name)}» (als test per e-mail):</p><pre style="white-space:pre-wrap;font-family:inherit;background:#f4f4f5;border:1px solid #e4e4e7;border-radius:6px;padding:12px;">${esc(text)}</pre>`,
        ),
      };
    }
    const subject =
      applyAgendaMailPlaceholders(template.subject?.trim() || `Melding: ${ctx.calendarTitle}`, varsHtml) ||
      `Melding: ${ctx.calendarTitle}`;
    return {
      subject: `[TEST] ${subject}`,
      html: coerceOutgoingEmailHtml(applyAgendaMailPlaceholders(template.body, varsHtml)),
    };
  }

  /** Admin: verstuur geselecteerde sjablonen als testmail (voorbeeldgegevens) naar één adres. */
  async adminSendTestTemplates(
    templateIds: string[],
    to: string,
  ): Promise<{ results: { templateId: string; name: string; sent: boolean; error?: string }[] }> {
    const addr = to.trim();
    if (!addr || !addr.includes('@')) throw new BadRequestException('Geef een geldig e-mailadres op.');
    if (!templateIds.length) throw new BadRequestException('Selecteer minstens één sjabloon.');
    const rows = await this.prisma.agendaNotificationTemplate.findMany({
      where: { id: { in: templateIds } },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
    if (!rows.length) throw new NotFoundException('Geen sjablonen gevonden.');
    const calendars = await this.prisma.agendaCalendar.findMany({
      select: { slug: true, title: true },
    });
    const titleBySlug = new Map(calendars.map((c) => [c.slug, c.title]));
    const results: { templateId: string; name: string; sent: boolean; error?: string }[] = [];
    for (const t of rows) {
      const demo = this.resolveDemoCalendarForTemplate(t, titleBySlug);
      const ctx = this.buildDemoDispatchCtx(demo);
      const { subject, html } = this.renderTemplateForTest(t, ctx);
      const r = await this.trySendSmtpDetailed(addr, subject, html);
      results.push({ templateId: t.id, name: t.name, sent: r.ok, error: r.ok ? undefined : r.error });
    }
    return { results };
  }

  /** Admin: verstuur een sjabloon naar (het e-mailadres van) een specifieke afspraak. */
  async adminSendTemplateToBooking(
    bookingId: string,
    templateId: string,
    toOverride?: string,
  ): Promise<{ sent: boolean; to: string; error?: string }> {
    const template = await this.prisma.agendaNotificationTemplate.findUnique({
      where: { id: templateId },
    });
    if (!template) throw new NotFoundException('Sjabloon niet gevonden.');
    const b = await this.prisma.agendaBooking.findUnique({
      where: { id: bookingId },
      include: { slot: { include: { calendar: true } } },
    });
    if (!b) throw new NotFoundException('Afspraak niet gevonden.');
    const to = (toOverride?.trim() || b.email?.trim()) ?? '';
    if (!to || !to.includes('@')) {
      throw new BadRequestException('Geen geldig e-mailadres (afspraak heeft geen e-mail; geef zelf een adres op).');
    }
    const ctx = await this.buildDispatchCtxFromBooking(b, b.slot.calendar.slug);
    const { subject, html } = this.renderTemplateForTest(template, ctx);
    // Geen [TEST]-prefix bij verzending naar een echte afspraak met sjabloon-onderwerp.
    const realSubject =
      template.channel === 'sms' ? subject : subject.replace(/^\[TEST\] /, '');
    const r = await this.sendAgendaEmail(to, realSubject, html, ctx, { reliable: true });
    await this.recordBookingNotificationLog({
      bookingId: b.id,
      channel: 'email',
      trigger: (template.trigger as AgendaLifecycleTrigger) ?? 'booking_created',
      templateId: template.id,
      templateName: `${template.name} (handmatig verstuurd)`,
      subject: realSubject,
      recipient: to,
      bodyPreview: html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
      sent: r.ok,
      errorMessage: r.ok ? undefined : r.error,
    });
    return { sent: r.ok, to, error: r.ok ? undefined : r.error };
  }
}
