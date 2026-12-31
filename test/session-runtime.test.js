import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createSessionCache } from "../lib/session-cache.js";
import { PortalError } from "../lib/portal.js";
import { buildSnapshot, buildDetailSnapshot } from "../lib/snapshot.js";

const dummy = { userId: 1, portal: "fixture.example", sessionDigest: "a", isAdmin: false, departmentIds: [2] };
test("cache: изоляция сотрудников, порталов, сессий и изменений профиля", () => {
  const cache = createSessionCache({ freshProgress: () => ({}) });
  const a = cache.acquire(dummy);
  a.data = { secret: 1 };
  for (const other of [
    { ...dummy, userId: 2 }, { ...dummy, sessionDigest: "b" }, { ...dummy, portal: "other.example" },
  ]) assert.equal(cache.acquire(other).data, null);
  assert.equal(cache.acquire(dummy), a);
  const b = cache.acquire({ ...dummy, departmentIds: [3] });
  assert.equal(a.data, null);
  assert.equal(b.data, null);
  assert.ok(a.invalid);
});

test("cache: временная ошибка сохраняет данные только в пределах TTL, постоянная очищает", () => {
  let time = 100;
  const cache = createSessionCache({ freshProgress: () => ({}), now: () => time, maxStaleMs: 50 });
  const a = cache.acquire(dummy);
  a.data = { deals: [1] }; a.at = time;
  cache.failed(a, new PortalError("timeout", "timeout"));
  assert.ok(a.data);
  time += 50;
  cache.expireData(a);
  assert.equal(a.data, null);
  a.data = { deals: [2] }; a.at = time;
  cache.failed(a, new PortalError("protocol_error", "invalid", 502));
  assert.equal(a.data, null);
});

test("cache: ключ отозван — все записи инвалидированы, отказ сотруднику — только его", () => {
  const cache = createSessionCache({ freshProgress: () => ({}) });
  const a = cache.acquire(dummy), a2 = cache.acquire({ ...dummy, sessionDigest: "b" });
  const b = cache.acquire({ ...dummy, userId: 2 });
  for (const e of [a,a2,b]) e.data = { deals: [1] };
  cache.deny(new PortalError("access_denied", "deny", 403), dummy);
  assert.equal(a.data, null); assert.equal(a2.data, null); assert.ok(b.data);
  cache.deny(new PortalError("denied", "revoked", 401, { code: "KEY_INACTIVE" }), dummy);
  assert.equal(b.data, null); assert.equal(b.invalid.status, 401);
});

test("cache: лимит и idle TTL аннулируют ссылки на вытеснённые записи", () => {
  let time = 100;
  const cache = createSessionCache({ freshProgress: () => ({}), now: () => time, maxEntries: 1, idleMs: 20 });
  const a = cache.acquire(dummy); a.data = {};
  time++;
  const b = cache.acquire({ ...dummy, userId: 2 });
  assert.ok(a.invalid); assert.equal(a.data, null);
  time += 20;
  assert.notEqual(cache.acquire({ ...dummy, userId: 2 }), b);
  assert.ok(b.invalid);
});

test("сборщик пробрасывает 401/403 на каждом источнике, включая необязательные", async () => {
  const now=new Date();
  const range={from:new Date(now.getTime()-86400000),to:now,prevFrom:new Date(now.getTime()-172800000),prevTo:new Date(now.getTime()-86400000)};
  for (const endpoint of ["/deal-categories", "/statuses/search", "/users", "/departments", "/deals/search", "/stage-history", "/activities/search", "/companies/search"]) {
    for (const status of [401,403]) {
      const read = async path => {
        if (path === endpoint) throw new PortalError("access_denied", "test", status);
        const rows=path==="/deal-categories"?[{id:7}]:path==="/deals/search"?[{id:1,categoryId:7,stageId:"C7:NEW",stageSemanticId:"P",assignedById:1,companyId:1,createdAt:now.toISOString()}]:[];
        return {rows,quality:{complete:true,received:rows.length,reason:null}};
      };
      const run=async()=>{
        const ref=await buildSnapshot({pagedResult:read},{logger:{log(){}}});
        return buildDetailSnapshot({pagedResult:read},ref,{categoryId:7,managerId:null,allowedCategories:new Set([7]),range},"01",{}, {now});
      };
      await assert.rejects(run(),{status});
    }
  }
});

