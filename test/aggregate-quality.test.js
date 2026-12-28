import test from "node:test";
import assert from "node:assert/strict";
import { createPortalClient, PortalError } from "../lib/portal.js";
import { aggregateTotals, buildAggregateFilter, readDealAggregate } from "../lib/deal-aggregate.js";
import { loadDealAggregates } from "../lib/outcome-summary.js";
import { createPlanStore } from "../lib/plans.js";
import { createSettingsStore, SettingsConflict } from "../lib/settings.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const group = (currency, count, sum, fields = {}) => ({ currency, count, aggregates: { amount: { sum } }, ...fields });
const answer = (groups, more = {}) => {
  const count = groups.reduce((sum,g) => sum+g.count,0);
  return { payload: { count, groups, meta: { truncated:false, totalRecords:count, recordsProcessed:count }, ...more } };
};
const range = { from: new Date("2026-12-01"), to: new Date("2026-12-24"), prevFrom: new Date("2026-11-07"), prevTo: new Date("2026-11-30") };
const snap = { departments: [{ id: "9", userIds:[1,2] }], quality: { sources:{users:{complete:true},departments:{complete:true}} } };

test("R2: outcome IDs preserve portal scope and aggregation contract", async () => {
  const calls = [];

  const rows = [
    {id: 1, stageSemanticId:"S", closedAt:"2026-12-03T00:00:00.000Z"},
    {id: 2, stageSemanticId:"S", closedAt:"2026-12-04T00:00:00.000Z"},
    {id: 3, stageSemanticId:"F", closedAt:"2026-12-05T00:00:00.000Z"},
    {id: 4, stageSemanticId:"S", closedAt:"2026-11-10T00:00:00.000Z"},
    {id: 5, stageSemanticId:"F", closedAt:"2026-11-11T00:00:00.000Z"}
  ].map(d => ({
    ...d, categoryId:7, assignedById:2, updatedAt:d.closedAt
  }));

  const match = (row, filter) =>
    Object.entries(filter).every(([key, condition]) => {
      if (condition?.$in) return condition.$in.includes(row[key]);
      if (condition?.$gte) return row[key] >= condition.$gte &&
        row[key] <= condition.$lte;
      return row[key] === condition;
    });

  const portal = {
    async pagedResult(path, options) {
      const result = path === "/stage-history"
        ? []
        : rows.filter(row => match(row, options.body.filter));

      return {
        rows: result,
        quality: {complete:true}
      };
    },
    async post(path, body) {
      calls.push([path, body]);
      const semantic = body.filter.stageSemanticId;

      if (semantic === "P") {
        return answer([group("BYN", 3, 200, {
          categoryId:7, stageId:"C7:NEW"
        })]);
      }

      const count = body.filter.id.$in.length;

      return answer([group(
        "BYN", count, count * (semantic === "S" ? 50 : 10),
        {stageSemanticId:semantic}
      )]);
    }
  };

  const result = await loadDealAggregates(portal, snap, {
    categoryId:null, managerId:2, departmentId:"9",
    allowedCategories:new Set([7,8]), range
  });

  assert.equal(calls.length, 5);

  for (const [path, body] of calls) {
    assert.equal(path, "/deals/aggregate");
    assert.deepEqual(body.filter.categoryId, {$in:[7,8]});
    assert.equal(body.filter.assignedById, 2);
    assert.ok(body.groupBy.includes("currency"));
    assert.equal(body.filter.closedAt, undefined);
  }

  assert.deepEqual(calls[0][1].filter.id, {$in:[1,2]});
  assert.deepEqual(calls[1][1].filter.id, {$in:[3]});
  assert.deepEqual(calls[2][1].filter.id, {$in:[4]});
  assert.deepEqual(calls[3][1].filter.id, {$in:[5]});

  assert.equal(result.quality.complete, true);
  assert.equal(result.won.count, 2);
  assert.equal(result.won.avg, 50);
  assert.equal(result.prevWon.count, 1);
  assert.equal(result.open.sum, 200);
});

