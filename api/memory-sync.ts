import {
  ApiHttpError,
  applyMiruoPueCorrection,
  syncMiruoMemory,
  type MemorySyncRequestBody,
  type PueCorrectionRequestBody,
} from '../src/server/miruoApi.js';

export async function POST(request: Request): Promise<Response> {
  try {
    const url = new URL(request.url);
    const isPueCorrection =
      url.searchParams.get('mode') === 'pue-correction' ||
      url.pathname.endsWith('/pue-correction');
    const body = await request.json().catch(() => ({}));

    if (isPueCorrection) {
      const result = await applyMiruoPueCorrection(body as PueCorrectionRequestBody);
      return Response.json(result, { status: 200 });
    }

    const result = await syncMiruoMemory(body as MemorySyncRequestBody);
    return Response.json(result, { status: 200 });
  } catch (err) {
    if (err instanceof ApiHttpError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    const message = err instanceof Error ? err.message : 'Unable to sync background memory.';
    return Response.json({ error: message }, { status: 502 });
  }
}
