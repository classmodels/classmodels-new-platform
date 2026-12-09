import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { MaisonModule } from '../maison/maison.module';
import { MediaModule } from '../media/media.module';
import { PrismaModule } from '../prisma/prisma.module';
import { UsersModule } from '../users/users.module';
import { AdminAssistantController, AssistantController, AssistantPairController, AssistantPhotoController } from './assistant.controller';
import { AssistantGuard } from './assistant.guard';
import { AssistantService } from './assistant.service';
import { AssistantStore } from './assistant.store';
import { SocialService } from './social.service';

/** Koppeling met Elyra Assistent van de eigenaar, en de berichten op Facebook en Instagram. */
@Module({
  imports: [PrismaModule, AuthModule, UsersModule, MediaModule, MaisonModule],
  controllers: [AssistantPairController, AssistantController, AssistantPhotoController, AdminAssistantController],
  providers: [AssistantStore, AssistantService, AssistantGuard, SocialService],
})
export class AssistantModule {}
