import test from "node:test";
import assert from "node:assert/strict";
import { buildDetailSnapshot, detailCacheKey } from "../lib/snapshot.js";
import { createPortalClient, PortalError } from "../lib/portal.js";

const now=new Date("2026-12-24T12:00:00Z");
const range={from:new Date("2026-12-01T00:00:00Z"),to:new Date("2026-12-24T23:59:59Z"),prevFrom:new Date("2026-11-07T00:00:00Z"),prevTo:new Date("2026-11-30T23:59:59Z")};
const yes={complete:true,reason:null,received:0,expected:0};
const ref={funnels:[{id:7,name:"A"},{id:8,name:"B"}],stages:[{code:"C7:NEW",name:"New",semantic:"P",categoryId:7,sort:10}],
  departments:[{id:"9",userIds:[1,2]}],users:[],userById:new Map(),quality:{detailsComplete:true,notes:[],sources:{users:yes,departments:yes}}};
const filters={range,categoryId:7,managerId:1,departmentId:"9",allowedCategories:new Set([7])};
const row=(id,categoryId,assignedById,stageSemanticId,more={})=>({id,title:"deal-"+id,categoryId,assignedById,stageSemanticId,
  stageId:"C7:NEW",amount:100,currency:"BYN",companyId:id,createdAt:"2026-12-05T00:00:00.000Z",updatedAt:"2026-12-20T00:00:00.000Z",...more});
const deals=[
  row(10,7,1,"S",{closedAt:"2026-12-08T00:00:00.000Z"}),row(11,7,1,"P"),
  row(12,7,1,"S",{closedAt:"2026-01-01T00:00:00.000Z",createdAt:"2025-12-01T00:00:00.000Z"}),
  row(20,8,1,"P"),row(30,7,2,"P"),
  row(13,7,1,"S",{closedAt:"2026-11-15T00:00:00.000Z"}),
  row(14,7,1,"S",{companyId:10,closedAt:"2026-05-15T00:00:00.000Z",createdAt:"2026-05-01T00:00:00.000Z"}),
];
const events=[
  {id:1,ownerId:10,categoryId:7,stageId:"C7:WON",stageSemanticId:"S",createdAt:"2026-12-08T00:00:00.000Z"},
  {id:2,ownerId:12,categoryId:7,stageId:"C7:WON",stageSemanticId:"S",createdAt:"2026-12-09T00:00:00.000Z"},
  {id:3,ownerId:11,categoryId:7,stageId:"C7:NEW",stageSemanticId:"P",createdAt:"2026-12-05T00:00:00.000Z"},
  {id:4,ownerId:20,categoryId:8,stageId:"C8:NEW",stageSemanticId:"P",createdAt:"2026-12-05T00:00:00.000Z"},
  {id:5,ownerId:30,categoryId:7,stageId:"C7:NEW",stageSemanticId:"P",createdAt:"2026-12-05T00:00:00.000Z"},
];
const match=(value,constraint)=>constraint===undefined || (constraint.$in ? constraint.$in.includes(value) : typeof constraint==="object" ? value>=constraint.$gte&&value<=constraint.$lte : value===constraint);
function fixture({ignoreDeals=false,denyPath=null}={}){
  const calls=[];
  const portal={async pagedResult(path,options){
    calls.push({path,options});
    if(path===denyPath)throw new PortalError("access_denied","fixture",403);
    const f=options.body?.filter??{};
    let rows=[];
    if(path==="/deals/search")rows=ignoreDeals?deals:deals.filter(d=>Object.entries(f).every(([k,v])=>match(d[k],v)));
    if(path==="/stage-history"){
      const p=options.params;rows=events.filter(e=>match(e.ownerId,p.ownerId)&&match(e.categoryId,p.categoryId)&&(!p.createdAfter||e.createdAt>=p.createdAfter)&&(!p.createdBefore||e.createdAt<=p.createdBefore));
    }
    if(path==="/activities/search")rows=[{id:100,ownerId:11,completed:false,createdAt:"2026-12-04",deadline:"2026-12-27"}].filter(a=>match(a.ownerId,f.ownerId)&&match(a.completed,f.completed));
    if(path==="/companies/search")rows=deals.map(d=>({id:d.companyId,title:"company-"+d.companyId})).filter((d,i,a)=>a.findIndex(a=>a.id===d.id)===i).filter(d=>match(d.id,f.id));
    return {rows:rows.slice(0,options.maxRows),quality:{...yes,received:Math.min(rows.length,options.maxRows),complete:rows.length<=options.maxRows,reason:rows.length>options.maxRows?"row_limit":null}};
  }};
  return {portal,calls};
}
const run=async(screen,body={},f=filters,opts={})=>{const {portal,calls}=fixture(opts);const result=await buildDetailSnapshot(portal,ref,f,screen,body,{now});return {result,calls};};

