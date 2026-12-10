import './env.bootstrap';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { logResolvedMediaRoot, resolveMediaRoot } from './config/resolve-media-root';
import { HttpAllExceptionsFilter } from './http-all-exceptions.filter';

async function bootstrap() {
  const mediaRoot = resolveMediaRoot();
  try {
    if (!existsSync(mediaRoot)) mkdirSync(mediaRoot, { recursive: true });
  } catch (e) {
    console.warn(
      `[bootstrap] Kan mediamap niet aanmaken: ${mediaRoot}`,
      e instanceof Error ? e.message : e,
    );
  }
  logResolvedMediaRoot();
  const uploadDir = join(resolveMediaRoot(), 'agenda');
  try {
    mkdirSync(uploadDir, { recursive: true });
  } catch (e) {
    console.warn(
      `[bootstrap] Kan map niet aanmaken (sommige hosts: read-only): ${uploadDir}`,
      e instanceof Error ? e.message : e,
    );
  }

  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.useGlobalFilters(new HttpAllExceptionsFilter());
  app.useStaticAssets(resolveMediaRoot(), { prefix: '/uploads/' });
  /** Bulk-mail met ingebedde afbeeldingen (base64) kan >300 KB JSON zijn. */
  app.useBodyParser('json', { limit: '12mb' });
  app.useBodyParser('urlencoded', { extended: true, limit: '12mb' });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      /** `true` geeft vaker 500/“Internal server error” bij multipart, proxies of extra form-keys. */
      forbidNonWhitelisted: false,
    }),
  );
  const fromEnv = process.env.CORS_ORIGIN?.split(',').map((s) => s.trim()).filter(Boolean) ?? [];
  const origin = [
    ...fromEnv,
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://localhost:3002',
    'http://127.0.0.1:3002',
    'https://www.class-models.be',
    'https://class-models.be',
  ].filter((v, i, a) => a.indexOf(v) === i);
  app.enableCors({
    origin,
    credentials: true,
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Accept'],
    maxAge: 86400,
  });
  // Railway/Render zetten PORT; lokaal/Combell gebruiken vaak API_PORT.
  const port = parseInt(process.env.PORT ?? process.env.API_PORT ?? '4000', 10);
  const server = await app.listen(port, process.env.API_HOST ?? '0.0.0.0');
  /** Grote ZIP-uploads (uren): geen socket-timeout op Nest. */
  const uploadMs = parseInt(process.env.API_UPLOAD_TIMEOUT_MS || '21600000', 10);
  if (Number.isFinite(uploadMs) && uploadMs > 0) {
    server.requestTimeout = uploadMs;
    server.headersTimeout = uploadMs + 120_000;
  } else {
    server.requestTimeout = 0;
    server.headersTimeout = 0;
  }
  server.keepAliveTimeout = 120_000;
  console.log(`API http://localhost:${port} (upload timeout ${server.requestTimeout || 'uit'})`);
}

bootstrap().catch((err) => {
  console.error('[bootstrap] Nest start mislukt:', err);
  process.exit(1);
});
