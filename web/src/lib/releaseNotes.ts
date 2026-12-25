import { t } from '../i18n'
import { INSTALLED_RELEASE_KEY, UPDATE_TOAST_SEEN_KEY } from './releaseKeys'
import { api } from './api'
import { askConfirm, pendingConfirm } from './confirm'
import { pendingNewChat } from './newChat'
import type { OnboardingReceipt } from './onboarding'
import { pendingPrompt } from './prompt'

const release = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

/** Keep the highest installed release, including through a rollback. */
function upgradedRelease(version: string): string | null {
  if (!release.test(version)) return null

  const previous = localStorage.getItem(INSTALLED_RELEASE_KEY)
  if (!previous || !release.test(previous)) {
    // Before installed-version tracking, seeing this exact release offered as
    // an update is evidence this browser previously ran an older version.
    if (!previous && localStorage.getItem(UPDATE_TOAST_SEEN_KEY) === version) return version
    localStorage.setItem(INSTALLED_RELEASE_KEY, version)
    return null
  }
  const before = previous.split('.').map(Number)
  const now = version.split('.').map(Number)
  const changed = now.findIndex((part, index) => part !== before[index])
  return changed >= 0 && now[changed] > before[changed] ? version : null
}

export async function offerRelease(version: string, cancelled: () => boolean) {
  if (!upgradedRelease(version)) return
  const receipt = await api.get<OnboardingReceipt>('/api/onboarding')
  if (cancelled() || !upgradedRelease(version)) return
  if (receipt.installation.status === 'in_progress') {
    localStorage.setItem(INSTALLED_RELEASE_KEY, version)
    return
  }
  if (!['completed', 'legacy_exempt'].includes(receipt.installation.status)) return
  if (pendingConfirm.value || pendingPrompt.value || pendingNewChat.value
    || document.querySelector('[data-dismissable-layer], [aria-modal="true"], dialog[open]')) return

  localStorage.setItem(INSTALLED_RELEASE_KEY, version)
  void askConfirm(t('Watch short demos of what’s new in this release.'), {
    title: t('Ciaobot {version} is installed').replace('{version}', () => version),
    cancelLabel: 'Dismiss',
    confirmLabel: 'See what’s possible now',
    confirmHref: `https://www.raffaelefarinaro.com/ciaobot/releases.html#v${version.replaceAll('.', '-')}`,
  })
}
