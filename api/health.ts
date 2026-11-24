export async function GET(): Promise<Response> {
  return Response.json({ ok: true, liveWs: false });
}
