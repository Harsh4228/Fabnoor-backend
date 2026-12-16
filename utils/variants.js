const norm = (v) => String(v ?? "").trim().toLowerCase();

/**
 * Finds the variant a cart/order line refers to. Several colours can share one
 * design code (e.g. "Trisha 01"), so code alone is only used when nothing more
 * specific is known. Returns -1 when there is no match.
 */
export const findVariantIndex = (variants = [], line = {}) => {
  const code = norm(line.code);
  const color = norm(line.color);
  const fabric = norm(line.fabric || line.type);

  const sameCode = (v) => code && norm(v.code) === code;
  const sameColor = (v) => color && norm(v.color) === color;
  const sameFabric = (v) => fabric && (norm(v.fabric) === fabric || norm(v.type) === fabric);

  const tests = [
    (v) => sameCode(v) && sameColor(v) && sameFabric(v),
    (v) => sameCode(v) && sameColor(v),
    (v) => sameColor(v) && sameFabric(v),
    sameColor,
    // only trust a bare code when the line names no colour
    (v) => !color && sameCode(v),
  ];

  for (const test of tests) {
    const idx = variants.findIndex(test);
    if (idx !== -1) return idx;
  }
  return variants.length === 1 ? 0 : -1;
};
