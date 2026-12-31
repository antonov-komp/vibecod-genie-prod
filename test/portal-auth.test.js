import test from "node:test";
import assert from "node:assert/strict";
import { createAuthenticatedPortalContext, createUserPortalClient, sessionFromHeaders, verifyPortalIdentity, VIBE_API_BASE_URL } from "../lib/portal-auth.js";
import { PortalError, isPortalAccessDenied } from "../lib/portal.js";

// Синтетические короткие значения, не реальные ключи и сессии.
const APP = "vibe_app_fixture";
const SESSION_A = "Bearer vibe_session_a";
const SESSION_B = "Bearer vibe_session_b";
const silent = { log() {} };

const headers = (authorization = SESSION_A, id = "42") => ({
  "x-vibe-authorization": authorization,
  "x-vibe-user-id": id,
});
const client = (authorization = SESSION_A, extra = {}) =>
  createUserPortalClient({ appKey: APP, authorization, logger: silent, ...extra });
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const me = (id = "42", extra = {}) => ({ success: true, data: { type: "oauth_app", portal: "company.example", accessMode:"READONLY", scopes:["crm","user","department"], currentUser: { bitrixUserId: id }, ...extra } });
const profile = (extra = {}) => ({ success: true, data: { id: 42, active: true, name: "Test", lastName: "User", isAdmin: false, ...extra } });
const status = (expected) => (err) => {
  assert.ok(err instanceof PortalError);
  assert.equal(err.status, expected);
  return true;
};

async function mockFetch(fn, run) {
  const previous = globalThis.fetch;
  globalThis.fetch = fn;
  try { return await run(); } finally { globalThis.fetch = previous; }
}

test("Gateway Bearer нормализуется; кэш идентифицируется digest, а не токеном", () => {
  const a = sessionFromHeaders(headers());
  const b = sessionFromHeaders(headers(SESSION_B));
  assert.equal(a.userId, 42);
  assert.equal(a.authorization, SESSION_A);
  assert.match(a.sessionDigest, /^[a-f0-9]{64}$/);
  assert.notEqual(a.sessionDigest, b.sessionDigest);
  assert.equal(a.sessionDigest, sessionFromHeaders(headers()).sessionDigest);
});

test("без Gateway Bearer, с дубликатом или нечисловым ID — 401", () => {
  for (const invalid of [
    { authorization: SESSION_A, "x-vibe-user-id": "42" },
    headers(""), headers("vibe_session_a"), headers("Bearer other"),
    headers([SESSION_A, SESSION_B]), headers(SESSION_A + ", " + SESSION_B),
    headers(SESSION_A, "net_42"), headers(SESSION_A, "0"), headers(SESSION_A, "9007199254740993"),
  ]) {
    assert.throws(() => sessionFromHeaders(invalid), status(401));
  }
});

test("клиент требует OAuth app key, а не personal, и Bearer", () => {
  assert.throws(() => createUserPortalClient({ appKey: APP }), status(401));
  for (const appKey of ["", "vibe_api_fixture", "vibe_app_", "vibe_app_fixture\n"]) {
    assert.throws(() => client(SESSION_A, { appKey }), status(503));
  }
});

test("ключ и токен не отправляются на посторонний или изменённый API-адрес", () => {
  for (const baseUrl of [
    "http://vibecode.bitrix24.tech/v1", "https://other.example/v1",
    VIBE_API_BASE_URL + "?other=1", VIBE_API_BASE_URL + "/wrong",
    "https://vibecode.bitrix24.tech@other.example/v1",
  ]) {
    assert.throws(() => client(SESSION_A, { baseUrl }), status(503));
  }
});

test("параллельные клиенты не смешивают сессии на поиске, агрегатах и GET", async () => {
  const calls = [];
  await mockFetch(async (url, init) => {
    calls.push({ path: url.pathname, method: init.method, ...init.headers, redirect: init.redirect });
    return json(200, { success: true, data: [] });
  }, () => Promise.all([
    client(SESSION_A).post("/deals/aggregate", { aggregate: [] }),
    client(SESSION_B).post("/deals/search", { limit: 1 }),
    client(SESSION_A).get("/users"),
  ]));
  assert.deepEqual(calls.map(c => [c.path, c.Authorization]), [
    ["/v1/deals/aggregate", SESSION_A], ["/v1/deals/search", SESSION_B], ["/v1/users", SESSION_A],
  ]);
  for (const c of calls) {
    assert.equal(c["X-Api-Key"], APP);
    assert.equal(c.redirect, "manual");
  }
});

test("клиент чтения не разрешает операции записи и неизвестные маршруты", () => {
  const c = client();
  assert.throws(() => c.post("/deals", { amount: 1 }), status(400));
  assert.throws(() => c.raw("/deals/aggregate", { method: "DELETE" }), status(400));
  assert.throws(() => c.get("/../oauth/token"), status(400));
});

test("verifyPortalIdentity сверяет оба профиля и не возвращает ключ и Bearer", async () => {
  const s = sessionFromHeaders(headers());
  const value = await mockFetch(async (url) => url.pathname === "/v1/me" ? json(200, me()) : json(200, profile()),
    () => verifyPortalIdentity(client(), s, { expectedPortal: "company.example" }));
  assert.deepEqual(value, { userId: 42, portal: "company.example", isAdmin: false, name: "Test User", departmentIds: [], sessionDigest: s.sessionDigest, keyPolicy:{type:"oauth_app",accessMode:"READONLY",requiredScopesConfirmed:true,scopes:["crm","department","user"]} });
  assert.ok(!JSON.stringify(value).includes(SESSION_A));
  assert.ok(!JSON.stringify(value).includes(APP));
});

