type Row = { place: string };
const compact = (s: string) => s.replace(/\s+/g, "").toLowerCase();
const suffix = /\s*\(([\d /-]{10,18})\)\s*$/;
const products = /[\s,·]+볼트[\s,·]+페인트[\s,·]+[철칠]물[.\s]*$/;

function split(raw: string) {
  const value = (raw || "").trim();
  const match = value.match(suffix);
  const name = value.replace(suffix, "").replace(products, "").trim();
  return { name, key: compact(name), id: match?.[1].replace(/\D/g, ""), decorated: value !== name };
}

export function merchantHistory(rows: readonly Row[]) {
  const counts = new Map<string, number>();
  const labels = new Map<string, string>();
  const numbers = new Map<string, Set<string>>();
  const owners = new Map<string, Set<string>>();
  const pairs = new Map<string, number>();
  for (const row of rows) {
    const { key, name, id, decorated } = split(row.place);
    if (!decorated && key.length >= 3) {
      counts.set(name, (counts.get(name) || 0) + 1);
      if ((counts.get(name) || 0) > (counts.get(labels.get(key) || "") || 0)) labels.set(key, name);
    }
    if (id?.length === 10) {
      const pair = key + ":" + id;
      pairs.set(pair, (pairs.get(pair) || 0) + 1);
      owners.set(id, (owners.get(id) || new Set<string>()).add(key));
      if (pairs.get(pair) === 2) numbers.set(key, (numbers.get(key) || new Set<string>()).add(id));
    }
  }

  const resolve = (raw: string, businessId?: string) => {
    if (!raw && !businessId) return "";
    const { key, id, decorated } = split(raw || "");
    const byId = businessId ? owners.get(businessId) : undefined;
    const owner = byId?.size === 1 ? [...byId][0] : undefined;
    // 번호가 확실하고 상호 뒤에 품목 목록이 붙은 경우만 접미사를 제거한다.
    const listed = owner && key.startsWith(owner) && /^[,·][가-힣]+(?:[,·][가-힣]+)+$/.test(key.slice(owner.length));
    const target = owner && (!key || listed) ? owner : key;
    const label = labels.get(target);
    const known = numbers.get(target);
    if (businessId && id && businessId !== id) return raw;
    const number = businessId || id;
    if (number && (!known?.has(number) || owners.get(number)?.size !== 1)) return raw;
    if (!label || (counts.get(label) || 0) < 2 || (known && known.size > 1)) return raw;
    if (decorated && !number && !known) return raw;
    return label;
  };

  const suggest = (raw: string) => {
    const key = compact(raw);
    if (key.length < 4 || labels.has(key)) return;
    let candidate: string | undefined;
    for (const [other, label] of labels) {
      if (other.length !== key.length || (counts.get(label) || 0) < 3) continue;
      if (key.split("").filter((c, i) => c !== other[i]).length !== 1) continue;
      if (candidate) return;
      candidate = label;
    }
    return candidate;
  };
  return { resolve, suggest };
}

// Store only a reference to a corrected record. Use it only while the record remains visible.
export async function correctionKey(id?: string) {
  if (!id || !/^\d{10}$/.test(id)) return "";
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("card-place:" + id));
    return "erp:card-place:" + Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
  } catch { return ""; }
}

export function correctedShop(key: string, rows: readonly (Row & { id: string })[], raw: string) {
  if (!key) return "";
  try {
    const ref = localStorage.getItem(key);
    const saved = rows.find(row => row.id === ref)?.place.trim();
    if (!saved) return "";
    const name = compact(raw);
    const prior = compact(saved);
    if (!name || name === prior || (name.startsWith(prior) && /^[,·]/.test(name.slice(prior.length)))) return saved;
    if (name.length >= 4 && name.length === prior.length && !name.endsWith("점") &&
      [...name].filter((c, i) => c !== prior[i]).length === 1) return saved;
  } catch { return ""; }
  return "";
}

type MerchantVendor = { name: string; code: string; phone?: string };
const legalName = (name: string) => compact(name).replace(/^(?:㈜|\(주\)|주식회사)|(?:㈜|\(주\)|주식회사)$/g, "");

export function vendorMatch(vendors: readonly MerchantVendor[], raw: string, businessId?: string) {
  const { name, id } = split(raw);
  if (id && businessId && id !== businessId) return { conflict: true };
  const number = businessId || id;
  const key = legalName(name);
  if ((!key || key.length < 3) && !number) return {};
  const byName = vendors.filter(v => v.name && legalName(v.name) === key);
  if (!number) return byName.length === 1 ? { label: byName[0].name } : {};
  if (!/^\d{10}$/.test(number)) return { conflict: true };
  const sameId = vendors.filter(v => v.name && (v.code || "").replace(/[-\s]/g, "") === number);
  if (!sameId.length && !byName.length) return {};
  if (sameId.length !== 1) return { conflict: true };
  const vendor = sameId[0];
  const target = legalName(vendor.name);
  if (!key || key === target) return { label: vendor.name };
  if (byName.length || /(?:점|지사|영업소|센터)$/.test(key) || /(?:점|지사|영업소|센터)$/.test(target)) return { conflict: true };
  const typo = key.length >= 4 && key.length === target.length &&
    [...key].filter((c, i) => c !== target[i]).length === 1;
  return typo ? { label: vendor.name } : { conflict: true };
}

// A phone match never overrides a branch, a competing vendor or a conflicting registration.
export function resolveSlipVendor(
  vendors: readonly MerchantVendor[],
  input: { merchant?: string; businessId?: string; shopPhone?: string; conflictingIds?: boolean },
  staff: readonly string[],
): { label?: string; conflict?: boolean } {
  if (input.conflictingIds) return { conflict: true };
  const raw = input.merchant || "";
  const key = legalName(split(raw).name);
  const employee = !!key && staff.some(person => person && compact(person) === key);
  const primary = vendorMatch(vendors, employee ? "" : raw, input.businessId);
  const phone = input.shopPhone;
  const matches = phone && /^0(?:2|[3-6]\d|70)\d{7,8}$/.test(phone)
    ? vendors.filter(v => v.name && (v.phone || "").replace(/\D/g, "") === phone) : [];
  const unique = matches.length === 1 ? matches[0] : undefined;
  if (primary.label && unique && primary.label !== unique.name) return { conflict: true };
  if (employee && !primary.label) return { conflict: true };
  if (primary.label || !unique) return primary;
  if (input.businessId && vendors.filter(v => (v.code || "").replace(/[-\s]/g, "") === input.businessId).length > 1) return { conflict: true };
  const target = legalName(unique.name);
  const code = (unique.code || "").replace(/[-\s]/g, "");
  if (input.businessId) {
    // Require exact shop and phone plus a single OCR digit error on an unassigned number.
    if (key === target && key.length >= 3 && /^\d{10}$/.test(code) &&
        /^\d{10}$/.test(input.businessId) &&
        !vendors.some(v => (v.code || "").replace(/[-\s]/g, "") === input.businessId) &&
        [...code].filter((c,i) => c !== input.businessId?.[i]).length === 1) return { label: unique.name };
    return { conflict: true };
  }
  if (!key || key === target) return { label: unique.name };
  if (key.length >= 4 && key.length === target.length &&
      !/(점|지사|센터|영업소)$/.test(key) && !/(점|지사|센터|영업소)$/.test(target) &&
      [...key].filter((c,i) => c !== target[i]).length === 1) return { label: unique.name };
  return { conflict: true };
}