test("R2: incomplete outcome history leaves revenue unknown", async () => {
  const portal = {
    async pagedResult() {
      return {rows:[], quality:{complete:false}};
    },
    async post(path, body) {
      assert.equal(body.filter.stageSemanticId, "P");
      return answer([group("BYN", 1, 200, {
        categoryId:7, stageId:"C7:NEW"
      })]);
    }
  };

  const result = await loadDealAggregates(portal, snap, {
    categoryId:7, allowedCategories:new Set([7]), range
  });

  assert.equal(result.quality.complete, false);
  assert.equal(result.won.count, null);
  assert.equal(result.won.sum, null);
  assert.equal(result.open.sum, 200);
});

test("R2: пустое пересечение и неполный справочник не расширяют запрос", async () => {
  let count=0;
  const portal={post:async()=>{count++;throw new Error("unexpected");}};
  const filters={categoryId:7,managerId:3,departmentId:"9",allowedCategories:new Set([7]),range};
  assert.deepEqual(buildAggregateFilter(snap,filters),{empty:true});
  assert.equal((await loadDealAggregates(portal,snap,filters)).won.count,0);
  const incomplete={...snap,quality:{sources:{users:{complete:false}}}};
  assert.equal((await loadDealAggregates(portal,incomplete,filters)).won.count,null);
  assert.equal((await loadDealAggregates(portal,snap,{...filters, categoryId:8})).open.count,0);
  assert.equal(count,0);
});
test("R2: валюта, смешанные валюты и неизвестное значение различаются", async () => {
  const result = await readDealAggregate({post:async()=>answer([group("BYN",1,5),group("USD",2,10)])},
    {filter:{}},{},["currency"]);
  assert.deepEqual(aggregateTotals(result),{count:3,sum:null,currencies:{BYN:5,USD:10},currency:null,avg:null});
  assert.equal(aggregateTotals(await readDealAggregate({post:async()=>answer([])},{filter:{}},{},["currency"])).sum,0);
});
test("R2Q: truncated, несовпадение количества, неизвестная мета, 422 и 503 не становятся нулём", async () => {
  const g=[group("BYN",1,100)];
  for (const response of [
    answer(g,{truncated:true}),answer(g,{meta:{truncated:true,totalRecords:4,recordsProcessed:1}}),
    answer(g,{meta:{totalRecords:1,recordsProcessed:1}}),answer(g,{count:2}),
    answer(g,{meta:{truncated:false,totalRecords:1,recordsProcessed:1,stageCountDelta:1}}),
    answer([g[0],g[0]]),answer([{currency:"BYN",count:1}]),
    answer(g,{meta:{truncated:false,totalRecords:1,recordsProcessed:1,pageErrorSample:{code:"FAIL"}}}),
  ]) {
    const r=await readDealAggregate({post:async()=>response},{filter:{}},{},["currency"]);
    assert.equal(r.complete,false);
    assert.equal(aggregateTotals(r).sum,null);
    assert.equal(aggregateTotals(r).count,null);
  }
  for(const status of [422,503]){
    const r=await readDealAggregate({post:async()=>{throw new PortalError("portal_error","test",status);}},
      {filter:{}},{},["currency"]);
    assert.equal(r.complete,false);assert.equal(r.count,null);
  }
});
test("R2: отказ доступа прерывает серию агрегатов", async()=>{
  let calls=0;
  const portal={pagedResult:async()=>{calls++;throw new PortalError("access_denied","test",403);}};
  await assert.rejects(loadDealAggregates(portal,snap,{allowedCategories:new Set([7]),range}),{status:403});
  assert.equal(calls,1);
});

