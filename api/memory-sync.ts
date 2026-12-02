import {
  ApiHttpError,
  applyMiruoPueCorrection,
  getMiruoCloudSyncState,
  handleTelegramAssistantRequest,
  syncMiruoCloudState,
  syncMiruoMemory,
  type CloudSyncRequestBody,
  type MemorySyncRequestBody,
  type PueCorrectionRequestBody,
} from '../src/server/miruoApi.js';

export async function GET(request: Request): Promise<Response> {
  try {
    const url = new URL(request.url);
    const mode = url.searchParams.get('mode');
    const isTelegramAssistant =
      mode === 'telegram-assistant' ||
      url.pathname.endsWith('/telegram-assistant');
    if (isTelegramAssistant) {
      const query: Record<string, string | undefined> = {};
      url.searchParams.forEach((v, k) => {
        query[k] = v;
      });
      const result = await handleTelegramAssistantRequest({
        method: 'GET',
        query,
        authHeader: request.headers.get('authorization'),
      });
      return Response.json(result, { status: 200 });
    }

    const isCloudSync =
      mode === 'cloud-sync' ||
      url.pathname.endsWith('/cloud-sync');

    if (!isCloudSync) {
      return Response.json({ error: 'Method not allowed' }, { status: 405 });
    }

    const verify = url.searchParams.get('verify') === '1';
    const diagnose = url.searchParams.get('diagnose') === '1';
    const result = await getMiruoCloudSyncState({ verify, diagnose });
    return Response.json(result, { status: 200 });
  } catch (err) {
    if (err instanceof ApiHttpError) {
      return Response.json(
        { error: err.message, ...(err.details ?? {}) },
        { status: err.status },
      );
    }
    const message = err instanceof Error ? err.message : 'Unable to read cloud sync state.';
    return Response.json({ error: message }, { status: 502 });
  }
}

export async function POST(request: Request): Promise<Response> {
  try {
    const url = new URL(request.url);
    const mode = url.searchParams.get('mode');
    const isTelegramAssistant =
      mode === 'telegram-assistant' ||
      url.pathname.endsWith('/telegram-assistant');
    const isPueCorrection =
      mode === 'pue-correction' ||
      url.pathname.endsWith('/pue-correction');
    const isCloudSync =
      mode === 'cloud-sync' ||
      url.pathname.endsWith('/cloud-sync');
    const body = await request.json().catch(() => ({}));

    if (isTelegramAssistant) {
      const query: Record<string, string | undefined> = {};
      url.searchParams.forEach((v, k) => {
        query[k] = v;
      });
      const result = await handleTelegramAssistantRequest({
        method: 'POST',
        query,
        body: (body && typeof body === 'object' ? body : {}) as Record<string, unknown>,
        authHeader: request.headers.get('authorization'),
      });
      return Response.json(result, { status: 200 });
    }

    if (isCloudSync) {
      const result = await syncMiruoCloudState(body as CloudSyncRequestBody);
      return Response.json(result, { status: 200 });
    }

    if (isPueCorrection) {
      const result = await applyMiruoPueCorrection(body as PueCorrectionRequestBody);
      return Response.json(result, { status: 200 });
    }

    const result = await syncMiruoMemory(body as MemorySyncRequestBody);
    return Response.json(result, { status: 200 });
  } catch (err) {
    if (err instanceof ApiHttpError) {
      return Response.json(
        { error: err.message, ...(err.details ?? {}) },
        { status: err.status },
      );
    }
    const message = err instanceof Error ? err.message : 'Unable to sync background memory.';
    return Response.json({ error: message }, { status: 502 });
  }
}

