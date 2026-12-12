import { parseFootnoteSyntax } from "./markdown-context";
import { FootnoteError, validSpan, type Span, type TextEdit } from "./paste-markdown";
import type { DestinationFootnotes, FootnoteMetadata } from "./paste-destination";

interface PasteContextInput {
  source: string;
  result: string;
  start: number;
  end: number;
  body: string;
  caretOffset: number;
  changes: readonly TextEdit[];
  bodyIds: readonly string[];
  cache: FootnoteMetadata | null;
  destination: DestinationFootnotes;
}

export function validatePasteContext(input: PasteContextInput): void {
  const { source, result, start, end, body, caretOffset, changes, bodyIds, cache, destination } = input;
  let left = start === 0 ? 0 : source.lastIndexOf("\n", start - 1) + 1;
  let right = source.indexOf("\n", end);
  if (right < 0) right = source.length;
  const sections = (cache?.sections ?? []).map((section) => ({
    start: section.position.start.offset, end: section.position.end.offset,
  })).filter((span) => validSpan(source, span)).sort((a, b) => a.start - b.start);
  for (const section of sections) {
    if (section.start <= start && section.end >= start) left = Math.min(left, section.start);
    if (section.start <= end && section.end >= end) right = Math.max(right, section.end);
  }
  const previous = [...sections].reverse().find((section) => section.end <= start);
  const next = sections.find((section) => section.start >= end);
  if (previous && /^\s*$/.test(source.slice(previous.end, start))) left = Math.min(left, previous.start);
  if (next && /^\s*$/.test(source.slice(end, next.start))) right = Math.max(right, next.end);

  // Only offsets outside the replaced selection are projected. Affinity keeps
  // an existing token on its original side of an insertion at the same offset.
  const project = (offset: number, affinity: -1 | 1) => offset + changes.reduce((delta, change) =>
    change.end < offset || change.end === offset && (change.start < change.end || affinity > 0)
      ? delta + change.text.length - (change.end - change.start) : delta, 0);
  const contextStart = project(left, -1);
  const context = result.slice(contextStart, project(right, 1));
  const bodyStart = caretOffset - body.length - contextStart;
  const bodyEnd = caretOffset - contextStart;
  const outside = (span: Span) => span.start >= left && span.end <= right && (span.end <= start || span.start >= end);
  const oldReferences = (cache?.footnoteRefs ?? []).map((reference) => ({
    start: reference.position.start.offset, end: reference.position.end.offset, id: reference.id,
  })).filter(outside);
  const ids = new Set([...bodyIds, ...oldReferences.map((reference) => reference.id)]);
  const standalone = parseFootnoteSyntax(body, new Set(bodyIds));
  const actual = parseFootnoteSyntax(context, ids);
  const fail = () => { throw new FootnoteError("The paste would change footnote or Markdown boundaries"); };
  if (standalone.references.length !== bodyIds.length || standalone.references.some((reference, i) => reference.id !== bodyIds[i])) fail();
  const expected = [
    ...standalone.references.map((reference) => ({ start: bodyStart + reference.start, end: bodyStart + reference.end })),
    ...oldReferences.map((reference) => ({ start: project(reference.start, 1) - contextStart,
      end: project(reference.end, -1) - contextStart })),
  ];
  const referenceSpans = new Set(actual.references.map((reference) => `${reference.start}:${reference.end}`));
  if (expected.some((reference) => !referenceSpans.has(`${reference.start}:${reference.end}`))) fail();
  const crossesBody = (span: Span) => span.start < bodyEnd && span.end > bodyStart;
  if (actual.open.some(crossesBody) || actual.definitions.some(crossesBody)) fail();
  const definitionEnds = new Map(actual.definitions.map((definition) => [definition.label, definition]));
  for (const definition of destination.definitions.filter(outside)) {
    const parsed = definitionEnds.get(project(definition.label.start, 1) - contextStart);
    if (!parsed || parsed.end !== project(definition.end, -1) - contextStart || definition.standalone && parsed.parent !== "root") fail();
  }
  // GFM allows definitions to interrupt paragraphs; Obsidian does not. A body
  // replacement must retain separation before an unchanged following definition.
  if (actual.definitions.some((definition) => definition.interruptsParagraph && definition.start >= bodyEnd &&
    /^\s*$/.test(context.slice(bodyEnd, definition.start)))) fail();
}
