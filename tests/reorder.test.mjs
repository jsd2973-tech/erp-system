import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

async function loadModule(file) {
  const source = readFileSync(new URL("../src/features/purchase/" + file + ".ts", import.meta.url), "utf8");
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  return import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));
}
const { recentVendorOrders, hasStartedLines, reorderDraft, vendorPicks, addVendorPick } = await loadModule("reorder");
const { buildPurchasePriceHistory } = await loadModule("purchasePriceHistory");
const blank = () => ({ id:"fresh", item:"", spec:"", qty:"", price:"", supply:0, vat:0, total:0 });
const line = { ...blank(), id:"old", item:"베어링", spec:"A", unit:"개", qty:2, price:150, vat:9, used_qty:1 };
const source = { id:"p", date:"2026-01-01", vendor:"테스트", warehouse:"창고", rows:[line], paymentStatus:"paid", image_urls:["old"], row_version:3 };
test("재구매는 신규 식별자와 오늘 날짜만 사용하고 원본 상태를 제외한다", () => {
  const draft = reorderDraft(source, "2026-02-01", blank);
  assert.deepEqual(draft.header,{date:"2026-02-01",vendor:"테스트",warehouse:"창고",image_urls:[]});
  assert.deepEqual(draft.rows,[{...blank(),item:"베어링",spec:"A",unit:"개",qty:2,price:150,supply:300,vat:30,total:330}]);
  assert.equal(source.rows[0].vat,9);
});
test("추천은 거래처별 문서 수로 정렬하고 최신 단가와 단위를 유지한다",()=>{
  const history = buildPurchasePriceHistory([source,{...source,id:"p2",date:"2026-01-02",rows:[{...line,price:200},line,{...line,unit:"박스"}]},
    {...source,id:"p3",vendor:"다른곳",date:"2026-02-01"}]);
  const picks = vendorPicks(history,"테스트");
  assert.deepEqual(picks.map(p=>p.count),[2,1]);
  assert.equal(picks[0].latest.price,200);
  assert.deepEqual(vendorPicks(history,""),[]);
  const rows = [{...blank(),qty:3},blank()];
  const result = addVendorPick(rows,picks[0].latest,blank());
  assert.equal(result[0].qty,3);
  assert.equal(result[1].price,200);
  assert.equal(result[1].qty,"");
  assert.equal(addVendorPick(result,picks[0].latest,blank()),result);
});
test("추천은 최대 다섯 개이며 같은 빈도에서는 최신 구매 우선",()=>{
  const history = buildPurchasePriceHistory(Array.from({length:7},(_,i)=>({...source,id:String(i),date:"2026-01-0"+(i+1),rows:[{...line,item:"제품"+i}]})));
  assert.deepEqual(vendorPicks(history,"테스트").map(p=>p.latest.item),["제품6","제품5","제품4","제품3","제품2"]);
});

test("최근 구매는 거래처 및 입력일 기준으로 최대 세 건만 반환하고 원본 순서를 유지한다", () => {
  const orders = Array.from({length: 7}, (_,i) => ({...source, id:String(i), date:"2026-01-0"+(i+1)}));
  orders[5].rows = [];
  orders[4].vendor = "테스트2";
  assert.deepEqual(recentVendorOrders(orders," 테스트 ","2026-01-06").map(p=>p.id),["3","2","1"]);
  assert.equal(orders[0].id,"0");
  assert.deepEqual(recentVendorOrders(orders,"","2026-01-07"),[]);
});
test("빈 줄은 즉시 불러오고 부분 입력과 0원 입력은 교체를 확인한다", () => {
  assert.equal(hasStartedLines([blank()]),false);
  assert.equal(hasStartedLines([{...blank(),price:0}]),true);
  assert.equal(hasStartedLines([{...blank(),spec:"A"}]),true);
  assert.equal(hasStartedLines([blank(),blank()]),true);
});
