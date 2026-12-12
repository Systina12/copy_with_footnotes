import type { Span } from "./paste-markdown";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFootnoteFromMarkdown } from "mdast-util-gfm-footnote";
import { gfmFootnote } from "micromark-extension-gfm-footnote";
import type { Nodes } from "mdast";
// Index potentially overlapping parser spans once. Syntax scanners can then
// locate the literal containing an offset without repeatedly walking every span.
export class SpanIndex {
  private readonly ranges: Span[] = [];

  constructor(spans: readonly Span[]) {
    for (const span of [...spans].sort((a, b) => a.start - b.start)) {
      const previous = this.ranges.at(-1);
      if (previous && span.start <= previous.end) previous.end = Math.max(previous.end, span.end);
      else this.ranges.push({ start: span.start, end: span.end });
    }
  }

  containing(offset: number): Span | undefined {
    let low = 0, high = this.ranges.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.ranges[middle].start <= offset) low = middle + 1;
      else high = middle;
    }
    const range = this.ranges[low - 1];
    return range && offset < range.end ? range : undefined;
  }
}

// Parse only the metadata section containing a paste endpoint. This guards
// inline syntax; destination footnotes still come exclusively from Obsidian.
export function inlineSyntaxRanges(source: string, span: Span): Span[] {
  const nodes: Nodes[] = [fromMarkdown(source.slice(span.start, span.end))];
  const ranges: Span[] = [];
  while (nodes.length) {
    const node = nodes.pop()!;
    if (node.type === "link" && source[span.start + node.position!.start.offset!] === "[") {
      // A link label can contain real footnote references; its URL/title cannot.
      const start = node.children.at(-1)?.position?.end.offset ?? node.position!.start.offset! + 1;
      ranges.push({ start: span.start + start, end: span.start + node.position!.end.offset! });
      for (const child of node.children) nodes.push(child);
    } else if (["html", "link", "image", "inlineCode", "code"].includes(node.type)) {
      ranges.push({ start: span.start + node.position!.start.offset!, end: span.start + node.position!.end.offset! });
    } else if ("children" in node) for (const child of node.children) nodes.push(child);
  }
  return ranges;
}

function escaped(source: string, offset: number): boolean {
  let count = 0;
  while (offset > 0 && source[--offset] === "\\") count++;
  return count % 2 === 1;
}

