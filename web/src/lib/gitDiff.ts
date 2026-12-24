/**
 * One line of `git diff` output as the chat's Repository section shows it:
 * a file it touches, a hunk header, an added, removed or context line, or a
 * note such as "new file mode". Index and `---`/`+++` lines are dropped: the
 * file row already names the file.
 */
export interface GitDiffFile { path: string; added: number; removed: number }
/** A `file` row carries its file, so it can show that file's line counts. */
export interface GitDiffRow { kind: 'file' | 'hunk' | 'add' | 'del' | 'ctx' | 'note'; text: string; file?: GitDiffFile }
export interface GitDiff { rows: GitDiffRow[]; files: GitDiffFile[]; added: number; removed: number }

const FILE_HEADER = /^diff --git a\/(.*) b\/(.*)$/
const DROPPED = /^(index |--- |\+\+\+ )/

export function parseGitDiff(patch: string): GitDiff {
  const rows: GitDiffRow[] = []
  const files: GitDiffFile[] = []
  let current: GitDiffFile | null = null
  let added = 0
  let removed = 0
  let inHunk = false
  for (const line of patch.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      // Git quotes unusual paths ("a/x y"); show those as written.
      current = { path: FILE_HEADER.exec(line)?.[2] ?? line.slice('diff --git '.length), added: 0, removed: 0 }
      files.push(current)
      rows.push({ kind: 'file', text: current.path, file: current })
      inHunk = false
    } else if (line.startsWith('@@')) {
      rows.push({ kind: 'hunk', text: line })
      inHunk = true
    } else if (!inHunk) {
      if (line && !DROPPED.test(line)) rows.push({ kind: 'note', text: line })
    } else if (line.startsWith('+')) {
      added += 1
      if (current) current.added += 1
      rows.push({ kind: 'add', text: line.slice(1) })
    } else if (line.startsWith('-')) {
      removed += 1
      if (current) current.removed += 1
      rows.push({ kind: 'del', text: line.slice(1) })
    } else if (line.startsWith('\\')) {
      rows.push({ kind: 'note', text: line })
    } else {
      rows.push({ kind: 'ctx', text: line.slice(1) })
    }
  }
  return { rows, files, added, removed }
}
