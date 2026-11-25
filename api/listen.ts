import { handleListenActionRequest } from '../src/server/listenApi.js';
import { ApiHttpError } from '../src/server/miruoApi.js';

export async function POST(request: Request): Promise<Response> {
  try {
    const body = await request.json().catch(() => ({}));
    const result = await handleListenActionRequest(body);
    return Response.json(result, { status: 200 });
  } catch (err) {
    if (err instanceof ApiHttpError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    const message =
      err instanceof Error ? err.message : 'Unable to process Listen transcription request.';
    return Response.json({ error: message }, { status: 502 });
  }
}
