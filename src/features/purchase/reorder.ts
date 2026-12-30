import type { Purchase, PurchaseRow } from "./purchaseTypes";
import type { PurchasePriceHistory, PurchasePriceHistoryEntry } from "./purchasePriceHistory";

export function reorderDraft(source: Purchase, today: string, empty: () => PurchaseRow) {
  return {
    header: { date: today, vendor: source.vendor || "", warehouse: source.warehouse || "", image_urls: [] as string[] },
    rows: (source.rows ?? []).map(({ item, spec, unit, qty, price }) => {
      const supply = Number(qty || 0) * Number(price || 0);
      const vat = Math.round(supply * 0.1);
      return { ...empty(), item, spec, unit, qty, price, supply, vat, total: supply + vat };
    }),
  };
}

export function vendorPicks(history: Map<string, PurchasePriceHistory>, vendor: string) {
  const name = vendor.trim();
  if (!name) return [];
  return Array.from(history.values()).flatMap(({ key, entries }) => {
    const matches = entries.filter(entry => entry.vendor === name);
    if (!matches.length) return [];
    return [{ key, latest: matches[0], count: new Set(matches.map(e => e.purchaseId)).size }];
  }).sort((a, b) => b.count - a.count || b.latest.date.localeCompare(a.latest.date)
    || a.key.localeCompare(b.key)).slice(0, 5);
}

export function addVendorPick(rows: PurchaseRow[], pick: PurchasePriceHistoryEntry, blank: PurchaseRow) {
  const { item, spec, unit, price } = pick;
  if (rows.some(r => r.item === item && (r.spec || "") === spec && (r.unit || "") === (unit || ""))) return rows;
  const next = { ...blank, item, spec, unit, price };
  const index = rows.findIndex(r => !r.item && !r.spec && !r.unit && r.qty === "" && r.price === "" &&
    !r.supply && !r.vat && !r.total);
  return index < 0 ? [...rows, next] : rows.map((r, i) => i === index ? next : r);
}

export function recentVendorOrders(purchases: Purchase[], vendor: string, asOf: string) {
  const name = vendor.trim();
  if (!name) return [];
  return purchases.filter(p => p.vendor?.trim() === name && p.date && p.date <= asOf && p.rows?.length)
    .sort((a, b) => b.date.localeCompare(a.date) || String(b.id).localeCompare(String(a.id)))
    .slice(0, 3);
}

export function hasStartedLines(rows: PurchaseRow[]) {
  return rows.length > 1 || rows.some(r => r.item || r.spec || r.unit || r.qty !== "" || r.price !== "" ||
    r.supply || r.vat || r.total);
}
