export function capitalize(s) {
  if (typeof s !== "string") throw new TypeError("capitalize: s must be a string");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const TR = { ç: "c", ğ: "g", ı: "i", İ: "i", ö: "o", ş: "s", ü: "u", Ç: "c", Ğ: "g", Ö: "o", Ş: "s", Ü: "u" };

export function slugify(text) {
  if (typeof text !== "string") throw new TypeError("slugify: text must be a string");
  return text
    .replace(/[çğıİöşüÇĞÖŞÜ]/g, (c) => TR[c])
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
