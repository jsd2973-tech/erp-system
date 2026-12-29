export type ReceiptOcrResult = {
  date?: string;
  merchant?: string;
  businessId?: string;
  shopPhone?: string;
  conflictingIds?: boolean;
  totalAmount?: number;
  confidence?: {
    date?: number;
    merchant?: number;
    totalAmount?: number;
  };
};

type TextLine = { text: string; index: number };
type DateCandidate = { value: string; line: TextLine; score: number };
type AmountCandidate = { value: number; line: TextLine; score: number };

const DATE_KEYWORDS = [
  /거래\s*일자|거래일/,
  /결제\s*일자|결제일/,
  /승인\s*일자|승인일시|승인일/,
  /구매\s*일자|구매일/,
  /발행\s*일자|발행일/,
  /판매\s*일자|판매일/,
  /사용\s*일자|사용일/,
  /날짜|일자/,
];

const AMOUNT_KEYWORDS = [
  { pattern: /최종\s*결제\s*금액/, score: 120 },
  { pattern: /총\s*결제\s*금액/, score: 115 },
  { pattern: /카드\s*결제\s*금액/, score: 110 },
  { pattern: /결제\s*금액/, score: 105 },
  { pattern: /결제\s*합계/, score: 102 },
  { pattern: /합계\s*금액/, score: 100 },
  { pattern: /승인\s*금액/, score: 108 },
  { pattern: /총\s*액/, score: 95 },
  { pattern: /합계/, score: 90 },
  { pattern: /받은\s*금액/, score: 82 },
  { pattern: /카드\s*승인\s*금액/, score: 80 },
];

const EXCLUDED_AMOUNT_CONTEXT = /공급\s*가액|공급액|과세\s*금액|부가세|vat|할인|거스름돈|카드\s*잔액|잔액|적립|포인트|승인\s*번호|사업자\s*등록\s*번호|카드\s*번호/i;
const MERCHANT_LABEL = /(?:상호명?|가맹점명|판매자명|상점명)\s*[:：]?\s*(.+)$/i;
const MERCHANT_EXCLUDED = /사업자|등록\s*번호|대표자?|주소|도로명|지번|전화|tel|fax|카드|승인|할부|포인트|적립|영수증|거래명세서|신용|체크|pos|van|고객|번호|일시|일자|합계|금액|부가세|공급가액|cashnote\s*pay|캐시노트|(?:^|\s)(?:업태|종목|업종)\s*[:：]?|(?:^|\s)도\s*[,·ㆍ.]?\s*소매|(?:^|\s)(?:도매|소매)업/i;

const cleanText = (value: unknown) => String(value ?? "")
  .replace(/[\u200b\u00a0]/g, " ")
  .replace(/\r/g, "")
  .trim();

const extractOcrText = (input: unknown): string => {
  if (typeof input === "string") return cleanText(input);
  if (!input || typeof input !== "object") return "";

  const value = input as Record<string, unknown>;
  if (typeof value.text === "string") return cleanText(value.text);
  if (typeof value.description === "string") return cleanText(value.description);
  if (value.fullTextAnnotation && typeof value.fullTextAnnotation === "object") {
    const text = (value.fullTextAnnotation as Record<string, unknown>).text;
    if (typeof text === "string") return cleanText(text);
  }
  if (Array.isArray(value.textAnnotations)) {
    const first = value.textAnnotations[0];
    if (first && typeof first === "object" && typeof (first as Record<string, unknown>).description === "string") {
      return cleanText((first as Record<string, unknown>).description);
    }
  }
  if (Array.isArray(value.responses)) {
    return extractOcrText(value.responses[0]);
  }
  return "";
};

const toLines = (text: string): TextLine[] => text
  .split("\n")
  .map((line, index) => ({ text: line.replace(/\s+/g, " ").trim(), index }))
  .filter((line) => line.text.length > 0);

