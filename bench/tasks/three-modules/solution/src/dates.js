export function isLeapYear(year) {
  if (!Number.isInteger(year)) throw new TypeError("isLeapYear: year must be an integer");
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}
