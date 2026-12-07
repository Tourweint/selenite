/**
 * Initials of a person's display name: the first letter of every whitespace-separated
 * word, uppercased. Empty or whitespace-only input returns an empty string.
 *
 * @param {string} name
 * @returns {string}
 */
export function initials(name) {
  return name
    .trim()
    .split(/\s+/)
    .map((word) => word[0].toUpperCase())
    .join("");
}
