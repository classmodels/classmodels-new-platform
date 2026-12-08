import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { MaisonStore } from './maison.store';

const OPENAI = 'https://api.openai.com/v1';

/** Praat met OpenAI. De sleutel staat in de backsite bij Maison Match en verlaat de server niet. */
@Injectable()
export class MaisonAi {
  private readonly log = new Logger(MaisonAi.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: MaisonStore,
  ) {}

  /** Bewaart de sleutel pas als OpenAI ze aanvaardt. Een lege sleutel wist ze. */
  async saveKey(input: unknown) {
    const key = typeof input === 'string' ? input.trim() : '';
    if (key) {
      if (!/^sk-[\w-]{20,400}$/.test(key)) throw new BadRequestException('Dit is geen OpenAI-sleutel. Ze begint met sk-');
      const res = await fetch(`${OPENAI}/models`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(20_000) }).catch(() => null);
      if (!res) throw new BadRequestException('OpenAI is even niet bereikbaar. Probeer straks opnieuw.');
      // 403: een sleutel met beperkte rechten mag de lijst niet zien, maar kan wel geldig zijn.
      if (res.status === 401) throw new BadRequestException('OpenAI aanvaardt deze sleutel niet. Kopieer ze opnieuw.');
      if (!res.ok && res.status !== 403) throw new BadRequestException('OpenAI is even niet bereikbaar. Probeer straks opnieuw.');
    }
    await this.store.saveAiKey(key);
    return { ok: true };
  }

  async key(): Promise<string> {
    const own = await this.store.aiKey();
    if (own) return own;
    const env = process.env.OPENAI_API_KEY?.trim();
    if (env) return env;
    await this.prisma.ensureModelIntakeSettings();
    const rows = await this.prisma.$queryRawUnsafe<{ openaiKey: string | null }[]>('SELECT openaiKey FROM ModelIntakeSettings WHERE id = 1');
    return rows[0]?.openaiKey?.trim() ?? '';
  }

  private async call(path: string, init: { headers?: Record<string, string>; body: FormData | string }) {
    const key = await this.key();
    if (!key) throw new BadRequestException('Maison Match is nog niet klaar voor gebruik.');
    const res = await fetch(`${OPENAI}${path}`, {
      method: 'POST',
      body: init.body,
      headers: { ...init.headers, Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(280_000),
    });
    const data: any = await res.json().catch(() => ({}));
    if (res.ok) return data;
    const code = String(data?.error?.code ?? '');
    this.log.warn(`OpenAI ${path} ${res.status} ${code} ${String(data?.error?.param ?? '')}`);
    const err = new BadRequestException(
      /moderation|content_policy|safety/i.test(code)
        ? 'Deze foto of wens mag niet bewerkt worden. Kies een andere.'
        : code === 'insufficient_quota'
          ? 'Het AI-tegoed van Class-Models is op. Verwittig Class-Models.'
          : 'De AI is even niet bereikbaar. Probeer later opnieuw.',
    );
    throw Object.assign(err, { param: data?.error?.param });
  }

  async json<T>(prompt: { system: string; user: string }, images: Buffer[], schema: Record<string, unknown>): Promise<T> {
    const data = await this.call('/chat/completions', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: process.env.MAISON_VISION_MODEL?.trim() || 'gpt-4.1',
        messages: [
          { role: 'system', content: prompt.system },
          {
            role: 'user',
            content: [
              { type: 'text', text: prompt.user },
              ...images.flatMap((b, i) => [
                { type: 'text', text: `Foto ${i + 1}:` },
                { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b.toString('base64')}` } },
              ]),
            ],
          },
        ],
        response_format: { type: 'json_schema', json_schema: { name: 'antwoord', strict: true, schema } },
      }),
    });
    const text = data?.choices?.[0]?.message?.content;
    if (typeof text !== 'string') throw new BadRequestException('De AI kon deze foto’s niet beoordelen. Kies andere foto’s.');
    return JSON.parse(text) as T;
  }

  async edit(image: Buffer, prompt: string, size: string): Promise<Buffer> {
    const attempt = (faithful: boolean) => {
      const form = new FormData();
      form.append('model', process.env.MAISON_IMAGE_MODEL?.trim() || 'gpt-image-1.5');
      form.append('image', new Blob([new Uint8Array(image)], { type: 'image/jpeg' }), 'foto.jpg');
      form.append('prompt', prompt);
      form.append('size', size);
      form.append('quality', 'high');
      form.append('output_format', 'jpeg');
      if (faithful) form.append('input_fidelity', 'high');
      return this.call('/images/edits', { body: form });
    };
    // Niet elk beeldmodel kent input_fidelity.
    const data = await attempt(true).catch((e) => {
      if (e?.param === 'input_fidelity') return attempt(false);
      throw e;
    });
    const b64 = data?.data?.[0]?.b64_json;
    if (typeof b64 !== 'string') throw new BadRequestException('De AI gaf geen foto terug.');
    return Buffer.from(b64, 'base64');
  }
}
