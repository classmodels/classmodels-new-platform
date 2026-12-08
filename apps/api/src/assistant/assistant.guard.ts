import { CanActivate, ExecutionContext, HttpException, Injectable, UnauthorizedException } from '@nestjs/common';
import { mergePermissionsFromRoles } from '../auth/permissions.util';
import { UsersService } from '../users/users.service';
import { AssistantStore } from './assistant.store';

export type AssistantLinkRef = { id: string; userId: string };

/** Alleen een gekoppelde assistent van een actieve hoofdbeheerder. */
@Injectable()
export class AssistantGuard implements CanActivate {
  private readonly hits = new Map<string, { n: number; until: number }>();

  constructor(
    private readonly store: AssistantStore,
    private readonly users: UsersService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest();
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const link = await this.store.linkOf(token);
    if (!link) throw new UnauthorizedException('Deze koppeling bestaat niet meer.');
    const user = await this.users.findById(link.userId);
    if (!user || user.status !== 'active' || !mergePermissionsFromRoles(user.roles.map((r) => r.role)).includes('*')) {
      throw new UnauthorizedException('Deze koppeling hoort niet bij een beheerder.');
    }
    const t = Date.now();
    const hit = this.hits.get(link.id);
    if (!hit || hit.until < t) this.hits.set(link.id, { n: 1, until: t + 60_000 });
    else if (++hit.n > 180) throw new HttpException('Even te veel aanvragen.', 429);
    req.assistant = link satisfies AssistantLinkRef;
    return true;
  }
}
