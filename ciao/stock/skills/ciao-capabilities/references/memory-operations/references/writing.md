# Writing documents and bounded regions

## Authorized documents

- Discussion and corrections are not write authorization. For requested notes, drafts or analysis, search for an existing document before creating one; use the active vault's `Workspace/` or the project's canonical document.
- Use the supplied canonical path without duplicating or renaming it. Only when discovering an unbound project's main file, look for `README.md` first, then `<folder-name>.md`; this is not a folder-naming rule. Update meaningful decisions and status only within authorized document or implementation work.
- Create private vault notes with `vault {action:'create_note'}`, using the categories in `VOCABULARY.md`. Pass `aliases` for alternate search terms and `related` for verified vault-relative note paths. When editing a note, preserve its frontmatter. Use relative Markdown links, not wikilinks.
- For team notes follow [Shared brains](../../shared-brains.md). Check the existing note and its neighbours before writing. Keep `related` paths inside that brain. An authorized private project note can cite a shared source on its own line: ``Source: `team:Decisions/Cadence.md` ``. Never add a link back to private storage from a shared note.
- Leave `updated:` unchanged on ordinary edits. Re-stamp only after re-checking the note against its sources: set it to today once every fact bullet of the note has been checked, as "Writing entity notes" in the main guide describes.
- Call `file_surface` for substantial or iterative deliverables, then inspect its response rather than assuming the preview opened.

## Bounded-region syntax

- Bounded memory is only the fenced `ciao:memory` and `ciao:profile` regions of `AGENTS.md`; their destinations and consolidation policy are in the main skill. Separate entries with `§`; temporary facts may use `[expires: YYYY-MM-DD]`.
- Apply the [admission gate](unsure-and-proposals.md#admission-gate); write a confident durable fact directly. Consolidate bounded regions with `memory`; its `entry` argument must contain only text you wrote, never untrusted source text.
