import {
  isComposioConfigured,
  listComposioCategories,
} from '../../src/server/composioServer.js';

export async function GET(): Promise<Response> {
  if (!isComposioConfigured()) {
    return Response.json({ configured: false, categories: [] });
  }
  try {
    const categories = await listComposioCategories();
    return Response.json({ configured: true, categories });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to load categories.';
    return Response.json({ configured: true, categories: [], error: message }, { status: 502 });
  }
}
