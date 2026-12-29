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

const { resolveSlipVendor } = await load("merchantHistory");
const store = { name: "예시공구", code: "000-00-00000", phone: "02-000-0000" };
const matchSlip = (text, stores = [store]) => resolveSlipVendor(stores, parse(text), ["홍길동"]);
test("상호 뒤 품목과 괄호 번호를 분리하고 업종 제외", () => {
  const result = parse("영 수 증\n예시공구 볼트 페인트 철물 (000-00-00000)\n도.소매 공구 기계 열쇠\n전화 02-000-0000\n일자: 2026-09-01\n승인금액 14,000원");
  assert.equal(result.merchant, store.name);
  assert.equal(result.businessId, "0000000000");
  assert.equal(result.shopPhone, "020000000");
  assert.equal(result.totalAmount, 14000);
});
test("이름과 전화가 일치할 때만 미등록 번호 한 자리 오인식 보정", () => {
  const text = "예시공구 볼트 페인트 철물 (000-00-00001)";
  assert.equal(matchSlip(text + "\n전화 02-000-0000").label, store.name);
  assert.ok(matchSlip(text).conflict);
  assert.ok(matchSlip(text + "\n전화 02-000-0000",[store,{name:"다른상사",code:"0000000001"}]).conflict);
});
test("직원 이름으로 인식한 경우 사업자번호 없이는 보류", () => {
  assert.ok(matchSlip("상호: 홍 길 동").conflict);
  assert.equal(matchSlip("상호: 홍길동\n사업자번호: 000-00-00000").label, store.name);
  assert.equal(parse("담당 홍길동\n전화 02-000-0000").merchant, undefined);
});
test("번호가 없는 전표의 오타와 지점 충돌 구분", () => {
  assert.equal(matchSlip("상호: 예씨공구\nTEL:02-000-0000").label, store.name);
  assert.ok(matchSlip("상호: 예시공구 세종점\nTEL:02-000-0000").conflict);
  assert.equal(matchSlip("전화 02-000-0000",[store,{...store,name:"예시공구 본점"}]).label, undefined);
});
test("상담센터 번호와 복수 사업자번호는 자동 연결하지 않음", () => {
  assert.equal(parse("고객센터 TEL 02-000-0000").shopPhone, undefined);
  assert.ok(matchSlip("사업자번호 000-00-00000\n사업자번호 001-00-00000\n전화 02-000-0000").conflict);
});
