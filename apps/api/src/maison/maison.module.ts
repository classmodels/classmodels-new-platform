import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { MediaModule } from '../media/media.module';
import { PaymentsModule } from '../payments/payments.module';
import { PortalModule } from '../portal/portal.module';
import { PrismaModule } from '../prisma/prisma.module';
import { MaisonAi } from './maison.ai';
import { AdminMaisonController, MaisonController } from './maison.controller';
import { MaisonService } from './maison.service';
import { MaisonStore } from './maison.store';

@Module({
  imports: [PrismaModule, AuthModule, MediaModule, PaymentsModule, PortalModule],
  controllers: [MaisonController, AdminMaisonController],
  providers: [MaisonAi, MaisonStore, MaisonService],
  exports: [MaisonAi],
})
export class MaisonModule {}