test("/me 200 без currentUser не даёт доступ", async () => {
  await assert.rejects(
    () => mockFetch(async () => json(200, me("42", { currentUser: null })), () => verifyPortalIdentity(client(), sessionFromHeaders(headers()))),
    status(401));
});

test("несовпадение ID Gateway или портала в /me даёт 403", async () => {
  for (const body of [me("43"), me("42", { portal: "different.example" })]) {
    await assert.rejects(
      () => mockFetch(async () => json(200, body), () => verifyPortalIdentity(client(), sessionFromHeaders(headers()), { expectedPortal: "company.example" })),
      status(403));
  }
});

test("тип personal в /me отклоняется", async () => {
  await assert.rejects(
    () => mockFetch(async () => json(200, me("42", { type: "personal" })), () => verifyPortalIdentity(client(), sessionFromHeaders(headers()))),
    status(503));
});

test("роль определяется профилем; null не выдаёт ADMIN, неактивный профиль отклоняется", async () => {
  const s = sessionFromHeaders(headers());
  for (const [role, expected] of [[true, true], [false, false], [null, false], ["true", false]]) {
    const result = await mockFetch(async (url) => url.pathname === "/v1/me" ? json(200, me()) : json(200, profile({ isAdmin: role })),
      () => verifyPortalIdentity(client(), s));
    assert.equal(result.isAdmin, expected);
  }
  for (const invalidProfile of [profile({ active: false }), profile({ id: 43 })]) {
    await assert.rejects(() => mockFetch(async (url) => url.pathname === "/v1/me" ? json(200, me()) : json(200, invalidProfile),
      () => verifyPortalIdentity(client(), s)), status(403));
  }
});

test("HTTP 401/403 и отказ внутри 200 классифицируются как отказ доступа без текста upstream", async () => {
  for (const [http, code, expected] of [[401, "SESSION_REQUIRED", 401], [403, "SESSION_APP_MISMATCH", 403], [200, "BITRIX_ACCESS_DENIED", 403]]) {
    await assert.rejects(
      () => mockFetch(async () => json(http, { success: false, error: { code, message: APP, userMessage: SESSION_A } }), () => client().get("/me")),
      err => {
        status(expected)(err);
        assert.equal(isPortalAccessDenied(err), true);
        assert.equal(err.code, code);
        assert.equal(err.userMessage, null);
        assert.ok(!err.message.includes(APP));
        return true;
      });
  }
});

test("отказ с нечитаемым телом не становится временным сетевым сбоем", async () => {
  await assert.rejects(
    () => mockFetch(async () => ({ status: 403, text: async () => { throw new Error("broken body"); } }), () => client().get("/me")),
    err => { status(403)(err); assert.ok(isPortalAccessDenied(err)); return true; });
});

test("некорректный ответ 200 не превращается в пустые данные; редирект не выполняется", async () => {
  for (const body of [{ error: "unknown" }, { success: false, error: { code: "UNRECOGNIZED" } }]) {
    await assert.rejects(() => mockFetch(async () => json(200, body), () => client().get("/me")),
      err => { assert.equal(err.kind, "protocol_error"); return true; });
  }
  await assert.rejects(() => mockFetch(async (_url, init) => {
    assert.equal(init.redirect, "manual");
    return new Response("", { status: 302, headers: { location: "https://other.example" } });
  }, () => client().get("/me")), status(302));
});

test("сохраняется безопасный код ограничения агрегата для следующего этапа", async () => {
  await assert.rejects(() => mockFetch(async () => json(422, { success: false, error: { code: "AGGREGATION_LIMIT_EXCEEDED" } }),
    () => client().post("/deals/aggregate", {})), err => {
    status(422)(err); assert.equal(err.code, "AGGREGATION_LIMIT_EXCEEDED"); assert.equal(isPortalAccessDenied(err), false); return true;
  });
});

test("единый контекст связывает проверку личности и дальнейшие вызовы с той же сессией", async () => {
  const requests = [];
  const context = await mockFetch(async (url, init) => {
    requests.push(init.headers.Authorization);
    return url.pathname === "/v1/me" ? json(200, me())
      : url.pathname === "/v1/users/me" ? json(200, profile()) : json(200, { success: true, data: [] });
  }, async () => {
    const value = await createAuthenticatedPortalContext(headers(SESSION_B), { appKey: APP, logger: silent });
    await value.portalClient.get("/users");
    return value;
  });
  assert.deepEqual(requests, [SESSION_B, SESSION_B, SESSION_B]);
  assert.equal(context.identity.sessionDigest, sessionFromHeaders(headers(SESSION_B)).sessionDigest);
  assert.equal(context.identity.userId, 42);
});

test("единый контекст без сессии не делает ни одного сетевого запроса", async () => {
  await mockFetch(async () => assert.fail("Запрос без сессии не допускается"), async () => {
    await assert.rejects(() => createAuthenticatedPortalContext({}, { appKey: APP, logger: silent }), status(401));
  });
});

test("OAuth READWRITE, неизвестный режим или отсутствующие обязательные scopes отклоняются до CRM",async()=>{
  for(const [extra,kind] of [[{accessMode:"READWRITE"},"key_policy"],[{accessMode:undefined},"key_policy"],[{scopes:["crm","user"]},"key_scope_policy"]]){
    let calls=0;
    await assert.rejects(mockFetch(async()=>{calls++;return json(200,me("42",extra));},()=>verifyPortalIdentity(client(),sessionFromHeaders(headers()))),{kind,status:503});
    assert.equal(calls,1);
  }
});
