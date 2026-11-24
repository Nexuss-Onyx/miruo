import {
  ApiHttpError,
  syncMiruoMemory,
  type MemorySyncRequestBody,
} from '../src/server/miruoApi.js';

export async function POST(request: Request): Promise<Response> {
  try {
    const body = (await request.json().catch(() => ({}))) as MemorySyncRequestBody;
    const result = await syncMiruoMemory(body);
    return Response.json(result, { status: 200 });
  } catch (err) {
    if (err instanceof ApiHttpError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    const message = err instanceof Error ? err.message : 'Unable to sync background memory.';
    return Response.json({ error: message }, { status: 502 });
  }
}
