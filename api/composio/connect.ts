import {
  initiateConnectorAuth,
  isComposioConfigured,
  normalizeToolkitSlug,
  normalizeUserId,
  resolveCallbackOrigin,
} from '../../src/server/composioServer.js';

export async function POST(request: Request): Promise<Response> {
  if (!isComposioConfigured()) {
    return Response.json(
      { error: 'Composio API key is not configured. Add COMPOSIO_API_KEY in Settings > Secrets.' },
      { status: 503 },
    );
  }

  const body = (await request.json().catch(() => ({}))) as {
    userId?: unknown;
    toolkitSlug?: unknown;
    clientOrigin?: unknown;
  };
  const userId = normalizeUserId(body.userId);
  const toolkitSlug = normalizeToolkitSlug(body.toolkitSlug);
  if (!userId || !toolkitSlug) {
    return Response.json({ error: 'Valid userId and toolkitSlug are required.' }, { status: 400 });
  }

  try {
    const origin = resolveCallbackOrigin(body.clientOrigin);
    const result = await initiateConnectorAuth({ userId, toolkitSlug, origin });
    return Response.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to start connector authorization.';
    return Response.json({ error: message }, { status: 502 });
  }
}
