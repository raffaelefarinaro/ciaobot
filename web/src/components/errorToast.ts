import { t } from '../i18n'
import type { useProjectStore } from '../stores/projects'

type Store = Pick<ReturnType<typeof useProjectStore>, 'pushErrorToast'>
type Options = Parameters<Store['pushErrorToast']>[2]

/**
 * Show an error toast in the interface language.
 *
 * "Fix this error" sends the toast's report to a model, so the report keeps the
 * English text: `copy` runs once with `t` and once with the English source.
 */
export function errorToast(
  store: Store,
  copy: (t: (english: string) => string) => [title: string, body: string],
  options?: Options,
): void {
  const toast = store.pushErrorToast(...copy(t), ...(options ? [options] as const : []))
  if (!toast) return
  const [action, report] = copy(english => english)
  toast.errorText = report
  if (toast.errorSource) toast.errorSource.action = action
}
