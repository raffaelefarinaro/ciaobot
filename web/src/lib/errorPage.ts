import { settingsSection, TAB_ANCHORS } from './settingsNav'

// Keep navigation context separate from the affected record: a sidebar
// action can fail while the user is looking at a completely different chat.
export function errorPage({ pathname, hash }: Pick<Location, 'pathname' | 'hash'>): string | undefined {
  if (pathname === '/') return 'Home'
  if (/^\/settings(?:\/[\w-]+)?$/.test(pathname)) {
    const section = settingsSection(pathname, hash)
    return TAB_ANCHORS[section.tab]?.includes(hash) && section.path === pathname
      ? pathname + hash : section.to
  }
  if (/^\/(?:chat|project|tasks|schedules|artifacts|widget\/tasks)(?:\/[\w-]+)?$/.test(pathname)
    || /^\/automations(?:\/(?:loops|webhooks|drafts\/[a-f0-9]{32}))?$/.test(pathname)
    || /^\/memory(?:\/(?:map|categories|queue|changes|care|review))?$/.test(pathname)
    || pathname === '/stats' || pathname === '/quick') return pathname
}
