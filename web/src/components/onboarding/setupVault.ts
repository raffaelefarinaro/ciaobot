// The engine owns this directory. Only the vault is a first-run choice.
export const SETUP_WORKSPACE = '~/Ciaobot'

export function inspectVaultUrl(folder: string) {
  return `/api/setup/inspect-folder?path=${encodeURIComponent(SETUP_WORKSPACE)}&notes_folder=${encodeURIComponent(folder)}`
}
