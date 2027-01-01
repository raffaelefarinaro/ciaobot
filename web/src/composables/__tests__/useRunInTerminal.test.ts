// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'
import { resetRunInTerminalSession, useRunInTerminal } from '../useRunInTerminal'

const writeClipboard = vi.hoisted(() => vi.fn())
vi.mock('../../lib/codeCopy', () => ({ writeClipboard }))

const terminal = reactive({
  phase: 'closed' as string,
  visible: true, unlocked: true, error: '', target: null as { workspace: string } | null,
  activeSession: null as { session_id: string; exited?: boolean } | null,
  sessions: [] as { session_id: string; exited: boolean }[],
  selectSession: vi.fn(),
  open: vi.fn(),
  createSessionId: vi.fn(),
  sendInput: vi.fn(),
  bracketedPasteMode: vi.fn(() => false),
  liveOutputSeq: 0,
})
const projects = reactive({
  activeProject: null as { project_id: string } | null,
  workspaceProjects: [{ project_id: 'p1' }] as { project_id: string }[],
  projects: [] as { project_id: string }[],
})
vi.mock('../../stores/terminal', () => ({ useTerminalStore: () => terminal }))
vi.mock('../../stores/projects', () => ({ useProjectStore: () => projects }))

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

describe('useRunInTerminal', () => {
  beforeEach(() => {
    terminal.phase = 'closed'
    terminal.activeSession = null
    terminal.sessions = []
    resetRunInTerminalSession()
    terminal.selectSession.mockReset().mockImplementation((id: string) => {
      const found = terminal.sessions.find(e => e.session_id === id)
      if (!found) return false
      terminal.activeSession = found
      terminal.phase = 'live'
      return true
    })
    projects.activeProject = null
    projects.workspaceProjects = [{ project_id: 'p1' }]
    projects.projects = []
    terminal.open.mockReset().mockImplementation(async target => { terminal.phase = 'ready'; terminal.target = target })
    terminal.createSessionId.mockReset().mockImplementation(async () => {
      const created = { session_id: `s${terminal.sessions.length + 1}`, exited: false }
      terminal.sessions = [...terminal.sessions, created]
      terminal.activeSession = created
      terminal.phase = 'ready'
      setTimeout(() => { terminal.phase = 'live' }, 0)
      return created.session_id
    })
    terminal.sendInput.mockReset().mockReturnValue(true)
    terminal.bracketedPasteMode.mockReset().mockReturnValue(false)
    writeClipboard.mockReset().mockResolvedValue(true)
  })

  it('types the command with Enter once the shell is live', async () => {
    const { run, busy } = useRunInTerminal(500)
    const result = await run('claude mcp list')
    expect(result).toBe('typed')
    expect(terminal.open).toHaveBeenCalledWith({ projectId: 'p1' })
    expect(terminal.sendInput).toHaveBeenCalledTimes(1)
    expect(decode(terminal.sendInput.mock.calls[0]![0])).toBe('claude mcp list\r')
    expect(writeClipboard).not.toHaveBeenCalled()
    expect(busy.value).toBe(false)
  })

  it('uses a fresh session in the explicit workspace instead of the active project', async () => {
    projects.activeProject = { project_id: 'unrelated' }
    const foreign = { session_id: 'foreign', exited: false }
    terminal.sessions = [foreign]
    terminal.activeSession = foreign
    const { run } = useRunInTerminal(500)
    expect(await run('claude', { workspace: 'work', isCurrent: () => true })).toBe('typed')
    expect(terminal.open).toHaveBeenCalledWith({ workspace: 'work' })
    expect(terminal.createSessionId).toHaveBeenCalledTimes(1)
    expect(terminal.activeSession?.session_id).not.toBe('foreign')
  })

  it('does not type or copy when the request goes stale while opening', async () => {
    let current = true
    terminal.open.mockImplementation(async () => { current = false })
    const { run } = useRunInTerminal(500)
    expect(await run('claude', { workspace: 'work', isCurrent: () => current })).toBe('stale')
    expect(terminal.sendInput).not.toHaveBeenCalled()
    expect(writeClipboard).not.toHaveBeenCalled()
  })

  it('omits Enter when asked', async () => {
    const { run } = useRunInTerminal(500)
    await run('claude mcp remove notion', { enter: false })
    expect(decode(terminal.sendInput.mock.calls[0]![0])).toBe('claude mcp remove notion')
  })

  it('does not silently copy a direct terminal action when the grant is refused', async () => {
    terminal.open.mockImplementation(async () => { terminal.phase = 'locked' })
    const { run } = useRunInTerminal()
    expect(await run('claude update', { workspace: 'work', copyFallback: false })).toBe('failed')
    expect(writeClipboard).not.toHaveBeenCalled()
    expect(terminal.sendInput).not.toHaveBeenCalled()
  })

  it('never types into a session it did not create', async () => {
    const foreign = { session_id: 'foreign', exited: false }
    terminal.sessions = [foreign]
    terminal.open.mockImplementation(async () => { terminal.phase = 'live'; terminal.activeSession = foreign })
    const { run } = useRunInTerminal(500)
    expect(await run('x')).toBe('typed')
    expect(terminal.createSessionId).toHaveBeenCalledTimes(1)
    expect(terminal.activeSession?.session_id).not.toBe('foreign')
    expect(terminal.selectSession).not.toHaveBeenCalledWith('foreign')
  })

  it('does not mistake a concurrently listed session for the one its create returned', async () => {
    const other = { session_id: 'other', exited: false }
    terminal.createSessionId.mockImplementation(async () => {
      terminal.sessions = [other, { session_id: 'ours', exited: false }]
      terminal.activeSession = other
      terminal.phase = 'live'
      return 'ours'
    })
    const { run } = useRunInTerminal()
    expect(await run('claude update', { workspace: 'work', copyFallback: false })).toBe('failed')
    expect(terminal.sendInput).not.toHaveBeenCalled()
    expect(writeClipboard).not.toHaveBeenCalled()
  })

  it('isolates sign-in prefills from each other and the remembered shell', async () => {
    const { run } = useRunInTerminal(500)
    await run('one', { chatId: 'c1' })
    for (let i = 0; i < 2; i++) {
      expect(await run('login', { chatId: 'c1', freshSession: true, enter: false })).toBe('typed')
    }
    await run('two', { chatId: 'c1' })
    expect(terminal.createSessionId).toHaveBeenCalledTimes(3)
    expect(terminal.selectSession).toHaveBeenCalledWith('s1')
  })

  it('reuses its own session for a second run', async () => {
    const { run } = useRunInTerminal(500)
    expect(await run('one')).toBe('typed')
    terminal.open.mockImplementation(async () => { terminal.phase = 'live'; terminal.activeSession = { session_id: 'foreign' } })
    expect(await run('two')).toBe('typed')
    expect(terminal.createSessionId).toHaveBeenCalledTimes(1)
    expect(terminal.selectSession).toHaveBeenCalledWith('s1')
    expect(terminal.activeSession?.session_id).toBe('s1')
    expect(terminal.sendInput).toHaveBeenCalledTimes(2)
  })

  it('creates a new session when its own session has ended', async () => {
    const { run } = useRunInTerminal(500)
    await run('one')
    terminal.sessions = terminal.sessions.map(e => ({ ...e, exited: true }))
    terminal.phase = 'ready'
    expect(await run('two')).toBe('typed')
    expect(terminal.createSessionId).toHaveBeenCalledTimes(2)
    expect(terminal.activeSession?.session_id).toBe('s2')
  })

  it('copies when the user switches to another session before the shell is live', async () => {
    terminal.createSessionId.mockImplementation(async () => {
      const created = { session_id: 's1', exited: false }
      terminal.sessions = [created, { session_id: 'users', exited: false }]
      terminal.activeSession = created
      terminal.phase = 'connecting'
      setTimeout(() => { terminal.activeSession = { session_id: 'users' }; terminal.phase = 'live' }, 0)
      return created.session_id
    })
    const { run } = useRunInTerminal(500)
    expect(await run('cmd')).toBe('copied')
    expect(terminal.sendInput).not.toHaveBeenCalled()
    expect(writeClipboard).toHaveBeenCalledWith('cmd')
  })

  it('keeps a remembered session per project', async () => {
    const { run } = useRunInTerminal(500)
    await run('one')
    projects.workspaceProjects = [{ project_id: 'p2' }]
    await run('two')
    expect(terminal.createSessionId).toHaveBeenCalledTimes(2)
    projects.workspaceProjects = [{ project_id: 'p1' }]
    terminal.sessions = terminal.sessions.filter(e => e.session_id === 's1')
    await run('three')
    expect(terminal.createSessionId).toHaveBeenCalledTimes(2)
    expect(terminal.selectSession).toHaveBeenCalledWith('s1')
  })

  it('copies when a new session cannot be created', async () => {
    terminal.createSessionId.mockResolvedValue(null)
    const { run } = useRunInTerminal(500)
    expect(await run('cmd')).toBe('copied')
    expect(terminal.sendInput).not.toHaveBeenCalled()
  })

  it.each(['error', 'locked', 'ended', 'takeover'])('copies at once when the shell goes %s while waiting', async (phase) => {
    terminal.createSessionId.mockImplementation(async () => {
      const created = { session_id: 's1', exited: false }
      terminal.sessions = [created]
      terminal.activeSession = created
      terminal.phase = 'connecting'
      setTimeout(() => { terminal.phase = phase }, 0)
      return created.session_id
    })
    const started = Date.now()
    const { run } = useRunInTerminal(5000)
    expect(await run('cmd')).toBe('copied')
    expect(Date.now() - started).toBeLessThan(1000)
    expect(writeClipboard).toHaveBeenCalledWith('cmd')
  })

  it('reports failed when the clipboard also fails', async () => {
    terminal.open.mockImplementation(async () => { terminal.phase = 'locked' })
    writeClipboard.mockResolvedValue(false)
    const { run } = useRunInTerminal(500)
    expect(await run('cmd')).toBe('failed')
  })

  it('copies when the terminal is locked', async () => {
    terminal.open.mockImplementation(async () => { terminal.phase = 'locked' })
    const { run } = useRunInTerminal(500)
    expect(await run('claude mcp list')).toBe('copied')
    expect(writeClipboard).toHaveBeenCalledWith('claude mcp list')
    expect(terminal.sendInput).not.toHaveBeenCalled()
  })

  it('copies when the shell never goes live', async () => {
    terminal.createSessionId.mockImplementation(async () => { const c = { session_id: 's1', exited: false }; terminal.sessions = [c]; terminal.activeSession = c; return c.session_id })
    const { run } = useRunInTerminal(10)
    expect(await run('cmd')).toBe('copied')
    expect(writeClipboard).toHaveBeenCalledWith('cmd')
    expect(terminal.sendInput).not.toHaveBeenCalled()
  })

  it('copies when there is no project', async () => {
    projects.workspaceProjects = []
    const { run } = useRunInTerminal(500)
    expect(await run('cmd')).toBe('copied')
    expect(terminal.open).not.toHaveBeenCalled()
    expect(writeClipboard).toHaveBeenCalledWith('cmd')
  })

  it('refuses a second call while busy', async () => {
    const { run } = useRunInTerminal(500)
    const first = run('one')
    expect(await run('two')).toBe('failed')
    expect(await first).toBe('typed')
    expect(terminal.sendInput).toHaveBeenCalledTimes(1)
  })

  it('opens the chat\'s terminal when given a chat', async () => {
    const { run } = useRunInTerminal(500, 50)
    await run('ls', { chatId: 'c1', paste: true })
    expect(terminal.open).toHaveBeenCalledWith({ chatId: 'c1' })
  })

  it('pastes in brackets without Enter when the shell accepts a paste', async () => {
    terminal.bracketedPasteMode.mockReturnValue(true)
    const { run } = useRunInTerminal(500, 50)
    expect(await run('echo a\necho b', { chatId: 'c1', paste: true })).toBe('typed')
    expect(decode(terminal.sendInput.mock.calls[0]![0])).toBe('\x1b[200~echo a\recho b\x1b[201~')
  })

  it('types a single line raw without Enter when the shell has no bracketed paste', async () => {
    const { run } = useRunInTerminal(500, 50)
    expect(await run('ls -la', { chatId: 'c1', paste: true })).toBe('typed')
    expect(decode(terminal.sendInput.mock.calls[0]![0])).toBe('ls -la')
  })

  it('copies a multi-line command instead of typing it when the shell has no bracketed paste', async () => {
    const { run } = useRunInTerminal(500, 50)
    expect(await run('a\nb', { chatId: 'c1', paste: true })).toBe('copied_multiline')
    expect(terminal.sendInput).not.toHaveBeenCalled()
    expect(writeClipboard).toHaveBeenCalledWith('a\nb')
  })

  it('paste mode never presses Enter even when asked', async () => {
    terminal.bracketedPasteMode.mockReturnValue(true)
    const { run } = useRunInTerminal(500, 50)
    await run('ls', { chatId: 'c1', paste: true, enter: true })
    expect(decode(terminal.sendInput.mock.calls[0]![0])).toBe('\x1b[200~ls\x1b[201~')
  })

  it('keeps its chat session apart from a project session', async () => {
    const { run } = useRunInTerminal(500, 50)
    await run('x', { chatId: 'c1', paste: true })
    await run('y')
    expect(terminal.createSessionId).toHaveBeenCalledTimes(2)
    await run('z', { chatId: 'c1', paste: true })
    expect(terminal.createSessionId).toHaveBeenCalledTimes(2)
    expect(terminal.selectSession).toHaveBeenCalledWith('s1')
  })
})