test("HTTP: реальные маршруты под двумя сотрудниками, поздняя сборка, временный сбой и отзыв ключа", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pult-session-test-"));
  const oldFetch = globalThis.fetch;
  const env = { DATA_DIR: dir, VIBE_APP_KEY: "vibe_app_fixture", VIBE_API_BASE_URL: "https://vibecode.bitrix24.tech/v1", BITRIX_PORTAL_DOMAIN: "fixture.example", PULT_LOCAL_ADMIN: "1", PULT_ADMIN_IDS: "1", INLINE_WAIT_MS: "40" };
  const date = new Date().toISOString();
  const plan = { metric:"REVENUE", periodType:"MONTH", periodFrom:date.slice(0,8)+"01", periodTo:date.slice(0,10), status:"ACTIVE" };
  await writeFile(join(dir,"settings.json"), JSON.stringify({version:1,bindings:[1,2].map(targetId => ({targetId,targetType:"USER",categoryId:7}))}));
  await writeFile(join(dir,"plans.json"), JSON.stringify({plans:[
    {...plan,id:1,scopeType:"FUNNEL",scopeId:"7",target:100},
    {...plan,id:2,scopeType:"MANAGER",scopeId:"2",target:987654321},
  ]}));
  Object.assign(process.env, env);
  const calls = [];
  const failures = new Map();
  let gate = null;
  let aggregateGate = null;
  let globalKeyRevoked = false;
  const response = (data, status=200, code) => new Response(JSON.stringify(status === 200 ? {success:true,data,meta:{hasMore:false}} : {success:false,error:{code}}), {status,headers:{"content-type":"application/json"}});
  globalThis.fetch = async (url, init) => {
    assert.equal(url.origin, "https://vibecode.bitrix24.tech");
    assert.equal(init.headers["X-Api-Key"], env.VIBE_APP_KEY);
    const token = init.headers.Authorization;
    const userId = token.endsWith("_b") ? 2 : 1;
    const path = url.pathname.slice(3);
    calls.push({token,path,body:init.body?JSON.parse(init.body):null,query:Object.fromEntries(url.searchParams)});
    if (globalKeyRevoked) return response(null,401,"KEY_INACTIVE");
    if (failures.get(token)?.path === path) {
      const {status,code} = failures.get(token);
      return response(null,status,code);
    }
    if (path === "/me") return response({type:"oauth_app",portal:env.BITRIX_PORTAL_DOMAIN,accessMode:"READONLY",scopes:["crm","user","department"],currentUser:{bitrixUserId:userId}});
    if (path === "/users/me") return response({id:userId,active:true,isAdmin:false,name:"User "+userId,departmentId:[9]});
    if (path === "/deal-categories") return response([{id:7,name:"Same funnel"}]);
    if (path === "/statuses/search") return response([{statusId:"C7:NEW",semantics:"P",name:"New"}]);
    if (path === "/users") return response([{id:1,name:"A"},{id:2,name:"B"}]);
    if (path === "/departments") return response([{id:9,name:"Sales"}]);
    if (path === "/deals/aggregate") {
      if (aggregateGate?.token === token) {
        await aggregateGate.promise;
      }
      const body = JSON.parse(init.body);
      assert.equal(body.filter.categoryId, 7);
      const active = body.filter.stageSemanticId === "P";
      const won = body.filter.stageSemanticId === "S" &&
        body.filter.id?.$in?.includes(userId*100+1);
      const count = active || won ? 1 : 0;
      return response({
        count,
        meta: {truncated:false,totalRecords:count,recordsProcessed:count},
        groups: active
          ? [{categoryId:7,stageId:"C7:NEW",currency:"RUB",count:1,aggregates:{amount:{sum:userId*1000}}}]
          : won
            ? [{stageSemanticId:"S",currency:"RUB",count:1,aggregates:{amount:{sum:userId*100}}}]
            : []
      });
    }
    if (path === "/deals/search") {
      const {filter,select}=JSON.parse(init.body);
      if (gate && token === gate.token && select?.includes("title")) {
        gate.entered();
        await gate.promise;
      }
      assert.equal(filter.categoryId,7);
      const deal={id:userId*100,title:"Deal-"+userId,categoryId:7,stageId:"C7:NEW",stageSemanticId:"P",amount:userId*1000,assignedById:userId,companyId:userId,createdAt:date,updatedAt:date,currency:"RUB"};
      const match=(v,condition)=>condition===undefined||(typeof condition==="object"?condition.$in?.includes(v):v===condition);
      const won = {
        ...deal,
        id: userId*100+1,
        title: "Won-"+userId,
        stageId: "C7:WON",
        stageSemanticId: "S",
        closedAt: date,
        amount: userId*100
      };

      const rows = [{...deal, closedAt:null}, won];

      const dateMatches = (value, condition) =>
        !condition || (value &&
          value >= condition.$gte && value <= condition.$lte);

      return response(rows.filter(row =>
        match(row.stageSemanticId,filter.stageSemanticId) &&
        match(row.id,filter.id) &&
        match(row.assignedById,filter.assignedById) &&
        dateMatches(row.closedAt,filter.closedAt) &&
        dateMatches(row.updatedAt,filter.updatedAt) &&
        dateMatches(row.createdAt,filter.createdAt)
      ));
    }
    if(path==="/stage-history"){
      const params=url.searchParams;
      assert.ok(params.has("categoryId")||params.has("ownerId"));

      const events=[
        {id:userId*1000,ownerId:userId*100,stageId:"C7:NEW",stageSemanticId:"P",createdAt:date,categoryId:7},
        {id:userId*1000+1,ownerId:userId*100+1,stageId:"C7:WON",stageSemanticId:"S",createdAt:date,categoryId:7}
      ];

      return response(events.filter(row =>
        (!params.has("ownerId")||row.ownerId===Number(params.get("ownerId"))) &&
        (!params.has("categoryId")||row.categoryId===Number(params.get("categoryId"))) &&
        (!params.has("stageSemanticId")||row.stageSemanticId===params.get("stageSemanticId")) &&
        (!params.has("createdAfter")||row.createdAt>=params.get("createdAfter")) &&
        (!params.has("createdBefore")||row.createdAt<=params.get("createdBefore"))
      ));
    }
    if(path==="/activities/search"){const {filter}=JSON.parse(init.body);assert.ok(filter.ownerId);return response(filter.completed?[]:[{id:userId,ownerId:userId*100,createdAt:date,subject:"private-"+userId,completed:false}]);}
    if(path==="/companies/search"){const {filter}=JSON.parse(init.body);assert.ok(filter.id);return response([{id:userId,title:"Company-"+userId}]);}
    throw Error("unexpected endpoint "+path);
  };
  const { server } = await import("../server.js");
  t.after(async () => { server.close(); server.closeAllConnections(); globalThis.fetch=oldFetch; await rm(dir,{recursive:true,force:true}); });
  server.listen(0,"127.0.0.1"); await once(server,"listening");
  const base = "http://127.0.0.1:"+server.address().port;
  const a="Bearer vibe_session_a", b="Bearer vibe_session_b", a2="Bearer vibe_session_anew";
  const req = async (route, token, {body,method}={}) => {
    const res=await oldFetch(base+route,{method:method??(body?"POST":"GET"),headers:{...(token?{"X-Vibe-Authorization":token,"X-Vibe-User-Id":token.endsWith("_b")?"2":"1","X-Vibe-User-Role":"ADMIN"}:{}),...(body?{"Content-Type":"application/json"}:{})},...(body?{body:JSON.stringify(body)}:{})});
    const json=await res.json();
    assert.equal(res.headers.get("cache-control"),"no-store");
    assert.ok(!JSON.stringify(json).includes("vibe_session_"));
    assert.ok(!JSON.stringify(json).includes("vibe_app_"));
    return {status:res.status,json,context:res.headers.get("x-pult-context")};
  };
  const wait = async (token, predicate) => {
    for(let i=0;i<100;i++){ const p=await req("/api/progress",token); if(predicate(p)) return p; await new Promise(r=>setTimeout(r,10)); }
    assert.fail("progress timeout");
  };
  for(const route of ["/api/meta","/api/me","/api/health","/api/progress","/api/screen/01","/api/plans","/api/settings","/api/deals","/api/refresh"]) {
    assert.equal((await req(route,null)).status,401,route);
  }
  assert.equal(calls.length,0,"No-session must never contact upstream.");
  const [pa,pb] = await Promise.all([wait(a,p=>p.json.ready),wait(b,p=>p.json.ready)]);
  assert.notEqual(pa.context,pb.context);
  assert.ok(!calls.some(c=>["/deals/search","/stage-history","/activities/search","/companies/search"].includes(c.path)),"no detail reads before a screen");
  for(const [token,id] of [[a,1],[b,2]]) {
    const meta=await req("/api/meta",token);
    assert.equal(meta.json.totals.deals,null); assert.equal(meta.json.me.isAdmin,false);
    const d=await req("/api/deals",token,{body:{mode:"ids",ids:[100,200],categoryId:7}});
    assert.equal(d.status,200); assert.deepEqual(d.json.rows.map(r=>r.id),[id*100]); assert.equal(d.json.sum,id*1000);
    assert.equal((await req("/api/settings",token)).status,403);
    assert.deepEqual((await req("/api/plans",token)).json.plans.map(p=>p.id),[1]);
    for(let n=1;n<=12;n++) {
      const screen=await req("/api/screen/"+String(n).padStart(2,"0")+"?categoryId=7",token);
      assert.equal(screen.status,200,"screen "+n);
      if ([1,2,3,4].includes(n)) {
        assert.equal(screen.json.aggregateQuality.complete,true);
      }
      if (n===1 || n===4) {
        assert.equal(
          screen.json.aggregateQuality.method,
          "latest_stage_transition_with_verified_fallback"
        );
        if (n===1) assert.equal(screen.json.kpi.revenue, id*100);
        assert.equal(n===1 ? screen.json.active.sum : screen.json.totals.activeSum,id*1000);
      }
      if (n===2) assert.equal(screen.json.kpi.revenue, id*100);
      if (n===3) assert.equal(screen.json.revenue.fact, id*100);
      if (n===4) assert.equal(screen.json.totals.successSum, id*100);
      assert.ok(!JSON.stringify(screen.json).includes("987654321"));
      assert.ok(!JSON.stringify(screen.json).includes("Deal-"+(3-id)));
    }
  }
  const before=calls.filter(c=>c.token===b&&c.path==="/deals/search").length;
  await req("/api/screen/12?categoryId=7",b);
  assert.equal(calls.filter(c=>c.token===b&&c.path==="/deals/search").length,before);
  await req("/api/screen/12?categoryId=7&managerId=2",b);
  assert.ok(calls.some(c=>c.token===b&&c.path==="/deals/search"&&c.body.filter.assignedById===2));
  // Ручное обновление снимка при неизменном справочнике не сбрасывает кэш экранов.
  const refreshToken = "Bearer vibe_session_refreshcache";
  await wait(refreshToken, p => p.json.ready);
  let warmScreen;
  for (let i = 0; i < 100; i++) {
    warmScreen = await req("/api/screen/01?categoryId=7", refreshToken);
    if (warmScreen.status === 200 && !warmScreen.json.freshness.quality.detailsPending) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(warmScreen.status, 200);
  assert.equal(warmScreen.json.freshness.quality.detailsPending, false);
  const aggBefore = calls.filter(c=>c.token===refreshToken&&c.path==="/deals/aggregate").length;
  const detailBefore = calls.filter(c=>c.token===refreshToken&&c.path==="/deals/search"&&c.body?.select?.includes("title")).length;
  const refreshAnswer = await req("/api/refresh", refreshToken, {method:"POST"});
  assert.equal(refreshAnswer.status, 202);
  assert.equal(refreshAnswer.json.throttled, false);
  const refreshed = await wait(refreshToken, p => !p.json.building);
  assert.equal(refreshed.json.ready, true);
  const afterRefreshScreen = await req("/api/screen/01?categoryId=7", refreshToken);
  assert.equal(afterRefreshScreen.status, 200);
  assert.equal(afterRefreshScreen.json.freshness.quality.detailsPending, false);
  assert.equal(calls.filter(c=>c.token===refreshToken&&c.path==="/deals/aggregate").length, aggBefore, "refresh must keep aggregate cache");
  assert.equal(calls.filter(c=>c.token===refreshToken&&c.path==="/deals/search"&&c.body?.select?.includes("title")).length, detailBefore, "refresh must keep detail cache");
  // Aggregate 422 is not a fabricated zero or a fallback to the detail sample.
  failures.set(b,{path:"/deals/aggregate",status:422,code:"AGGREGATION_LIMIT_EXCEEDED"});
  const partial=await req("/api/screen/01?categoryId=7&managerId=2",b);
  assert.equal(partial.status,200);
  assert.equal(partial.json.kpi.revenue,null);
  assert.equal(partial.json.active.count,null);
  assert.equal(partial.json.aggregateQuality.active.reason,"aggregate_limit");
  failures.delete(b);
  // 503 in a critical source: prior snapshot remains marked stale.
  failures.set(b,{path:"/deal-categories",status:503,code:"BITRIX_UNAVAILABLE"});
  await req("/api/refresh",b,{method:"POST"});
  const transient=await wait(b,p=>!!p.json.warning&&!p.json.building);
  assert.equal(transient.json.ready,true);
  assert.equal((await req("/api/meta",b)).json.totals.deals,null);
  failures.delete(b);
  // 403 on optional company lookup must discard the entire previous snapshot.
  failures.set(a,{path:"/companies/search",status:403,code:"BITRIX_ACCESS_DENIED"});
  assert.equal((await req("/api/deals",a,{body:{mode:"ids",ids:[100],categoryId:7}})).status,403);
  await wait(a,p=>p.status===403);
  for(const route of ["/api/meta","/api/me","/api/health","/api/screen/01","/api/plans"]) {
    const denied=await req(route,a); assert.equal(denied.status,403); assert.equal(denied.json.accessRevoked,true); assert.equal(denied.json.totals,undefined);
  }
  assert.equal((await req("/api/meta",b)).status,200);
  // New session has own cache. Revoke while an upstream response is in flight.
  let entered, release;
  const enteredPromise=new Promise(r=>{entered=r;});
  gate={token:a2,entered,promise:new Promise(r=>{release=r;})};
  const initial=await wait(a2,p=>p.json.ready);
  assert.notEqual(initial.context,pa.context);
  const loading=req("/api/screen/01?categoryId=7",a2);
  await enteredPromise;
  const early=await loading;
  assert.equal(early.status,200);
  assert.equal(early.json.aggregateQuality.complete,true);
  assert.equal(early.json.active.sum,1000);
  assert.equal(early.json.freshness.quality.detailsPending,true);
  assert.equal((await req("/api/meta",a2)).json.totals.deals,null);
  const blockedDetail=req("/api/screen/09?categoryId=7",a2);
  failures.set(a2,{path:"/me",status:401,code:"SESSION_REQUIRED"});
  assert.equal((await req("/api/meta",a2)).status,401);
  release(); gate=null;
  assert.equal((await blockedDetail).status,401);
  failures.delete(a2);
  await new Promise(r=>setTimeout(r,25));
  assert.equal((await req("/api/meta",a2)).status,401,"late build may not restore data");
  // Slow detail must return 202 instead of holding the HTTP request.
  const slowToken = "Bearer vibe_session_slowdetail";
  await wait(slowToken, p => p.json.ready);

  let releaseSlow;

  gate = {
    token: slowToken,
    entered: () => {},
    promise: new Promise(resolve => {
      releaseSlow = resolve;
    })
  };

  const slowRoute = "/api/screen/02?categoryId=7";

  try {
    // Основные KPI экрана 02 теперь из агрегата: экран отвечает 200 сразу,
    // а гейт держит только фоновую детализацию.
    const pending = await req(slowRoute, slowToken);
    assert.equal(pending.status, 200);
    assert.equal(pending.json.freshness.quality.detailsPending, true);
    assert.equal(pending.json.kpi.revenue, 100);
    assert.equal(pending.json.aggregateQuality.complete, true);

    const detailCalls = () => calls.filter(c =>
      c.token === slowToken &&
      c.path === "/deals/search" &&
      c.body?.select?.includes("title")
    ).length;

    const beforeRetry = detailCalls();
    assert.ok(beforeRetry > 0);

    const retry = await req(slowRoute, slowToken);
    assert.equal(retry.status, 200);
    assert.equal(retry.json.freshness.quality.detailsPending, true);
    assert.equal(detailCalls(), beforeRetry);

    const queuedDetail1 = await req("/api/screen/09?categoryId=7", slowToken);
    assert.equal(queuedDetail1.status, 202);
    assert.equal(queuedDetail1.json.kind, "detail_pending");

    const queuedDetail2 = await req("/api/screen/10?categoryId=7", slowToken);
    assert.equal(queuedDetail2.status, 202);
    assert.equal(queuedDetail2.json.kind, "detail_pending");
  } finally {
    releaseSlow();
    gate = null;
  }

  let completed;

  for (let i = 0; i < 100; i++) {
    completed = await req(slowRoute, slowToken);
    if (completed.status === 200 && completed.json.freshness?.quality?.detailsPending === false) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }

  assert.equal(completed.status, 200);
  assert.equal(completed.json.freshness.quality.detailsPending, false);
  assert.equal(completed.json.kpi.revenue, 100);

  for (const extraRoute of ["/api/screen/09?categoryId=7", "/api/screen/10?categoryId=7"]) {
    let extra;
    for (let i = 0; i < 100; i++) {
      extra = await req(extraRoute, slowToken);
      if (extra.status !== 202) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(extra.status, 200, extraRoute);
  }

  const slowAggregateToken = "Bearer vibe_session_slowaggregate";

  await wait(slowAggregateToken, p => p.json.ready);

  let releaseAggregate;

  aggregateGate = {
    token: slowAggregateToken,
    promise: new Promise(resolve => {
      releaseAggregate = resolve;
    })
  };

  const aggregateRoute = "/api/screen/01?categoryId=7";

  const aggregateCalls = () => calls.filter(c =>
    c.token === slowAggregateToken &&
    c.path === "/deals/aggregate"
  ).length;

  try {
    const pending = await req(aggregateRoute, slowAggregateToken);

    assert.equal(pending.status, 202);
    assert.equal(pending.json.kind, "query_pending");

    const beforeRetry = aggregateCalls();
    assert.ok(beforeRetry > 0);

    const retry = await req(aggregateRoute, slowAggregateToken);
    assert.equal(retry.status, 202);
    assert.equal(aggregateCalls(), beforeRetry);

    const queuedAggregate1 = await req("/api/screen/04?categoryId=7&managerId=2", slowAggregateToken);
    assert.equal(queuedAggregate1.status, 202);
    assert.equal(queuedAggregate1.json.kind, "query_pending");

    const queuedAggregate2 = await req("/api/screen/01?categoryId=7&managerId=1", slowAggregateToken);
    assert.equal(queuedAggregate2.status, 202);
    assert.equal(queuedAggregate2.json.kind, "query_pending");
  } finally {
    releaseAggregate();
    aggregateGate = null;
  }

  let aggregateDone;

  for (let i = 0; i < 100; i++) {
    aggregateDone = await req(aggregateRoute, slowAggregateToken);
    if (aggregateDone.status !== 202) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }

  assert.equal(aggregateDone.status, 200);
  assert.equal(aggregateDone.json.kpi.revenue, 100);

  for (const extraRoute of ["/api/screen/04?categoryId=7&managerId=2", "/api/screen/01?categoryId=7&managerId=1"]) {
    let extra;
    for (let i = 0; i < 100; i++) {
      extra = await req(extraRoute, slowAggregateToken);
      if (extra.status !== 202) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(extra.status, 200, extraRoute);
  }

  const beforeCached = aggregateCalls();

  assert.equal(
    (await req(aggregateRoute, slowAggregateToken)).status,
    200
  );

  assert.equal(aggregateCalls(), beforeCached);

  failures.set(slowAggregateToken, {
    path:"/me", status:401, code:"SESSION_REQUIRED"
  });

  assert.equal(
    (await req(aggregateRoute, slowAggregateToken)).status,
    401
  );

  failures.delete(slowAggregateToken);

  const slowDrillToken = "Bearer vibe_session_slowdrill";

  await wait(slowDrillToken, p => p.json.ready);

  let releaseDrill;

  gate = {
    token: slowDrillToken,
    entered: () => {},
    promise: new Promise(resolve => {
      releaseDrill = resolve;
    })
  };

  const drillBody = {
    mode:"ids",
    ids:[100,200],
    categoryId:7
  };

  const drillRequest = () => req(
    "/api/deals", slowDrillToken, {body:drillBody}
  );

  const drillCalls = () => calls.filter(c =>
    c.token === slowDrillToken &&
    c.path === "/deals/search" &&
    c.body?.select?.includes("title")
  ).length;

  try {
    const pending = await drillRequest();

    assert.equal(pending.status, 202);
    assert.equal(pending.json.kind, "detail_pending");

    const beforeRetry = drillCalls();
    assert.ok(beforeRetry > 0);

    const retry = await drillRequest();

    assert.equal(retry.status, 202);
    assert.equal(drillCalls(), beforeRetry);

  } finally {
    releaseDrill();
    gate = null;
  }

  let drillDone;

  for (let i = 0; i < 100; i++) {
    drillDone = await drillRequest();
    if (drillDone.status !== 202) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }

  assert.equal(drillDone.status, 200);
  assert.deepEqual(drillDone.json.rows.map(r => r.id), [100]);

  failures.set(slowDrillToken, {
    path:"/me", status:401, code:"SESSION_REQUIRED"
  });

  assert.equal((await drillRequest()).status, 401);

  failures.delete(slowDrillToken);

  const a3="Bearer vibe_session_athird";
  await wait(a3,p=>p.json.ready);
  failures.set(a3,{path:"/deals/aggregate",status:403,code:"BITRIX_ACCESS_DENIED"});
  assert.equal((await req("/api/screen/04?categoryId=7",a3)).status,403);
  failures.delete(a3);
  assert.equal((await req("/api/meta",a3)).status,403);
  assert.equal((await req("/api/meta",b)).status,200);
  // Revocation of app key invalidates all sessions even if later /me succeeds.
  globalKeyRevoked=true;
  assert.equal((await req("/api/progress",a)).status,401);
  globalKeyRevoked=false;
  assert.equal((await req("/api/meta",b)).status,401);
});