async function paging(pages, options) {
  const old=globalThis.fetch;
  const calls=[];
  globalThis.fetch=async(_url,init)=>{
    calls.push(JSON.parse(init.body));
    const next=pages[calls.length-1];
    if(!next) throw Error("no fixture");
    return new Response(JSON.stringify(next),{status:next.status??200});
  };
  try {
    const c=createPortalClient({baseUrl:"https://test.invalid/v1",key:"test",logger:{log(){}}});
    return { result:await c.pagedResult("/deals/search",options), calls };
  } finally {globalThis.fetch=old;}
}
const page=(data,meta)=>({success:true,data,meta});
test("R2Q: строгий предел, уменьшенный последний limit и честный row_limit",async()=>{
  const {result,calls}=await paging([page([1,2],{hasMore:true}),page([3],{hasMore:true})],{pageSize:2,maxRows:3});
  assert.deepEqual(result.rows,[1,2,3]);
  assert.equal(result.quality.reason,"row_limit");
  assert.deepEqual(calls.map(c=>[c.limit,c.offset]),[[2,0],[1,2]]);
});
test("R2Q: точная последняя страница на границе maxRows",async()=>{
  const {result}=await paging([page([1,2],{hasMore:true,total:3}),page([3],{hasMore:false,total:3})],{pageSize:2,maxRows:3});
  assert.equal(result.quality.complete,true);assert.equal(result.quality.expected,3);
});
test("R2Q: противоречивые/неполные страницы не выдаются за полную выборку",async()=>{
  for(const [pages,opts,reason] of [
    [[page([1,2,3],{hasMore:false})],{pageSize:2,maxRows:2},"oversized_page"],
    [[page([],{hasMore:true})],{},"empty_page"],
    [[page({}, {hasMore:false})],{},"invalid_page"],
    [[page([1],{hasMore:false,truncated:true})],{},"upstream_truncated"],
    [[page([1],{hasMore:false,total:2})],{},"total_mismatch"],
    [[page([1],{hasMore:true})],{maxPages:1},"page_limit"],
    [[page([1],undefined)],{},"missing_metadata"],
    [[page([1],{hasMore:true}),{success:false,status:503,error:{code:"BITRIX_UNAVAILABLE"}}],{},"page_error"],
  ]){
    const {result}=await paging(pages,opts);
    assert.equal(result.quality.complete,false);assert.equal(result.quality.reason,reason);
  }
});
test("R2Q: отказ на поздней странице не возвращает накопленные строки",async()=>{
  await assert.rejects(paging([page([1],{hasMore:true}),{success:false,status:403,error:{code:"BITRIX_ACCESS_DENIED"}}],{}),{status:403});
});

const plan={metric:"REVENUE",scopeType:"FUNNEL",scopeId:"7",periodFrom:"2026-12-01",periodTo:"2026-12-31",target:100};
test("планы: конкурентные create/copy/update/remove, проверка после перезапуска",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"pult-plan-race-"));
  try {
    const store=createPlanStore({dataDir:dir,logger:{log(){}}});
    const created=await Promise.all(Array.from({length:20},()=>store.create(plan)));
    assert.equal(new Set(created.map(p=>p.id)).size,20);
    const [copy]=await Promise.all([store.copy(1),store.update(2,{target:500}),store.remove(3)]);
    assert.equal(copy.id,21);assert.equal(copy.status,"DRAFT");
    await assert.rejects(store.update(999,{}),{status:404});
    await store.create(plan); // очередь не отравлена отказом
    const reopened=createPlanStore({dataDir:dir,logger:{log(){}}});
    const rows=await reopened.list();
    assert.equal(rows.length,21);
    assert.equal(rows.find(p=>p.id===2).target,500);
    assert.equal(rows.some(p=>p.id===3),false);
  } finally {await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
});
test("настройки: две записи с одной версией, обязательная версия и журнал после перезапуска",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"pult-settings-race-"));
  try {
    const opts={dataDir:dir,logger:{log(){}}};
    const store=createSettingsStore(opts);
    const args={funnelIds:new Set([7,8]),updatedBy:"admin",expectedVersion:1};
    const binding=categoryId=>({categoryId,targetType:"USER",targetId:"1"});
    const results=await Promise.allSettled([store.replace([binding(7)],args),store.replace([binding(8)],args)]);
    assert.equal(results.filter(r=>r.status==="fulfilled").length,1);
    assert.ok(results.find(r=>r.status==="rejected").reason instanceof SettingsConflict);
    await assert.rejects(store.replace([],{...args,expectedVersion:null}),SettingsConflict);
    const reopened=createSettingsStore(opts);
    assert.equal((await reopened.state()).version,2);
    assert.equal((await reopened.list()).length,1);
    assert.equal((await reopened.log()).length,1);
  } finally {await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});}
});
