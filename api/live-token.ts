import {
  ApiHttpError,
  createMiruoLiveToken,
  type LiveTokenRequestBody,
} from '../src/server/miruoApi.js';

export async function POST(request: Request): Promise<Response> {
  try {
    const body = (await request.json().catch(() => ({}))) as LiveTokenRequestBody;
    const result = await createMiruoLiveToken(body);
    return Response.json(result, { status: 200 });
  } catch (err) {
    if (err instanceof ApiHttpError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    const message =
      err instanceof Error ? err.message : 'Miruo live voice service is temporarily unavailable.';
    return Response.json({ error: message }, { status: 502 });
  }
}
