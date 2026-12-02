import test from 'node:test';
import assert from 'node:assert/strict';
import { CloudSyncController } from './cloudSyncClient.js';
import { createEmptyCloudSnapshot } from './cloudSyncModel.js';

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
