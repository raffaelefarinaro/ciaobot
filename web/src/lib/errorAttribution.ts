type ErrorAttributionKind = 'auth' | 'quota' | 'network' | 'timeout' | 'blocked' | 'remote-http' | 'provider' | 'unknown'

export interface ErrorAttribution {
  kind: ErrorAttributionKind
  label: string
  copy: string
}

// User- and MCP-scheduled retries record their source in the last_error field.
export function hasRetryError(text: string): boolean {
  return text.trim() !== '' && text !== 'manual' && text !== 'mcp'
}

// The provider CLI is signed out or its login lapsed. Same shapes as
// `_is_retryable_auth_error` in ciao/web/chat_service.py, which retries them,
// plus the fixed OpenCode sign-in sentence (`_OPENCODE_AUTH_FAILED` in
// ciao/providers/acp/session.py), which is not retried: only a new sign-in helps.
export function isProviderAuthError(errorText: string): boolean {
  const text = (errorText || '').toLowerCase()
  if (text.includes('run `opencode auth login`')) return true
  if (text.includes('run `agy acp --login`')) return true
  if (text.includes('oauth session expired')) return true
  if (text.includes('could not be refreshed') && (text.includes('failed to authenticate') || text.includes('session expired'))) return true
  return text.includes('not logged in') && text.includes('/login')
}

// The provider account is out of money, not out of rate budget. There is no
// reset time to wait for, so this must not borrow the "resets later" copy.
// Same shapes as the credit needles in `_is_retryable_quota_error`
// (ciao/web/chat_service.py): OpenRouter answers "This request would exceed
// your available credits given your current balance", Anthropic says the
// credit balance is too low.
export function isCreditExhaustionError(errorText: string): boolean {
  const text = (errorText || '').toLowerCase()
  return /\b(?:available|insufficient|exhausted) credits?\b/.test(text)
    || /\bcredit balance\b/.test(text)
    || /\badd credits\b/.test(text)
    || /\bout of (?:extra )?(?:credits?|usage)\b/.test(text)
}

// A provider usage or rate limit. Same shapes as `_is_retryable_quota_error` in ciao/web/chat_service.py. Bare "quota"
// or "rate limit" is not enough: tools report those too ("disk quota
// exceeded", "Google API quota exceeded"), so they only match with a provider
// name or an exhaustion verb.
export function isUsageLimitError(errorText: string): boolean {
  const text = (errorText || '').toLowerCase()
  if (isCreditExhaustionError(text)) return true
  return /\b(usage limit|session limit|weekly limit|monthly limit|upgrade for higher limits|usage credits|out of (?:extra )?usage)\b/.test(text)
    || /\b(?:reached|hit) your\b[^.]*\blimit\b/.test(text)
    || /\brate limit (?:exceeded|reached|hit|exhausted)\b/.test(text)
    || /\b(?:anthropic|claude|codex|opencode|agy|antigravity|openai|ollama) quota (?:exceeded|reached|exhausted)\b/.test(text)
    || /\b(?:exceeded|reached|exhausted) your (?:current )?quota\b/.test(text)
    // A 429 only counts with a limit noun, as in `_is_retryable_quota_error`.
    || ((/\b429\b/.test(text) || text.includes('too many requests'))
      && /\b(usage limit|rate limit|quota|session)\b/.test(text))
}

// Weekly and monthly limits are retried hourly like any usage limit
// (ciao/web/project_chats.py), but they will not clear for days, so the card
// says the limit will not clear soon.
function isTerminalUsageLimit(text: string): boolean {
  return /\b(weekly usage limit|weekly limit|monthly limit|upgrade for higher limits)\b/.test(text)
}

export function classifyError(errorText: string): ErrorAttribution {
  const text = (errorText || '').toLowerCase()
  if (isProviderAuthError(text)) {
    return { kind: 'auth', label: 'Signed out', copy: 'The AI provider\'s login expired. Sign in again to continue.' }
  }
  if (isUsageLimitError(text)) {
    if (isCreditExhaustionError(text)) {
      return { kind: 'quota', label: 'Out of credits', copy: 'The provider account is out of credits, so nothing runs until it is topped up. Add credits, or switch this chat to another model; an hourly retry picks up once it is.' }
    }
    return isTerminalUsageLimit(text)
      ? { kind: 'quota', label: 'Usage limit reached', copy: 'The AI provider\'s usage limit is used up and won\'t reset for a while. Its message above says when, or how to upgrade or add credits.' }
      : { kind: 'quota', label: 'Usage limit reached', copy: 'The AI provider\'s usage limit was reached. Its message above says when it resets.' }
  }
  if (/\bnetwork (?:is )?unreachable\b|\bnetwork unavailable\b|\bfailed to fetch\b/.test(text)) {
    return { kind: 'network', label: 'Network unavailable', copy: 'This device could not reach the network or the remote service.' }
  }
  if (/\b(timeout|timed out|deadline exceeded)\b/.test(text)) {
    return { kind: 'timeout', label: 'Timed out', copy: 'The operation took too long to finish.' }
  }
  if (/\b(blocked|permission denied|not allowed|forbidden|approval required|access denied)\b/.test(text)) {
    return { kind: 'blocked', label: 'Blocked', copy: 'The operation was stopped by a permission or access rule.' }
  }
  if (/\b(?:http|status|status code)\s*[45]\d{2}\b|\b[45]\d{2}\s+(?:error|bad gateway|gateway timeout)\b/.test(text)) {
    return { kind: 'remote-http', label: 'Remote service error', copy: 'A remote service returned an HTTP error.' }
  }
  if (/\b(provider|anthropic|claude|codex|opencode|agy|antigravity|model|rate limit|token)\b/.test(text)) {
    return { kind: 'provider', label: 'Provider error', copy: 'The selected AI provider could not complete the request.' }
  }
  return { kind: 'unknown', label: 'Unknown error', copy: 'The operation did not complete.' }
}

export type ErrorQuickAction = 'retry-hourly' | 'switch-model' | 'sign-in' | 'fix'

// The model is unknown to the provider, or cannot take what the turn sent.
// Picking another model is the fix; a diagnosis chat would only say so.
function isModelMismatchError(text: string): boolean {
  return /\bmodel not found\b|\b(?:unknown|invalid|unsupported) model\b|\bdoes not support image input/.test(text)
}

// The one action an error bubble offers next to Retry. Errors with a known
// cause get that cause's fix; only the rest open a "Fix this error" chat.
export function errorQuickAction(errorText: string): ErrorQuickAction {
  const text = (errorText || '').toLowerCase()
  if (isProviderAuthError(text)) return 'sign-in'
  if (isUsageLimitError(text)) return 'retry-hourly'
  if (isModelMismatchError(text)) return 'switch-model'
  return 'fix'
}
