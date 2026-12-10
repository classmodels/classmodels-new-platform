import { Body, Controller, Delete, Get, Header, HttpCode, HttpException, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query, Req, StreamableFile, UnauthorizedException, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import type { JwtPayload } from '../auth/jwt.strategy';
import { Permissions } from '../auth/permissions.decorator';
import { PermissionsGuard } from '../auth/permissions.guard';
import { AssistantGuard, type AssistantLinkRef } from './assistant.guard';
import { AssistantService } from './assistant.service';
import { AssistantStore, signAsset } from './assistant.store';
import { SocialService } from './social.service';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Linked = { assistant: AssistantLinkRef };

/** Koppelen: de assistent wisselt een code van de backsite in voor een eigen sleutel. */
@Controller('assistant')
export class AssistantPairController {
  private tries: number[] = [];

  constructor(private readonly store: AssistantStore) {}

  @Post('pair')
  @HttpCode(200)
  async pair(@Body() body: any) {
    // Raden is zinloos: hoogstens tien pogingen per minuut, voor iedereen samen.
    const t = Date.now();
    this.tries = this.tries.filter((x) => t - x < 60_000);
    if (this.tries.length >= 10) throw new HttpException('Probeer het zo opnieuw.', 429);
    this.tries.push(t);
    const made = await this.store.pair(String(body?.code ?? '').slice(0, 20), String(body?.app ?? ''));
    if (!made) throw new UnauthorizedException('Deze code klopt niet of is verlopen.');
    return { token: made.token, name: 'Class-Models' };
  }
}

@Controller('assistant')
@UseGuards(AssistantGuard)
export class AssistantController {
  constructor(
    private readonly store: AssistantStore,
    private readonly service: AssistantService,
    private readonly social: SocialService,
  ) {}

  @Get('status')
  status() {
    return { app: 'class-models', version: 1 };
  }

  @Delete('link')
  async unlink(@Req() req: Linked) {
    await this.store.revoke(req.assistant.id);
    return { ok: true };
  }

  @Get('overview')
  async overview() {
    return { ...(await this.service.overview()), social: await this.social.view() };
  }

  @Get('events')
  events(@Query('since') since: string) {
    return this.service.events(String(since ?? ''));
  }

  @Get('people')
  people(@Query('q') q: string, @Query('role') role: string, @Query('skip') skip: string) {
    return this.service.people(String(q ?? ''), String(role ?? ''), parseInt(skip, 10) || 0);
  }

  @Get('registrations')
  registrations(@Query('days') days: string) {
    return this.service.registrations(parseInt(days, 10) || 60);
  }

  @Post('tryout/interest')
  @HttpCode(200)
  tryoutInterest(@Body() body: any) {
    const status = String(body?.interestStatus ?? '');
    if (!['interested', 'paid', 'declined'].includes(status)) throw new HttpException('Ongeldige status.', 400);
    return this.service.setTryoutInterest(String(body?.id ?? ''), status as 'interested' | 'paid' | 'declined');
  }

  @Post('tryout/delete')
  @HttpCode(200)
  tryoutDelete(@Body() body: any) {
    return this.service.deleteTryoutRegistration(String(body?.id ?? ''));
  }

  @Post('call')
  @HttpCode(200)
  call(@Req() req: Linked, @Body() body: any) {
    return this.service.call(req.assistant, body ?? {});
  }

  // ------------------------------------------------------------------ reclame

  @Get('social')
  async socialAll() {
    const [settings, posts, ads, photos] = await Promise.all([this.social.view(), this.social.posts(), this.social.ads(), this.social.photos()]);
    return { settings, posts, ads, photos };
  }

  @Patch('social/settings')
  settings(@Body() body: any) {
    return this.social.configure(body ?? {});
  }

  /** Upload of AI-foto in map Reclame. Body: { imageBase64, name? } of { prompt, branch? }. */
  @Post('social/photo')
  photo(@Body() body: any) {
    return this.social.savePhoto(body ?? {});
  }

  /** Tekst (en bij ads titel) schrijven bij een foto. Body: { photoId, branch?, wish?, earlier?, ad? }. */
  @Post('social/caption')
  caption(@Body() body: any) {
    return this.social.captionFromPhoto(body ?? {});
  }

  /** Mail-HTML uit screenshot/mockup. Body: { imageBase64?, name?, wish? } of { photoId, wish? }. */
  @Post('social/mail-template')
  mailTemplate(@Body() body: any) {
    return this.social.mailTemplateFromMockup(body ?? {});
  }

  @Post('social/posts')
  post(@Body() body: any) {
    return this.social.savePost(body ?? {});
  }

  @Patch('social/posts/:id')
  editPost(@Param('id', ParseUUIDPipe) id: string, @Body() body: any) {
    return this.social.savePost(body ?? {}, id);
  }

  @Delete('social/posts/:id')
  removePost(@Param('id', ParseUUIDPipe) id: string) {
    return this.social.removePost(id);
  }

  @Post('social/ads')
  ad(@Body() body: any) {
    return this.social.saveAd(body ?? {});
  }

  @Patch('social/ads/:id')
  editAd(@Param('id', ParseUUIDPipe) id: string, @Body() body: any) {
    return this.social.saveAd(body ?? {}, id);
  }

  @Post('social/ads/:id/start')
  startAd(@Param('id', ParseUUIDPipe) id: string, @Body() body: any) {
    return this.social.startAd(id, { automatic: body?.automatic === true });
  }

  @Post('social/ads/:id/pause')
  pauseAd(@Param('id', ParseUUIDPipe) id: string, @Body() body: any) {
    return this.social.pauseAd(id, body?.pause !== false);
  }

  @Delete('social/ads/:id')
  removeAd(@Param('id', ParseUUIDPipe) id: string) {
    return this.social.removeAd(id);
  }
}

/** Voor Facebook en Instagram, die de foto zelf komen ophalen. Alleen de map Reclame. */
@Controller('assistant-photo')
export class AssistantPhotoController {
  constructor(private readonly social: SocialService) {}

  @Get(':sign/:file')
  @Header('Cache-Control', 'public, max-age=86400')
  async photo(@Param('sign') sign: string, @Param('file') file: string) {
    const id = file.replace(/\.jpg$/, '');
    if (sign !== signAsset(id)) throw new NotFoundException();
    return new StreamableFile(await this.social.photo(id), { type: 'image/jpeg' });
  }
}

/** Pagina in de backsite: koppelcode maken, koppelingen intrekken, Facebook verbinden. */
@Controller('admin/assistant')
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Permissions('*')
export class AdminAssistantController {
  constructor(
    private readonly store: AssistantStore,
    private readonly social: SocialService,
  ) {}

  @Get()
  async all() {
    return { links: await this.store.links(), social: await this.social.view() };
  }

  @Post('code')
  code(@Req() req: { user: JwtPayload }) {
    return this.store.createCode(req.user.sub);
  }

  @Delete('links/:id')
  async revoke(@Param('id', ParseUUIDPipe) id: string) {
    await this.store.revoke(id);
    return { ok: true };
  }

  @Post('meta/token')
  token(@Body() body: any) {
    return this.social.connect(String(body?.token ?? ''));
  }

  @Post('meta/choose')
  choose(@Body() body: any) {
    return this.social.choose(String(body?.pageId ?? ''), body?.adAccountId ? String(body.adAccountId) : undefined);
  }

  @Post('meta/refresh')
  refreshMeta() {
    return this.social.refreshConnection();
  }

  @Delete('meta')
  disconnect() {
    return this.social.disconnect();
  }
}
