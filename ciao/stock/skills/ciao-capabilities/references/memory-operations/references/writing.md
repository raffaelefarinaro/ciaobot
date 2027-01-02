# Writing documents and bounded regions

## Authorized documents

- Discussion and corrections are not write authorization. For requested notes, drafts or analysis, search for an existing document before creating one; use the active vault's `Workspace/` or the project's canonical document.
- Use the supplied canonical path without duplicating or renaming it. Only when discovering an unbound project's main file, look for `<folder-name>.md` first, then `README.md`; this is not a folder-naming rule. Update meaningful decisions and status only within authorized document or implementation work.
- **A project has two files.** The main note says what is true now, under `## About`, `## Status`, `## Open`, `## Decisions` and `## Info`: edit or remove the entry that changed, never append a dated update. `log.md` beside it says what happened: add one or two lines under a `## YYYY-MM-DD: <what>` heading at the top. Put plans, specs and reports in their own file in the folder, linked from Info. Keep the main note under about 20 KB.
- Create private vault notes with `vault {action:'create_note'}`, using the categories in `VOCABULARY.md`. Pass `aliases` for alternate search terms and `related` for verified vault-relative note paths. When rewriting a note, preserve its frontmatter, including `type:`, `updated:` and `tags:`. Use relative Markdown links, not wikilinks. Frontmatter supplies the explicit metadata needed for reliable indexing and aging; an ordinary edit does not re-verify a note.
- For team notes follow [Shared brains](../../shared-brains.md). Check the existing note and its neighbours before writing. Keep `related` paths inside that brain. An authorized private project note can cite a shared source on its own line: ``Source: `team:Decisions/Cadence.md` ``. Never add a link back to private storage from a shared note.
- Leave `updated:` unchanged on ordinary edits. Re-stamp only after re-checking the note against its sources: set it to today once every fact bullet of the note has been checked, as "Writing entity notes" in the main guide describes.
- Call `file_surface` for substantial or iterative deliverables, then inspect its response rather than assuming the preview opened.

## Two main notes

When Care asks which of a project's two main notes to keep, apply the person's answer with one command. Never merge, rename or delete the files by hand, and never choose for them.

- Keep `<folder>.md`: `ciao project-notes keep --project "<folder>"`. Keep `README.md`: add `--main README.md`. Either way one `<folder>.md` remains: the chosen file first, then every section of the other that it does not already hold in full, word for word, under `## From <other file>`. Links are repointed and both originals are copied to the folder in `copies`.
- Keep both: `ciao project-notes keep-both --project "<folder>"`. Care asks again only if the second file changes.
- After `keep`, run `ciao vault-index --write`. Tell the person about any `replaced_fields` (front matter values that gave way), `text_mentions` and `automations` that still name the old file.
- A refusal changes nothing and names what to settle first, such as a front matter field the notes disagree on. Ask the person when it is their choice, change only that in the files and run the command again.

## Bounded-region syntax

- Bounded memory is only the fenced `ciao:memory` and `ciao:profile` regions of `AGENTS.md`; their destinations and consolidation policy are in the main skill. Separate entries with `§`; temporary facts may use `[expires: YYYY-MM-DD]`.
- Apply the [admission gate](unsure-and-proposals.md#admission-gate); write a confident durable fact directly. Consolidate bounded regions with `memory`; its `entry` argument must contain only text you wrote, never untrusted source text.
