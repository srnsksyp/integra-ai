import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { describe, it } from "node:test";
import { initTRPC } from "@trpc/server";
import { drizzle } from "drizzle-orm/pg-proxy";

type SubscriptionRow = {
  id: string;
  userId: string;
  name: string;
  url: string;
  events: string[];
  includeTranscript: boolean;
  active: boolean;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

type SecretRow = {
  id: string;
  subscriptionId: string;
  secretPrefix: string;
  secretEncrypted: string;
  version: number;
  isActive: boolean;
  revokedAt: Date | null;
  createdAt: Date;
};

type DeliveryRow = {
  id: string;
  userId: string;
  subscriptionId: string;
  secretId: string | null;
  eventId: string;
  idempotencyKey: string;
  status: string;
  attemptCount: number;
  maxAttempts: number;
  nextRetryAt: Date | null;
  lockedAt: Date | null;
  lastAttemptAt: Date | null;
  deliveredAt: Date | null;
  responseStatus: number | null;
  responseBodyPreview: string | null;
  errorMessage: string | null;
  requestDurationMs: number | null;
  createdAt: Date;
  updatedAt: Date;
};

interface DbSnapshot {
  subscriptions: SubscriptionRow[];
  secrets: SecretRow[];
  deliveries: DeliveryRow[];
}

function cloneSnapshot(src: DbSnapshot): DbSnapshot {
  return {
    subscriptions: src.subscriptions.map((s) => ({
      ...s,
      events: [...s.events],
      deletedAt: s.deletedAt ? new Date(s.deletedAt) : null,
      createdAt: new Date(s.createdAt),
      updatedAt: new Date(s.updatedAt),
    })),
    secrets: src.secrets.map((s) => ({
      ...s,
      revokedAt: s.revokedAt ? new Date(s.revokedAt) : null,
      createdAt: new Date(s.createdAt),
    })),
    deliveries: src.deliveries.map((d) => ({
      ...d,
      nextRetryAt: d.nextRetryAt ? new Date(d.nextRetryAt) : null,
      lockedAt: d.lockedAt ? new Date(d.lockedAt) : null,
      lastAttemptAt: d.lastAttemptAt ? new Date(d.lastAttemptAt) : null,
      deliveredAt: d.deliveredAt ? new Date(d.deliveredAt) : null,
      createdAt: new Date(d.createdAt),
      updatedAt: new Date(d.updatedAt),
    })),
  };
}

function toPgTs(d: Date | string | null): string | null {
  if (!d) return null;
  const s = d instanceof Date ? d.toISOString() : String(d);
  return s.replace("T", " ").replace("Z", "");
}

function createTransactionalMockDb() {
  let state: DbSnapshot = {
    subscriptions: [],
    secrets: [],
    deliveries: [],
  };
  let failOnceOn: ((sql: string) => boolean) | null = null;
  const locks = new Map<string, Promise<void>>();

  async function acquireLock(key: string): Promise<() => void> {
    while (locks.has(key)) {
      await locks.get(key);
    }
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    locks.set(key, promise);
    return () => {
      locks.delete(key);
      release();
    };
  }

  function enforceActiveSecretUniqueIndex(snapshot: DbSnapshot) {
    const activeBySub = new Set<string>();
    for (const sec of snapshot.secrets) {
      if (sec.isActive) {
        if (activeBySub.has(sec.subscriptionId)) {
          const err = new Error(
            'duplicate key value violates unique constraint "webhook_subscription_secrets_one_active_idx"'
          ) as Error & { code?: string };
          err.code = "23505";
          throw err;
        }
        activeBySub.add(sec.subscriptionId);
      }
    }
  }

  async function executeSql(
    target: DbSnapshot,
    sqlText: string,
    params: unknown[],
    heldLocks?: Array<() => void>
  ): Promise<{ rows: unknown[][] }> {
    if (failOnceOn && failOnceOn(sqlText)) {
      failOnceOn = null;
      throw new Error("Simulated database failure");
    }

    const normalized = sqlText.replace(/\s+/g, " ").trim().toLowerCase();

    // SELECT from webhook_subscriptions
    if (normalized.startsWith('select') && normalized.includes('from "webhook_subscriptions"')) {
      const subId = params[0] as string;
      const userId = params[1] as string;
      if (normalized.includes("for update") && heldLocks) {
        heldLocks.push(await acquireLock(`sub:${subId}`));
      }
      const match = state.subscriptions.find(
        (s) => s.id === subId && s.userId === userId && s.deletedAt === null
      );
      if (!match) return { rows: [] };
      // Also reflect updates inside current transaction snapshot if already present
      const txMatch = target.subscriptions.find(
        (s) => s.id === subId && s.userId === userId && s.deletedAt === null
      );
      const row = txMatch ?? match;
      if (normalized.startsWith('select "id" from "webhook_subscriptions"')) {
        return { rows: [[row.id]] };
      }
      return {
        rows: [[
          row.id,
          row.userId,
          row.name,
          row.url,
          row.events,
          row.includeTranscript,
          row.active,
          toPgTs(row.deletedAt),
          toPgTs(row.createdAt),
          toPgTs(row.updatedAt),
        ]],
      };
    }

    // INSERT into webhook_subscriptions
    if (normalized.startsWith('insert into "webhook_subscriptions"')) {
      const now = new Date();
      const row: SubscriptionRow = {
        id: params[0] as string,
        userId: params[1] as string,
        name: params[2] as string,
        url: params[3] as string,
        events: params[4] as string[],
        includeTranscript: Boolean(params[5]),
        active: Boolean(params[6]),
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      target.subscriptions.push(row);
      return {
        rows: [[
          row.id,
          row.name,
          row.url,
          row.events,
          row.includeTranscript,
          row.active,
          toPgTs(row.createdAt),
          toPgTs(row.updatedAt),
        ]],
      };
    }

    // UPDATE webhook_subscriptions
    if (normalized.startsWith('update "webhook_subscriptions"')) {
      if (normalized.includes('"deleted_at" =')) {
        const subId = params[3] as string;
        const userId = params[4] as string;
        const row = target.subscriptions.find(
          (s) => s.id === subId && s.userId === userId && s.deletedAt === null
        );
        if (!row) return { rows: [] };
        row.active = Boolean(params[0]);
        row.deletedAt = params[1] as Date;
        row.updatedAt = params[2] as Date;
        return { rows: [[row.id]] };
      }
      const updatedAt = params[0] as Date;
      const subId = params[1] as string;
      const row = target.subscriptions.find((s) => s.id === subId);
      if (row) row.updatedAt = updatedAt;
      return { rows: [] };
    }

    // SELECT from webhook_subscription_secrets
    if (normalized.startsWith('select') && normalized.includes('from "webhook_subscription_secrets"')) {
      const subId = params[0] as string;
      if (normalized.includes("order by") && normalized.includes('"version" desc')) {
        const versions = target.secrets
          .filter((s) => s.subscriptionId === subId)
          .sort((a, b) => b.version - a.version);
        return { rows: versions.length ? [[versions[0].version]] : [] };
      }
      const active = target.secrets
        .filter((s) => s.subscriptionId === subId && s.isActive && s.revokedAt === null)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      return { rows: active.length ? [[active[0].id]] : [] };
    }

    // INSERT into webhook_subscription_secrets
    if (normalized.startsWith('insert into "webhook_subscription_secrets"')) {
      const now = new Date();
      const row: SecretRow = {
        id: params[0] as string,
        subscriptionId: params[1] as string,
        secretPrefix: params[2] as string,
        secretEncrypted: params[3] as string,
        version: Number(params[4]),
        isActive: Boolean(params[5]),
        revokedAt: null,
        createdAt: now,
      };
      target.secrets.push(row);
      enforceActiveSecretUniqueIndex(target);
      return { rows: [[row.version, toPgTs(row.createdAt)]] };
    }

    // UPDATE webhook_subscription_secrets
    if (normalized.startsWith('update "webhook_subscription_secrets"')) {
      const isActive = Boolean(params[0]);
      const revokedAt = params[1] as Date;
      const subId = params[2] as string;
      const activeFilter = Boolean(params[3]);
      for (const sec of target.secrets) {
        if (sec.subscriptionId === subId && sec.isActive === activeFilter) {
          sec.isActive = isActive;
          sec.revokedAt = revokedAt;
        }
      }
      return { rows: [] };
    }

    // SELECT from webhook_deliveries
    if (normalized.startsWith('select') && normalized.includes('from "webhook_deliveries"')) {
      const delId = params[0] as string;
      const userId = params[1] as string;
      const row = target.deliveries.find((d) => d.id === delId && d.userId === userId);
      if (!row) return { rows: [] };
      return {
        rows: [[
          row.id,
          row.userId,
          row.subscriptionId,
          row.secretId,
          row.eventId,
          row.idempotencyKey,
          row.status,
          row.attemptCount,
          row.maxAttempts,
          toPgTs(row.nextRetryAt),
          toPgTs(row.lockedAt),
          toPgTs(row.lastAttemptAt),
          toPgTs(row.deliveredAt),
          row.responseStatus,
          row.responseBodyPreview,
          row.errorMessage,
          row.requestDurationMs,
          toPgTs(row.createdAt),
          toPgTs(row.updatedAt),
        ]],
      };
    }

    // UPDATE webhook_deliveries
    if (normalized.startsWith('update "webhook_deliveries"')) {
      if (normalized.includes("returning")) {
        // Schema column order: secretId ($1), status ($2), maxAttempts ($3), nextRetryAt ($4), lockedAt ($5), errorMessage ($6), updatedAt ($7), id ($8), userId ($9)
        const secretId = params[0] as string;
        const status = params[1] as string;
        const maxAttempts = Number(params[2]);
        const nextRetryAt = params[3] as Date | null;
        const lockedAt = params[4] as Date | null;
        const errorMessage = params[5] as string | null;
        const updatedAt = new Date(params[6] as string);
        const deliveryId = params[7] as string;
        const userId = params[8] as string;
        const row = target.deliveries.find((d) => d.id === deliveryId && d.userId === userId);
        if (!row) return { rows: [] };
        row.secretId = secretId;
        row.status = status;
        row.maxAttempts = maxAttempts;
        row.nextRetryAt = nextRetryAt;
        row.lockedAt = lockedAt;
        row.errorMessage = errorMessage;
        row.updatedAt = updatedAt;
        return { rows: [[row.id, row.status, row.idempotencyKey]] };
      }

      // Schema column order: status ($1), nextRetryAt ($2), lockedAt ($3), errorMessage ($4), updatedAt ($5), subscriptionId ($6), userId ($7), statuses ($8+)
      const status = params[0] as string;
      const nextRetryAt = params[1] as Date | null;
      const lockedAt = params[2] as Date | null;
      const errorMessage = params[3] as string;
      const updatedAt = new Date(params[4] as string);
      const subId = params[5] as string;
      const userId = params[6] as string;
      const statuses = params.slice(7) as string[];
      for (const d of target.deliveries) {
        if (
          d.subscriptionId === subId &&
          d.userId === userId &&
          statuses.includes(d.status)
        ) {
          d.status = status;
          d.errorMessage = errorMessage;
          d.nextRetryAt = nextRetryAt;
          d.lockedAt = lockedAt;
          d.updatedAt = updatedAt;
        }
      }
      return { rows: [] };
    }

    throw new Error(`Unhandled SQL in mock transactional db: ${normalized}`);
  }

  const rootDb = drizzle(async (sqlText, params) =>
    executeSql(state, sqlText, params)
  );

  (rootDb as unknown as {
    transaction: <T>(cb: (tx: ReturnType<typeof drizzle>) => Promise<T>) => Promise<T>;
  }).transaction = async <T>(
    cb: (tx: ReturnType<typeof drizzle>) => Promise<T>
  ): Promise<T> => {
    const heldLocks: Array<() => void> = [];
    // Snapshot starts before lock acquisition; once FOR UPDATE lock is acquired,
    // refresh snapshot from committed state so serialized transactions see latest writes.
    let txSnapshot = cloneSnapshot(state);
    let refreshedAfterLock = false;

    const tx = drizzle(async (sqlText, params) => {
      const prevLocks = heldLocks.length;
      const res = await executeSql(txSnapshot, sqlText, params, heldLocks);
      if (!refreshedAfterLock && heldLocks.length > prevLocks) {
        refreshedAfterLock = true;
        txSnapshot = cloneSnapshot(state);
        return executeSql(txSnapshot, sqlText, params);
      }
      return res;
    });

    try {
      const result = await cb(tx);
      enforceActiveSecretUniqueIndex(txSnapshot);
      state = txSnapshot;
      return result;
    } finally {
      for (const release of heldLocks) release();
    }
  };

  return {
    db: rootDb,
    getState: () => state,
    failNextMatching: (predicate: (sql: string) => boolean) => {
      failOnceOn = predicate;
    },
  };
}

/** Drizzle wraps driver errors, so the original message is on the cause. */
function isSimulatedFailure(error: unknown): boolean {
  for (let current = error as Error | undefined; current; current = current.cause as Error | undefined) {
    if (current.message === "Simulated database failure") return true;
  }
  return false;
}

describe("webhooks router atomicity, concurrency, and stale-lock retry", () => {
  it("rolls back createSubscription, serializes concurrent rotateSecret, and rolls back failed rotations/deletes", async (t) => {
    process.env.WEBHOOK_ENCRYPTION_KEY = "unit-test-procedures-encryption-key";

    const mockDb = createTransactionalMockDb();
    const enqueuedRetries: unknown[] = [];

    const load = createRequire(import.meta.url);
    const trpc = initTRPC.create();

    const stubs: Record<string, unknown> = {
      "@/db": { db: mockDb.db },
      "@/trpc/init": {
        createTRPCRouter: trpc.router,
        protectedProcedure: trpc.procedure,
      },
      "@/inngest/client": {
        inngest: {
          send: async (evt: unknown) => {
            enqueuedRetries.push(evt);
          },
        },
      },
      "./ssrf": {
        SSRFError: class SSRFError extends Error {},
        validateWebhookEndpointUrl: async (rawUrl: string) => ({
          url: new URL(rawUrl),
          resolvedIps: [{ address: "93.184.216.34", family: 4 }],
        }),
      },
    };

    for (const [specifier, exportsObj] of Object.entries(stubs)) {
      const resolved = load.resolve(specifier.startsWith(".")
        ? load.resolve(`../server/${specifier.slice(2)}`)
        : specifier);
      const prev = load.cache[resolved];
      load.cache[resolved] = Object.assign(new Module(resolved), {
        loaded: true,
        exports: exportsObj,
      });
      t.after(() => {
        if (prev) load.cache[resolved] = prev;
        else delete load.cache[resolved];
      });
    }

    const { webhooksRouter } = load("../server/procedures.ts") as {
      webhooksRouter: ReturnType<typeof trpc.router>;
    };
    const caller = webhooksRouter.createCaller({
      auth: { user: { id: "user_tx" } },
    }) as {
      createSubscription: (input: {
        name: string;
        url: string;
        events: string[];
        includeTranscript?: boolean;
      }) => Promise<{
        subscription: { id: string; secretVersion: number };
        secret: string;
      }>;
      rotateSecret: (input: { id: string }) => Promise<{
        subscriptionId: string;
        secret: string;
        version: number;
      }>;
      deleteSubscription: (input: { id: string }) => Promise<{
        id: string;
        deleted: boolean;
      }>;
      retryDelivery: (input: { id: string }) => Promise<{
        id: string;
        status: string;
      }>;
    };

    // 1. Failed secret insert during createSubscription must roll back subscription row
    mockDb.failNextMatching((sql) =>
      sql.toLowerCase().includes('insert into "webhook_subscription_secrets"')
    );
    await assert.rejects(
      caller.createSubscription({
        name: "Atomic Test",
        url: "https://webhooks.example.com/hook",
        events: ["meeting.completed"],
      }),
      isSimulatedFailure
    );
    assert.equal(mockDb.getState().subscriptions.length, 0);
    assert.equal(mockDb.getState().secrets.length, 0);

    // 2. Successful createSubscription creates subscription + v1 active secret
    const created = await caller.createSubscription({
      name: "Primary Hook",
      url: "https://webhooks.example.com/hook",
      events: ["meeting.completed"],
    });
    const subId = created.subscription.id;
    assert.equal(created.subscription.secretVersion, 1);
    assert.equal(mockDb.getState().secrets.filter((s) => s.isActive).length, 1);

    // Seed a pending delivery to test rollback + cancellation semantics
    mockDb.getState().deliveries.push({
      id: "del_pending_1",
      userId: "user_tx",
      subscriptionId: subId,
      secretId: mockDb.getState().secrets[0].id,
      eventId: "evt_1",
      idempotencyKey: "evt_1:" + subId,
      status: "pending",
      attemptCount: 0,
      maxAttempts: 5,
      nextRetryAt: null,
      lockedAt: null,
      lastAttemptAt: null,
      deliveredAt: null,
      responseStatus: null,
      responseBodyPreview: null,
      errorMessage: null,
      requestDurationMs: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // 3. Simulated failure during rotateSecret insert rolls back revocation and delivery cancellation
    mockDb.failNextMatching((sql) =>
      sql.toLowerCase().includes('insert into "webhook_subscription_secrets"')
    );
    await assert.rejects(
      caller.rotateSecret({ id: subId }),
      isSimulatedFailure
    );
    const activeAfterFailedRotate = mockDb
      .getState()
      .secrets.filter((s) => s.subscriptionId === subId && s.isActive);
    assert.equal(activeAfterFailedRotate.length, 1);
    assert.equal(activeAfterFailedRotate[0].version, 1);
    assert.equal(activeAfterFailedRotate[0].revokedAt, null);
    assert.equal(mockDb.getState().deliveries[0].status, "pending");

    // 4. Concurrent rotateSecret calls serialize cleanly and leave exactly 1 active secret
    const rotations = await Promise.all([
      caller.rotateSecret({ id: subId }),
      caller.rotateSecret({ id: subId }),
      caller.rotateSecret({ id: subId }),
    ]);
    const versions = rotations.map((r) => r.version).sort((a, b) => a - b);
    assert.deepEqual(versions, [2, 3, 4]);

    const allSecrets = mockDb
      .getState()
      .secrets.filter((s) => s.subscriptionId === subId);
    const activeSecrets = allSecrets.filter((s) => s.isActive);
    assert.equal(allSecrets.length, 4);
    assert.equal(activeSecrets.length, 1);
    assert.equal(activeSecrets[0].version, 4);

    // 5. retryDelivery enforces lease lock and allows reclaiming stale delivering rows
    const freshDeliveringId = "del_delivering_fresh";
    const staleDeliveringId = "del_delivering_stale";
    mockDb.getState().deliveries.push(
      {
        id: freshDeliveringId,
        userId: "user_tx",
        subscriptionId: subId,
        secretId: activeSecrets[0].id,
        eventId: "evt_2",
        idempotencyKey: "evt_2:" + subId,
        status: "delivering",
        attemptCount: 1,
        maxAttempts: 5,
        nextRetryAt: null,
        lockedAt: new Date(),
        lastAttemptAt: new Date(),
        deliveredAt: null,
        responseStatus: null,
        responseBodyPreview: null,
        errorMessage: null,
        requestDurationMs: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: staleDeliveringId,
        userId: "user_tx",
        subscriptionId: subId,
        secretId: activeSecrets[0].id,
        eventId: "evt_3",
        idempotencyKey: "evt_3:" + subId,
        status: "delivering",
        attemptCount: 1,
        maxAttempts: 5,
        nextRetryAt: null,
        lockedAt: new Date(Date.now() - 120_000),
        lastAttemptAt: new Date(Date.now() - 120_000),
        deliveredAt: null,
        responseStatus: null,
        responseBodyPreview: null,
        errorMessage: null,
        requestDurationMs: null,
        createdAt: new Date(Date.now() - 120_000),
        updatedAt: new Date(Date.now() - 120_000),
      }
    );

    await assert.rejects(
      caller.retryDelivery({ id: freshDeliveringId }),
      { code: "CONFLICT" }
    );
    const retriedStale = await caller.retryDelivery({ id: staleDeliveringId });
    assert.equal(retriedStale.status, "pending");
    assert.equal(enqueuedRetries.length, 1);

    // 6. Failed deleteSubscription rolls back deletedAt and secret revocation
    mockDb.failNextMatching((sql) =>
      sql.toLowerCase().includes('update "webhook_deliveries"')
    );
    await assert.rejects(
      caller.deleteSubscription({ id: subId }),
      isSimulatedFailure
    );
    assert.equal(mockDb.getState().subscriptions[0].deletedAt, null);
    assert.equal(mockDb.getState().subscriptions[0].active, true);
    assert.equal(
      mockDb.getState().secrets.filter((s) => s.isActive).length,
      1
    );

    // 7. Successful deleteSubscription atomically soft-deletes, revokes secrets, and cancels deliveries
    const deletedRes = await caller.deleteSubscription({ id: subId });
    assert.deepEqual(deletedRes, { id: subId, deleted: true });
    assert.notEqual(mockDb.getState().subscriptions[0].deletedAt, null);
    assert.equal(
      mockDb.getState().secrets.filter((s) => s.isActive).length,
      0
    );
    assert.equal(
      mockDb.getState().deliveries.every((d) => d.status === "cancelled"),
      true
    );
  });
});
