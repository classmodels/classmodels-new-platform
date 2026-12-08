import { Injectable } from '@nestjs/common';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt } from 'node:crypto';
import { getJwtSecret } from '../auth/jwt-module-options';
import { PrismaService } from '../prisma/prisma.service';

export const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
export const now = () => new Date().toISOString();

// Geen verwarrende tekens (0/O, 1/I/L).
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const TABLES = [
  `CREATE TABLE IF NOT EXISTS AssistantLink (
    id VARCHAR(36) NOT NULL PRIMARY KEY, name VARCHAR(120) NOT NULL, tokenHash VARCHAR(64) NOT NULL, userId VARCHAR(36) NOT NULL,
    createdAt VARCHAR(30) NOT NULL, lastUsedAt VARCHAR(30) NULL, revokedAt VARCHAR(30) NULL)`,
  `CREATE TABLE IF NOT EXISTS AssistantCode (
    codeHash VARCHAR(64) NOT NULL PRIMARY KEY, userId VARCHAR(36) NOT NULL, expiresAt VARCHAR(30) NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS AssistantRequest (
    id VARCHAR(130) NOT NULL PRIMARY KEY, status VARCHAR(16) NOT NULL, httpStatus INT NULL, result LONGTEXT NULL, createdAt VARCHAR(30) NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS SocialSettings (id INT NOT NULL PRIMARY KEY, data LONGTEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS SocialPost (
    id VARCHAR(36) NOT NULL PRIMARY KEY, status VARCHAR(16) NOT NULL, scheduledAt VARCHAR(30) NULL, data LONGTEXT NOT NULL,
    createdAt VARCHAR(30) NOT NULL, updatedAt VARCHAR(30) NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS SocialAd (
    id VARCHAR(36) NOT NULL PRIMARY KEY, status VARCHAR(16) NOT NULL, monthKey VARCHAR(7) NULL, budgetCents INT NOT NULL, data LONGTEXT NOT NULL,
    createdAt VARCHAR(30) NOT NULL, updatedAt VARCHAR(30) NOT NULL)`,
];

/**
 * Eigen tabellen van de koppeling met Elyra Assistent. Ze maken zichzelf aan,
 * zoals de andere tabellen van deze site: live draait niet altijd een migratie.
 */
@Injectable()
export class AssistantStore {
  private ready: Promise<void> | null = null;

  constructor(private readonly prisma: PrismaService) {}

  private ensure(): Promise<void> {
    this.ready ??= (async () => {
      for (const sql of TABLES) await this.prisma.$executeRawUnsafe(sql);
    })().catch((e) => {
      this.ready = null;
      throw e;
    });
    return this.ready;
  }

  async rows<T = Record<string, unknown>>(sql: string, ...values: unknown[]): Promise<T[]> {
    await this.ensure();
    return this.prisma.$queryRawUnsafe<T[]>(sql, ...values);
  }

  /** Geeft het aantal gewijzigde rijen. */
  async run(sql: string, ...values: unknown[]): Promise<number> {
    await this.ensure();
    return this.prisma.$executeRawUnsafe(sql, ...values);
  }

  // --------------------------------------------------------------- koppelen

  /** Een code van tien minuten, één keer te gebruiken. */
  async createCode(userId: string): Promise<{ code: string; expiresAt: string }> {
    const code = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
    await this.run('DELETE FROM AssistantCode WHERE expiresAt < ? OR userId = ?', now(), userId);
    await this.run('INSERT INTO AssistantCode (codeHash, userId, expiresAt) VALUES (?, ?, ?)', sha256(code), userId, expiresAt);
    return { code, expiresAt };
  }

  async pair(codeRaw: string, name: string): Promise<{ token: string; id: string } | null> {
    const hash = sha256(codeRaw.toUpperCase().replace(/[^A-Z0-9]/g, ''));
    const [row] = await this.rows<{ userId: string; expiresAt: string }>('SELECT userId, expiresAt FROM AssistantCode WHERE codeHash = ?', hash);
    if (!row || row.expiresAt < now()) return null;
    // Wie de rij wist, mag koppelen: zo werkt een code maar één keer.
    if ((await this.run('DELETE FROM AssistantCode WHERE codeHash = ?', hash)) !== 1) return null;
    const token = `cma_${randomBytes(32).toString('base64url')}`;
    const id = cryptoId();
    await this.run(
      'INSERT INTO AssistantLink (id, name, tokenHash, userId, createdAt) VALUES (?, ?, ?, ?, ?)',
      id, name.slice(0, 120) || 'Elyra Assistent', sha256(token), row.userId, now(),
    );
    return { token, id };
  }

  async linkOf(token: string): Promise<{ id: string; userId: string } | null> {
    if (!token.startsWith('cma_')) return null;
    const [row] = await this.rows<{ id: string; userId: string; lastUsedAt: string | null }>(
      'SELECT id, userId, lastUsedAt FROM AssistantLink WHERE tokenHash = ? AND revokedAt IS NULL', sha256(token),
    );
    if (!row) return null;
    const minute = new Date(Date.now() - 60_000).toISOString();
    if (!row.lastUsedAt || row.lastUsedAt < minute) await this.run('UPDATE AssistantLink SET lastUsedAt = ? WHERE id = ?', now(), row.id);
    return { id: row.id, userId: row.userId };
  }

  links() {
    return this.rows<{ id: string; name: string; createdAt: string; lastUsedAt: string | null }>(
      'SELECT id, name, createdAt, lastUsedAt FROM AssistantLink WHERE revokedAt IS NULL ORDER BY createdAt DESC',
    );
  }

  revoke(id: string) {
    return this.run('UPDATE AssistantLink SET revokedAt = ? WHERE id = ? AND revokedAt IS NULL', now(), id);
  }

  // ------------------------------------------------------- nooit dubbel doen

  /** `null`: deze opdracht is nieuw en mag uitgevoerd worden. */
  async begin(id: string): Promise<{ status: string; httpStatus: number | null; result: string | null } | null> {
    const find = () =>
      this.rows<{ status: string; httpStatus: number | null; result: string | null }>('SELECT status, httpStatus, result FROM AssistantRequest WHERE id = ?', id);
    const [old] = await find();
    if (old) return old;
    try {
      await this.run("INSERT INTO AssistantRequest (id, status, createdAt) VALUES (?, 'running', ?)", id, now());
      return null;
    } catch {
      return (await find())[0] ?? { status: 'running', httpStatus: null, result: null };
    }
  }

  async finish(id: string, httpStatus: number, result: unknown) {
    await this.run("UPDATE AssistantRequest SET status = 'done', httpStatus = ?, result = ? WHERE id = ?", httpStatus, JSON.stringify(result ?? null).slice(0, 200_000), id);
    await this.run('DELETE FROM AssistantRequest WHERE createdAt < ?', new Date(Date.now() - 30 * 86_400_000).toISOString());
  }
}

export const cryptoId = () => globalThis.crypto.randomUUID();

// ------------------------------------------------------------ versleutelen

const key = () => createHash('sha256').update(`cm-assistant|${process.env.ASSISTANT_SECRET || getJwtSecret()}`).digest();

export function seal(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}

export function unseal(boxed: string): string | null {
  try {
    const b = Buffer.from(boxed, 'base64');
    const d = createDecipheriv('aes-256-gcm', key(), b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export const signAsset = (id: string) => createHmac('sha256', key()).update(`asset|${id}`).digest('hex').slice(0, 32);
