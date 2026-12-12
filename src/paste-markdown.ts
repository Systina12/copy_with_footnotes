import { trailingLines } from "./separators";
import { parseFootnoteSyntax } from "./markdown-context";

export interface Span { start: number; end: number }
export interface TextEdit extends Span { text: string }
export interface Reference extends Span { id: string }
export interface Definition extends Span {
  id: string;
  name: string;
  label: Span;
  text: string;
  references: Reference[];
}
export interface ClipboardFootnotes {
  source: string;
  body: string;
  definitions: Definition[];
  references: Reference[];
  bodyReferences: Reference[];
  reservedIds: Set<string>;
}

export class FootnoteError extends Error {}

export function validSpan(source: string, span: Span): boolean {
  return Number.isInteger(span.start) && Number.isInteger(span.end) &&
    span.start >= 0 && span.end > span.start && span.end <= source.length;
}

export function applyEdits(source: string, changes: readonly TextEdit[]): string {
  let end = source.length;
  const parts: string[] = [];
  for (const change of [...changes].sort((a, b) => b.start - a.start)) {
    if (!Number.isInteger(change.start) || !Number.isInteger(change.end) ||
        change.start < 0 || change.end < change.start || change.end > end) {
      throw new FootnoteError("Overlapping text edits");
    }
    parts.push(source.slice(change.end, end), change.text);
    end = change.start;
  }
  parts.push(source.slice(0, end));
  return parts.reverse().join("");
}

// Reservation is conservative: a literal-looking ID must never accidentally acquire
// an incoming definition. These matches do not identify definitions or edit spans.
export function reserveIds(source: string): Set<string> {
  return new Set([...source.matchAll(/\[\^([^\s[\]\\]+)\]/g)].map((match) => match[1].toLowerCase()));
}

export function parseClipboardFootnotes(source: string): ClipboardFootnotes {
  if (!source.includes("[^")) {
    return { source, body: source, definitions: [], references: [], bodyReferences: [], reservedIds: new Set() };
  }
  const parsed = parseFootnoteSyntax(source);
  const definitions: Definition[] = [];
  const references: Reference[] = [];
  const bodyReferences: Reference[] = [];
  const ids = new Set<string>();
  if (parsed.hiddenReferences) throw new FootnoteError("Footnotes inside unsupported Markdown syntax");
  for (const { start, end, parent } of parsed.definitions) {
    if (parsed.opaqueIndex.containing(start)) throw new FootnoteError("Footnotes inside unsupported Markdown syntax");
    const raw = source.slice(start, end);
    const match = /^\[\^([^\s[\]\\]+)\]:/.exec(raw);
    if (!match) throw new FootnoteError("Unsupported footnote label");
    const lineStart = source.lastIndexOf("\n", start - 1) + 1;
    if (parent !== "root" || !/^ {0,3}$/.test(source.slice(lineStart, start))) {
      throw new FootnoteError("Footnote definitions inside lists or quotes");
    }
    const name = match[1];
    const id = name.toLowerCase();
    if (ids.has(id)) throw new FootnoteError("Duplicate footnote IDs in the clipboard");
    ids.add(id);
    const label = { start: start + 2, end: start + 2 + name.length };
    definitions.push({ start: lineStart, end, id, name, label, text: source.slice(lineStart, end), references: [] });
  }
  if (definitions.length && parsed.open.length) throw new FootnoteError("Unclosed Markdown block in the clipboard");
  // Match by corrected source spans, not the GFM parent. A wrapped year or
  // following table can move a reference across a definition boundary.
  let owner = 0;
  for (const { start, end, id } of parsed.references) {
    if (!/^\[\^[^\s[\]\\]+\]$/.test(source.slice(start, end))) throw new FootnoteError("Unsupported reference boundary");
    const reference = { start: start + 2, end: end - 1, id };
    references.push(reference);
    while (owner < definitions.length && definitions[owner].end <= start) owner++;
    const definition = definitions[owner];
    if (definition && start >= definition.start && end <= definition.end) definition.references.push(reference);
    else bodyReferences.push(reference);
  }
  return { source, definitions, references, bodyReferences, reservedIds: reserveIds(source),
    body: extractBody(source, definitions, []) };
}

export function extractBody(source: string, definitions: readonly Span[], replacements: readonly TextEdit[]): string {
  if (!definitions.length) return replacements.length ? applyEdits(source, replacements) : source;
  const removals: TextEdit[] = [];
  for (const definition of definitions) {
    const previous = removals[removals.length - 1];
    if (previous && /^\s*$/.test(source.slice(previous.end, definition.start))) previous.end = definition.end;
    else removals.push({ ...definition, text: "" });
  }
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const firstText = source.search(/\S/);
  for (const removal of removals) {
    const trailing = trailingLines(source, removal.start);
    if (removal === removals.at(-1) && /^\s*$/.test(source.slice(removal.end))) {
      // Drop the separator before a trailing definition block, not body text.
      removal.start = trailing.start;
      removal.end = source.length;
    } else {
      // Consume complete separator lines, never the next nonempty line's indent.
      removal.end += source.slice(removal.end).match(/^(?:[\t ]*\r?\n)+/)?.[0].length ?? 0;
      if (firstText < removal.start) {
        // Preserve separate paragraphs on either side of a removed definition.
        removal.text = newline.repeat(Math.max(0, 2 - trailing.breaks));
      }
    }
    if (firstText >= removal.start) removal.start = 0;
  }
  let removalIndex = 0;
  const bodyEdits = [...replacements].sort((a, b) => a.start - b.start).filter((replacement) => {
    while (removalIndex < removals.length && removals[removalIndex].end <= replacement.start) removalIndex++;
    const removal = removals[removalIndex];
    return !removal || replacement.start < removal.start || replacement.end > removal.end;
  });
  return applyEdits(source, [...removals, ...bodyEdits]);
}
