import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

async function load(name) {
  const source = readFileSync(new URL("../src/features/card/" + name + ".ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
  return import("data:text/javascript;base64," + Buffer.from(outputText).toString("base64"));
}
const { merchantHistory } = await load("merchantHistory");
const { parseReceiptOcr } = await load("receiptOcr");
const { mergeCardOcrForm } = await load("cardModel");
const name = "예시공구";
const full = name + " 볼트, 페인트, 철물. (000-00-00000)";
const rows = [name, name, name, full, full].map(place => ({ place }));
const history = merchantHistory(rows);

test("기존 표기와 상품 설명을 통합하고 원본을 유지", () => {
  for (const text of [full, "예 시 공 구", name + " 볼트 페인트 칠물", name + ", 볼트, 페인트, 철물 (00000-00000)"]) {
    assert.equal(history.resolve(text), name);
  }
  assert.equal(rows[3].place, full);
});
test("번호 불일치, 지점, 신규 상호는 유지", () => {
  for (const text of [full.replace("000-", "001-"), name + " 세종점", "신규업체"]) assert.equal(history.resolve(text), text);
  assert.equal(history.resolve(full, "1000000000"), full);
});
test("반복된 고유 번호로 누락 상호 복구", () => {
  const receipt = parseReceiptOcr("사업자등록번호 000-00-00000");
  assert.equal(history.resolve("", receipt.businessId), name);
  assert.equal(history.resolve(name + ", 부품, 배관", receipt.businessId), name);
  assert.equal(merchantHistory(rows.slice(0, 4)).resolve("", receipt.businessId), "");
});
test("같은 번호를 다른 업체도 쓰면 자동 통합 금지", () => {
  const mixed = merchantHistory([...rows, { place: "타사공구 (000-00-00000)" }]);
  assert.equal(mixed.resolve(full), full);
  assert.equal(mixed.resolve("", "0000000000"), "");
});
test("번호가 두 개인 영수증은 번호 단독 매칭 제외", () => {
  assert.equal(parseReceiptOcr("사업자번호 000-00-00000\n사업자번호 001-00-00000").businessId, undefined);
});
test("오타는 단일 후보일 때만 제안", () => {
  assert.equal(history.suggest("예시공구"), undefined);
  assert.equal(history.suggest("예시공구점"), undefined);
  assert.equal(history.suggest("예시공구".replace("시","씨")), name);
  const two = merchantHistory([...rows, ...Array(3).fill({ place: "예신공구" })]);
  assert.equal(two.suggest("예씨공구"), undefined);
});
test("수기 입력 보존 및 날짜와 금액 인식", () => {
  const result = parseReceiptOcr("상호명: " + full + "\n승인일자 2026-12-28\n합계 12,000원");
  assert.equal(history.resolve(result.merchant, result.businessId), name);
  const merged = mergeCardOcrForm({ place: "직접 입력" }, result, { place: true }, "");
  assert.equal(merged.place, "직접 입력");
  assert.equal(merged.amount, "12000");
  assert.equal(merged.date, "2026-12-28");
});

const { vendorMatch } = await load("merchantHistory");
const vendors = [{ name: "(주)예시상사", code: "000-00-00000" }];
test("등록 거래처의 법인 표기와 띄어쓰기 통일", () => {
  assert.equal(vendorMatch(vendors, "예시 상사").label, vendors[0].name);
  assert.equal(vendorMatch(vendors, "예시상사 주식회사").label, vendors[0].name);
});
test("번호 일치 시 누락 및 오인식 상호 복구", () => {
  assert.equal(vendorMatch(vendors, "", "0000000000").label, vendors[0].name);
  assert.equal(vendorMatch(vendors, "예씨상사", "0000000000").label, vendors[0].name);
});
test("번호 충돌, 지점, 중복 등록은 확인 필요", () => {
  assert.ok(vendorMatch(vendors, "예시상사", "0000000001").conflict);
  assert.ok(vendorMatch(vendors, "예시상사 본점", "0000000000").conflict);
  assert.ok(vendorMatch([...vendors, ...vendors], "", "0000000000").conflict);
  assert.equal(vendorMatch(vendors, "예씨상사").label, undefined);
});
