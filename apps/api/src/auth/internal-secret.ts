import { createHash, timingSafeEqual } from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';

const hash = (v: string) => createHash('sha256').update(v).digest();

/**
 * Alleen de website-server mag bij dossiers en sleutels. Het geheim staat op beide servers
 * (CM_INTERNAL_SECRET) en nooit in de code. Ontbreekt het, dan blijft alles dicht.
 */
export function assertInternal(header?: string) {
  const secret = (process.env.CM_INTERNAL_SECRET || '').trim();
  if (secret.length < 32 || !header || !timingSafeEqual(hash(header), hash(secret))) throw new UnauthorizedException();
}

/** Teksten met deze sleutel zijn intern en gaan nooit mee met de publieke sitetexten. */
export const INTERNAL_PREFIX = 'cm.internal.';
