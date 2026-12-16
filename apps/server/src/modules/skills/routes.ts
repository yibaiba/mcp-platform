import { Hono } from 'hono';
import { z } from 'zod';
import { zipSync } from 'fflate';
import { owner, paramId, type ApiEnv } from '../../shared/http.js';
import { MAX_SKILL_ARCHIVE_BYTES, unpackZip } from './packageService.js';
import { AppError } from '../../shared/errors.js';
import type { SkillService } from './skillService.js';
export function skillRoutes(
  service: SkillService,
  gitImport: (input: unknown) => Promise<{ package: unknown; source: string; revision: string }>,
) {
  const app = new Hono<ApiEnv>();
  app.get('/', async (c) => c.json(await service.list(owner(c))));
  app.post('/', async (c) =>
    c.json(await service.import(owner(c), { package: await c.req.json(), source: 'upload' }), 201),
  );
  app.post('/zip', async (c) => {
    const contentLength = Number(c.req.header('Content-Length'));
    if (Number.isFinite(contentLength) && contentLength > MAX_SKILL_ARCHIVE_BYTES)
      throw new AppError('SKILL_TOO_LARGE', 'Skill 压缩包体积超出限制', 413);
    const bytes = await readBoundedBytes(c.req.raw, MAX_SKILL_ARCHIVE_BYTES);
    return c.json(
      await service.import(owner(c), {
        package: unpackZip(bytes, []),
        source: 'zip',
      }),
      201,
    );
  });
  app.post('/git', async (c) =>
    c.json(await service.import(owner(c), await gitImport(await c.req.json())), 201),
  );
  app.get('/:id', async (c) => c.json(await service.version(owner(c), paramId(c))));
  app.delete('/:id', async (c) => c.json(await service.remove(owner(c), paramId(c))));
  app.get('/:id/export', async (c) => {
    const version = await service.version(owner(c), paramId(c));
    return new Response(
      Uint8Array.from(
        zipSync(
          Object.fromEntries(
            Object.entries(version.files).map(([path, base64]) => [
              path,
              Buffer.from(base64, 'base64'),
            ]),
          ),
        ),
      ),
      {
        headers: {
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename="${version.name}.zip"`,
        },
      },
    );
  });
  app.post('/:id/install', async (c) => {
    const input = z
      .object({ profileId: z.uuid(), deviceId: z.uuid(), target: z.string().min(1) })
      .strict()
      .parse(await c.req.json());
    return c.json(
      await service.install(owner(c), {
        ...input,
        versionId: paramId(c),
        signal: c.req.raw.signal,
      }),
    );
  });
  return app;
}

async function readBoundedBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new AppError('SKILL_TOO_LARGE', 'Skill 压缩包体积超出限制', 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}
