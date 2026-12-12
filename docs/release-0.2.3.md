Copy with Footnotes 0.2.3 supports Obsidian 1.8.7 and later.

- Copy immediately after editing a footnote. While Obsidian is still indexing,
  Copy uses the current editor text without waiting or saving the note.
- Keep wrapped citation lines such as `2026. Title` with their definitions,
  without moving an adjacent list, table, heading, or math block into a footnote.
- Leave links and URL paths intact when conflicting footnote IDs are renamed.
  Paste can replace an entire reference but no longer splits a marker in two.
- Cancel an outdated paste as soon as you type or switch editors during indexing.
  Undo can reuse a matching note snapshot instead of waiting for a new index.
- Skip Markdown parsing for plain text and reduce repeated work on long notes.

Experimental Paste remains off by default. Native Copy and Paste shortcuts
are unchanged.

Validation: 729 automated tests passed. Both official Obsidian metadata workers
(1.8.7 and 1.13.7) passed 65 Copy cases, 131 Paste cases and 40 consecutive
pastes each. The built plugin's commands and menus were exercised in a simulated
host, not an installed desktop or mobile app.

For manual installation, download `main.js` and `manifest.json` below and place
them in `.obsidian/plugins/copy-with-footnotes/`. No CSS file is needed.
