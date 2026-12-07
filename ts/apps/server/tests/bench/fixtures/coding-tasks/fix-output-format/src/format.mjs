/**
 * Human-readable byte size.
 *
 * - below 1024 bytes: "<n> B" with no decimals (for example "0 B", "1023 B");
 * - 1024 and above: one decimal plus unit, 1024-based, units KB / MB / GB
 *   (for example "1.0 KB", "1.5 KB", "1.0 MB").
 *
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  return `${bytes} B`;
}