export function inlineCodeRanges(source: string, span: Span): Span[] {
  const text = source.slice(span.start, span.end);
  const runs = [...text.matchAll(/`+/g)];
  const next = new Map<number, number>();
  const closing: (number | undefined)[] = [];
  for (let i = runs.length - 1; i >= 0; i--) { closing[i] = next.get(runs[i][0].length); next.set(runs[i][0].length, i); }
  const result: Span[] = [];
  for (let i = 0; i < runs.length; i++) {
    const end = closing[i];
    if (escaped(text, runs[i].index) || end === undefined || /\r?\n[\t ]*\r?\n/.test(text.slice(runs[i].index, runs[end].index))) continue;
    result.push({ start: span.start + runs[i].index, end: span.start + runs[end].index + runs[end][0].length });
    i = end;
  }
  return result;
}

export function opaqueMarkdownRanges(source: string, literalRanges: readonly Span[]) {
  const ranges: (Span & { openEnd?: boolean })[] = [];
  const literals = new SpanIndex(literalRanges);
  let unclosed = false;
  let noMathCloseBefore = 0;
  const frontmatter = /^---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)(?=\r?\n|$)/.exec(source);
  if (frontmatter) ranges.push({ start: 0, end: frontmatter[0].length });
  const tokens = /%%|\[\[|\^\[|\$\$|\$/g;
  if (frontmatter) tokens.lastIndex = frontmatter[0].length;
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(source))) {
    const start = match.index;
    if (escaped(source, start)) continue;
    const literal = literals.containing(start);
    if (literal) { tokens.lastIndex = literal.end; continue; }
    let end = -1;
    if (match[0] === "^[") {
      let depth = 1;
      for (let i = tokens.lastIndex; i < source.length; i++) {
        const literal = literals.containing(i);
        if (literal) { i = literal.end - 1; continue; }
        if (escaped(source, i)) continue;
        if (source[i] === "[") depth++;
        if (source[i] === "]" && --depth === 0) { end = i + 1; break; }
      }
    } else if (match[0] === "$") {
      // Obsidian allows inline math across soft line breaks, but not blank
      // paragraphs. Whitespace and a following digit disqualify closing '$'.
      if (start < noMathCloseBefore || !source[tokens.lastIndex] || /\s/.test(source[tokens.lastIndex])) continue;
      let search = tokens.lastIndex;
      let index = source.indexOf("$", search);
      while (index >= 0) {
        if (/\r?\n[\t ]*\r?\n/.test(source.slice(search, index))) break;
        if (!escaped(source, index) && !/\s/.test(source[index - 1]) && !/[0-9]/.test(source[index + 1] ?? "")) {
          end = index + 1;
          break;
        }
        search = index + 1;
        index = source.indexOf("$", search);
      }
      // A price list can contain thousands of dollars but no closing delimiter.
      // Every intervening opener would search the same unsuccessful suffix.
      if (end < 0) noMathCloseBefore = index < 0 ? source.length : index;
    } else {
      const close = match[0] === "[[" ? "]]" : match[0];
      let index = source.indexOf(close, tokens.lastIndex);
      while (index >= 0 && escaped(source, index)) index = source.indexOf(close, index + close.length);
      if (index >= 0) end = index + close.length;
    }
    let openEnd = false;
    if (end < 0) {
      if (match[0] !== "%%" && match[0] !== "$$") continue;
      unclosed = true;
      openEnd = true;
      end = source.length;
    }
    ranges.push({ start, end, openEnd });
    tokens.lastIndex = end;
  }
  return { ranges, unclosed };
}

export function blockIsOpen(raw: string, type: string): boolean {
  const text = raw.trim();
  if (type === "code") {
    const fence = /^(`{3,}|~{3,})/.exec(text);
    if (!fence) return false;
    const lines = raw.split(/\r?\n/);
    return lines.length < 2 || !new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}[\\t ]*$`).test(lines[lines.length - 1]);
  }
  if (type === "math") return text.startsWith("$$") && (text.length < 4 || !text.endsWith("$$"));
  if (type === "comment") return text.startsWith("%%") && (text.length < 4 || !text.endsWith("%%"));
  if (text.startsWith("<!--")) return !text.includes("-->");
  if (text.startsWith("<![CDATA[")) return !text.includes("]]>");
  if (text.startsWith("<?")) return !text.includes("?>");
  const html = /^<(script|style|pre|textarea)(?:\s|>)/i.exec(text);
  return !!html && !new RegExp(`</${html[1]}\\s*>`, "i").test(text);
}

// Obsidian distinguishes tables with and without a leading pipe.
function isTableDelimiter(header: string, delimiter: string): boolean {
  if (header.startsWith("|")) return /^\|[ \t]*:?-/.test(delimiter) && delimiter.indexOf("|", 1) > 0;
  return header.includes("|") && /^ {0,1}:?-/.test(delimiter);
}

// GFM can absorb the following Obsidian block as an unindented continuation.
// Keep genuine lazy continuations and indented content, but don't copy the next
// heading, table, display math, or link definition along with the footnote.
function definitionEnd(source: string, start: number, end: number): number {
  const before = (line: number) => source[line - 2] === "\r" ? line - 2 : line - 1;
  // Adjacent quote definitions can leave the next line's "> " in the first span.
  while (end > start) {
    const last = source.lastIndexOf("\n", end - 1) + 1;
    if (last <= start || !/^[>\t ]*$/.test(source.slice(last, end))) break;
    end = before(last);
  }
  let line = start;
  while (line < end) {
    const next = source.indexOf("\n", line) + 1;
    if (!next || before(next) > end) break;
    const following = source.indexOf("\n", next);
    const text = source.slice(next, following < 0 ? source.length : before(following + 1));
    const heading = /^(?:=+|-+)$/.test(text);
    const table = text.includes("|") && text.includes("-") && /^[|:\t -]+$/.test(text) &&
      isTableDelimiter(source.slice(line, before(next)), text);
    if ((heading || table) && !source.startsWith("    ", line) && source[line] !== "\t") {
      return line === start ? start : before(line);
    }
    if (next >= end) break;
    if (/^ {0,3}\$\$(?!.*\$\$)/.test(text)) return before(next);
    // "[source]: A paper by Smith" is prose, not a link definition.
    if (/^ {0,3}\[[^\]]+\]:[\t ]*\S/.test(text) && fromMarkdown(text).children[0]?.type === "definition") {
      return before(next);
    }
    line = next;
  }
  return end;
}

// A wrapped citation can start with "2026. Title". Obsidian keeps that line
// (and subsequent indented paragraphs) in the definition. GFM starts a list
// instead. Disambiguate just those list markers in a length-preserving parser
// view; all offsets, references and clipboard text still use the original.
function footnoteTree(text: string) {
  const parse = (value: string) => fromMarkdown(value, {
    extensions: [gfmFootnote()], mdastExtensions: [gfmFootnoteFromMarkdown()],
  });
  const tree = parse(text);
  const parts: string[] = [];
  let cursor = 0;
  let continuation = -1;
  for (const node of tree.children) {
    if (node.type === "footnoteDefinition") {
      const { start, end } = node.position!;
      continuation = /^\[\^[^\]]+\]:$/.test(text.slice(start.offset, end.offset)) ? -1 : end.line;
    } else if (node.type === "list" && node.ordered && node.position!.start.line === continuation + 1) {
      for (const item of node.children) {
        const { start, end } = item.position!;
        const offset = start.offset!;
        const marker = /^(\d+)[.)]/.exec(text.slice(offset, offset + 10));
        if (start.line !== continuation + 1 || !marker || marker[1] === "1") break;
        const punctuation = offset + marker[1].length;
        parts.push(text.slice(cursor, punctuation), ":");
        cursor = punctuation + 1;
        continuation = end.line;
      }
    } else continuation = -1;
  }
  if (!parts.length) return tree;
  parts.push(text.slice(cursor));
  return parse(parts.join(""));
}

// GFM gives footnotes priority over Markdown links. In Obsidian the whole
// of "[^x](target)" is a link, including any marker in its destination.
// Resolve ambiguous labels with ordinary Markdown only when one occurs.
function footnoteLinks(source: string): Span[] {
  if (!/\[\^[^\s[\]\\]+\]\(/.test(source)) return [];
  const links: Span[] = [];
  const stack: Nodes[] = [fromMarkdown(source)];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.type === "link" || node.type === "image") {
      const start = node.position!.start.offset!;
      if (source.startsWith("[^", start) || source.startsWith("![^", start)) {
        links.push({ start, end: node.position!.end.offset! });
      }
    }
    if ("children" in node) for (const child of node.children) stack.push(child);
  }
  return links;
}

export function parseFootnoteSyntax(source: string, ids?: ReadonlySet<string>) {
  // Stubs resolve references whose actual definitions are outside this local
  // context. Their spans are excluded from all checks below.
  const text = ids ? source + "\n\n" + [...ids].map((id) => `[^${id}]: .`).join("\n") : source;
  const tree = footnoteTree(text);
  const references: (Span & { id: string })[] = [];
  const definitions: (Span & { label: number; parent: string; interruptsParagraph: boolean })[] = [];
  const links = footnoteLinks(source);
  const literals: Span[] = [...links];
  const open: Span[] = [];
  let urlEnd = 0;
  const stack: { node: Nodes; parent: string; previous?: Nodes }[] = [{ node: tree, parent: "" }];
  while (stack.length) {
    const { node, parent, previous } = stack.pop()!;
    const start = node.position?.start.offset ?? source.length;
    if (node.type !== "root" && start >= source.length) continue;
    const end = Math.min(node.position?.end.offset ?? 0, source.length);
    const raw = source.slice(start, end);
    if (["code", "inlineCode", "html"].includes(node.type)) {
      literals.push({ start, end });
      if (parent === "root" && blockIsOpen(raw, node.type)) open.push({ start, end });
    }
    if (node.type === "footnoteReference") {
      // A marker in a bare URL's path or query is part of the URL. A link
      // followed by a real reference, as in [text](url)[^a], stays separate.
      if (start >= urlEnd && previous?.type === "text") {
        const bound = previous.position!.start.offset!;
        let offset = start;
        while (offset > bound && !/\s/.test(source[offset - 1])) offset--;
        const url = /(?:https?:\/\/|www\.)[a-z0-9-]+\.[a-z0-9-]+/i.exec(source.slice(offset, start));
        if (url) {
          urlEnd = end;
          while (urlEnd < source.length && !/\s/.test(source[urlEnd])) urlEnd++;
          links.push({ start: offset + url.index, end: urlEnd });
        }
      }
      references.push({ start, end, id: raw.slice(2, -1).toLowerCase() });
    } else if (node.type === "footnoteDefinition") {
      // Unlike GFM, Obsidian doesn't let a run of definitions interrupt a paragraph.
      const adjacent = previous?.position?.end.line === node.position!.start.line - 1;
      const afterBlock = previous?.type === "paragraph" &&
        /\n[\t ]*(?:\$\$|%%)[\t ]*$/.test(source.slice(previous.position!.start.offset, previous.position!.end.offset));
      const interruptsParagraph = adjacent && (previous?.type === "paragraph" && !afterBlock ||
        previous?.type === "footnoteDefinition" && !!definitions.at(-1)?.interruptsParagraph);
      const limit = definitionEnd(source, start, end);
      if (limit > start) definitions.push({ start, end: limit, label: start + raw.indexOf("[^") + 2,
        parent, interruptsParagraph });
    }
    if ("children" in node) {
      for (let i = node.children.length - 1; i >= 0; i--) {
        stack.push({ node: node.children[i], parent: node.type, previous: node.children[i - 1] });
      }
    }
  }
  const opaque = opaqueMarkdownRanges(source, literals);
  const opaqueIndex = new SpanIndex(opaque.ranges);
  open.push(...opaque.ranges.filter((range) => range.openEnd));
  const linkIndex = new SpanIndex(links.filter((link) => !opaqueIndex.containing(link.start)));
  let hiddenReferences = false;
  const visible = references.filter(({ start }) => {
    if (linkIndex.containing(start)) return false;
    if (!opaqueIndex.containing(start)) return true;
    hiddenReferences = true;
    return false;
  });
  return { definitions, open, opaqueIndex, references: visible, hiddenReferences };
}
