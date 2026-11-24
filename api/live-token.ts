import {
  ApiHttpError,
  createMiruoLiveToken,
  executeMiruoLiveTools,
  type LiveTokenRequestBody,
  type LiveToolRequestBody,
} from '../src/server/miruoApi.js';

export async function POST(request: Request): Promise<Response> {
  try {
    const url = new URL(request.url);
    const isToolRequest =
      url.searchParams.get('mode') === 'tool' || url.pathname.endsWith('/live-tool');
    const body = await request.json().catch(() => ({}));

    if (isToolRequest) {
      const result = await executeMiruoLiveTools(body as LiveToolRequestBody);
      return Response.json(result, { status: 200 });
    }

    const result = await createMiruoLiveToken(body as LiveTokenRequestBody);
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

