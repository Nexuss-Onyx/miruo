import { buildOAuthCallbackHtml } from '../../src/server/composioServer.js';

export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url, 'http://localhost');
  const toolkit = url.searchParams.get('toolkit') ?? '';
  const error = url.searchParams.get('error') ?? undefined;
  const status = url.searchParams.get('status') ?? '';
  const ok = !error && status.toLowerCase() !== 'failed';

  return new Response(buildOAuthCallbackHtml({ toolkit, ok, error }), {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
    },
  });
}
