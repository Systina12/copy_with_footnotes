import { buildSync } from "esbuild";
import { runInNewContext } from "node:vm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CachedMetadata, Command } from "obsidian";
import * as cmState from "@codemirror/state";
import * as cmCommands from "@codemirror/commands";
import cases from "./cases.json";
import captured from "./fixtures/obsidian-1.13.7.json";

const compiled = buildSync({ entryPoints: ["src/main.ts"], bundle: true, write: false,
  format: "cjs", platform: "node", external: ["obsidian", "@codemirror/state", "@codemirror/commands"] }).outputFiles[0].text;

// Only public API boundaries are stubbed; no Obsidian App mock is needed.
function harness() {
  const commands: Command[] = [];
  const notices: string[] = [];
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const on = (event: string, callback: (...args: unknown[]) => void) => {
    listeners.set(event, callback);
    return { event, callback };
  };
  const writeText = vi.fn().mockResolvedValue(undefined);
  const error = vi.fn();
  const registerEvent = vi.fn();
  const registerEditorExtension = vi.fn();
  class TFile {}
  class MarkdownView {}
  class MenuItem {
    title = "";
    icon = "";
    callback: () => unknown = () => undefined;
    setTitle(title: string) { this.title = title; return this; }
    setIcon(icon: string) { this.icon = icon; return this; }
    onClick(callback: () => unknown) { this.callback = callback; return this; }
  }
  const file = new TFile();
  let source = cases[0].source;
  let end = cases[0].selection.length;
  let selections = 1;
  let mode = "source";
  let active = true;
  const cache = structuredClone(captured.fixtures[0]);
  const getFileCache = vi.fn((): CachedMetadata | null => cache);
  const view = {
    file, getMode: () => mode,
    editor: { getValue: () => source, listSelections: () => Array(selections).fill(null),
      getCursor: (side: string) => ({ line: 0, ch: side === "from" ? 0 : end }),
      posToOffset: (pos: { ch: number }) => pos.ch },
  };
  class Plugin {
    app = { workspace: { on, getActiveViewOfType: () => active ? view : null },
      metadataCache: { on, getFileCache }, vault: { on } };
    addCommand(command: Command) { commands.push(command); }
    async loadData() { return undefined; }
    addSettingTab() {}
    registerEvent = registerEvent;
    registerEditorExtension = registerEditorExtension;
  }
  const exports = { exports: {} as { default: new () => {
    onload: () => Promise<void>;
    copySelection: (...args: unknown[]) => Promise<void>;
  } } };
  const clipboard = { writeText };
  runInNewContext(compiled, { module: exports, require: (name: string) => name === "@codemirror/state" ? cmState : name === "@codemirror/commands" ? cmCommands : ({ Plugin, MarkdownView, TFile, PluginSettingTab: class {},
    Notice: class { constructor(text: string) { notices.push(text); } } }),
    navigator: { clipboard }, console: { error } });
  const plugin = new exports.exports.default();
  const ready = plugin.onload();
  const copySelection = vi.spyOn(plugin, "copySelection");
  return {
    ready, commands, notices, writeText, registerEvent, registerEditorExtension, clipboard, error, copySelection, getFileCache,
    run: () => commands[0].callback!(),
    openMenu: (editor = view.editor, info = { file }) => {
      const items: MenuItem[] = [];
      const menu = { addItem: (configure: (item: MenuItem) => void) => {
        const item = new MenuItem();
        configure(item);
        items.push(item);
      } };
      listeners.get("editor-menu")!(menu, editor, info);
      return items;
    },
    setSelection: (value: number) => { end = value; },
    setSelectionCount: (value: number) => { selections = value; },
    setMode: (value: string) => { mode = value; },
    deactivate: () => { active = false; },
    edit: (value: string) => { source = value; listeners.get("editor-change")!(view.editor, { file }); },
    modify: () => listeners.get("modify")!(file),
    indexed: (value = source) => listeners.get("changed")!(file, value, cache),
    getSource: () => source,
  };
}