const isValidDate = (year: number, month: number, day: number) => {
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
};

const dateKey = (year: number, month: number, day: number) =>
  `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

const dateMatches = (line: TextLine) => {
  const result: Array<{ value: string; position: number }> = [];
  const separated = /(?<!\d)(\d{2,4})\s*[./-]\s*(\d{1,2})\s*[./-]\s*(\d{1,2})(?!\d)/g;
  const koreanDate = /(?<!\d)(\d{2,4})\s*년\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일?/g;
  const compact = /(?<!\d)(20\d{2})(\d{2})(\d{2})(?!\d)/g;

  for (const match of line.text.matchAll(separated)) {
    const rawYear = Number(match[1]);
    const year = rawYear < 100 ? 2000 + rawYear : rawYear;
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (isValidDate(year, month, day)) result.push({ value: dateKey(year, month, day), position: match.index || 0 });
  }
  for (const match of line.text.matchAll(koreanDate)) {
    const rawYear = Number(match[1]);
    const year = rawYear < 100 ? 2000 + rawYear : rawYear;
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (isValidDate(year, month, day)) result.push({ value: dateKey(year, month, day), position: match.index || 0 });
  }
  for (const match of line.text.matchAll(compact)) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (isValidDate(year, month, day)) result.push({ value: dateKey(year, month, day), position: match.index || 0 });
  }
  return result;
};

const parseDate = (lines: TextLine[]) => {
  const candidates: DateCandidate[] = [];
  lines.forEach((line) => {
    const keywordScore = DATE_KEYWORDS.reduce((score, keyword, index) =>
      keyword.test(line.text) ? Math.max(score, 100 - index * 5) : score, 0);
    dateMatches(line).forEach((match) => {
      candidates.push({
        value: match.value,
        line,
        score: keywordScore + (keywordScore ? 20 : 0) - line.index * 0.25 - match.position * 0.001,
      });
    });
  });
  candidates.sort((a, b) => b.score - a.score || a.line.index - b.line.index);
  const selected = candidates[0];
  return selected
    ? { value: selected.value, confidence: selected.score >= 100 ? 0.95 : 0.72 }
    : undefined;
};

const cleanMerchant = (value: string) => value
  .replace(/^[|:：\-–—\s]+/, "")
  .replace(/[|]+$/, "")
  .replace(/\s+(?:대표자?|사업자\s*번호|전화|주소)\s*[:：].*$/i, "")
  .trim();

const isMerchantCandidate = (value: string) => {
  const candidate = cleanMerchant(value);
  if (candidate.length < 2 || candidate.length > 80) return false;
  if (MERCHANT_EXCLUDED.test(candidate)) return false;
  if (/^\d[\d\s./-]*$/.test(candidate)) return false;
  if (!/[가-힣A-Za-z]/.test(candidate)) return false;
  if (/\d{4}\s*[./-]\s*\d{1,2}\s*[./-]\s*\d{1,2}/.test(candidate)) return false;
  return true;
};

const parseMerchant = (lines: TextLine[]) => {
  const labeled: Array<{ value: string; score: number }> = [];
  lines.forEach((line) => {
    const match = line.text.match(MERCHANT_LABEL);
    if (match && isMerchantCandidate(match[1])) labeled.push({ value: cleanMerchant(match[1]), score: 150 - line.index });
  });
  if (labeled.length) {
    labeled.sort((a, b) => b.score - a.score);
    return { value: labeled[0].value, confidence: 0.96 };
  }

  const candidates: Array<{ value: string; score: number }> = [];
  lines.slice(0, 12).forEach((line, index) => {
    if (!isMerchantCandidate(line.text)) return;
    const normalized = line.text.replace(/\s+/g, " ");
    const koreanCount = (normalized.match(/[가-힣]/g) || []).length;
    const businessHint = /주식회사|㈜|\(주\)|마트|식당|카페|공구|주유소|건설|산업|농협|편의점|택배|화물|운송|물류|점$/.test(normalized) ? 24 : 0;
    const score = 60 + businessHint + koreanCount * 0.5 - index * 5 - (/[0-9]{4,}/.test(normalized) ? 15 : 0);
    candidates.push({ value: cleanMerchant(normalized), score });
  });
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0] ? { value: candidates[0].value, confidence: 0.72 } : undefined;
};

const extractAmountTokens = (value: string) => {
  const result: Array<{ value: number; position: number }> = [];
  const pattern = /(?<![\d-])(?:₩|￦)?\s*(\d{1,3}(?:[\s,.]\d{3})+|\d{2,})\s*원?/g;
  for (const match of value.matchAll(pattern)) {
    const numeric = Number(match[1].replace(/[\s,.]/g, ""));
    if (Number.isFinite(numeric) && numeric > 0 && numeric < 1_000_000_000) {
      result.push({ value: Math.round(numeric), position: match.index || 0 });
    }
  }
  return result;
};

// 영수증 OCR은 `합 계`, `승인 금액`처럼 한글 라벨 안에도 공백을 넣을 수 있다.
// 숫자 사이 공백은 금액 토큰에서 유효하므로 한글 문자 사이 공백만 정규화한다.
const normalizeAmountLabelText = (value: string) =>
  value.replace(/(?<=[가-힣])\s+(?=[가-힣])/g, "");

const parseReceiptComponents = (lines: TextLine[]) => {
  let supply: number | undefined;
  let vat: number | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const line = normalizeAmountLabelText(lines[index].text);
    const readNearby = () => {
      const current = extractAmountTokens(line);
      if (current.length) return current[current.length - 1].value;
      const next = extractAmountTokens(normalizeAmountLabelText(lines[index + 1]?.text || ""));
      return next[0]?.value;
    };
    if (/판매금액|공급가액|공급액|과세금액/.test(line)) supply = readNearby();
    if (/부가가치세|부가세|vat/i.test(line)) vat = readNearby();
  }
  return { supply, vat };
};

const parseAmount = (lines: TextLine[]) => {
  const candidates: AmountCandidate[] = [];
  lines.forEach((line, lineIndex) => {
    const searchableText = normalizeAmountLabelText(line.text);
    AMOUNT_KEYWORDS.forEach(({ pattern, score: keywordScore }) => {
      const match = searchableText.match(pattern);
      if (!match || match.index == null) return;

      const after = searchableText.slice(match.index + match[0].length);
      const before = searchableText.slice(0, match.index);
      const afterAmounts = extractAmountTokens(after);
      const beforeAmounts = extractAmountTokens(before);
      const nextText = normalizeAmountLabelText(lines[lineIndex + 1]?.text || "");
      const nextAmounts = extractAmountTokens(nextText);
      const nextLooksLikeMoney = /[원₩￦]/.test(nextText) || /\d{1,3}(?:[\s,.]\d{3})+/.test(nextText);
      const selected = afterAmounts[0] || beforeAmounts[beforeAmounts.length - 1] || (nextLooksLikeMoney ? nextAmounts[0] : undefined);
      if (!selected) return;

      const context = `${line.text} ${searchableText}`;
      const excludedOnly = EXCLUDED_AMOUNT_CONTEXT.test(context) && !/최종\s*결제|총\s*결제|카드\s*결제|결제\s*합계|합계\s*금액|총\s*액|합계|승인\s*금액/.test(searchableText);
      if (excludedOnly) return;
      candidates.push({
        value: selected.value,
        line,
        score: keywordScore + (afterAmounts.length ? 10 : 0) - line.index * 0.25,
      });
    });
  });

  if (!candidates.length) {
    lines.forEach((line) => {
      if (!/[원₩￦]/.test(line.text) || EXCLUDED_AMOUNT_CONTEXT.test(line.text)) return;
      const amounts = extractAmountTokens(line.text);
      const selected = amounts[amounts.length - 1];
      if (selected) candidates.push({ value: selected.value, line, score: 35 + line.index * 0.05 });
    });
  }

  const { supply, vat } = parseReceiptComponents(lines);
  if (supply != null && vat != null && supply > 0 && vat >= 0) {
    const inferredTotal = supply + vat;
    const exact = candidates.find((candidate) => Math.abs(candidate.value - inferredTotal) <= 1);
    if (exact) return { value: inferredTotal, confidence: 0.98 };
    candidates.push({
      value: inferredTotal,
      line: { text: "판매금액+부가세", index: lines.length },
      score: 118,
    });
  }

  candidates.sort((a, b) => b.score - a.score || b.line.index - a.line.index);
  const selected = candidates[0];
  return selected
    ? { value: selected.value, confidence: selected.score >= 90 ? 0.94 : 0.62 }
    : undefined;
};

export const parseReceiptOcr = (input: unknown): ReceiptOcrResult => {
  const text = extractOcrText(input);
  if (!text) return {};
  const lines = toLines(text);
  const date = parseDate(lines);
  const merchant = parseMerchant(lines);
  const ids = new Set<string>();
  for (const line of lines) {
    const matches = line.text.matchAll(/(?:사업자\s*(?:등록)?\s*번호\s*[:：]?\s*|\()(\d{3}[\s-]*\d{2}[\s-]*\d{5})(?!\d)/g);
    for (const match of matches) ids.add(match[1].replace(/\D/g, ""));
  }
  const totalAmount = parseAmount(lines);

  return {
    ...(date ? { date: date.value } : {}),
    ...(ids.size === 1 ? { businessId: [...ids][0] } : {}),
    ...(merchant ? { merchant: merchant.value } : {}),
    ...(totalAmount ? { totalAmount: totalAmount.value } : {}),
    confidence: {
      ...(date ? { date: date.confidence } : {}),
      ...(merchant ? { merchant: merchant.confidence } : {}),
      ...(totalAmount ? { totalAmount: totalAmount.confidence } : {}),
    },
  };
};

// Card slips have different evidence from fuel invoices. Never promote a line by position alone.
const shopLabel = /^[\s|*[\]【】]*(?:상\s*호(?:\s*명)?|가\s*맹\s*점(?:\s*명)?|매장명|점포명|판매자명|사업장명|업체명|상점명|merchant(?: name)?)(?:\s*[\]】:：=|.-]\s*|\s+|$)/i;
const metadata = /(?:\s+|[|,;/]\s*)(?:(?:대표(?:자)?|전화|주소|사업자(?:등록)?번호|등록번호|TEL|FAX|가맹점번호|사업장소재지)\s*[:：]?|0\d{1,2}[- ]\d{3,4}[- ]\d{4}|\d{3}-\d{2}-\d{5})/i;
const boilerplate = /정산|부가가치|거스름|현금|비과세|재발급|단말기|감사|주세요|습니다|입니다|하세요|카운타|계산대|인쇄|담당자|매장용|계산서|가맹점용|사본|매출표|판매내역|구매내역|판매전표|발급|결과|공급자|신청|명세|매출전표|전표|영수|고객용|보관용|재발행|재출력|품명|품목|상품|수량|단가|할인|면세|과세|과표|부가|합산|결제|거래|판매금|일시불|교환|환불|취소|감사|방문|이용해|안내|문의|확인|영업시간|주문|포스|직원|연락처|적립|쿠폰|바코드|서명|카운터|결재|고유번호|RECEIPT|CUSTOMER|APPROVAL|TOTAL|THANK|COPY|https?|www\.|@/i;
const address = /^(?:서울|부산|대전|대구|광주|인천|울산|세종|경기|충남|충북|전남|전북|경남|경북|제주|강원)(?:특별자치[시도]|광역시|특별시|[시도])?\s|(?:시|군|구)\s+\S+(?:읍|면|동|구)\s|(?:로|길|동|리)\s*\d+(?:번길|번지|\s|$)/;
const business = /^(?:㈜|\(주\)|주식회사)|(?:공구|산업|물류|철물|철물점|상사|유통|테크|기계|볼트|호스|마트|슈퍼|식당|음식점|주유소|충전소|약국|택배|화물|카페|철강|상회|건재|건설|정비소|대리점|지점|본점|점)$/;
const idPattern = /^(?:사업자(?:등록)?(?:번호|No\.?)?|사업자등록증번호|등록번호|사업자등록No\.?)\s*[:：]?\s*(\d{3}[\s-]*\d{2}[\s-]*\d{5})(?!\d)/i;

function slipMerchant(lines: string[]) {
  const choices = new Map<string, number>();
  let header = true;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const labeled = shopLabel.test(raw);
    if (!labeled && /상품명|품명|단가|수량|공급가액|합계|승인금액|결제금액/.test(raw.replace(/\s/g, ""))) header = false;
    if (!labeled && (!header || i > 8)) continue;
    const name = (raw.replace(shopLabel, "").trim() || (labeled ? lines[i + 1] : "") || "")
      .split(metadata)[0]
      .replace(/\s*[(（]\s*\d{3}[\s./-]*\d{2}[\s./-]*\d{5}\s*[)）]\s*$/, "")
      .replace(/[\s,·]+볼트[\s,·]+페인트[\s,·]+[철칠]물[.\s]*$/, "")
      .replace(/^[*|#\s]+|[*|#\s]+$/g, "").trim();
    const key = name.replace(/\s/g, "");
    if (/^(?:담당|판매원|직원|계산원|고객명|구매자|결제자|사용자|성명|사원|도[.·,]?소매|업태|종목|업종)/.test(key)) continue;
    if (!isMerchantCandidate(name) || key.length > 38 || boilerplate.test(key) || address.test(name) || /(?:특별자치시|광역시|특별시|특별자치도|[가-힣]{2,}시[가-힣]{1,}구|[가-힣]로\d+번길)/.test(key)
      || /[:：=]|[₩￦]|\d원$|^\d+[-./]\d|^\W*가맹점번호|^\d{4,}/.test(key)
      || /^(?:상호명?|가맹점명?|사업장|판매자|일반|정상|매장|대표|공급자|공급받는자|신규|재인쇄|도소매|서비스|제조업|승인)$/i.test(key)) continue;
    if (!labeled && /[0-9]{3,}|[!%?]|(?:^|\s)(?:도매|소매|제조|업종|업태)/.test(name)) continue;
    const nearby = lines.slice(i, i + 3).some(v => /사업자|대표자|전화|TEL|0\d{1,2}-\d{3,4}-\d{4}|\d{3}-\d{2}-\d{5}/i.test(v));
    if (!labeled && !business.test(key) && !(nearby && key.length >= 2 && name.split(/\s+/).length <= 2)) continue;
    const rank = labeled ? 4 : business.test(key) && nearby ? 3 : business.test(key) ? 2 : 1;
    choices.set(name, Math.max(rank, choices.get(name) || 0));
  }
  const sorted = [...choices].sort((a,b) => b[1] - a[1]);
  if (!sorted.length || sorted[0][1] === sorted[1]?.[1]) return;
  return { name: sorted[0][0], confidence: sorted[0][1] >= 3 ? 0.96 : 0.75 };
}

export function parseCardSlip(input: unknown): ReceiptOcrResult {
  const lines = toLines(extractOcrText(input)).map(l => l.text);
  const result = parseReceiptOcr(input);
  const shop = slipMerchant(lines);
  const confidence = result.confidence || {};
  delete result.merchant;
  delete confidence.merchant;
  if (shop) {
    result.merchant = shop.name;
    confidence.merchant = shop.confidence;
  }
  const ids = new Set<string>();
  const phones = new Set<string>();
  const paid = new Set<number>();
  const dates = new Set<string>();
  const cleanDates: string[] = [];
  let cancelled = false;
  lines.forEach((line, i) => {
    const key = line.replace(/\s/g, "");
    const next = lines[i + 1] || "";
    const id = key.match(idPattern)?.[1] || key.match(/^(\d{3}-\d{2}-\d{5})$/)?.[1]
      || (/^사업자(?:등록)?번호[:：]?$/.test(key) ? next.match(/^(\d{3}-?\d{2}-?\d{5})$/)?.[1] : undefined);
    // A shop may print its registration number beside the name with no label.
    const headerNumber = i < 10 && !/카드|전화|TEL|승인|팩스|FAX/i.test(key)
      ? line.match(/(?:^|[\s(（])(\d{3}[- ./]+\d{2}[- ./]+\d{5})[)）]?\s*$/)?.[1] : undefined;
    if (headerNumber) ids.add(headerNumber.replace(/\D/g, ""));
    if (i < 14 && !/고객센터|고객상담|카드사|고객전화|회원전화|담당자/.test(key)) {
      const phone = key.match(/(?:전화(?:번호)?|TEL|대표번호)[:：.]*(0(?:2|[3-6]\d|70))[-.)]?(\d{3,4})[-.]?(\d{4})(?!\d)/i);
      if (phone) phones.add(phone.slice(1).join(""));
    }
    if (id) ids.add(id.replace(/\D/g, ""));
    if (/^(?:카드)?(?:승인취소|취소전표|결제취소|취소금액|취소승인)|취소영수증/.test(key)) cancelled = true;
    if (!/유효기간|만료|재출력|출력일|발행일|승인번호|카드번호|사업자|가맹점번호|적립기간|행사기간|주문번호|전표번호|쿠폰/.test(key)) {
      cleanDates.push(line);
      if (/거래일|승인일|결제일|구매일|판매일|거래시각|승인시각/.test(key)) {
        const matches = dateMatches({ text: key, index: i });
        for (const match of matches.length ? matches : dateMatches({ text: next, index: i + 1 })) dates.add(match.value);
      }
    }
    const amount = normalizeAmountLabelText(line).match(/^(?:\[?(?:신용|체크)?카드\]?)?(?:최종결제금액|총결제금액|실결제금액|승인금액|결제금액|결제액|승인액|카드결제|신용카드|체크카드)\s*[:：]?\s*(.*)$/);
    if (!amount) return;
    if (!amount[1] && /^(?:19|20)\d{6}$/.test(next)) return;
    const token = (amount[1] || next).trim().match(/^[₩￦]?\s*(\d{1,3}(?:[, .]\d{3})+|\d{2,9})\s*원?(?:\s*일시불)?$/);
    if (token) {
      const value = Number(token[1].replace(/\D/g, ""));
      if (value > 0 && value < 1e9) paid.add(value);
    }
  });
  if (phones.size === 1) result.shopPhone = [...phones][0];
  if (result.businessId) ids.add(result.businessId);
  if (ids.size > 1) result.conflictingIds = true;
  if (ids.size === 1) result.businessId = [...ids][0];
  else delete result.businessId;
  const date = parseDate(toLines(cleanDates.join("\n")));
  if (dates.size === 1 || (!dates.size && date)) {
    result.date = [...dates][0] || date?.value;
    confidence.date = dates.size ? 0.96 : date?.confidence;
  } else {
    delete result.date;
    delete confidence.date;
  }
  if (cancelled || paid.size > 1 || (!paid.size && (confidence.totalAmount || 0) < 0.9)) {
    delete result.totalAmount;
    delete confidence.totalAmount;
  } else if (paid.size) {
    result.totalAmount = [...paid][0];
    confidence.totalAmount = 0.98;
  }
  return result;
}
