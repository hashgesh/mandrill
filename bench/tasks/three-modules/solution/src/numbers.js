const finite = (v) => typeof v === "number" && Number.isFinite(v);

export function clamp(n, min, max) {
  if (![n, min, max].every(finite)) throw new TypeError("clamp: arguments must be finite numbers");
  if (min > max) throw new RangeError("clamp: min must not exceed max");
  return Math.min(max, Math.max(min, n));
}