test("продажи: текущий и предыдущий периоды, история успеха восстанавливает сделку вне closedAt, без активных и дел",async()=>{
  const {result,calls}=await run("02");
  assert.deepEqual(result.deals.map(d=>d.id).sort((a,b)=>a-b),[10,12,13]);
  assert.equal(result.successEntryByDeal.get(12),"2026-12-09T00:00:00.000Z");
  const searches=calls.filter(c=>c.path==="/deals/search");
  assert.deepEqual(searches[0].options.body.filter.closedAt,{$gte:range.prevFrom.toISOString(),$lte:range.to.toISOString()});
  assert.ok(searches.some(c=>c.options.body.filter.id===12));
  assert.ok(!calls.some(c=>c.path==="/activities/search"));
  assert.ok(searches.every(c=>c.options.body.filter.categoryId===7&&c.options.body.filter.assignedById===1&&c.options.body.autoWindow===false));
  const history=calls.find(c=>c.path==="/stage-history").options.params;
  assert.equal(history.categoryId,7);assert.ok(history.createdAfter);assert.ok(history.createdBefore);
  const companies=calls.find(c=>c.path==="/companies/search").options.body.filter.id;
  assert.deepEqual(companies,{$in:[10,12,13]});
});

test("когорты получают только сделки-кандидаты истории, не общий список",async()=>{
  const {result,calls}=await run("05");
  assert.ok(calls.filter(c=>c.path==="/deals/search").every(c=>c.options.body.filter.id!==undefined));
  assert.ok(!calls.some(c=>c.path==="/activities/search"||c.path==="/companies/search"));
  assert.ok(result.deals.every(d=>d.categoryId===7&&d.assignedById===1));
});

test("активные сделки, дела исключительно по ownerId и компании по id",async()=>{
  const {result,calls}=await run("09");
  assert.deepEqual(result.deals.map(d=>d.id),[11]);
  const activities=calls.filter(c=>c.path==="/activities/search");
  assert.ok(activities.length===2);
  assert.ok(activities.every(c=>c.options.body.filter.ownerTypeId===2&&c.options.body.filter.ownerId===11));
  assert.ok(activities.some(c=>c.options.body.filter.completed===false&&!c.options.body.filter.endTime));
  assert.ok(!calls.some(c=>c.path==="/companies/search"));
});

test("drill IDs: не загружаем сделки или историю чужой категории, не расширяем пустой список",async()=>{
  const {result,calls}=await run("drill",{mode:"ids",ids:[11,20,30]});
  assert.deepEqual(result.deals.map(d=>d.id),[11]);
  assert.equal(calls.find(c=>c.path==="/stage-history").options.params.ownerId,11);
  assert.deepEqual((await run("drill",{mode:"ids",ids:[]})).calls,[]);
});

test("неполный/пустой фильтр не обращается к CRM; ответ нарушающий фильтр отбрасывается",async()=>{
  let result=await run("02",{}, {...filters,managerId:3});
  assert.deepEqual(result.calls,[]);assert.equal(result.result.deals.length,0);
  result=await run("02",{}, {...filters,managerId:NaN});
  assert.deepEqual(result.calls,[]);assert.equal(result.result.quality.detailsUnavailable,true);
  result=await run("02",{},filters,{ignoreDeals:true});
  assert.ok(result.result.deals.every(d=>d.categoryId===7&&d.assignedById===1));
  assert.equal(result.result.quality.detailsComplete,false);
  assert.equal(result.result.quality.sources.closedDeals.reason,"filter_mismatch");
});

test("клиенты: исторические сделки только по компаниям периода; прогноз имеет явное окно",async()=>{
  const {result,calls}=await run("12");
  assert.ok(result.deals.some(d=>d.id===14));
  const lifetime=calls.filter(c=>c.path==="/deals/search"&&c.options.body.filter.companyId);
  assert.ok(lifetime.length>0);
  assert.equal(result.quality.clientLifetimeLimited,true);
  const forecast=await run("11");
  assert.equal(forecast.result.quality.trainingWindowDays,365);
  assert.ok(forecast.calls.some(c=>c.path==="/deals/search"&&c.options.body.filter.closedAt?.$gte===new Date(now.getTime()-365*86400000).toISOString()));
});

test("detail keys разделяют период, права, экран, версию настроек и параметры drill",()=>{
  const k=(screen,f,b={},v=1)=>detailCacheKey(screen,f,b,v);
  assert.notEqual(k("01",filters),k("02",filters));
  assert.notEqual(k("01",filters,{},1),k("01",filters,{},2));
  assert.notEqual(k("01",filters),k("01",{...filters,managerId:2}));
  assert.notEqual(k("01",filters),k("01",{...filters,range:{...range,to:now}}));
  assert.notEqual(k("01",filters),k("01",{...filters,allowedCategories:new Set([7,8])}));
  assert.notEqual(k("drill",filters,{mode:"ids",ids:[1]}),k("drill",filters,{mode:"ids",ids:[2]}));
});
test("отказ связанных источников прерывает детализацию",async()=>{
  for(const path of ["/stage-history","/activities/search","/companies/search"])
    await assert.rejects(run("01",{},filters,{denyPath:path}),{status:403});
});
test("пагинация выявляет повторный ID при неустойчивом offset",async()=>{
  let n=0;const old=globalThis.fetch;
  globalThis.fetch=async()=>new Response(JSON.stringify({success:true,data:[{id:1}],meta:{hasMore:++n===1}}));
  try {
    const portal=createPortalClient({baseUrl:"https://test.invalid",key:"fixture",logger:{log(){}}});
    const answer=await portal.pagedResult("/deals/search",{pageSize:1,maxRows:5});
    assert.equal(answer.quality.reason,"duplicate_page_record");assert.equal(answer.rows.length,1);
  } finally{globalThis.fetch=old;}
});


