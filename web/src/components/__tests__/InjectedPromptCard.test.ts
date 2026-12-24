// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest'
import { mount, RouterLinkStub } from '@vue/test-utils'
import { installI18n, languagePreference } from '../../i18n'
import InjectedPromptCard from '../InjectedPromptCard.vue'
import { errorNoticePrompt } from '../../lib/injectedPrompt'
import type { InjectedPrompt } from '../../lib/injectedPrompt'

const runPrompt: InjectedPrompt = {
  kind: 'background_run',
  count: 1,
  runs: [{
    label: 'nightly', runId: 'bg-1', verdict: 'failed', exitCode: 3,
    error: 'exit 3', logPath: '/logs/bg-1.log', tail: ['one', 'two'],
  }],
}

// A notice's prose is capped at 320px, so a longer request, instruction or
// resumed prompt runs past the cap. jsdom has no layout engine, so the
// overflow is stood in for by a long text: what the tests below check is that
// the region is reachable and named, not how tall it renders.
const longText = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n')

function mountCard(props: Record<string, unknown>) {
  return mount(InjectedPromptCard, {
    props: props as never,
    global: { stubs: { RouterLink: RouterLinkStub } },
  })
}

describe('InjectedPromptCard', () => {
  it('translates the notice but preserves run names, IDs, logs and the raw request', async () => {
    const previous = languagePreference.value
    const wrapper = mount(InjectedPromptCard, {
      props: {
        prompt: { ...runPrompt, runs: [{ ...runPrompt.runs[0], label: 'Copy', runId: 'Send', tail: ['Cancel'] }] },
        raw: 'Show full prompt',
      },
      global: { plugins: [installI18n], stubs: { RouterLink: RouterLinkStub } },
    })
    try {
      languagePreference.value = 'it'
      await vi.waitFor(() => expect(wrapper.get('.injected-card-kind').text()).toBe('Esecuzione in background terminata'))
      expect(wrapper.get('.injected-card-facts').text()).toContain('Copy')
      await wrapper.get('.injected-card-toggle').trigger('click')
      expect(wrapper.get('.injected-card-id').text()).toBe('Send')
      expect(wrapper.get('.injected-card-tail').text()).toBe('Cancel')
      await wrapper.get('.injected-card-raw-toggle').trigger('click')
      expect(wrapper.get('.injected-card-raw').text()).toBe('Show full prompt')
    } finally {
      languagePreference.value = previous
      wrapper.unmount()
    }
  })

  it('keeps a compaction summary collapsed and exposes it in a named scrollable region', async () => {
    const wrapper = mountCard({ prompt: { kind: 'compaction', text: '**Summary** of the conversation' }, raw: '' })
    const toggle = wrapper.get('.injected-card-toggle')
    expect(toggle.text()).toContain('Context compacted')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(wrapper.text()).not.toContain('Summary of the conversation')
    await toggle.trigger('click')
    const summary = wrapper.get('[aria-label="Conversation summary"]')
    expect(summary.text()).toBe('Summary of the conversation')
    expect(summary.attributes('tabindex')).toBe('0')
  })
  it('is collapsed by default and expands with aria-expanded', async () => {
    const wrapper = mountCard({ prompt: runPrompt, raw: '=== raw' })
    const toggle = wrapper.get('.injected-card-toggle')
    expect(toggle.element.tagName).toBe('BUTTON')
    expect(toggle.attributes('type')).toBe('button')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(wrapper.find('.injected-card-body').exists()).toBe(false)
    await toggle.trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('true')
    const body = wrapper.get('.injected-card-body')
    expect(toggle.attributes('aria-controls')).toBe(body.attributes('id'))
  })

  it('does not show a background verdict badge or an unknown verdict in details', async () => {
    const prompt: InjectedPrompt = { kind: 'background_run', count: 1, runs: [{ ...runPrompt.runs[0], verdict: 'unknown', exitCode: null, error: '' }] }
    const wrapper = mountCard({ prompt, raw: '' })
    expect(wrapper.find('.injected-card-toggle .injected-pill').exists()).toBe(false)
    await wrapper.get('.injected-card-toggle').trigger('click')
    expect(wrapper.get('.injected-card-body').text()).not.toContain('unknown')
  })

  it('shows why a run failed while collapsed, and drops the line once open', async () => {
    const wrapper = mountCard({ prompt: runPrompt, raw: '=== raw' })
    // runPrompt's error only repeats the exit code, so the line is its last tail line.
    const hint = wrapper.get('.injected-card-hint')
    expect(hint.text()).toBe('two')
    const toggle = wrapper.get('.injected-card-toggle')
    expect(toggle.attributes('aria-describedby')).toBe(hint.attributes('id'))
    await toggle.trigger('click')
    expect(wrapper.find('.injected-card-hint').exists()).toBe(false)
    expect(toggle.attributes('aria-describedby')).toBeUndefined()
  })

  it('shows no failure line for a run that succeeded', () => {
    const ok: InjectedPrompt = { kind: 'background_run', count: 1, runs: [{ ...runPrompt.runs[0], verdict: 'ok', exitCode: 0, error: '' }] }
    const wrapper = mountCard({ prompt: ok, raw: '=== raw' })
    expect(wrapper.find('.injected-card-hint').exists()).toBe(false)
  })

  it("shows each run's status pill, log link and tail", async () => {
    const wrapper = mountCard({ prompt: runPrompt, raw: '=== raw' })
    expect(wrapper.find('.injected-card-toggle .injected-pill').exists()).toBe(false)
    await wrapper.get('.injected-card-toggle').trigger('click')
    expect(wrapper.get('.injected-card-body .injected-pill--failed').text()).toBe('failed')
    expect(wrapper.get('.injected-card-body').text()).toContain('exit 3')
    expect(wrapper.get('a.file-link').attributes('data-file-path')).toBe('/logs/bg-1.log')
    const tail = wrapper.get('pre.injected-card-tail')
    expect(tail.text()).toBe('one\ntwo')
    expect(tail.attributes('tabindex')).toBe('0')
    // A named region, not a bare focusable element: the name has to be
    // supported by a role for a screen reader to announce it.
    expect(tail.attributes('role')).toBe('region')
  })

  it('hides the full-prompt toggle and the log link when there is no raw prompt or log', async () => {
    const native: InjectedPrompt = {
      kind: 'background_run',
      count: 1,
      runs: [{ label: 'probe', runId: 'b1', verdict: 'failed', exitCode: 3, error: '', logPath: '', tail: [] }],
    }
    const wrapper = mountCard({ prompt: native, raw: '' })
    await wrapper.get('.injected-card-toggle').trigger('click')
    expect(wrapper.find('.injected-card-raw-toggle').exists()).toBe(false)
    expect(wrapper.find('.injected-card-log').exists()).toBe(false)
    expect(wrapper.find('.file-link').exists()).toBe(false)
    // Without a log nothing says whether the command printed anything.
    expect(wrapper.text()).not.toContain('No output.')
  })

  it('keeps the full prompt behind its own toggle', async () => {
    const wrapper = mountCard({ prompt: runPrompt, raw: '=== raw' })
    await wrapper.get('.injected-card-toggle').trigger('click')
    expect(wrapper.find('pre.injected-card-raw').exists()).toBe(false)
    await wrapper.get('.injected-card-raw-toggle').trigger('click')
    expect(wrapper.get('pre.injected-card-raw').text()).toBe('=== raw')
    const rawId = wrapper.get('pre.injected-card-raw').attributes('id')
    expect(rawId).toBeTruthy()
    expect(wrapper.get('.injected-card-raw-toggle').attributes('aria-controls')).toBe(rawId)
    // The raw prompt is a scroll region too, so it is focusable and named.
    expect(wrapper.get('pre.injected-card-raw').attributes('tabindex')).toBe('0')
    expect(wrapper.get('pre.injected-card-raw').attributes('role')).toBe('region')
    expect(wrapper.get('pre.injected-card-raw').attributes('aria-label')).toBe('Full prompt')
  })

  it('links an automation turn and keeps command output collapsed', async () => {
    const wrapper = mountCard({
      prompt: {
        kind: 'schedule',
        command: { command: './digest.sh', exitCode: 0, timedOut: false, output: 'all good' },
        prompt: 'Summarise.',
      },
      raw: 'raw',
      schedule: { id: 'sched-1', title: 'Nightly' },
    })
    const link = wrapper.getComponent(RouterLinkStub)
    expect(link.props('to')).toBe('/schedules/sched-1')
    expect(link.text()).toBe('Nightly')
    expect(wrapper.get('.injected-card-head').text()).toContain('Automation')
    await wrapper.get('.injected-card-toggle').trigger('click')
    expect(wrapper.find('.injected-card-output').exists()).toBe(false)
    await wrapper.get('.injected-card-detail-toggle').trigger('click')
    expect(wrapper.get('.injected-card-output').text()).toBe('all good')
  })

  it('keeps a multi-line command readable in the output toggle', async () => {
    const wrapper = mountCard({
      prompt: {
        kind: 'schedule',
        command: { command: 'cd repo\n./digest.sh', exitCode: 0, timedOut: false, output: 'ok' },
        prompt: 'Summarise.',
      },
      raw: 'raw',
    })
    await wrapper.get('.injected-card-toggle').trigger('click')
    expect(wrapper.get('.injected-card-command').element.textContent).toBe('cd repo\n./digest.sh')
  })

  it('names the webhook chat and hides the event until asked', async () => {
    const wrapper = mountCard({
      prompt: { kind: 'webhook', instructions: 'Triage it.', event: 'build failed' },
      raw: 'raw',
      chatTitle: 'Nightly build',
    })
    const head = wrapper.get('.injected-card-toggle').text()
    expect(head).toContain('Webhook')
    expect(head).toContain('· Nightly build')
    await wrapper.get('.injected-card-toggle').trigger('click')
    expect(wrapper.find('.injected-card-output').exists()).toBe(false)
    await wrapper.get('.injected-card-detail-toggle').trigger('click')
    expect(wrapper.get('.injected-card-output').text()).toBe('build failed')
  })

  it('shows the send time', () => {
    const wrapper = mountCard({ prompt: runPrompt, raw: 'raw', timestamp: '2026-10-19T10:00:00Z' })
    expect(wrapper.get('time.injected-card-time').attributes('datetime')).toBe('2026-10-19T10:00:00Z')
  })

  // A retry is a turn the reader asked to run again, so it reads as a notice
  // like the other engine-written turns, and the request it repeats stays one
  // disclosure away instead of being a second copy of the same words.
  it('draws a restart resume as a collapsed notice without a prompt toggle', async () => {
    const wrapper = mountCard({ prompt: { kind: 'restart_resume' }, raw: 'Continue after restart: …' })
    const card = wrapper.get('.injected-card')
    expect(card.classes()).toContain('injected-card--restart_resume')
    expect(card.attributes('aria-label')).toBe('Continue after restart')
    expect(wrapper.find('.injected-card-body').exists()).toBe(false)

    await wrapper.get('.injected-card-toggle').trigger('click')
    expect(wrapper.get('.injected-card-note').text()).toContain('continue where it left off')
    expect(wrapper.find('.injected-card-raw-toggle').exists()).toBe(false)
  })

  it('draws a chat_action wake as a notice', async () => {
    const wrapper = mountCard({ prompt: { kind: 'chat_action' }, raw: '[Ciaobot] The user signed in…' })
    const card = wrapper.get('.injected-card')
    expect(card.classes()).toContain('injected-card--chat_action')
    expect(card.attributes('aria-label')).toBe('Continue after your action')
    await wrapper.get('.injected-card-toggle').trigger('click')
    expect(wrapper.get('.injected-card-note').text()).toContain('You finished what this chat was waiting for')
  })

  it('draws a loop_stop note as a notice with its fixed text', async () => {
    const text = 'Loop stopped after 2 failed runs: denied Bash. Allow it and start it again if you want.'
    const wrapper = mountCard({ prompt: { kind: 'loop_stop', text }, raw: text })
    const card = wrapper.get('.injected-card')
    expect(card.classes()).toContain('injected-card--loop_stop')
    expect(card.attributes('aria-label')).toBe('Loop stopped')
    await wrapper.get('.injected-card-toggle').trigger('click')
    expect(wrapper.get('.injected-card-note').text()).toBe(text)
  })

  it('draws a retry as a collapsed notice with the request behind a disclosure', async () => {
    const wrapper = mountCard({ prompt: { kind: 'retry' }, raw: 'Check the video' })
    const card = wrapper.get('.injected-card')
    expect(card.classes()).toContain('injected-card--retry')
    expect(card.attributes('aria-label')).toBe('Retry started')
    // Collapsed by default: no body, no disclosure, nothing to read by accident.
    expect(wrapper.find('.injected-card-body').exists()).toBe(false)
    expect(wrapper.find('details.injected-card-original').exists()).toBe(false)

    await wrapper.get('.injected-card-toggle').trigger('click')
    expect(wrapper.get('.injected-card-toggle').attributes('aria-expanded')).toBe('true')
    // The note is duration-free and adds what the header does not: the same
    // card has to read correctly while the attempt runs, after it settles and
    // after it failed, because a reloaded turn keeps the same copy.
    expect(wrapper.get('.injected-card-note').text()).toBe(
      'This turn repeats the request above unchanged.',
    )
    const details = wrapper.get('details.injected-card-original')
    expect(wrapper.get('details.injected-card-original summary').text()).toBe('Show original request')
    // The disclosure starts closed, and the native element is the control, so
    // it is keyboard operable without a custom handler.
    expect(details.attributes('open')).toBeUndefined()
    expect(details.element.tagName).toBe('DETAILS')
    // The retry carries its own disclosure: the generic full-prompt toggle
    // would show the same words twice.
    expect(wrapper.find('.injected-card-raw-toggle').exists()).toBe(false)
    expect(wrapper.get('details.injected-card-original .injected-card-prose').text())
      .toContain('Check the video')
  })

  it('renders the repeated request as text, not as markup', async () => {
    const wrapper = mountCard({
      prompt: { kind: 'retry' },
      raw: '<img src=x onerror="alert(1)">',
    })
    await wrapper.get('.injected-card-toggle').trigger('click')
    const details = wrapper.get('details.injected-card-original')
    expect(details.find('img').exists()).toBe(false)
    expect(details.text()).toContain('<img src=x onerror="alert(1)">')
  })

  // A notice's prose is a scroll region capped at 320px. Without focus it
  // cannot be scrolled from the keyboard, so a long request ran past the cap
  // and stayed unreadable. Every region is focusable and named, the way the
  // log tail is.
  it('keeps a long retry request reachable and named', async () => {
    const wrapper = mountCard({ prompt: { kind: 'retry' }, raw: longText })
    await wrapper.get('.injected-card-toggle').trigger('click')
    // The disclosure is unchanged: it still starts closed and the card still
    // carries no generic full-prompt toggle.
    const details = wrapper.get('details.injected-card-original')
    expect(details.attributes('open')).toBeUndefined()
    expect(wrapper.get('details.injected-card-original summary').text()).toBe('Show original request')
    expect(wrapper.find('.injected-card-raw-toggle').exists()).toBe(false)
    const prose = wrapper.get('details.injected-card-original .injected-card-prose')
    expect(prose.attributes('tabindex')).toBe('0')
    expect(prose.attributes('role')).toBe('region')
    expect(prose.attributes('aria-label')).toBe('Original request')
  })

  it('keeps an automation request reachable and named', async () => {
    const wrapper = mountCard({
      prompt: {
        kind: 'schedule',
        command: { command: './digest.sh', exitCode: 0, timedOut: false, output: 'all good' },
        prompt: longText,
      },
      raw: 'raw',
    })
    await wrapper.get('.injected-card-toggle').trigger('click')
    const prose = wrapper.get('.injected-card-prose')
    expect(prose.attributes('tabindex')).toBe('0')
    expect(prose.attributes('role')).toBe('region')
    expect(prose.attributes('aria-label')).toBe('Injected request')
    // The command output keeps its own toggle, and its own region is named.
    const detail = wrapper.get('.injected-card-detail-toggle')
    expect(detail.attributes('aria-expanded')).toBe('false')
    expect(wrapper.find('.injected-card-output').exists()).toBe(false)
    await detail.trigger('click')
    expect(detail.attributes('aria-expanded')).toBe('true')
    const output = wrapper.get('.injected-card-output')
    expect(output.attributes('tabindex')).toBe('0')
    expect(output.attributes('role')).toBe('region')
    expect(output.attributes('aria-label')).toBe('Command output')
  })

  it('draws a loop wake collapsed with its run and end, and the prompt when open', async () => {
    const wrapper = mountCard({
      prompt: { kind: 'loop', run: 3, of: 12, ends: '14:30 (Europe/Zurich)', prompt: 'Check the open PRs.' },
      raw: '[Ciaobot] Loop wake, run 3 of 12 ...',
    })
    expect(wrapper.attributes('aria-label')).toBe('Loop wake')
    expect(wrapper.get('.injected-card-head').text()).toContain('Loop wake')
    expect(wrapper.get('.injected-card-head').text()).toContain('run 3 of 12 · ends 14:30 (Europe/Zurich)')
    expect(wrapper.find('.injected-card-prose').exists()).toBe(false)
    await wrapper.get('.injected-card-toggle').trigger('click')
    const prose = wrapper.get('.injected-card-prose')
    expect(prose.attributes('role')).toBe('region')
    expect(prose.attributes('aria-label')).toBe('Loop prompt')
    expect(prose.text()).toContain('Check the open PRs.')
    expect(wrapper.get('.injected-card-raw-toggle').text()).toBe('Show full prompt')
  })

  it('links a loop card to the Loops page, not to a fake entry', async () => {
    const wrapper = mountCard({
      prompt: { kind: 'loop', run: 1, of: 2, ends: '14:30 (Europe/Zurich)', prompt: 'x' },
      raw: 'raw',
      schedule: { id: 'sched-1', title: 'Nightly' },
    })
    await wrapper.get('.injected-card-toggle').trigger('click')
    const link = wrapper.getComponent(RouterLinkStub)
    expect(link.props('to')).toBe('/automations/loops')
    expect(link.text()).toBe('Open Loops')
  })

  it('keeps a webhook instruction reachable and named', async () => {
    const wrapper = mountCard({
      prompt: { kind: 'webhook', instructions: longText, event: 'build failed' },
      raw: 'raw',
    })
    await wrapper.get('.injected-card-toggle').trigger('click')
    const prose = wrapper.get('.injected-card-prose')
    expect(prose.attributes('tabindex')).toBe('0')
    expect(prose.attributes('role')).toBe('region')
    expect(prose.attributes('aria-label')).toBe('Injected instructions')
    // The event keeps its own toggle, and its own region is named.
    const detail = wrapper.get('.injected-card-detail-toggle')
    expect(detail.text()).toBe('Event')
    expect(detail.attributes('aria-expanded')).toBe('false')
    expect(wrapper.find('.injected-card-output').exists()).toBe(false)
    await detail.trigger('click')
    const output = wrapper.get('.injected-card-output')
    expect(output.attributes('tabindex')).toBe('0')
    expect(output.attributes('role')).toBe('region')
    expect(output.attributes('aria-label')).toBe('Webhook event')
  })

  it('keeps a resumed task request reachable and named', async () => {
    const wrapper = mountCard({
      prompt: { kind: 'task_resume', title: 'Ship the release', previousState: 'failed' },
      raw: longText,
    })
    await wrapper.get('.injected-card-toggle').trigger('click')
    expect(wrapper.get('.injected-card-body > p').text())
      .toBe('The previous attempt ended as failed.')
    const prose = wrapper.get('.injected-card-prose')
    expect(prose.attributes('tabindex')).toBe('0')
    expect(prose.attributes('role')).toBe('region')
    expect(prose.attributes('aria-label')).toBe('Injected request')
  })

  it('renders the actions slot while collapsed, and the cause when expanded', async () => {
    const prompt = errorNoticePrompt('Error: connection refused')
    const wrapper = mount(InjectedPromptCard, {
      props: { prompt, raw: 'Error: connection refused' },
      slots: { actions: '<button class="retry-btn">Retry</button>' },
      global: { stubs: { RouterLink: RouterLinkStub } },
    })
    expect(wrapper.find('.injected-card-body').exists()).toBe(false)
    expect(wrapper.get('.injected-card-actions .retry-btn').text()).toBe('Retry')
    expect(wrapper.get('.injected-card-hint').text()).toBe('connection refused')
    await wrapper.get('.injected-card-toggle').trigger('click')
    expect(wrapper.get('.injected-card-note').text()).toBe((prompt as { copy: string }).copy)
    expect(wrapper.get('.injected-card-prose').attributes('aria-label')).toBe('Error message')
    expect(wrapper.find('.injected-card-raw-toggle').exists()).toBe(false)
    expect(wrapper.find('.retry-btn').exists()).toBe(true)
  })

  it('draws no actions row without the slot', () => {
    const wrapper = mountCard({ prompt: runPrompt, raw: '' })
    expect(wrapper.find('.injected-card-actions').exists()).toBe(false)
  })

  it('announces only an error card\'s hint', () => {
    const err = mountCard({ prompt: errorNoticePrompt('Error: connection refused'), raw: '' })
    expect(err.get('.injected-card-hint').attributes('role')).toBe('status')
    const run = mountCard({ prompt: runPrompt, raw: '' })
    expect(run.get('.injected-card-hint').attributes('role')).toBeUndefined()
  })
})