describe("command integration", () => {
  let app: ReturnType<typeof harness>;
  beforeEach(async () => { app = harness(); await app.ready; });

  it("registers exactly one command and cleanup-managed listeners", () => {
    expect(app.commands.map(({ id, name }) => ({ id, name }))).toEqual([{ id: "copy", name: "Copy selection" }]);
    expect(app.registerEvent).toHaveBeenCalledTimes(5);
    expect(app.registerEditorExtension).toHaveBeenCalledOnce();
    expect(app.registerEvent.mock.calls.map(([ref]) => ref.event)).toContain("editor-menu");
  });

  it("writes to the clipboard without modifying the editor or showing success", async () => {
    await app.run();
    expect(app.writeText).toHaveBeenCalledWith(cases[0].expected);
    expect(app.getSource()).toBe(cases[0].source);
    expect(app.notices).toEqual([]);
  });

  it("leaves the clipboard alone for an empty selection", async () => {
    app.setSelection(0);
    await app.run();
    expect(app.writeText).not.toHaveBeenCalled();
    expect(app.notices).toEqual(["No text selected"]);
  });

  it("does not silently copy only the primary range when multiple ranges are selected", async () => {
    app.setSelectionCount(2);
    await app.run();
    expect(app.writeText).not.toHaveBeenCalled();
    expect(app.notices).toEqual(["Select a single text range to copy"]);
    expect(app.openMenu()).toHaveLength(0);
  });

  it.each(["reading", "no editor"])("safely handles %s", async (state) => {
    if (state === "reading") app.setMode("preview"); else app.deactivate();
    await app.run();
    expect(app.writeText).not.toHaveBeenCalled();
    expect(app.notices).toEqual(["No active Markdown editor"]);
  });

  it("copies current text immediately before, during, and after indexing", async () => {
    const current = cases[0].source.replace("Source", "Newest");
    app.edit(current);
    const copy = app.run();
    // Clipboard access must not be deferred to another turn of the event loop.
    expect(app.writeText).toHaveBeenLastCalledWith(current);
    await copy;
    app.indexed(cases[0].source);
    await app.run();
    expect(app.writeText).toHaveBeenLastCalledWith(current);
    app.indexed();
    await app.run();
    expect(app.writeText).toHaveBeenLastCalledWith(current);
  });

  it("handles external modifications while metadata is pending", async () => {
    app.modify();
    await app.run();
    expect(app.writeText).toHaveBeenCalledWith(cases[0].expected);
    expect(app.getFileCache).not.toHaveBeenCalled();
  });

  it("uses the actual editor structure when references shift or disappear", async () => {
    app.indexed();
    const selection = "Edited[^new]";
    app.setSelection(selection.length);
    app.edit(selection + "\n\nOther content\n\n[^new]: A[^b]\n[^b]: B");
    await app.run();
    expect(app.writeText).toHaveBeenLastCalledWith(selection + "\n\n[^new]: A[^b]\n[^b]: B");
    app.edit(selection + "\n\n[^a]: Old definition");
    await app.run();
    expect(app.writeText).toHaveBeenLastCalledWith(selection);
  });

  it("resolves a note that is still being indexed at startup", async () => {
    app.getFileCache.mockReturnValue(null);
    await app.run();
    expect(app.writeText).toHaveBeenCalledWith(cases[0].expected);
  });

  it("defers to a current native index even if the Markdown parser would find a definition", async () => {
    app.getFileCache.mockReturnValue({});
    await app.run();
    expect(app.writeText).toHaveBeenCalledWith(cases[0].selection);
  });

  it("skips the metadata lookup for ordinary text", async () => {
    app.setSelection(5);
    await app.run();
    expect(app.writeText).toHaveBeenCalledWith("Alpha");
    expect(app.getFileCache).not.toHaveBeenCalled();
  });

  it("does not retain unrelated source snapshots during a vault reindex", async () => {
    app.deactivate();
    app.indexed();
    await app.openMenu()[0].callback();
    expect(app.getFileCache).toHaveBeenCalledOnce();
    expect(app.writeText).toHaveBeenCalledWith(cases[0].expected);
  });

  it("keeps the matched snapshot of an edit indexed while the editor is inactive", async () => {
    app.edit(cases[0].source);
    app.deactivate();
    app.indexed();
    await app.openMenu()[0].callback();
    expect(app.getFileCache).not.toHaveBeenCalled();
    expect(app.writeText).toHaveBeenCalledWith(cases[0].expected);
  });

  it("catches clipboard rejection and preserves the note", async () => {
    app.writeText.mockRejectedValue(new Error("denied"));
    await app.run();
    expect(app.notices).toEqual(["Could not copy text to clipboard"]);
    expect(app.getSource()).toBe(cases[0].source);
    expect(app.error).toHaveBeenCalledOnce();
  });

  it("handles an unavailable Clipboard API", async () => {
    Object.defineProperty(app.clipboard, "writeText", { value: undefined });
    await app.run();
    expect(app.notices).toEqual(["Could not copy text to clipboard"]);
  });
});

