import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import * as calendar from "../public/calendar.js";

const source = readFileSync(new URL("../public/app.js", import.meta.url),"utf8")
  .replace(/^import\s*\{[\s\S]*?\}\s*from\s*"\.\/calendar\.js";/, "")
  .replace(/void init\(\);\s*$/, "");
function harness(fetch) {
  const elements = new Map();
  const get = id => {
    if(!elements.has(id)) elements.set(id,{textContent:"SECRET",innerHTML:"SECRET",hidden:false,dataset:{},querySelectorAll:()=>[],setAttribute(){},removeAttribute(){}});
    return elements.get(id);
  };
  const context=vm.createContext({...calendar,fetch, Response, Intl, Date, clearInterval, setInterval, setTimeout,
    window:{addEventListener(){}},document:{querySelector:sel=>get(sel.slice(1)),getElementById:get}});
  vm.runInContext(source+"\nObject.assign(globalThis,{state,api,markSessionLost,qualityNotice,renderAggregatePending,fmtAggregateMoney,fmtNum});",context);
  context.state.data={secret:"SECRET"};
  context.state.meta={secret:"SECRET"};
  context.state.me={secret:"SECRET"};
  context.state.settings={secret:"SECRET"};
  return {context,get};
}
function reply(status, json, ctx) {
  return new Response(JSON.stringify(json),{status,headers:{"content-type":"application/json",...(ctx?{"x-pult-context":ctx}:{})}});
}
test("клиент при 401/403 очищает CRM и не принимает запоздалый успешный ответ", async () => {
  for (const status of [401,403]) {
    let release;
    const late=new Promise(r=>{release=r;});
    const {context,get}=harness(path=>path==="/late"?late:Promise.resolve(reply(status,{accessRevoked:true,error:"Доступ закрыт"})));
    const pending=context.api("/late");
    await context.api("/deny");
    assert.equal(context.state.sessionLost,true);
    for(const key of ["data","meta","me","settings","lastBuiltAt","freshness"]) assert.equal(context.state[key],null);
    assert.equal(get("drawer").hidden,true);
    for(const id of ["drawerBody","modalRoot","fFunnel","fDept","fManager","accountChip"]) assert.equal(get(id).textContent,"");
    assert.ok(!get("view").innerHTML.includes("SECRET"));
    assert.ok(get("view").innerHTML.includes("Доступ закрыт"));
    release(reply(200,{secret:"SECRET"}));
    const result=await pending;
    assert.equal(result.json,null); assert.equal(result.unauthorized,true);
  }
});
test("клиент не очищает CRM из-за локального admin_only; смена контекста очищает", async () => {
  const {context}=harness(path=>Promise.resolve(path==="/settings"
    ? reply(403,{kind:"admin_only"},"1") : reply(200,{}, "2")));
  assert.equal((await context.api("/settings")).res.status,403);
  assert.equal(context.state.sessionLost,false);
  assert.ok(context.state.data);
  await context.api("/progress");
  assert.equal(context.state.data,null);
  assert.equal(context.state.sessionLost,true);
});

test("экран не выдаёт неполный агрегат за ноль; валюты и ожидание детализации обозначены", () => {
  const {context}=harness(()=>Promise.resolve(reply(200,{})));
  const data={screen:"01",aggregateQuality:{complete:false},freshness:{quality:{detailsPending:true}},
    kpi:{salesCount:null,revenue:null},active:{count:null,sum:null},funnel:[],moneyByCurrency:{won:{BYN:5,USD:10}}};
  assert.equal(context.fmtNum(null),"н/д");
  assert.match(context.qualityNotice(data),/усечена/);
  assert.match(context.qualityNotice(data),/Детализация ещё собирается/);
  assert.match(context.renderAggregatePending(data),/н\/д/);
  assert.match(context.renderAggregatePending(data),/BYN.*USD/);
});

test("pending-агрегаты экранов 02 и 03 показывают KPI без ошибок", () => {
  const {context}=harness(()=>Promise.resolve(reply(200,{})));
  const s02={screen:"02",aggregateQuality:{complete:true},freshness:{quality:{detailsPending:true}},
    kpi:{revenue:29736,count:2,avg:14868},moneyByCurrency:{won:{RUB:29736},prevWon:{RUB:8820}}};
  const html02=context.renderAggregatePending(s02);
  assert.match(html02,/Выручка/);
  assert.match(html02,/Средний чек/);
  assert.match(html02,/Успешных закрытий/);
  const s03={screen:"03",aggregateQuality:{complete:true},freshness:{quality:{detailsPending:true}},
    revenue:{fact:29736},count:{fact:2},moneyByCurrency:{won:{RUB:29736}}};
  const html03=context.renderAggregatePending(s03);
  assert.match(html03,/Факт выручки/);
  assert.match(html03,/Факт продаж/);
  assert.ok(!(html02+html03).includes("undefined"));
});
