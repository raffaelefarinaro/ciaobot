import { h } from 'vue'
import { askConfirm } from '../lib/confirm'

async function reload() {
  if (await askConfirm('Reload Ciaobot? Unsaved changes in this page will be lost.', {
    title: 'Reload Ciaobot',
    confirmLabel: 'Reload',
  })) window.location.reload()
}

export function chunkError(surface: string, className?: string) {
  return {
    inheritAttrs: false,
    render: () => h('div', { class: className, role: 'alert' }, [
      `${surface} could not load. `,
      h('button', { type: 'button', class: 'btn-small', onClick: reload }, 'Reload Ciaobot'),
    ]),
  }
}
