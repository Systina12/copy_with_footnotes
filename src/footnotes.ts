import type { CachedMetadata, Editor } from "obsidian";
import { trailingLines } from "./separators";
import { parseFootnoteSyntax } from "./markdown-context";
import { validSpan, type Reference } from "./paste-markdown";

type FootnoteMetadata = Pick<CachedMetadata, "footnotes" | "footnoteRefs">;

interface CopyInput {
  source: string;
  selectionStart: number;
  selectionEnd: number;
  cache?: FootnoteMetadata | null;
  cacheSource?: string;
}

export function getSelectionOffsets(editor: Pick<Editor, "getCursor" | "posToOffset">) {
  const from = editor.posToOffset(editor.getCursor("from"));
  const to = editor.posToOffset(editor.getCursor("to"));
  return { selectionStart: Math.min(from, to), selectionEnd: Math.max(from, to) };
}

export function buildClipboardText({ source, selectionStart, selectionEnd, cache, cacheSource }: CopyInput): string {
  const start = Math.max(0, Math.min(selectionStart, selectionEnd, source.length));
  const end = Math.min(source.length, Math.max(selectionStart, selectionEnd, 0));
  const selection = source.slice(start, end);
  if (!selection.includes("[^") || (cacheSource !== undefined && cacheSource !== source)) return selection;

  const index = cache ? nativeIndex(source, cache) : editorIndex(source);
  if (!index) return selection;
  const { refs } = index;
  const definitions = new Map<string, { start: number; end: number }>();
  const ambiguous = new Set<string>();
  for (const { id, start: from, end: to } of index.definitions) {
    // Include an existing blockquote/list prefix so the raw multiline block stays intact.
    const lineStart = source.lastIndexOf("\n", from - 1) + 1;
    const existing = definitions.get(id);
    if (existing && source.slice(existing.start, existing.end).replace(/\r\n?/g, "\n").trim() !==
        source.slice(lineStart, to).replace(/\r\n?/g, "\n").trim()) ambiguous.add(id);
    if (!existing) definitions.set(id, { start: lineStart, end: to });
  }

  const inRange = (from: number, to: number) => {
    let low = 0, high = refs.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (refs[middle].start < from) low = middle + 1; else high = middle;
    }
    const result: typeof refs = [];
    for (let i = low; i < refs.length && refs[i].start < to; i++) {
      if (refs[i].end <= to) result.push(refs[i]);
    }
    return result;
  };
  const pending = inRange(start, end).map((ref) => ref.id).reverse();
  const visited = new Set<string>();
  const appended: string[] = [];
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const definition = definitions.get(id);
    if (!definition || ambiguous.has(id)) continue;
    // A partial definition in the selection cannot be safely completed by
    // appending another copy of its marker after the selected text.
    if (definition.start < end && definition.end > start &&
        (definition.start < start || definition.end > end)) return selection;
    if (definition.start < start || definition.end > end) {
      appended.push(source.slice(definition.start, definition.end));
    }
    // Iterative preorder traversal also handles very deep chains without a call-stack limit.
    const dependencies = inRange(definition.start, definition.end);
    for (let i = dependencies.length - 1; i >= 0; i--) pending.push(dependencies[i].id);
  }

  if (appended.length === 0) return selection;
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  return selection + newline.repeat(trailingLines(selection).needed) + appended.join(newline);
}

function nativeIndex(source: string, cache: FootnoteMetadata) {
  const refs = (cache.footnoteRefs ?? []).map(({ id, position }) => ({
    id, start: position.start.offset, end: position.end.offset,
  })).sort((a, b) => a.start - b.start);
  if (refs.some((ref) => !validSpan(source, ref) ||
      source.slice(ref.start, ref.end).toLowerCase() !== `[^${ref.id}]`)) return null;

  const definitions: Reference[] = [];
  for (const { id, position } of cache.footnotes ?? []) {
    const start = position.start.offset;
    const end = position.end.offset;
    if (!validSpan(source, { start, end })) continue;
    // Inline footnotes also appear here. Inspect the marker, not the entire body.
    const marker = `[^${id}]:`;
    const prefix = source.slice(start, Math.min(end, start + marker.length + 3));
    if (!prefix.replace(/^ {0,3}/, "").toLowerCase().startsWith(marker)) continue;
    if (end !== source.length && source[end] !== "\n" && source[end] !== "\r") return null;
    definitions.push({ id, start, end });
  }
  return { refs, definitions };
}

// The editor can be ahead of Obsidian's index for several seconds. Parse the
// whole note (not the selection) so fences and other surrounding syntax count.
function editorIndex(source: string) {
  const parsed = parseFootnoteSyntax(source);
  const definitions: Reference[] = [];
  for (const { start, end, parent, interruptsParagraph } of parsed.definitions) {
    if (interruptsParagraph || parent === "footnoteDefinition" || parsed.opaqueIndex.containing(start)) continue;
    const marker = /^\[\^([^\s[\]\\]+)\]:/.exec(source.slice(start, end));
    if (!marker) continue;
    definitions.push({ id: marker[1].toLowerCase(), start, end });
  }
  return { refs: parsed.references, definitions };
}
