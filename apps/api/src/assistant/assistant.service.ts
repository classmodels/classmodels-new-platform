import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../prisma/prisma.service';
import { checkRoute } from './assistant.routes';
import { AssistantStore } from './assistant.store';

type Event = { id: string; kind: string; at: string; title: string; text: string; page: string };

const BRUSSELS = 'Europe/Brussels';
const when = (d: Date) =>
  new Intl.DateTimeFormat('nl-BE', { timeZone: BRUSSELS, weekday: 'short', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }).format(d);
const fullName = (u: { firstName?: string | null; lastName?: string | null; email?: string | null } | null) =>
  [u?.firstName, u?.lastName].filter(Boolean).join(' ').trim() || u?.email || 'Onbekend';
const bookingName = (b: { name?: string | null; firstname?: string | null; lastname?: string | null; email?: string | null }) =>
  [b.firstname, b.lastname].filter(Boolean).join(' ').trim() || b.name || b.email || 'Onbekend';
const MODEL_ROLES = ['model', 'newface', 'tryout', 'inactief'];
const CANCELLED = ['cancelled', 'cancelled_cm', 'geannuleerd'];
const day = 86_400_000;

@Injectable()
export class AssistantService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly store: AssistantStore,
  ) {}

  // ------------------------------------------------------------- doorgeven

  /** Geeft een aanvraag door aan de bestaande backsite, met dezelfde controles als in de browser. */
  async call(link: { id: string; userId: string }, input: { method?: string; path?: string; query?: Record<string, unknown>; body?: unknown; requestId?: string }) {
    const method = String(input.method || 'GET').toUpperCase();
    const route = checkRoute(method, String(input.path || ''), input.body);
    if (!route) throw new ForbiddenException('De assistent mag dit niet.');
    let requestKey: string | null = null;
    if (route.write) {
      const id = String(input.requestId || '');
      if (!/^[A-Za-z0-9_-]{8,80}$/.test(id)) throw new BadRequestException('requestId ontbreekt.');
      requestKey = `${link.id}:${id}`;
      const old = await this.store.begin(requestKey);
      if (old) {
        if (old.status === 'running') throw new ConflictException('Deze opdracht is al bezig. Kijk eerst na of ze gelukt is.');
        return { status: old.httpStatus ?? 200, data: old.result ? JSON.parse(old.result) : null, repeated: true };
      }
    }
    const { status, data } = await this.backsite(link.userId, method, route.path, input.query, input.body);
    const ok = status < 400;
    if (requestKey) await this.store.finish(requestKey, status, data);
    // De backsite verstuurt een mailing in stukjes, aangedreven door de browser. Hier doet de server dat zelf.
    const campaign = route.path === 'admin/comms/send' && ok ? (data as { campaignId?: string } | null)?.campaignId : undefined;
    if (campaign) void this.drive(link.userId, campaign);
    if (route.write && ok) {
      await this.prisma.auditLog
        .create({ data: { userId: link.userId, action: `assistant:${method} ${route.path}`.slice(0, 190) } })
        .catch(() => null);
    }
    return { status, data };
  }

  private async backsite(userId: string, method: string, path: string, params?: Record<string, unknown>, body?: unknown): Promise<{ status: number; data: unknown }> {
    const token = this.jwt.sign({ sub: userId }, { expiresIn: '2m' });
    const port = parseInt(process.env.PORT ?? process.env.API_PORT ?? '4000', 10);
    const query = new URLSearchParams();
    for (const [k, v] of Object.entries(params ?? {})) if (v !== null && v !== undefined) query.set(k, String(v));
    const response = await fetch(`http://127.0.0.1:${port}/${path}${query.size ? `?${query}` : ''}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined || method === 'GET' ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(110_000),
    });
    const text = await response.text();
    try {
      return { status: response.status, data: text ? JSON.parse(text) : null };
    } catch {
      return { status: response.status, data: null };
    }
  }

  private async drive(userId: string, campaignId: string) {
    let errors = 0;
    for (let i = 0; i < 1000 && errors < 3; i++) {
      try {
        const r = await this.backsite(userId, 'POST', `admin/comms/campaigns/${campaignId}/process-batch`, undefined, {});
        if (r.status >= 400) errors++;
        else if ((r.data as { done?: boolean } | null)?.done) return;
        else errors = 0;
      } catch {
        // Onbekend of de vorige reeks nog loopt: stoppen, zodat niemand de mail twee keer krijgt.
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  }

  // -------------------------------------------------------------- bezoekers

  private async visitors(from: Date, to: Date): Promise<number> {
    const rows = await this.prisma.sitePageView.groupBy({ by: ['sessionId'], where: { createdAt: { gte: from, lt: to }, sessionId: { not: null } } });
    return rows.length;
  }

  async traffic() {
    const t = Date.now();
    const at = (d: number) => new Date(t - d * day);
    const [week, weeks, views, bookingsWeek, bookingsBefore] = await Promise.all([
      this.visitors(at(7), at(0)),
      Promise.all([1, 2, 3, 4].map((w) => this.visitors(at(7 * (w + 1)), at(7 * w)))),
      this.prisma.sitePageView.count({ where: { createdAt: { gte: at(7) } } }),
      this.prisma.agendaBooking.count({ where: { createdAt: { gte: at(7) } } }),
      this.prisma.agendaBooking.count({ where: { createdAt: { gte: at(35), lt: at(7) } } }),
    ]);
    const measured = weeks.filter((n) => n > 0);
    const usual = measured.length ? Math.round(measured.reduce((a, b) => a + b, 0) / measured.length) : 0;
    return {
      visitorsWeek: week,
      visitorsUsual: usual,
      viewsWeek: views,
      bookingsWeek,
      bookingsUsual: Math.round((bookingsBefore / 4) * 10) / 10,
      // Genoeg metingen en duidelijk minder dan gewoonlijk.
      low: measured.length >= 2 && usual >= 20 && week < usual * 0.7,
    };
  }

  async overview() {
    const start = new Date();
    const end = new Date(start.getTime() + 14 * day);
    const [upcoming, total, traffic, models, newModels, openBriefs, pendingReviews, tryout, shows] = await Promise.all([
      this.prisma.agendaBooking.findMany({
        where: { endAt: { gte: start }, startAt: { lte: end }, status: { notIn: CANCELLED } },
        orderBy: { startAt: 'asc' },
        take: 12,
        include: { calendar: { select: { title: true, color: true } } },
      }),
      this.prisma.agendaBooking.count({
        where: { startAt: { gte: start, lte: end }, status: { notIn: CANCELLED } },
      }),
      this.traffic(),
      this.prisma.user.count({ where: { roles: { some: { role: { slug: { in: MODEL_ROLES } } } } } }),
      this.prisma.user.count({ where: { createdAt: { gte: new Date(Date.now() - 30 * day) }, roles: { some: { role: { slug: { in: MODEL_ROLES } } } } } }),
      this.prisma.clientBrief.count({ where: { status: 'open' } }),
      this.prisma.review.count({ where: { approved: false } }),
      this.prisma.tryoutModeshowRegistration.groupBy({ by: ['interestStatus'], _count: { _all: true } }),
      this.prisma.modeshowEvent.findMany({ where: { archived: false, eventDate: { gte: new Date(Date.now() - day) } }, orderBy: { eventDate: 'asc' }, take: 3, select: { id: true, title: true, eventDate: true } }),
    ]);
    return {
      upcoming: upcoming.map((b) => ({ id: b.id, startAt: b.startAt, endAt: b.endAt, name: bookingName(b), calendar: b.calendar.title, color: b.calendar.color, status: b.status })),
      upcomingTotal: total,
      traffic,
      models,
      newModels,
      openBriefs,
      pendingReviews,
      tryout: Object.fromEntries(tryout.map((t) => [t.interestStatus, t._count._all])),
      shows,
    };
  }

  // ------------------------------------------------------------- wie en wat

  async people(q: string, role: string, skip: number) {
    const words = q.trim().split(/\s+/).filter(Boolean).slice(0, 4);
    const where = {
      roles: { some: { role: { slug: role ? role : { in: MODEL_ROLES } } } },
      AND: words.map((w) => ({ OR: [{ firstName: { contains: w } }, { lastName: { contains: w } }, { email: { contains: w } }, { phone: { contains: w } }, { companyName: { contains: w } }] })),
    };
    const [total, rows] = await Promise.all([
      this.prisma.user.count({ where }),
      this.prisma.user.findMany({
        where,
        orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
        skip: Math.max(0, skip || 0),
        take: 60,
        select: {
          id: true, email: true, firstName: true, lastName: true, phone: true, companyName: true, status: true, isPremium: true, lastLoginAt: true, createdAt: true,
          roles: { select: { role: { select: { slug: true, label: true } } } },
        },
      }),
    ]);
    return {
      total,
      people: rows.map((u) => ({
        id: u.id, name: fullName(u), email: u.email, phone: u.phone, company: u.companyName, status: u.status, premium: u.isPremium,
        lastLoginAt: u.lastLoginAt, createdAt: u.createdAt, roles: u.roles.map((r) => r.role.label),
      })),
    };
  }

  /** Alle inschrijvingen samen, nieuwste eerst: agenda's, try-out, open modellendag, tickets en modelanalyse. */
  async registrations(daysBack: number) {
    const from = new Date(Date.now() - Math.min(Math.max(daysBack || 60, 1), 400) * day);
    const [bookings, tryout, openDay, orders] = await Promise.all([
      this.prisma.agendaBooking.findMany({ where: { createdAt: { gte: from } }, orderBy: { createdAt: 'desc' }, take: 300, include: { calendar: { select: { title: true, color: true } } } }),
      this.prisma.tryoutModeshowRegistration.findMany({ where: { updatedAt: { gte: from }, interestStatus: { not: 'none' } }, orderBy: { updatedAt: 'desc' }, take: 200, include: { user: { select: { firstName: true, lastName: true, email: true, phone: true } } } }),
      this.prisma.openModellendagRegistration.findMany({ where: { createdAt: { gte: from } }, orderBy: { createdAt: 'desc' }, take: 200 }).catch(() => []),
      this.prisma.modeshowTicketOrder.findMany({ where: { createdAt: { gte: from }, status: { in: ['paid', 'free'] } }, orderBy: { createdAt: 'desc' }, take: 200, include: { event: { select: { title: true } } } }).catch(() => []),
    ]);
    const interest: Record<string, string> = { declined: 'Afgewezen', interested: 'Geïnteresseerd', paid: 'Betaald' };
    const rows = [
      ...bookings.map((b) => ({
        id: b.id, kind: 'booking', group: b.calendar.title, color: b.calendar.color, name: bookingName(b), email: b.email, phone: b.phone,
        at: b.createdAt, startAt: b.startAt, status: b.cancelledAt ? 'Geannuleerd' : b.acknowledgedAt ? 'Komst bevestigd' : b.status,
      })),
      ...tryout.map((t) => ({
        id: t.id, kind: 'tryout', group: 'Try-out modeshow', color: null, name: fullName(t.user), email: t.user.email, phone: t.user.phone,
        at: t.updatedAt, startAt: null, status: interest[t.interestStatus] ?? t.interestStatus, statusKey: t.interestStatus,
      })),
      ...openDay.map((o) => ({ id: o.id, kind: 'openday', group: 'Open modellendag', color: null, name: o.name, email: o.email, phone: o.phone, at: o.createdAt, startAt: null, status: `${o.timeSlot}, ${o.age} jaar` })),
      ...orders.map((o) => ({
        id: o.id, kind: 'ticket', group: `Tickets: ${o.event.title}`, color: null, name: `${o.firstName} ${o.lastName}`, email: o.email, phone: o.phone,
        at: o.createdAt, startAt: null, status: `${o.qtyStd + o.qtyVip} tickets, € ${Number(o.totalAmount).toFixed(2).replace('.', ',')}`,
      })),
      ...(await this.intakes(from.toISOString())).map((i) => ({
        id: i.id, kind: 'intake', group: 'Modelanalyse', color: null, name: `${i.firstName} ${i.lastName}`, email: i.email, phone: null,
        at: new Date(i.createdAt), startAt: null, status: i.paymentStatus === 'paid' ? 'Betaald' : 'Niet afgewerkt',
      })),
    ];
    return rows.sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, 500);
  }

  private async intakes(since: string) {
    try {
      return await this.prisma.$queryRawUnsafe<Array<{ id: string; createdAt: string; firstName: string; lastName: string; email: string; paymentStatus: string }>>(
        'SELECT id, createdAt, firstName, lastName, email, paymentStatus FROM ModelIntake WHERE createdAt > ? ORDER BY createdAt DESC LIMIT 200', since,
      );
    } catch {
      return [];
    }
  }

  /** Try-out status zetten via Prisma (zelfde DB als de site), zonder backsite-call/checkRoute. */
  async setTryoutInterest(id: string, interestStatus: 'interested' | 'paid' | 'declined') {
    const existing = await this.prisma.tryoutModeshowRegistration.findUnique({ where: { id } });
    if (!existing) throw new BadRequestException('Inschrijving niet gevonden.');
    await this.prisma.tryoutModeshowRegistration.update({
      where: { id },
      data: {
        interestStatus,
        declineReason: interestStatus === 'declined' ? existing.declineReason : null,
        ...(interestStatus === 'paid'
          ? { paymentStatus: 'paid', termsAcceptedAt: existing.termsAcceptedAt ?? new Date() }
          : interestStatus === 'interested'
            ? { paymentStatus: null, molliePaymentId: null, isFree: false }
            : { paymentStatus: null, molliePaymentId: null }),
      },
    });
    return { ok: true, id, interestStatus };
  }

  async deleteTryoutRegistration(id: string) {
    const existing = await this.prisma.tryoutModeshowRegistration.findUnique({ where: { id } });
    if (!existing) throw new BadRequestException('Inschrijving niet gevonden.');
    await this.prisma.tryoutModeshowRegistration.delete({ where: { id } });
    return { ok: true, deletedId: id };
  }

  // ------------------------------------------------------- wat is er nieuw?

  async events(sinceRaw: string) {
    const until = new Date();
    const parsed = new Date(sinceRaw);
    const oldest = new Date(Date.now() - 7 * day);
    const since = Number.isNaN(parsed.getTime()) || parsed < oldest ? oldest : parsed;
    const range = { gt: since, lte: until };
    const none = <T>(p: Promise<T[]>): Promise<T[]> => p.catch(() => []);
    const user = { select: { firstName: true, lastName: true, email: true } };
    const [bookings, cancelled, tryout, openDay, orders, briefs, responses, reviews, models, setCards, feedback, intakes] = await Promise.all([
      none(this.prisma.agendaBooking.findMany({ where: { createdAt: range }, include: { calendar: { select: { title: true } } }, take: 100 })),
      none(this.prisma.agendaBooking.findMany({ where: { cancelledAt: range }, include: { calendar: { select: { title: true } } }, take: 100 })),
      none(this.prisma.tryoutModeshowRegistration.findMany({ where: { updatedAt: range, interestStatus: { in: ['interested', 'paid'] } }, include: { user }, take: 100 })),
      none(this.prisma.openModellendagRegistration.findMany({ where: { createdAt: range }, take: 100 })),
      none(this.prisma.modeshowTicketOrder.findMany({ where: { OR: [{ paidAt: range }, { status: 'free', createdAt: range }] }, include: { event: { select: { title: true } } }, take: 100 })),
      none(this.prisma.clientBrief.findMany({ where: { createdAt: range }, include: { client: { select: { firstName: true, lastName: true, email: true, companyName: true } } }, take: 50 })),
      none(this.prisma.modelBriefResponse.findMany({ where: { createdAt: range }, include: { model: user, brief: { select: { title: true } } }, take: 100 })),
      none(this.prisma.review.findMany({ where: { createdAt: range, approved: false }, take: 50 })),
      none(this.prisma.user.findMany({ where: { createdAt: range, roles: { some: { role: { slug: { in: MODEL_ROLES } } } } }, select: { id: true, firstName: true, lastName: true, email: true, createdAt: true }, take: 100 })),
      none(this.prisma.modelSetCardDraft.findMany({ where: { submittedAt: range }, include: { user }, take: 50 })),
      none(this.prisma.testshootFeedback.findMany({ where: { createdAt: range }, select: { id: true, modelName: true, createdAt: true }, take: 50 })),
      this.intakes(since.toISOString()),
    ]);
    const out: Event[] = [];
    const add = (id: string, kind: string, at: Date, title: string, text: string, page: string) => out.push({ id: `${kind}:${id}`, kind, at: at.toISOString(), title, text, page });
    for (const b of bookings) add(b.id, 'booking', b.createdAt, `Nieuwe afspraak: ${b.calendar.title}`, `${bookingName(b)}, ${when(b.startAt)}`, 'agenda');
    for (const b of cancelled) add(b.id, 'cancelled', b.cancelledAt!, `Afspraak geannuleerd: ${b.calendar.title}`, `${bookingName(b)}, ${when(b.startAt)}`, 'agenda');
    for (const t of tryout) add(`${t.id}:${t.interestStatus}`, 'tryout', t.updatedAt, t.interestStatus === 'paid' ? 'Try-out modeshow: betaald' : 'Try-out modeshow: geïnteresseerd', fullName(t.user), 'registrations');
    for (const o of openDay) add(o.id, 'openday', o.createdAt, 'Inschrijving open modellendag', `${o.name}, ${o.timeSlot}`, 'registrations');
    for (const o of orders) add(o.id, 'ticket', o.paidAt ?? o.createdAt, `Tickets besteld: ${o.event.title}`, `${o.firstName} ${o.lastName}, ${o.qtyStd + o.qtyVip} tickets`, 'shows');
    for (const b of briefs) add(b.id, 'brief', b.createdAt, 'Nieuwe opdracht van een klant', `${b.client.companyName || fullName(b.client)}: ${b.title}`, 'briefs');
    for (const r of responses) add(r.id, 'response', r.createdAt, `Model reageert op: ${r.brief.title}`, fullName(r.model), 'briefs');
    for (const r of reviews) add(r.id, 'review', r.createdAt, 'Nieuwe review wacht op goedkeuring', r.title, 'overview');
    for (const m of models) add(m.id, 'model', m.createdAt, 'Nieuw model ingeschreven', fullName(m), 'people');
    for (const s of setCards) add(s.userId + s.submittedAt!.toISOString(), 'setcard', s.submittedAt!, 'Setkaart ingestuurd', fullName(s.user), 'people');
    for (const f of feedback) add(f.id, 'feedback', f.createdAt, 'Feedback op een testshoot', f.modelName || '', 'registrations');
    for (const i of intakes) if (i.paymentStatus === 'paid') add(i.id, 'intake', new Date(i.createdAt), 'Modelanalyse betaald', `${i.firstName} ${i.lastName}`, 'registrations');
    out.sort((a, b) => a.at.localeCompare(b.at));
    return { until: until.toISOString(), events: out.slice(-150), traffic: await this.traffic() };
  }
}