test("точечные выборки по ID запрашивают запас, чтобы полная страница не считалась row_limit", async () => {
  const portal = { async pagedResult(path, options) {
    const f = options.body?.filter ?? {};
    let rows = [];
    if (path === "/deals/search") rows = deals.filter(d => Object.entries(f).every(([k, v]) => match(d[k], v)));
    if (path === "/stage-history") {
      const p = options.params;
      rows = events.filter(e => match(e.ownerId, p.ownerId) && match(e.categoryId, p.categoryId) &&
        (!p.createdAfter || e.createdAt >= p.createdAfter) && (!p.createdBefore || e.createdAt <= p.createdBefore));
    }
    if (path === "/companies/search") rows = deals.map(d => ({ id: d.companyId, title: "company-" + d.companyId }))
      .filter((d, i, a) => a.findIndex(x => x.id === d.id) === i).filter(d => match(d.id, f.id));
    const limited = rows.slice(0, options.maxRows);
    const full = limited.length >= options.maxRows && rows.length >= options.maxRows;
    return { rows: limited, quality: { complete: !full, reason: full ? "row_limit" : null, received: limited.length, expected: null } };
  } };
  const result = await buildDetailSnapshot(portal, ref, filters, "02", {}, { now });
  assert.equal(result.quality.sources.historyDeals.complete, true);
  assert.equal(result.quality.sources.companies.complete, true);
  assert.deepEqual(result.deals.map(d => d.id).sort((a, b) => a - b), [10, 12, 13]);
});


test("когорты: до 3000 сделок-кандидатов истории читаются полностью", async () => {
  const many = [];
  for (let i = 0; i < 1501; i++) {
    many.push({ id: 5000 + i, ownerId: 100000 + i, categoryId: 7, stageId: "C7:NEW", stageSemanticId: "P", createdAt: "2026-12-05T00:00:00.000Z" });
  }
  const portal = { async pagedResult(path, options) {
    if (path === "/stage-history") {
      const p = options.params;
      const rows = many.filter(e => match(e.categoryId, p.categoryId) &&
        (!p.ownerId || e.ownerId === p.ownerId) &&
        (!p.createdAfter || e.createdAt >= p.createdAfter) && (!p.createdBefore || e.createdAt <= p.createdBefore));
      return { rows: rows.slice(0, options.maxRows), quality: { complete: rows.length <= options.maxRows, reason: rows.length > options.maxRows ? "row_limit" : null, received: Math.min(rows.length, options.maxRows), expected: null } };
    }
    return { rows: [], quality: { complete: true, reason: null, received: 0, expected: 0 } };
  } };
  const result = await buildDetailSnapshot(portal, ref, filters, "05", {}, { now });
  assert.equal(result.quality.sources.historyDeals?.complete, true);
});


test("округление дат порталом: строка чуть вне окна отбрасывается без потери полноты", async () => {
  const portal = { async pagedResult(path, options) {
    if (path === "/deals/search") {
      const f = options.body.filter;
      if (f.stageSemanticId === "S" && f.closedAt) {
        return { rows: [
          { ...row(10, 7, 1, "S", { closedAt: "2026-12-08T00:00:00.000Z" }), createdAt: "2026-12-01T00:00:00.000Z" },
          { ...row(19, 7, 1, "S", { closedAt: "2026-12-25T00:00:00.000Z" }), createdAt: "2026-12-01T00:00:00.000Z" }
        ], quality: { complete: true, reason: null, received: 2, expected: null } };
      }
      return { rows: [], quality: { complete: true, reason: null, received: 0, expected: 0 } };
    }
    if (path === "/stage-history") return { rows: [], quality: { complete: true, reason: null, received: 0, expected: 0 } };
    if (path === "/companies/search") return { rows: [{ id: 10, title: "company-10" }], quality: { complete: true, reason: null, received: 1, expected: null } };
    return { rows: [], quality: { complete: true, reason: null, received: 0, expected: 0 } };
  } };
  const result = await buildDetailSnapshot(portal, ref, filters, "02", {}, { now });
  assert.equal(result.quality.sources.closedDeals.complete, true);
  assert.deepEqual(result.deals.map(d => d.id), [10]);
});
