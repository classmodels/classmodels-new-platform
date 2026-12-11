import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { premiumEffective } from '../auth/permissions.util';

const MODEL_ROLE_SLUGS = ['model', 'newface', 'tryout', 'inactief'] as const;

function startOfLocalDay(d = new Date()) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

@Injectable()
export class AdminPremiumService {
  constructor(private prisma: PrismaService) {}

  async overview() {
    const dayStart = startOfLocalDay();
    const [users, paidToday, recentPaid] = await Promise.all([
      this.prisma.user.findMany({
        where: {
          status: 'active',
          roles: { some: { role: { slug: { in: [...MODEL_ROLE_SLUGS] } } } },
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
          createdAt: true,
          lastLoginAt: true,
          roles: { select: { role: { select: { slug: true, label: true } } } },
        },
        orderBy: { createdAt: 'desc' },
        take: 1200,
      }),
      this.prisma.auditLog.findMany({
        where: { action: 'premium.mollie_paid', createdAt: { gte: dayStart } },
        orderBy: { createdAt: 'desc' },
        take: 100,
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
              lastLoginAt: true,
              createdAt: true,
            },
          },
        },
      }),
      this.prisma.auditLog.findMany({
        where: { action: 'premium.mollie_paid' },
        orderBy: { createdAt: 'desc' },
        take: 200,
        select: { userId: true, createdAt: true, meta: true },
      }),
    ]);

    const lastPaidByUser = new Map<string, { at: Date; meta: unknown }>();
    for (const a of recentPaid) {
      if (!a.userId || lastPaidByUser.has(a.userId)) continue;
      lastPaidByUser.set(a.userId, { at: a.createdAt, meta: a.meta });
    }

    const rows = users.map((u) => {
      const active = premiumEffective(u);
      const last = lastPaidByUser.get(u.id);
      return {
        id: u.id,
        email: u.email,
        phone: u.phone,
        firstName: u.firstName,
        lastName: u.lastName,
        name: [u.firstName, u.lastName].filter(Boolean).join(' ').trim() || u.email,
        isPremium: u.isPremium,
        premiumUntil: u.premiumUntil?.toISOString() ?? null,
        premiumOverride: u.premiumOverride,
        premiumActive: active,
        createdAt: u.createdAt.toISOString(),
        lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
        lastPaidAt: last?.at.toISOString() ?? null,
        roleSlugs: u.roles.map((r) => r.role.slug),
        roles: u.roles.map((r) => r.role.label),
      };
    });

    const premiums = rows
      .filter((r) => r.premiumActive)
      .sort((a, b) => {
        const ta = a.lastPaidAt ? Date.parse(a.lastPaidAt) : 0;
        const tb = b.lastPaidAt ? Date.parse(b.lastPaidAt) : 0;
        return tb - ta || a.name.localeCompare(b.name, 'nl');
      });

    const activatedToday = paidToday.map((a) => {
      const u = a.user;
      const meta = (a.meta as Record<string, unknown> | null) ?? {};
      return {
        id: u?.id ?? a.userId,
        name: u ? [u.firstName, u.lastName].filter(Boolean).join(' ').trim() || u.email : 'Onbekend',
        email: u?.email ?? null,
        phone: u?.phone ?? null,
        paidAt: a.createdAt.toISOString(),
        lifetime: meta.lifetime === true,
        premiumUntil: (meta.premiumUntil as string | undefined) ?? u?.premiumUntil?.toISOString() ?? null,
        premiumActive: u ? premiumEffective(u) : false,
        paymentId: (meta.paymentId as string | undefined) ?? null,
        lastLoginAt: u?.lastLoginAt?.toISOString() ?? null,
        createdAt: u?.createdAt.toISOString() ?? null,
      };
    });

    return {
      totalModelAccounts: rows.length,
      premiumActiveCount: premiums.length,
      nonPremiumCount: rows.length - premiums.length,
      activatedTodayCount: activatedToday.length,
      activatedToday,
      premiums,
      models: rows,
    };
  }
}
