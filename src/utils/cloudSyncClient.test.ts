import test from 'node:test';
import assert from 'node:assert/strict';
import { CloudSyncController, type CloudSyncClientStatus } from './cloudSyncClient.js';
import { createEmptyCloudSnapshot, type TelegramDiagnosisReport } from './cloudSyncModel.js';

function createMemoryLocalStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => store.clear(),
  };
}

function withMockWindow(fn: (storage: ReturnType<typeof createMemoryLocalStorage>) => Promise<void>) {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const storage = createMemoryLocalStorage();
  (globalThis as Record<string, unknown>).window = {
    localStorage: storage,
    matchMedia: () => ({ matches: false }),
  };
  return fn(storage).finally(() => {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  });
}

test('CloudSyncController stays silent when Telegram cloud sync is not configured', async () => {
  await withMockWindow(async () => {
    let failures = 0;
    const controller = new CloudSyncController({
      retryDelaysMs: [0],
      onVerifiedFailure: () => {
        failures += 1;
      },
      fetchImpl: async () =>
        new Response(JSON.stringify({ ok: true, configured: false, snapshot: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });

    await controller.hydrateFromCloud();
    controller.markSectionDirty('stream');
    await controller.pushNow();
    assert.equal(failures, 0);
    controller.dispose();
  });
});

test('CloudSyncController hydrates empty localStorage from Telegram cloud snapshot', async () => {
  await withMockWindow(async (storage) => {
    const remote = createEmptyCloudSnapshot(500);
    remote.sections.stream.updatedAt = 500;
    remote.sections.stream.messages.push({
      id: 'cloud_m1',
      role: 'assistant',
      content: 'Welcome back from cloud',
      createdAt: 500,
    });
    remote.sections.preferences.updatedAt = 500;
    remote.sections.preferences.themeOverride = 'dark';

    let hydratedMessages = 0;
    let hydratedTheme: string | null | undefined;
    let failures = 0;

    // Minimal document stub for applyTheme inside saveTheme
    const prevDocument = (globalThis as Record<string, unknown>).document;
    (globalThis as Record<string, unknown>).document = {
      documentElement: {
        classList: { add: () => {}, remove: () => {} },
        style: { colorScheme: '' },
      },
    };

    try {
      const controller = new CloudSyncController({
        retryDelaysMs: [0],
        onHydrate: (update) => {
          if (update.messages) hydratedMessages = update.messages.length;
          if (update.themeOverride !== undefined) hydratedTheme = update.themeOverride;
        },
        onVerifiedFailure: () => {
          failures += 1;
        },
        fetchImpl: async () =>
          new Response(JSON.stringify({ ok: true, configured: true, snapshot: remote }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      });

      await controller.hydrateFromCloud();
      assert.equal(hydratedMessages, 1);
      assert.equal(hydratedTheme, 'dark');
      assert.equal(failures, 0);
      assert.ok(storage.getItem('miruo_stream_v1')?.includes('Welcome back from cloud'));
      controller.dispose();
    } finally {
      if (prevDocument === undefined) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        (globalThis as Record<string, unknown>).document = prevDocument;
      }
    }
  });
});

test('CloudSyncController suppresses toast if verification passes and emits at most once when verified failing', async () => {
  await withMockWindow(async () => {
    let failures = 0;
    let verifyOk = true;

    const controller = new CloudSyncController({
      retryDelaysMs: [0, 0],
      onVerifiedFailure: () => {
        failures += 1;
      },
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('verify=1') && verifyOk) {
          return new Response(JSON.stringify({ ok: true, configured: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: 'Telegram unreachable' }), { status: 502 });
      },
    });

    // First attempt: push fails, retries fail, but verify=1 succeeds -> no toast!
    await controller.hydrateFromCloud();
    assert.equal(failures, 0);

    // Second attempt: verify=1 also fails -> emits toast ONCE!
    verifyOk = false;
    await controller.hydrateFromCloud();
    assert.equal(failures, 1);

    // Third attempt: still failing -> must NOT emit duplicate toast!
    controller.markSectionDirty('stream');
    await controller.pushNow();
    assert.equal(failures, 1);
    controller.dispose();
  });
});

test('CloudSyncController immediately pushes pre-existing localStorage data on boot when cloud is empty', async () => {
  await withMockWindow(async (storage) => {
    storage.setItem(
      'miruo_stream_v1',
      JSON.stringify([
        { id: 'local_1', role: 'user', content: 'Previous local conversation', createdAt: 1000 },
      ]),
    );

    let postCount = 0;
    let pushedBody: { snapshot?: { sections?: { stream?: { messages?: Array<{ id: string }> } } } } = {};

    const controller = new CloudSyncController({
      retryDelaysMs: [0],
      fetchImpl: async (_input, init) => {
        if (init?.method === 'POST') {
          postCount += 1;
          pushedBody = JSON.parse(String(init.body || '{}')) as typeof pushedBody;
          return new Response(
            JSON.stringify({
              ok: true,
              configured: true,
              status: 'synced',
              snapshot: pushedBody.snapshot,
              hash: 'abc',
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true, configured: true, snapshot: null }), {
          status: 200,
        });
      },
    });

    await Promise.race([
      controller.hydrateFromCloud(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('hydrateFromCloud timed out')), 1000)),
    ]);

    assert.equal(postCount, 1);
    assert.equal(pushedBody.snapshot?.sections?.stream?.messages?.[0]?.id, 'local_1');
    controller.dispose();
  });
});

test('CloudSyncController merges and pushes when localStorage has turns newer than cloud snapshot', async () => {
  await withMockWindow(async (storage) => {
    storage.setItem(
      'miruo_stream_v1',
      JSON.stringify([
        { id: 'm1', role: 'user', content: 'first', createdAt: 100 },
        { id: 'm2', role: 'assistant', content: 'second', createdAt: 200 },
      ]),
    );

    const remote = createEmptyCloudSnapshot(100);
    remote.sections.stream.updatedAt = 100;
    remote.sections.stream.messages.push({
      id: 'm1',
      role: 'user',
      content: 'first',
      createdAt: 100,
    });

    let postCount = 0;
    let pushedIds: string[] = [];

    const controller = new CloudSyncController({
      retryDelaysMs: [0],
      fetchImpl: async (_input, init) => {
        if (init?.method === 'POST') {
          postCount += 1;
          const body = JSON.parse(String(init.body || '{}')) as {
            snapshot?: { sections?: { stream?: { messages?: Array<{ id: string }> } } };
          };
          pushedIds = (body.snapshot?.sections?.stream?.messages ?? []).map((m) => m.id);
          return new Response(
            JSON.stringify({
              ok: true,
              configured: true,
              status: 'synced',
              snapshot: body.snapshot,
              hash: 'merged',
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true, configured: true, snapshot: remote }), {
          status: 200,
        });
      },
    });

    await Promise.race([
      controller.hydrateFromCloud(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('hydrateFromCloud timed out')), 1000)),
    ]);

    assert.equal(postCount, 1);
    assert.deepEqual(pushedIds, ['m1', 'm2']);
    controller.dispose();
  });
});

test('CloudSyncController emits status transitions, captures deep diagnosis on non-JSON 502 failure, and recovers on retrySync', async () => {
  await withMockWindow(async () => {
    let failing = true;
    const statuses: CloudSyncClientStatus[] = [];
    let failures = 0;
    let recoveries = 0;

    const diagnosisReport: TelegramDiagnosisReport = {
      ok: false,
      configured: true,
      checkedAt: Date.now(),
      targetPeer: '-1004327844302',
      errorCode: 'PEER_NOT_FOUND',
      rpcCode: null,
      summary: 'Configured Telegram storage channel was not found for this account.',
      recommendation: 'Ensure the Telegram account owns or joined channel -1004327844302.',
      scannedActiveDialogs: 12,
      scannedArchivedDialogs: 2,
      checks: [
        { step: 'config', label: 'Environment credentials', ok: true, durationMs: 0, detail: 'OK' },
        { step: 'connect', label: 'MTProto connection', ok: true, durationMs: 42, detail: 'OK' },
        { step: 'auth', label: 'Session authorization', ok: true, durationMs: 18, detail: 'OK' },
        {
          step: 'peer_resolve',
          label: 'Storage peer lookup',
          ok: false,
          durationMs: 120,
          detail: 'Missing from 12 active and 2 archived dialogs.',
        },
      ],
    };

    const controller = new CloudSyncController({
      retryDelaysMs: [0],
      onStatusChange: (status) => statuses.push(status),
      onVerifiedFailure: () => {
        failures += 1;
      },
      onSyncRecovered: () => {
        recoveries += 1;
      },
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('diagnose=1')) {
          return new Response(
            JSON.stringify({ ok: !failing, configured: true, diagnosis: diagnosisReport }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (failing) {
          if (url.includes('verify=1')) {
            return new Response(
              JSON.stringify({
                error: 'Configured Telegram storage channel was not found for this account.',
                errorCode: 'PEER_NOT_FOUND',
                recommendation: 'Join channel -1004327844302.',
              }),
              { status: 502, headers: { 'Content-Type': 'application/json' } },
            );
          }
          // Simulate raw HTML 502 gateway response
          return new Response('<html><body>Bad Gateway</body></html>', {
            status: 502,
            headers: { 'Content-Type': 'text/html' },
          });
        }
        return new Response(JSON.stringify({ ok: true, configured: true, snapshot: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    await controller.hydrateFromCloud();
    assert.equal(failures, 1);
    const errorStatus = controller.getStatus();
    assert.equal(errorStatus.status, 'error');
    assert.equal(errorStatus.errorCode, 'PEER_NOT_FOUND');
    assert.equal(errorStatus.diagnosis?.checks.length, 4);
    assert.equal(errorStatus.diagnosis?.scannedActiveDialogs, 12);

    // Recover and retry manually
    failing = false;
    await controller.retrySync();
    assert.equal(recoveries, 1);
    const recoveredStatus = controller.getStatus();
    assert.equal(recoveredStatus.status, 'synced');
    assert.equal(recoveredStatus.lastError, null);
    assert.ok(statuses.some((s) => s.status === 'syncing'));
    controller.dispose();
  });
});

test('CloudSyncController initializes empty channel with baseline push and surfaces POST write errors without masking via verify=1', async () => {
  await withMockWindow(async () => {
    let postAttempts = 0;
    let verifyCalls = 0;
    let failures = 0;

    // 1) When channel has no snapshot yet (remote=null) and local is empty, baseline push runs and sets lastSyncedAt
    const healthyController = new CloudSyncController({
      retryDelaysMs: [0],
      fetchImpl: async (_input, init) => {
        if (init?.method === 'POST') {
          postAttempts += 1;
          return new Response(
            JSON.stringify({
              ok: true,
              configured: true,
              status: 'synced',
              snapshot: JSON.parse(String(init.body || '{}')).snapshot,
              hash: 'baseline',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ ok: true, configured: true, snapshot: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    await healthyController.hydrateFromCloud();
    assert.equal(postAttempts, 1);
    assert.equal(healthyController.getStatus().status, 'synced');
    assert.ok(healthyController.getStatus().lastSyncedAt > 0);
    healthyController.dispose();
  });

  await withMockWindow(async () => {
    let verifyCalls = 0;
    let failures = 0;

    // 2) When POST fails with ACCESS_DENIED, read-only verify=1 must NOT clear the error into "synced"
    const writeFailingController = new CloudSyncController({
      retryDelaysMs: [0],
      onVerifiedFailure: () => {
        failures += 1;
      },
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.includes('verify=1')) {
          verifyCalls += 1;
          return new Response(JSON.stringify({ ok: true, configured: true }), { status: 200 });
        }
        if (url.includes('diagnose=1')) {
          return new Response(
            JSON.stringify({
              ok: false,
              configured: true,
              diagnosis: {
                ok: false,
                configured: true,
                checkedAt: Date.now(),
                targetPeer: '-1004327844302',
                errorCode: 'ACCESS_DENIED',
                rpcCode: 'CHAT_WRITE_FORBIDDEN',
                summary: 'Telegram account lacks access to post in the storage channel.',
                recommendation: 'Grant admin post permission.',
                checks: [],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (init?.method === 'POST') {
          return new Response(
            JSON.stringify({
              error: 'Telegram account lacks access to post in the storage channel.',
              errorCode: 'ACCESS_DENIED',
              rpcCode: 'CHAT_WRITE_FORBIDDEN',
              recommendation: 'Grant admin post permission.',
            }),
            { status: 502, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ ok: true, configured: true, snapshot: null }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    await writeFailingController.hydrateFromCloud();
    assert.equal(verifyCalls, 0);
    assert.equal(failures, 1);
    assert.equal(writeFailingController.getStatus().status, 'error');
    assert.equal(writeFailingController.getStatus().errorCode, 'ACCESS_DENIED');
    assert.equal(writeFailingController.getStatus().lastSyncedAt, 0);
    writeFailingController.dispose();
  });
});
