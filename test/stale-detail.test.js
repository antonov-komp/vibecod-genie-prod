import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";

test("HTTP: устаревшие детали и агрегаты отдаются сразу, обновление идёт в фоне", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pult-stale-test-"));
  const oldFetch = globalThis.fetch;
  const env = {
    DATA_DIR: dir, VIBE_APP_KEY: "vibe_app_fixture",
    VIBE_API_BASE_URL: "https://vibecode.bitrix24.tech/v1",
    BITRIX_PORTAL_DOMAIN: "fixture.example",
    PULT_LOCAL_ADMIN: "1", PULT_ADMIN_IDS: "1",
    INLINE_WAIT_MS: "40", DETAIL_TTL_MS: "150", DETAIL_STALE_TTL_MS: "5000"
  };
  const date = new Date().toISOString();
  await writeFile(join(dir, "settings.json"), JSON.stringify({ version: 1, bindings: [{ targetId: 1, targetType: "USER", categoryId: 7 }] }));
  Object.assign(process.env, env);
  let detailSearches = 0;
  let detailGate = null;
  const response = (data, status = 200, code) => new Response(
    JSON.stringify(status === 200 ? { success: true, data, meta: { hasMore: false } } : { success: false, error: { code } }),
    { status, headers: { "content-type": "application/json" } }
  );
  globalThis.fetch = async (url, init) => {
    const path = url.pathname.slice(3);
    const body = init.body ? JSON.parse(init.body) : null;
    if (path === "/me") return response({ type: "oauth_app", portal: env.BITRIX_PORTAL_DOMAIN, accessMode: "READONLY", scopes: ["crm", "user", "department"], currentUser: { bitrixUserId: 1 } });
    if (path === "/users/me") return response({ id: 1, active: true, isAdmin: false, name: "User 1", departmentId: [9] });
    if (path === "/deal-categories") return response([{ id: 7, name: "Same funnel" }]);
    if (path === "/statuses/search") return response([{ statusId: "C7:NEW", semantics: "P", name: "New" }]);
    if (path === "/users") return response([{ id: 1, name: "A" }]);
    if (path === "/departments") return response([{ id: 9, name: "Sales" }]);
    if (path === "/deals/aggregate") {
      const active = body.filter.stageSemanticId === "P";
      const won = body.filter.stageSemanticId === "S" && body.filter.id?.$in?.includes(101);
      const count = active || won ? 1 : 0;
      return response({
        count,
        meta: { truncated: false, totalRecords: count, recordsProcessed: count },
        groups: active
          ? [{ categoryId: 7, stageId: "C7:NEW", stageSemanticId: "P", currency: "RUB", count: 1, aggregates: { amount: { sum: 1000 } } }]
          : won
            ? [{ stageSemanticId: "S", currency: "RUB", count: 1, aggregates: { amount: { sum: 100 } } }]
            : []
      });
    }
    if (path === "/deals/search") {
      if (body.select?.includes("title")) detailSearches++;
      if (body.select?.includes("title") && detailGate?.active) {
        detailGate.active = false;
        detailGate.entered();
        await detailGate.promise;
      }
      const filter = body.filter;
      const deal = { id: 100, title: "Deal", categoryId: 7, stageId: "C7:NEW", stageSemanticId: "P", amount: 1000, assignedById: 1, companyId: 1, createdAt: date, updatedAt: date, currency: "RUB", closedAt: null };
      const won = { ...deal, id: 101, title: "Won", stageId: "C7:WON", stageSemanticId: "S", closedAt: date, amount: 100 };
      const match = (v, c) => c === undefined || (typeof c === "object" ? c.$in?.includes(v) : v === c);
      const dateMatches = (v, c) => !c || (v && v >= c.$gte && v <= c.$lte);
      return response([deal, won].filter(row =>
        match(row.stageSemanticId, filter.stageSemanticId) &&
        match(row.id, filter.id) &&
        match(row.assignedById, filter.assignedById) &&
        dateMatches(row.closedAt, filter.closedAt) &&
        dateMatches(row.updatedAt, filter.updatedAt) &&
        dateMatches(row.createdAt, filter.createdAt)
      ));
    }
    if (path === "/stage-history") {
      const params = url.searchParams;
      const events = [
        { id: 1000, ownerId: 100, stageId: "C7:NEW", stageSemanticId: "P", createdAt: date, categoryId: 7 },
        { id: 1001, ownerId: 101, stageId: "C7:WON", stageSemanticId: "S", createdAt: date, categoryId: 7 }
      ];
      return response(events.filter(row =>
        (!params.has("ownerId") || row.ownerId === Number(params.get("ownerId"))) &&
        (!params.has("categoryId") || row.categoryId === Number(params.get("categoryId"))) &&
        (!params.has("stageSemanticId") || row.stageSemanticId === params.get("stageSemanticId")) &&
        (!params.has("createdAfter") || row.createdAt >= params.get("createdAfter")) &&
        (!params.has("createdBefore") || row.createdAt <= params.get("createdBefore"))
      ));
    }
    if (path === "/activities/search") return response([]);
    if (path === "/companies/search") return response([{ id: 1, title: "Company" }]);
    throw Error("unexpected endpoint " + path);
  };
  const { server } = await import("../server.js");
  t.after(async () => { server.close(); server.closeAllConnections(); globalThis.fetch = oldFetch; await rm(dir, { recursive: true, force: true }); });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  const req = async route => {
    const res = await oldFetch(base + route, { headers: { "X-Vibe-Authorization": "Bearer vibe_session_stale", "X-Vibe-User-Id": "1", "X-Vibe-User-Role": "ADMIN" } });
    return { status: res.status, json: await res.json() };
  };
  for (let i = 0; i < 200; i++) { const p = await req("/api/progress"); if (p.json.ready) break; await new Promise(r => setTimeout(r, 10)); }
  let first;
  for (let i = 0; i < 300; i++) {
    first = await req("/api/screen/01?categoryId=7");
    if (first.status === 200 && first.json.freshness.quality.detailsPending === false) break;
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(first.status, 200);
  assert.equal(first.json.freshness.quality.detailsComplete, true);
  const firstDetailBuiltAt = first.json.freshness.detailBuiltAt;
  assert.ok(firstDetailBuiltAt);
  assert.ok(detailSearches >= 1);
  await new Promise(r => setTimeout(r, 1100));
  detailGate = { active: true, entered() {}, promise: null };
  detailGate.promise = new Promise(resolve => { detailGate.release = resolve; });
  const searchesBefore = detailSearches;
  const stale = await req("/api/screen/01?categoryId=7");
  assert.equal(stale.status, 200, "stale response must be immediate 200, not 202");
  assert.equal(stale.json.freshness.quality.detailsPending, false);
  assert.equal(stale.json.freshness.detailBuiltAt, firstDetailBuiltAt);
  for (let i = 0; i < 200 && detailSearches === searchesBefore; i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(detailSearches > searchesBefore, "background refresh must start");
  const during = await req("/api/screen/01?categoryId=7");
  assert.equal(during.status, 200);
  assert.equal(during.json.freshness.detailBuiltAt, firstDetailBuiltAt);
  detailGate.release();
  let fresh = null;
  for (let i = 0; i < 300; i++) {
    const answer = await req("/api/screen/01?categoryId=7");
    if (answer.status === 200 && answer.json.freshness.detailBuiltAt !== firstDetailBuiltAt) { fresh = answer; break; }
    await new Promise(r => setTimeout(r, 10));
  }
  assert.ok(fresh, "refreshed detail must replace stale data");
});
