import { getMiruoHealthPayload } from '../src/server/miruoApi.js';

export async function GET(): Promise<Response> {
  return Response.json(getMiruoHealthPayload({ liveWs: false }), { status: 200 });
}

