import { Injectable } from '@nestjs/common';
import { seal, unseal } from '../assistant/assistant.store';
import { PrismaService } from '../prisma/prisma.service';

const now = () => new Date().toISOString();

const TABLES = [
  `CREATE TABLE IF NOT EXISTS MaisonSettings (id INT NOT NULL PRIMARY KEY, data LONGTEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS MaisonWallet (userId VARCHAR(36) NOT NULL PRIMARY KEY, balanceCents INT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS MaisonPayment (
    id VARCHAR(64) NOT NULL PRIMARY KEY, userId VARCHAR(36) NOT NULL, amountCents INT NOT NULL, status VARCHAR(16) NOT NULL, createdAt VARCHAR(30) NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS MaisonItem (
    id VARCHAR(36) NOT NULL PRIMARY KEY, userId VARCHAR(36) NOT NULL, kind VARCHAR(16) NOT NULL, status VARCHAR(16) NOT NULL, priceCents INT NOT NULL,
    input LONGTEXT NOT NULL, result LONGTEXT NULL, error TEXT NULL, createdAt VARCHAR(30) NOT NULL, updatedAt VARCHAR(30) NOT NULL)`,
];

export type MaisonSettings = { enabled: boolean; prices: Record<Kind, number>; topups: number[]; printerEmail: string };
export const KINDS = ['rapport', 'portfolio', 'studio', 'setkaart'] as const;
export type Kind = (typeof KINDS)[number];
export type Item = {
  id: string; userId: string; kind: Kind; status: 'running' | 'done' | 'failed'; priceCents: number;
  input: any; result: any; error: string | null; createdAt: string; updatedAt: string;
};
const DEFAULTS: MaisonSettings = {
  enabled: false,
  prices: { rapport: 1500, portfolio: 1000, studio: 300, setkaart: 1000 },
  topups: [1000, 2500, 5000],
  printerEmail: '',
};

/** Uit staat tot de beheerder het aanzet. Tabellen maken zichzelf aan, zoals elders op de site. */
@Injectable()
export class MaisonStore {
  private ready: Promise<void> | null = null;

  constructor(private readonly prisma: PrismaService) {}

  private ensure() {
    this.ready ??= (async () => {
      for (const sql of TABLES) await this.prisma.$executeRawUnsafe(sql);
    })().catch((e) => {
      this.ready = null;
      throw e;
    });
    return this.ready;
  }

  async rows<T>(sql: string, ...v: unknown[]): Promise<T[]> {
    await this.ensure();
    return this.prisma.$queryRawUnsafe<T[]>(sql, ...v);
  }

  async run(sql: string, ...v: unknown[]): Promise<number> {
    await this.ensure();
    return this.prisma.$executeRawUnsafe(sql, ...v);
  }

  // ------------------------------------------------------------ instellingen

  async settings(): Promise<MaisonSettings> {
    const [row] = await this.rows<{ data: string }>('SELECT data FROM MaisonSettings WHERE id = 1');
    const saved = row ? JSON.parse(row.data) : {};
    return { ...DEFAULTS, ...saved, prices: { ...DEFAULTS.prices, ...saved.prices } };
  }

  async saveSettings(input: any): Promise<MaisonSettings> {
    const s = await this.settings();
    if (typeof input?.enabled === 'boolean') s.enabled = input.enabled;
    if (typeof input?.printerEmail === 'string') s.printerEmail = input.printerEmail.trim().slice(0, 200);
    for (const k of KINDS) {
      const p = input?.prices?.[k];
      if (Number.isInteger(p) && p >= 0 && p <= 50_000) s.prices[k] = p;
    }
    const data = JSON.stringify(s);
    if (!(await this.run('UPDATE MaisonSettings SET data = ? WHERE id = 1', data))) {
      const [row] = await this.rows('SELECT id FROM MaisonSettings WHERE id = 1');
      if (!row) await this.run('INSERT INTO MaisonSettings (id, data) VALUES (1, ?)', data);
    }
    return s;
  }

  /** De OpenAI-sleutel: versleuteld, in een eigen rij, en nooit mee met de instellingen naar de browser. */
  async aiKey(): Promise<string> {
    const [row] = await this.rows<{ data: string }>('SELECT data FROM MaisonSettings WHERE id = 2');
    return (row && unseal(row.data)) || '';
  }

  async saveAiKey(key: string) {
    await this.run('DELETE FROM MaisonSettings WHERE id = 2');
    if (key) await this.run('INSERT INTO MaisonSettings (id, data) VALUES (2, ?)', seal(key));
  }

  // ------------------------------------------------------------------ tegoed

  async balance(userId: string): Promise<number> {
    const [w] = await this.rows<{ balanceCents: number }>('SELECT balanceCents FROM MaisonWallet WHERE userId = ?', userId);
    return Number(w?.balanceCents ?? 0);
  }

  private async wallet(userId: string) {
    if ((await this.rows('SELECT userId FROM MaisonWallet WHERE userId = ?', userId)).length) return;
    await this.run('INSERT INTO MaisonWallet (userId, balanceCents) VALUES (?, 0)', userId).catch(async (e) => {
      // Een ander verzoek was net iets sneller.
      if (!(await this.rows('SELECT userId FROM MaisonWallet WHERE userId = ?', userId)).length) throw e;
    });
  }

