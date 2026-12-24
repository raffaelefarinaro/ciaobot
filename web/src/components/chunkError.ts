import { h } from 'vue'
import { t } from '@/i18n'
import { askConfirm } from '../lib/confirm'

async function reload() {
  if (await askConfirm(t('Reload Ciaobot? Unsaved changes in this page will be lost.'), {
    title: t('Reload Ciaobot'),
    confirmLabel: t('Reload'),
  })) window.location.reload()
}

export function chunkError(surface: string, className?: string) {
  return {
    inheritAttrs: false,
    render: () => h('div', { class: className, role: 'alert' }, [
      `${t('{surface} could not load.').replace('{surface}', () => t(surface))} `,
      h('button', { type: 'button', class: 'btn-small', onClick: reload }, t('Reload Ciaobot')),
    ]),
  }
}
