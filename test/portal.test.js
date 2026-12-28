import test from "node:test";
import assert from "node:assert/strict";
import { createPortalClient, PortalError } from "../lib/portal.js";

const silent = { log() {} };
const BASE = "https://portal.test/v1";

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function withFetch(impl, run) {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

function expectKind(kind) {
  return (err) => {
    assert.ok(err instanceof PortalError, `ожидался PortalError, пришло ${err}`);
    assert.equal(err.kind, kind);
    return true;
  };
}

test("без базового адреса и ключа клиент отвечает no_key", async () => {
  const client = createPortalClient({ baseUrl: "", key: "", logger: silent });
  await assert.rejects(() => client.get("/me"), expectKind("no_key"));
});

test("успешный ответ разворачивает data и отдаёт meta", async () => {
  const client = createPortalClient({ baseUrl: BASE, key: "k", logger: silent });
  const answer = await withFetch(
    () => Promise.resolve(jsonResponse(200, { success: true, data: { id: 1, name: "Я" }, meta: { total: 1 } })),
    () => client.get("/me"),
  );
  assert.deepEqual(answer.payload, { id: 1, name: "Я" });
  assert.deepEqual(answer.meta, { total: 1 });
  assert.equal(answer.success, true);
});

test("SCOPE_DENIED превращается в scope_denied с именем права", async () => {
  const client = createPortalClient({ baseUrl: BASE, key: "k", logger: silent });
  await assert.rejects(
    () =>
      withFetch(
        () =>
          Promise.resolve(
            jsonResponse(403, { error: { code: "SCOPE_DENIED", message: 'missing scope "crm"' } }),
          ),
        () => client.get("/deals/search"),
      ),
    (err) => {
      expectKind("scope_denied")(err);
      assert.equal(err.scope, "crm");
      assert.equal(err.status, 403);
      return true;
    },
  );
});

test("BITRIX_ACCESS_DENIED — это access_denied, а не отказ ключа", async () => {
  const client = createPortalClient({ baseUrl: BASE, key: "k", logger: silent });
  await assert.rejects(
    () =>
      withFetch(
        () => Promise.resolve(jsonResponse(403, { error: { code: "BITRIX_ACCESS_DENIED", message: "no rights" } })),
        () => client.get("/deals/search"),
      ),
    expectKind("access_denied"),
  );
});

test("TOKEN_MISSING и тариф портала классифицируются отдельно", async () => {
  const client = createPortalClient({ baseUrl: BASE, key: "k", logger: silent });
  await assert.rejects(
    () =>
      withFetch(
        () => Promise.resolve(jsonResponse(401, { error: { code: "TOKEN_MISSING", message: "no portal" } })),
        () => client.get("/users/me"),
      ),
    expectKind("no_portal_access"),
  );
  await assert.rejects(
    () =>
      withFetch(
        () =>
          Promise.resolve(
            jsonResponse(403, { error: { code: "B24_TARIFF_RESTRICTION", message: "tariff" } }),
          ),
        () => client.get("/deals/search"),
      ),
    expectKind("tariff"),
  );
});

test("429 — rate_limited, 401 без кода — denied", async () => {
  const client = createPortalClient({ baseUrl: BASE, key: "k", logger: silent });
  await assert.rejects(
    () => withFetch(() => Promise.resolve(jsonResponse(429, { error: "too many" })), () => client.get("/me")),
    expectKind("rate_limited"),
  );
  await assert.rejects(
    () => withFetch(() => Promise.resolve(jsonResponse(401, { error: "nope" })), () => client.get("/me")),
    expectKind("denied"),
  );
});

test("сетевой сбой — unreachable, обрыв по таймауту — timeout", async () => {
  const client = createPortalClient({ baseUrl: BASE, key: "k", logger: silent });
  await assert.rejects(
    () =>
      withFetch(
        () => Promise.reject(Object.assign(new Error("boom"), { name: "TypeError" })),
        () => client.get("/me"),
      ),
    expectKind("unreachable"),
  );
  await assert.rejects(
    () =>
      withFetch(
        () => Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        () => client.get("/me"),
      ),
    expectKind("timeout"),
  );
});

test("paged добирает страницы по meta.hasMore и суммирует offset", async () => {
  const offsets = [];
  const client = createPortalClient({ baseUrl: BASE, key: "k", logger: silent });
  const rows = await withFetch(
    (url, init) => {
      const body = JSON.parse(init.body);
      offsets.push(body.offset);
      if (body.offset === 0) {
        return Promise.resolve(
          jsonResponse(200, { success: true, data: [{ id: 1 }, { id: 2 }], meta: { hasMore: true } }),
        );
      }
      return Promise.resolve(
        jsonResponse(200, { success: true, data: [{ id: 3 }], meta: { hasMore: false } }),
      );
    },
    () => client.paged("/deals/search", { body: {}, pageSize: 2 }),
  );
  assert.deepEqual(offsets, [0, 2]);
  assert.deepEqual(rows.map((r) => r.id), [1, 2, 3]);
});

test("paged не зацикливается на пустой странице", async () => {
  const client = createPortalClient({ baseUrl: BASE, key: "k", logger: silent });
  const rows = await withFetch(
    () => Promise.resolve(jsonResponse(200, { success: true, data: [], meta: { hasMore: true } })),
    () => client.paged("/deals/search", { body: {}, pageSize: 2 }),
  );
  assert.deepEqual(rows, []);
});


test("portal failure diagnostics contain safe metadata only", async () => {
  const logs = [];
  const secret = "PRIVATE_SESSION_AND_CUSTOMER_DATA";

  const client = createPortalClient({
    baseUrl: BASE,
    key: "test-key",
    authorization: "Bearer " + secret,
    logger: {
      log: line => logs.push(line)
    }
  });

  await assert.rejects(
    () => withFetch(
      () => Promise.resolve(jsonResponse(400, {
        success: false,
        error: {
          code: "INVALID_PARAMS",
          message: secret,
          details: { customer: secret }
        }
      })),
      () => client.post("/deals/search", {
        filter: { title: secret }
      })
    ),
    error => {
      assert.equal(error.status, 400);

      assert.deepEqual(error.diagnostic, {
        endpoint: "/deals/search",
        httpStatus: 400,
        upstreamStatus: 400,
        code: "INVALID_PARAMS",
        kind: "portal_error"
      });

      assert.equal(
        JSON.stringify(error.diagnostic).includes(secret),
        false
      );

      return true;
    }
  );

  assert.equal(logs.length, 1);
  assert.equal(logs[0].includes(secret), false);
  assert.equal(logs[0].includes("test-key"), false);
});

test("unknown upstream codes are not exposed in diagnostics", async () => {
  const logs = [];
  const secret = "PRIVATE_UNKNOWN_UPSTREAM_VALUE";

  const client = createPortalClient({
    baseUrl: BASE,
    key: "test-key",
    authorization: "Bearer test-session",
    logger: {
      log: line => logs.push(line)
    }
  });

  await assert.rejects(
    () => withFetch(
      () => Promise.resolve(jsonResponse(422, {
        success: false,
        error: {
          code: secret,
          message: secret
        }
      })),
      () => client.post("/deals/search", {})
    ),
    error => {
      assert.equal(error.diagnostic.upstreamStatus, 422);
      assert.equal(error.diagnostic.code, null);
      return true;
    }
  );

  assert.equal(logs[0].includes(secret), false);
});


test("CRM reads use v2 and preserve employee authorization", async () => {
  const calls = [];

  const client = createPortalClient({
    baseUrl: BASE,
    key: "test-app-key",
    authorization: "Bearer test-user-session",
    logger: silent
  });

  const filter = {
    categoryId: 36,
    stageSemanticId: "S",
    closedAt: {
      $gte: "2026-11-01T00:00:00Z",
      $lte: "2026-11-30T23:59:59Z"
    }
  };

  await withFetch(
    (url, init) => {
      calls.push({
        path: new URL(url).pathname,
        headers: new Headers(init.headers),
        body: JSON.parse(init.body)
      });

      return Promise.resolve(jsonResponse(200, {
        success: true,
        data: []
      }));
    },
    async () => {
      await client.post("/deals/search", { filter });
      await client.post("/deals/aggregate", { filter });
    }
  );

  assert.equal(calls.length, 2);

  for (const call of calls) {
    assert.equal(call.headers.get("X-Crm-Api"), "v2");
    assert.equal(call.headers.get("X-Api-Key"), "test-app-key");
    assert.equal(
      call.headers.get("Authorization"),
      "Bearer test-user-session"
    );
    assert.deepEqual(call.body.filter, filter);
  }
});
