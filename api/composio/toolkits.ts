import {
  isComposioConfigured,
  listComposioToolkits,
  normalizeToolkitSlugs,
  normalizeUserId,
  resolveCallbackOrigin,
} from '../../src/server/composioServer.js';

export async function GET(request: Request): Promise<Response> {
  if (!isComposioConfigured()) {
    return Response.json({
      configured: false,
      pinnedItems: [],
      items: [],
      cursor: null,
      totalPages: 1,
    });
  }

  const url = new URL(request.url, 'http://localhost');
  const userId = normalizeUserId(url.searchParams.get('userId'));
  if (!userId) {
    return Response.json({ error: 'Invalid userId.' }, { status: 400 });
  }

  try {
    const search = url.searchParams.get('search') ?? undefined;
    const category = url.searchParams.get('category') ?? undefined;
    const connectedOnly = url.searchParams.get('connectedOnly') === 'true';
    const cursor = url.searchParams.get('cursor') ?? undefined;
    const rawLimit = Number.parseInt(url.searchParams.get('limit') ?? '20', 10);
    const limit = Number.isFinite(rawLimit) ? rawLimit : 20;
    const origin = resolveCallbackOrigin(url.searchParams.get('clientOrigin'));
    const recentRaw = url.searchParams.get('recent') ?? '';
    const recentSlugs = recentRaw.trim()
      ? normalizeToolkitSlugs(recentRaw.split(','))
      : [];

    const data = await listComposioToolkits({
      userId,
      origin,
      search,
      category,
      connectedOnly,
      cursor,
      limit,
      recentSlugs,
    });

    return Response.json({
      configured: true,
      ...data,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to load Composio connectors.';
    return Response.json(
      {
        configured: true,
        pinnedItems: [],
        items: [],
        cursor: null,
        totalPages: 1,
        error: message,
      },
      { status: 502 },
    );
  }
}
