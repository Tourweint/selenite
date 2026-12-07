/**
 * Tax in cents, rounded to the nearest cent.
 *
 * @param {number} amountCents taxable amount in cents
 * @param {number} ratePercent tax rate in percent (for example 8.25)
 * @returns {number} tax in cents
 */
export function taxCents(amountCents, ratePercent) {
  return Math.round((amountCents * ratePercent) / 100);
}