describe('useRunInTerminal follow-up input', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    terminal.phase = 'closed'
    terminal.activeSession = null
    terminal.sessions = []
    terminal.liveOutputSeq = 0
    resetRunInTerminalSession()
    projects.activeProject = null
    projects.workspaceProjects = [{ project_id: 'p1' }]
    projects.projects = []
    terminal.open.mockReset().mockImplementation(async target => { terminal.phase = 'ready'; terminal.target = target })
    terminal.createSessionId.mockReset().mockImplementation(async () => {
      const created = { session_id: 's1', exited: false }
      terminal.sessions = [created]
      terminal.activeSession = created
      terminal.phase = 'live'
      return created.session_id
    })
    terminal.sendInput.mockReset().mockReturnValue(true)
    terminal.bracketedPasteMode.mockReset().mockReturnValue(false)
    writeClipboard.mockReset().mockResolvedValue(true)
  })

  afterEach(() => { vi.useRealTimers() })

  const typed = () => terminal.sendInput.mock.calls.map(([bytes]) => decode(bytes as Uint8Array))
  /** One line of CLI output, as the terminal store reports live output. */
  const emitOutput = () => { terminal.liveOutputSeq += 1 }

  it('types the launch command, then /mcp as its own input after output has gone quiet', async () => {
    const { run } = useRunInTerminal(500, 50)
    const result = run('claude', { followUp: '/mcp' })
    await vi.advanceTimersByTimeAsync(0)
    expect(typed()).toEqual(['claude\r'])

    emitOutput()
    await vi.advanceTimersByTimeAsync(300)
    emitOutput()
    await vi.advanceTimersByTimeAsync(599)
    expect(typed()).toEqual(['claude\r'])

    await vi.advanceTimersByTimeAsync(1)
    expect(typed()).toEqual(['claude\r', '/mcp\r'])
    expect(await result).toBe('typed')
    expect(writeClipboard).not.toHaveBeenCalled()
  })

  it('never types /mcp before the CLI has produced any output', async () => {
    const { run } = useRunInTerminal(500, 50)
    const result = run('codex', { followUp: '/mcp' })
    await vi.advanceTimersByTimeAsync(7999)
    expect(typed()).toEqual(['codex\r'])
    await vi.advanceTimersByTimeAsync(1)
    expect(typed()).toEqual(['codex\r'])
    expect(await result).toBe('typed')
    expect(writeClipboard).not.toHaveBeenCalled()
  })

  it('stops waiting at the cap and types /mcp once output has begun', async () => {
    const { run } = useRunInTerminal(500, 50)
    const result = run('claude', { followUp: '/mcp' })
    await vi.advanceTimersByTimeAsync(0)
    for (let elapsed = 0; elapsed < 7900; elapsed += 100) {
      emitOutput()
      await vi.advanceTimersByTimeAsync(100)
    }
    expect(typed()).toEqual(['claude\r'])
    await vi.advanceTimersByTimeAsync(100)
    expect(typed()).toEqual(['claude\r', '/mcp\r'])
    expect(await result).toBe('typed')
  })

  it('never types /mcp when the session ends before the CLI settles', async () => {
    const { run } = useRunInTerminal(500, 50)
    const result = run('opencode', { followUp: '/mcps' })
    await vi.advanceTimersByTimeAsync(0)
    emitOutput()
    await vi.advanceTimersByTimeAsync(100)
    terminal.phase = 'ended'
    await vi.advanceTimersByTimeAsync(2000)
    expect(typed()).toEqual(['opencode\r'])
    expect(await result).toBe('typed')
  })

  it('does not send the follow-up after the card becomes stale', async () => {
    let current = true
    const { run } = useRunInTerminal(500, 50)
    const result = run('claude', { workspace: 'work', followUp: '/mcp', isCurrent: () => current })
    await vi.advanceTimersByTimeAsync(0)
    expect(typed()).toEqual(['claude\r'])
    emitOutput()
    current = false
    await vi.advanceTimersByTimeAsync(700)
    expect(typed()).toEqual(['claude\r'])
    expect(await result).toBe('typed')
    expect(writeClipboard).not.toHaveBeenCalled()
  })

  it('never types /mcp when the session is switched away', async () => {
    const { run } = useRunInTerminal(500, 50)
    const result = run('claude', { followUp: '/mcp' })
    await vi.advanceTimersByTimeAsync(0)
    emitOutput()
    terminal.activeSession = { session_id: 'users', exited: false }
    await vi.advanceTimersByTimeAsync(2000)
    expect(typed()).toEqual(['claude\r'])
    expect(await result).toBe('typed')
  })

  it('copies only the launch command when it cannot be typed, and types no follow-up', async () => {
    terminal.sendInput.mockReturnValue(false)
    const { run } = useRunInTerminal(500, 50)
    expect(await run('claude', { followUp: '/mcp' })).toBe('copied')
    expect(writeClipboard).toHaveBeenCalledTimes(1)
    expect(writeClipboard).toHaveBeenCalledWith('claude')
  })
})
