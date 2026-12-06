/** A chat row's words for its running background shells. */
export function runningShellsLabel(count: number): string {
  return count === 1 ? '1 shell running' : `${count} shells running`
}