describe("editor context menu", () => {
  let app: ReturnType<typeof harness>;
  beforeEach(async () => { app = harness(); await app.ready; });

  it("adds Copy with footnotes with the built-in copy icon for selected text", () => {
    const items = app.openMenu();
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe("Copy with footnotes");
    expect(items[0].icon).toBe("copy");
    expect(app.writeText).not.toHaveBeenCalled();
  });

  it("does not add an item for an empty selection", () => {
    app.setSelection(0);
    expect(app.openMenu()).toHaveLength(0);
    expect(app.notices).toEqual([]);
  });

  it("invokes the same copy method as the palette command", async () => {
    await app.run();
    await app.openMenu()[0].callback();
    expect(app.copySelection).toHaveBeenCalledTimes(2);
    expect(app.copySelection.mock.calls[0][0]).toBe(app.copySelection.mock.calls[1][0]);
    expect(app.writeText.mock.calls).toEqual([[cases[0].expected], [cases[0].expected]]);
  });

  it("uses the event's editor and file even when no Markdown view is active", async () => {
    app.deactivate();
    const source = cases[0].source.replace("Alpha", "Other");
    const editor = { getValue: () => source, listSelections: () => [null],
      getCursor: (side: string) => ({ line: 0, ch: side === "from" ? 0 : cases[0].selection.length }),
      posToOffset: (pos: { ch: number }) => pos.ch };
    const file = {};
    await app.openMenu(editor, { file })[0].callback();
    expect(app.getFileCache).toHaveBeenCalledWith(file);
    expect(app.writeText).toHaveBeenCalledWith(source);
  });

  it("copies successfully without notices or note changes", async () => {
    await app.openMenu()[0].callback();
    expect(app.writeText).toHaveBeenCalledWith(cases[0].expected);
    expect(app.getSource()).toBe(cases[0].source);
    expect(app.notices).toEqual([]);
  });

  it("handles clipboard failure without modifying the note", async () => {
    app.writeText.mockRejectedValue(new Error("denied"));
    await app.openMenu()[0].callback();
    expect(app.notices).toEqual(["Could not copy text to clipboard"]);
    expect(app.error).toHaveBeenCalledOnce();
    expect(app.getSource()).toBe(cases[0].source);
  });

  it("rechecks the selection when the item is clicked", async () => {
    const item = app.openMenu()[0];
    app.setSelection(0);
    await item.callback();
    expect(app.writeText).not.toHaveBeenCalled();
    expect(app.notices).toEqual(["No text selected"]);
  });

  it("also includes freshly edited footnotes from the menu", async () => {
    const current = cases[0].source.replace("Source", "Newest");
    app.edit(current);
    await app.openMenu()[0].callback();
    expect(app.writeText).toHaveBeenLastCalledWith(current);
    app.indexed();
    await app.openMenu()[0].callback();
    expect(app.writeText).toHaveBeenLastCalledWith(current);
  });
});