  async credit(userId: string, cents: number) {
    await this.wallet(userId);
    await this.run('UPDATE MaisonWallet SET balanceCents = balanceCents + ? WHERE userId = ? AND balanceCents + ? >= 0', cents, userId, cents);
  }

  async newPayment(id: string, userId: string, cents: number) {
    await this.run('INSERT INTO MaisonPayment (id, userId, amountCents, status, createdAt) VALUES (?, ?, ?, ?, ?)', id, userId, cents, 'open', now());
  }

  async openPayments(userId: string) {
    const since = new Date(Date.now() - 24 * 3600_000).toISOString();
    return this.rows<{ id: string }>("SELECT id FROM MaisonPayment WHERE userId = ? AND status = 'open' AND createdAt > ? ORDER BY createdAt DESC LIMIT 3", userId, since);
  }

  /** Schrijft een betaling precies één keer bij, ook als Mollie twee keer verwittigt. */
  async settlePayment(id: string, status: string): Promise<{ userId: string; amountCents: number } | null> {
    const [p] = await this.rows<{ userId: string; amountCents: number; status: string }>('SELECT userId, amountCents, status FROM MaisonPayment WHERE id = ?', id);
    if (!p || p.status === 'paid') return null;
    if (status !== 'paid') {
      if (['expired', 'canceled', 'failed'].includes(status)) await this.run("UPDATE MaisonPayment SET status = ? WHERE id = ? AND status = 'open'", status, id);
      return null;
    }
    await this.wallet(p.userId);
    const done = await this.prisma.$transaction(async (tx) => {
      if (!(await tx.$executeRawUnsafe("UPDATE MaisonPayment SET status = 'paid' WHERE id = ? AND status <> 'paid'", id))) return false;
      await tx.$executeRawUnsafe('UPDATE MaisonWallet SET balanceCents = balanceCents + ? WHERE userId = ?', Number(p.amountCents), p.userId);
      return true;
    });
    return done ? { userId: p.userId, amountCents: Number(p.amountCents) } : null;
  }

  // --------------------------------------------------------------- opdrachten

  private parse(r: any): Item {
    const read = (v: unknown) => (typeof v === 'string' && v ? JSON.parse(v) : null);
    return { ...r, priceCents: Number(r.priceCents), input: read(r.input), result: read(r.result) };
  }

  async item(id: string, userId: string): Promise<Item | null> {
    const [r] = await this.rows('SELECT * FROM MaisonItem WHERE id = ? AND userId = ?', id, userId);
    return r ? this.parse(r) : null;
  }

  async items(userId: string): Promise<Item[]> {
    return (await this.rows('SELECT * FROM MaisonItem WHERE userId = ? ORDER BY createdAt DESC LIMIT 100', userId)).map((r) => this.parse(r));
  }

  async allItems(): Promise<Item[]> {
    return (await this.rows("SELECT * FROM MaisonItem WHERE status = 'done' ORDER BY createdAt DESC LIMIT 300")).map((r) => this.parse(r));
  }

  /** Neemt het tegoed af en maakt de opdracht, samen of helemaal niet. Geeft false bij te weinig tegoed. */
  async open(it: Pick<Item, 'id' | 'userId' | 'kind' | 'priceCents' | 'input'> & { status?: string; result?: unknown }): Promise<boolean> {
    await this.ensure();
    if (it.priceCents > 0) await this.wallet(it.userId);
    const t = now();
    return this.prisma.$transaction(async (tx) => {
      if (it.priceCents > 0) {
        const paid = await tx.$executeRawUnsafe(
          'UPDATE MaisonWallet SET balanceCents = balanceCents - ? WHERE userId = ? AND balanceCents >= ?', it.priceCents, it.userId, it.priceCents);
        if (!paid) return false;
      }
      await tx.$executeRawUnsafe(
        'INSERT INTO MaisonItem (id, userId, kind, status, priceCents, input, result, error, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)',
        it.id, it.userId, it.kind, it.status ?? 'running', it.priceCents, JSON.stringify(it.input), it.result ? JSON.stringify(it.result) : null, t, t);
      return true;
    });
  }

  async finish(id: string, result: unknown): Promise<boolean> {
    return (await this.run("UPDATE MaisonItem SET status = 'done', result = ?, updatedAt = ? WHERE id = ? AND status = 'running'", JSON.stringify(result), now(), id)) > 0;
  }

  async update(id: string, result: unknown) {
    return this.run('UPDATE MaisonItem SET result = ?, updatedAt = ? WHERE id = ?', JSON.stringify(result), now(), id);
  }

  /** Mislukt: het tegoed komt precies één keer terug. */
  async fail(it: Pick<Item, 'id' | 'userId' | 'priceCents'>, message: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const n = await tx.$executeRawUnsafe("UPDATE MaisonItem SET status = 'failed', error = ?, updatedAt = ? WHERE id = ? AND status = 'running'", message, now(), it.id);
      if (n && it.priceCents > 0) await tx.$executeRawUnsafe('UPDATE MaisonWallet SET balanceCents = balanceCents + ? WHERE userId = ?', it.priceCents, it.userId);
    });
  }

  async remove(id: string, userId: string) {
    return this.run("DELETE FROM MaisonItem WHERE id = ? AND userId = ? AND status <> 'running'", id, userId);
  }
}
