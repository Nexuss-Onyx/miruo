import { ApiHttpError, createChatSseStream, type ChatRequestBody } from '../src/server/miruoApi.js';

export async function POST(request: Request): Promise<Response> {
  try {
    const body = (await request.json().catch(() => ({}))) as ChatRequestBody;
    const stream = await createChatSseStream(body);
    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      },
    });
  } catch (err) {
    if (err instanceof ApiHttpError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    const message = err instanceof Error ? err.message : 'Unable to reach Miruo right now.';
    return Response.json({ error: message }, { status: 502 });
  }
}
