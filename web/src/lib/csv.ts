// Path and column helpers that stay in the startup bundle (the comment
// formatter needs them); the papaparse-backed table code is in csvTable.ts so
// papaparse loads only with the CSV viewer.

export function isCsvPath(filePath: string): boolean {
  return /\.csv$/i.test(filePath.replace(/:\d+$/, ''))
}

/** 0-indexed column → Excel-style letter (0→A, 25→Z, 26→AA). */
export function excelColLetter(colIndex: number): string {
  let n = Math.max(0, Math.floor(colIndex))
  let out = ''
  do {
    out = String.fromCharCode(65 + (n % 26)) + out
    n = Math.floor(n / 26) - 1
  } while (n >= 0)
  return out
}
