/**
 * Parse a compact duration string into seconds.
 *
 * Supported units: d (days), h (hours), m (minutes), s (seconds).
 * Examples: "1h30m" -> 5400, "45s" -> 45, "2h" -> 7200, "0s" -> 0.
 * Invalid or empty input must throw an Error.
 *
 * @param {string} text
 * @returns {number} seconds
 */
export function parseDuration(text) {
  throw new Error("parseDuration is not implemented");
}
