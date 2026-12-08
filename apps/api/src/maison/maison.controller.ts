import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, Req, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import type { Response } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import type { JwtPayload } from '../auth/jwt.strategy';
import { Permissions } from '../auth/permissions.decorator';
import { PermissionsGuard } from '../auth/permissions.guard';
import { MaisonAi } from './maison.ai';
import { MaisonService } from './maison.service';
import { MaisonStore } from './maison.store';

type Rq = { user: JwtPayload; headers: { authorization?: string } };
const send = (res: Response, pdf: Buffer, name: string) => {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.send(pdf);
};
const isAdmin = (r: Rq) => r.user.roles?.includes('admin') ?? false;

@Controller('portal/model/maison')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class MaisonController {
  constructor(private readonly maison: MaisonService) {}

  @Get()
  @Permissions('portal.model.media.read')
  state(@Req() r: Rq, @Query('betaald') settle?: string) {
    return this.maison.state(r.user.sub, { settle: settle === '1', admin: isAdmin(r) });
  }

  @Post('tegoed')
  @Permissions('portal.model.media.upload', 'payments.checkout')
  checkout(@Req() r: Rq, @Body() body: any) {
    return this.maison.checkout(r.user.sub, body, /^Bearer\s+(.+)$/i.exec(r.headers.authorization ?? '')?.[1] ?? null);
  }

  @Post('start')
  @Permissions('portal.model.media.upload')
  start(@Req() r: Rq, @Body() body: any) {
    return this.maison.start(r.user.sub, body, { admin: isAdmin(r) });
  }

  @Post('foto')
  @Permissions('portal.model.media.upload')
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } }))
  upload(@Req() r: Rq, @UploadedFile() file?: Express.Multer.File) {
    return this.maison.upload(r.user.sub, file);
  }

  @Delete('foto/:id')
  @Permissions('portal.model.media.upload')
  deletePhoto(@Req() r: Rq, @Param('id', ParseUUIDPipe) id: string) {
    return this.maison.deletePhoto(r.user.sub, id);
  }

  @Delete('opdracht/:id')
  @Permissions('portal.model.media.upload')
  removeItem(@Req() r: Rq, @Param('id', ParseUUIDPipe) id: string) {
    return this.maison.removeItem(r.user.sub, id);
  }

  @Post('profiel')
  @Permissions('portal.model.media.upload')
  toProfile(@Req() r: Rq, @Body() body: any) {
    return this.maison.toProfile(r.user.sub, body);
  }

  @Get('setkaart/voorbeeld')
  @Permissions('portal.model.media.read')
  preview(@Req() r: Rq, @Query('ontwerp') template = '') {
    return this.maison.cardPreview(r.user.sub, template);
  }

  @Get('setkaart.pdf')
  @Permissions('portal.model.media.read')
  async pdf(@Req() r: Rq, @Res({ passthrough: false }) res: Response) {
    const { pdf, name } = await this.maison.setCardPdf(r.user.sub, false);
    send(res, pdf, name);
  }
}

@Controller('admin/maison')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class AdminMaisonController {
  constructor(
    private readonly maison: MaisonService,
    private readonly store: MaisonStore,
    private readonly ai: MaisonAi,
  ) {}

  @Get()
  @Permissions('admin.users.read')
  overview() {
    return this.maison.adminOverview();
  }

  @Patch('instellingen')
  @Permissions('admin.users.write', 'admin.billing.read')
  settings(@Body() body: any) {
    return this.store.saveSettings(body);
  }

  @Post('sleutel')
  @Permissions('admin.users.write', 'admin.billing.read')
  key(@Body() body: any) {
    return this.ai.saveKey(body?.key);
  }

  @Post('tegoed/:userId')
  @Permissions('admin.users.write', 'admin.billing.read')
  credit(@Req() r: Rq, @Param('userId', ParseUUIDPipe) userId: string, @Body() body: any) {
    return this.maison.adminCredit(userId, body?.cents, r.user.sub);
  }

  /** Drukklaar: A5 met 3 mm afloop. */
  @Get('setkaart/:userId')
  @Permissions('admin.users.read')
  async pdf(@Param('userId', ParseUUIDPipe) userId: string, @Res({ passthrough: false }) res: Response) {
    const { pdf, name } = await this.maison.setCardPdf(userId, true);
    send(res, pdf, name);
  }

  @Post('drukker/:userId')
  @Permissions('admin.users.write')
  printer(@Req() r: Rq, @Param('userId', ParseUUIDPipe) userId: string, @Body() body: any) {
    return this.maison.sendToPrinter(userId, body, r.user.sub);
  }
}
