// Mirrors `_WORKSPACE_PINNABLE_EXTS` in ciao/web/routes_api.py: the only files the
// server accepts as a pin. Anything else would 415 and toast, so the tile
// opens it in the viewer instead of trying to dock it.
const PINNABLE_FILE_EXTS = new Set([
  'md', 'markdown', 'txt', 'py', 'ts', 'tsx', 'js', 'jsx', 'vue', 'css', 'html', 'htm', 'json',
  'yaml', 'yml', 'toml', 'sh', 'rs', 'go', 'java', 'xml', 'sql', 'cfg', 'ini', 'log', 'csv', 'mp4',
])
export function isPinnableImagePath(path: string): boolean {
  return /\.(png|jpe?g|gif|webp|svg|avif|bmp|ico)$/i.test(path)
}

export function isPinnableFilePath(path: string): boolean {
  const clean = path.replace(/:\d+$/, '')
  const m = /\.([^./\\]+)$/.exec(clean)
  return isPinnableImagePath(clean) || (!!m && PINNABLE_FILE_EXTS.has(m[1].toLowerCase()))
}