describe('InjectedPromptCard handover', () => {
  const handover: InjectedPrompt = {
    kind: 'handover',
    from: 'opencode',
    to: 'Claude',
    sent: '<provider-handover>\nUser: hi\n</provider-handover>',
  }

  it('renders the handover collapsed with its label and route', async () => {
    const wrapper = mountCard({ prompt: handover, raw: 'Handed over from opencode to Claude.' })
    const card = wrapper.get('.injected-card')
    expect(card.classes()).toContain('injected-card--handover')
    expect(card.attributes('aria-label')).toBe('Handed over')
    const toggle = wrapper.get('.injected-card-toggle')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    expect(toggle.text()).toContain('Handed over')
    expect(toggle.text()).toContain('· opencode → Claude')
    expect(wrapper.find('.injected-card-body').exists()).toBe(false)
  })

  it('shows a note and the sent pack behind a named disclosure when expanded', async () => {
    const wrapper = mountCard({ prompt: handover, raw: '' })
    await wrapper.get('.injected-card-toggle').trigger('click')
    expect(wrapper.get('.injected-card-note').text()).toContain('fresh session')
    const details = wrapper.get('details.injected-card-original')
    expect(details.attributes('open')).toBeUndefined()
    expect(wrapper.get('details.injected-card-original summary').text()).toBe('Show what the agent received')
    const region = wrapper.get('details.injected-card-original pre.injected-card-raw')
    expect(region.text()).toBe(handover.kind === 'handover' ? handover.sent : '')
    expect(region.attributes('tabindex')).toBe('0')
    expect(region.attributes('role')).toBe('region')
    expect(region.attributes('aria-label')).toBe('What the agent received')
  })

  it('explains why replay omits the handover context and offers no disclosure', async () => {
    const wrapper = mountCard({ prompt: { ...handover, sent: '' }, raw: 'Handed over from opencode to Claude.' })
    await wrapper.get('.injected-card-toggle').trigger('click')
    expect(wrapper.get('.injected-card-note').text()).toBe('For privacy, chat history omits the context sent to the new agent.')
    expect(wrapper.find('details.injected-card-original').exists()).toBe(false)
    expect(wrapper.find('.injected-card-raw-toggle').exists()).toBe(false)
  })

  it('draws no full-prompt toggle', async () => {
    const wrapper = mountCard({ prompt: handover, raw: 'Handed over from opencode to Claude.' })
    await wrapper.get('.injected-card-toggle').trigger('click')
    expect(wrapper.find('.injected-card-raw-toggle').exists()).toBe(false)
  })
})
