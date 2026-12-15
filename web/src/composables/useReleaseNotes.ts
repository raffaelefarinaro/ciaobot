import { watch } from 'vue'
import { useDocumentVisibility } from '@vueuse/core'
import { api } from '../lib/api'
import { askConfirm, pendingConfirm } from '../lib/confirm'
import { pendingNewChat } from '../lib/newChat'
import type { OnboardingReceipt } from '../lib/onboarding'
import { pendingPrompt } from '../lib/prompt'
import { INSTALLED_RELEASE_KEY, upgradedRelease } from '../lib/releaseNotes'
import type { PackageStatus } from '../lib/types'

/** Only mounted in the authenticated shell, never in setup, login or Quick Entry. */
export function useReleaseNotes(status: () => PackageStatus | null) {
  const visibility = useDocumentVisibility()
  watch(() => visibility.value === 'visible' ? status() : null, async (current, _, onCleanup) => {
    if (!current) return
    let cancelled = false
    onCleanup(() => { cancelled = true })
    try {
      const version = upgradedRelease(current)
      if (!version) return
      const receipt = await api.get<OnboardingReceipt>('/api/onboarding')
      if (cancelled || upgradedRelease(current) !== version) return
      if (receipt.installation.status === 'in_progress') {
        localStorage.setItem(INSTALLED_RELEASE_KEY, version)
        return
      }
      if (!['completed', 'legacy_exempt'].includes(receipt.installation.status)) return
      if (pendingConfirm.value || pendingPrompt.value || pendingNewChat.value
        || document.querySelector('[data-dismissable-layer], [aria-modal="true"], dialog[open]')) return

      localStorage.setItem(INSTALLED_RELEASE_KEY, version)
      void askConfirm('Watch short demos of what’s new in this release.', {
        title: `Ciaobot ${version} is installed`,
        cancelLabel: 'Dismiss',
        confirmLabel: 'See what’s possible now',
        confirmHref: `https://www.raffaelefarinaro.com/ciaobot/releases.html#v${version.replaceAll('.', '-')}`,
      })
    } catch {
      // A failed setup read or unavailable browser storage must never block startup.
    }
  }, { immediate: true, flush: 'post' })
}
