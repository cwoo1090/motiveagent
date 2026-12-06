const scale =
  /^\s*(?:(?:thousands?|millions?|billions?|trillions?|mln|bln|mn|bn|tn|mm|[kmbt]|bps?|percent(?:age)?)(?!\p{L})|[%％‰]|[십백천만억조경]+(?:\s*(?:원|달러))?)/iu;

/** Detect a cut within an amount or just before its printed scale. */
export function hasMissingMagnitude(amount: string, after: string) {
  const ending = /\p{Nd}([\p{L}\s]*)$/u.exec(amount);
  if (!ending) return false;
  const suffix = ending[1] ?? "";
  const printed = scale.exec(suffix + after);
  return printed !== null && printed[0].length > suffix.length;
}

// Keep both ends of a selected slice outside financial tokens, including the break
// between a number and its printed scale, or between a negative sign and its
// amount. Look at the original text before shortening the passage.
function safeBoundary(text: string, index: number) {
  if (index === 0 || index === text.length) return true;
  const pair = text.slice(index - 1, index + 1);
  if (pair.codePointAt(0) !== pair.charCodeAt(0)) return false;
  if (!/[\s|]/u.test(pair) && /[\p{Nd}\p{Sc}+.,%−-]/u.test(pair)) return false;
  const left = text.slice(Math.max(0, index - 64), index);
  const right = text.slice(index, index + 64);
  if (
    hasMissingMagnitude(left, right) ||
    (/\d\s*$/u.test(left) && /^\s*\)/u.test(right))
  )
    return false;
  if (
    /[+\-−(]\s*(?:\p{Sc}\s*)?$/u.test(left) &&
    /^\s*(?:\p{Sc}\s*)?\d/u.test(right)
  )
    return false;
  return !(/\d[.,]?\s*$/u.test(left) && /^\s*(?:[.,]\d|\d)/u.test(right));
}

export function boundedSourcePassage(
  text: string,
  from: number,
  through: number
) {
  let start = from;
  let end = Math.min(through, text.length);
  while (start < end && !safeBoundary(text, start)) start++;
  while (end > start && !safeBoundary(text, end)) end--;
  return { start, end, text: text.slice(start, end).trim() };
}
