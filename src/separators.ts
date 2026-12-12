// Walk back over just the separator, keeping spaces at the end of a text
// line. A regex searching for a run of newlines at the end of a long note
// retries from each newline in every *earlier* run of blank lines.
export function trailingLines(source: string, end = source.length) {
  let start = end, breaks = 0;
  for (let cursor = end - 1; cursor >= 0; cursor--) {
    if (source[cursor] === " " || source[cursor] === "\t") continue;
    if (source[cursor] !== "\n") break;
    if (source[cursor - 1] === "\r") cursor--;
    start = cursor;
    breaks++;
  }
  const unfinished = breaks > 0 && source[end - 1] !== "\n";
  return { start, breaks, needed: Math.max(unfinished ? 1 : 0, 2 - breaks) };
}
