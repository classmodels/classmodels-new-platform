import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ModelPushService } from './model-push.service';
import { ModelPwaService } from './model-pwa.service';
import type {
  AddListMemberDto,
  BroadcastPushDto,
  CreatePushListDto,
  PatchPushListDto,
} from './dto/push.dto';

@Injectable()
export class AdminPushService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly modelPush: ModelPushService,
    private readonly modelPwa: ModelPwaService,
  ) {}

  async listLists() {
    return this.prisma.pushRecipientList.findMany({
      orderBy: { updatedAt: 'desc' },
      include: { _count: { select: { members: true } } },
    });
  }

  async createList(dto: CreatePushListDto, createdById: string) {
    return this.prisma.pushRecipientList.create({
      data: {
        name: dto.name.trim(),
        description: dto.description?.trim() || null,
        createdById,
      },
    });
  }

  async patchList(id: string, dto: PatchPushListDto) {
    const exists = await this.prisma.pushRecipientList.findUnique({ where: { id } });
    if (!exists) throw new NotFoundException();
    return this.prisma.pushRecipientList.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.description !== undefined ? { description: dto.description?.trim() || null } : {}),
      },
    });
  }

  async deleteList(id: string) {
    await this.prisma.pushRecipientList.delete({ where: { id } });
    return { ok: true };
  }

  async listMembers(listId: string) {
    const list = await this.prisma.pushRecipientList.findUnique({ where: { id: listId } });
    if (!list) throw new NotFoundException();
    const members = await this.prisma.pushRecipientListMember.findMany({
      where: { listId },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            isPremium: true,
            premiumUntil: true,
            roles: { include: { role: { select: { slug: true, label: true } } } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    return members.map((m) => ({
      userId: m.userId,
      createdAt: m.createdAt,
      user: m.user,
    }));
  }

  async addMember(listId: string, dto: AddListMemberDto) {
    const list = await this.prisma.pushRecipientList.findUnique({ where: { id: listId } });
    if (!list) throw new NotFoundException();
    const user = await this.prisma.user.findUnique({
      where: { id: dto.userId },
      include: { roles: { include: { role: { select: { slug: true } } } } },
    });
    if (!user) throw new NotFoundException('Gebruiker niet gevonden.');
    const slugs = user.roles.map((r) => r.role.slug);
    const ok = slugs.some((s) => ['model', 'newface', 'tryout', 'inactief'].includes(s));
    if (!ok) throw new ForbiddenException('Alleen modellenaccounts horen op een push-lijst.');
    await this.prisma.pushRecipientListMember.upsert({
      where: { listId_userId: { listId, userId: dto.userId } },
      create: { listId, userId: dto.userId },
      update: {},
    });
    return { ok: true };
  }

  async removeMember(listId: string, userId: string) {
    await this.prisma.pushRecipientListMember.deleteMany({ where: { listId, userId } });
    return { ok: true };
  }

  async broadcast(adminUserId: string, dto: BroadcastPushDto) {
    const explicit = [...new Set((dto.userIds ?? []).map((id) => id.trim()).filter(Boolean))];
    const userIds =
      dto.audienceKind === 'user_ids' || explicit.length
        ? explicit
        : await this.modelPush.resolveAudienceUserIds(dto.audienceKind, dto.listId);
    if ((dto.audienceKind === 'user_ids' || explicit.length) && !userIds.length) {
      throw new BadRequestException('Geen ontvangers geselecteerd.');
    }
    const audience = {
      kind: explicit.length ? 'user_ids' : dto.audienceKind,
      listId: dto.listId ?? null,
      userCount: userIds.length,
    };
    const campaign = await this.prisma.pushCampaign.create({
      data: {
        title: dto.title.trim(),
        body: dto.body.trim(),
        audience: audience as object,
        sentAt: new Date(),
        sentByUserId: adminUserId,
        recipientListId: dto.audienceKind === 'custom_list' ? dto.listId ?? null : null,
      },
    });
    if (userIds.length) {
      await this.modelPush.deliverAgencyToUsers({
        userIds,
        title: dto.title.trim(),
        body: dto.body.trim(),
        campaignId: campaign.id,
      });
    }
    return { sent: userIds.length, campaignId: campaign.id };
  }

  async campaignDetail(id: string) {
    const c = await this.prisma.pushCampaign.findUnique({
      where: { id },
      include: {
        sentBy: { select: { id: true, email: true, firstName: true, lastName: true } },
        recipientList: { select: { id: true, name: true } },
      },
    });
    if (!c) throw new NotFoundException('Push-campagne niet gevonden');
    const deliveries = await this.prisma.modelPushInbox.findMany({
      where: { campaignId: id },
      orderBy: { createdAt: 'asc' },
      include: {
        user: { select: { id: true, email: true, phone: true, firstName: true, lastName: true } },
      },
      take: 2000,
    });
    const read = deliveries.filter((d) => d.readAt != null).length;
    return {
      ...c,
      channel: 'push',
      status: 'completed',
      stats: {
        planned: deliveries.length,
        sent: deliveries.length,
        failed: 0,
        pending: 0,
        opened: read,
        clicked: 0,
        read,
      },
      deliveries: deliveries.map((d) => ({
        id: d.id,
        status: 'sent',
        displayName: [d.user?.firstName, d.user?.lastName].filter(Boolean).join(' ').trim() || d.user?.email || 'Model',
        email: d.user?.email ?? null,
        phone: d.user?.phone ?? null,
        sentAt: d.createdAt,
        openedAt: d.readAt,
        openCount: d.readAt ? 1 : 0,
        clickedAt: null,
        clickCount: 0,
        errorMessage: null,
        user: d.user,
      })),
    };
  }

  async recentCampaigns(takeRaw?: string) {
    const take = Math.min(Math.max(parseInt(takeRaw ?? '30', 10) || 30, 1), 100);
    return this.prisma.pushCampaign.findMany({
      orderBy: { createdAt: 'desc' },
      take,
      include: {
        sentBy: { select: { id: true, email: true, firstName: true, lastName: true } },
        recipientList: { select: { id: true, name: true } },
      },
    });
  }

  devicesOverview() {
    return this.modelPwa.listDevicesOverview();
  }
}
