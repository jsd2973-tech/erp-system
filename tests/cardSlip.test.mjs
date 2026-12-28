import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

async function load(name) {
  const source = readFileSync(new URL("../src/features/card/" + name + ".ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
  return import("data:text/javascript;base64," + Buffer.from(outputText).toString("base64"));
}
const { parseCardSlip: parse } = await load("receiptOcr");
const { clearReceiptFields, receiptNotice } = await load("cardModel");
const { correctionKey, correctedShop } = await load("merchantHistory");
test("제목, 주소, 안내, 상품, 적립 문구 제외", () => {
  for (const header of ["신용카드 매출전표", "감사합니다", "고객 보관용", "세종특별자치시 금남면 예시로 10", "교환 및 환불 안내", "포인트 적립", "RECEIPT"]) {
    assert.equal(parse(header + "\nTEL 000-000-0000\n상품명 수량 단가\n철물점\n합계 2,000").merchant, undefined, header);
  }
});
test("분리된 상호 및 같은 줄 대표자 제외", () => {
  assert.equal(parse("가 맹 점 명 :\n푸른하늘\n등록번호 000-00-00000").merchant, "푸른하늘");
  assert.equal(parse("상호명: 새봄상회 대표자: 예시").merchant, "새봄상회");
});
test("신규 상호와 전화번호 분리", () => {
  assert.equal(parse("새봄철물점 000-0000-0000\n판매일 2026-12-18").merchant, "새봄철물점");
});
test("카드 승인액과 할인 전 공급가액 구분", () => {
  assert.equal(parse("공급가액 10,000\n부가세 1,000\n합계 11,000\n카드 승인 금액\n9500").totalAmount, 9500);
});
test("모호한 승인 내역과 취소 및 단품 가격은 금액 자동 입력 제외", () => {
  for (const line of ["승인금액 3000\n승인금액 4000","승인취소\n합계 10000","예시상품 2,500원"]) assert.equal(parse(line).totalAmount, undefined);
});
test("승인번호를 날짜로 오인하지 않음", () => {
  assert.equal(parse("승인번호 20260101\n거래일시\n2026.12.28").date, "2026-12-28");
  assert.equal(parse("승인번호 20260101").date, undefined);
});
test("제거한 사진의 자동 입력만 해제", () => {
  const form = {place:"수정",date:"2026-10-01",amount:"5000"};
  assert.deepEqual(clearReceiptFields(form,form,{place:true},"today"),{place:"수정",date:"today",amount:""});
});
test("미인식 항목만 안내", () => {
  assert.equal(receiptNotice(parse("거래일 2026-12-28\n승인금액 5,000"),{place:"",date:"",amount:""},{},"",false),"날짜·총합계 자동 입력. 상호명 확인이 필요합니다.");
});
test("수정한 상호는 동일 번호, 조회 가능한 기록에서만 복원", async () => {
  const key = await correctionKey("0000000000");
  assert.ok(key);
  const rows = [{id:"demo", place:"예시상회"}];
  Object.defineProperty(globalThis,"localStorage",{configurable:true,value:{getItem:k=>k===key?"demo":null}});
  assert.equal(correctedShop(key,rows,""),"예시상회");
  assert.equal(correctedShop(key,rows,"다른가게"),"");
  assert.equal(correctedShop(key,[],""),"");
  assert.equal(correctedShop(await correctionKey("0000000001"),rows,""),"");
});
test("직접 입력한 세 항목은 모두 유지 안내", () => {
  const form = {place:"직접입력",date:"2026-01-01",amount:"100"};
  assert.equal(receiptNotice({merchant:"기타",date:"2026-02-01",totalAmount:200},form,{place:true,date:true,amount:true},"",false),"기존에 입력한 날짜·상호명·금액은 유지했습니다.");
});
