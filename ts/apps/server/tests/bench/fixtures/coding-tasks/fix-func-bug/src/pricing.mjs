/**
 * Final price in cents after a percentage discount, rounded to the nearest cent.
 *
 * @param {number} cents original price in cents
 * @param {number} discountPercent discount in percent (0-100)
 * @returns {number} final price in cents
 */
export function finalPrice(cents, discountPercent) {
  // BUG: treats the percentage as a flat amount of cents.
  return cents - discountPercent;
}
