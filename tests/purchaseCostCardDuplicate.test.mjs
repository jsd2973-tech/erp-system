import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
async function load(path) {
  const source = readFileSync(new URL("../src/features/" + path + ".ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
  return import("data:text/javascript;base64," + Buffer.from(outputText).toString("base64"));
}
const { buildPurchasePriceHistory, getPurchasePriceHistoryKey, purchaseCostImpact, comparePurchaseUnitPrice } = await load("purchase/purchasePriceHistory");
const { matchingCardUses } = await load("card/cardModel");
const item = { item:"테스트 베어링", spec:"A", qty:1, unit:"EA", price:800000 };
const records = [
  {id:"a",date:"2026-01-01",vendor:"첫 거래처",rows:[{...item,price:780000}]},
  {id:"b",date:"2026-02-01",vendor:"최근 거래처",rows:[item,{...item,unit:"박스",price:500},{...item,spec:"B",price:100}]},
  {id:"c",date:"2026-03-01",rows:[{...item,price:10}]},
  {id:"d",date:"2026-02-03",rows:[{...item,price:5}]},
];
const prices = buildPurchasePriceHistory(records,{excludePurchaseIds:["d"],asOf:"2026-02-10"});
const history = prices.get(getPurchasePriceHistoryKey(item.item,item.spec,"ea"));
test("동일 규격과 단위, 기준일 이전, 수정 대상 제외",()=>{
  assert.equal(history.entries.length,2);
  assert.equal(history.latest.price,800000);
  assert.equal(prices.size,3);
});
test("최저가 업체와 실제 발주 수량의 추가 공급가액",()=>{
  const impact=purchaseCostImpact(history,910000,2);
  assert.equal(impact.minimum.vendor,"첫 거래처");
  assert.equal(impact.difference,220000);
  assert.equal(comparePurchaseUnitPrice(910000,800000).deltaPercent.toFixed(2),"13.75");
});
test("소수 수량·절감·미입력",()=>{
  assert.equal(purchaseCostImpact(history,700000,"1.5").difference,-150000);
  assert.equal(purchaseCostImpact(history,0,1).difference,null);
  assert.equal(purchaseCostImpact(history,100,"").difference,null);
});
test("단위 없는 과거 구매는 별도 그룹",()=>{
  const past=buildPurchasePriceHistory([{id:"p",rows:[{...item,unit:undefined},item]}]);
  assert.equal(past.size,2);
});
const payment={id:"a",place:"(주)예시 상사",amount:12300,date:"2026-10-14",user_name:"A"};
const draft={...payment,id:"b",place:"예시상사",amount:"12300",user_name:"B"};
test("담당자와 법인 표기가 달라도 경고",()=>assert.equal(matchingCardUses([payment],draft).length,1));
test("동일 기록 편집 시 자기 자신 제외",()=>assert.equal(matchingCardUses([payment],payment).length,0));
test("날짜·금액·지점 차이는 제외",()=>{
  for(const change of [{date:"2026-10-15"},{amount:12000},{place:"예시상사 본점"}])
    assert.equal(matchingCardUses([payment],{...draft,...change}).length,0);
});
test("기존 상호 보정 규칙 활용",()=>{
  assert.equal(matchingCardUses([{...payment,place:"이전 표기"}],draft,s=>s==="이전 표기"?draft.place:s).length,1);
});
