import {
  disconnectConnector,
  isComposioConfigured,
  normalizeUserId,
} from '../../../src/server/composioServer.js';

export async function DELETE(request: Request): Promise<Response> {
  if (!isComposioConfigured()) {
    return Response.json({ error: 'Composio API key is not configured.' }, { status: 503 });
  }

  const url = new URL(request.url, 'http://localhost');
  const segments = url.pathname.split('/').filter(Boolean);
  const connectionId = decodeURIComponent(segments[segments.length - 1] ?? '').trim();

  if (!/^[a-zA-Z0-9_-]{4,120}$/.test(connectionId)) {
    return Response.json({ error: 'Invalid connectionId.' }, { status: 400 });
  }

  const body = (await request.json().catch(() => ({}))) as { userId?: unknown };
  const userId = normalizeUserId(url.searchParams.get('userId') ?? body?.userId);
  if (!userId) {
    return Response.json({ error: 'Invalid userId.' }, { status: 400 });
  }

  try {
    const deleted = await disconnectConnector({ userId, connectionId });
    if (!deleted) {
      return Response.json({ error: 'Connected account not found.' }, { status: 404 });
    }
    return Response.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to disconnect app.';
    return Response.json({ error: message }, { status: 502 });
  }
}
