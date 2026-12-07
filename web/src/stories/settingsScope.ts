import type { Decorator } from '@storybook/vue3-vite'
import '../components/settings/settingsPanels.css'

/**
 * Renders a Settings panel story the way SettingsView does: under a
 * `.settings-pane` ancestor with the shared Settings sheet loaded. Every rule
 * in settingsPanels.css is scoped to that root, so a panel story without this
 * decorator renders without the shared Settings styles.
 */
export const settingsScope: Decorator = () => ({ template: '<div class="settings-pane"><story /></div>' })
