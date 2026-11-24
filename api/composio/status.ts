import {
  checkConnectorStatus,
  isComposioConfigured,
  normalizeToolkitSlug,
  normalizeUserId,
  resolveCallbackOrigin,
} from '../../src/server/composioServer.js';

export async function GET(request: Request): Promise<Response> {
  if (!isComposioConfigured()) {
    return Response.json({ configured: false, isConnected: false });
  }

  const url = new URL(request.url, 'http://localhost');
  const userId = normalizeUserId(url.searchParams.get('userId'));
  const toolkitSlug = normalizeToolkitSlug(url.searchParams.get('toolkitSlug'));
  if (!userId || !toolkitSlug) {
    return Response.json({ error: 'Valid userId and toolkitSlug are required.' }, { status: 400 });
  }

  try {
    const origin = resolveCallbackOrigin(url.searchParams.get('clientOrigin'));
    const status = await checkConnectorStatus({ userId, origin, toolkitSlug });
    return Response.json({ configured: true, ...status });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to check connector status.';
    return Response.json(
      { configured: true, isConnected: false, error: message },
      { status: 502 },
    );
  }
}
