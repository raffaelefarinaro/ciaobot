"""In-frame chat and comment bridge for HTML artifact previews.

An artifact renders in a sandboxed iframe (opaque origin, ``allow-scripts``,
no same-origin access). The PWA parent cannot reach into that document, and
the document cannot reach the parent — except through ``postMessage``, which
works across origins in both directions.

This module holds the small script injected into every artifact response by
``workspace_html`` (see ``inject_bridge``). The script runs inside the frame
and is a thin agent: it reports selections and clicks and paints highlights,
while the PWA page owns the Comment button, the composer and the keyboard.
That split is Ghostwriter's (``app/web/static/frame.js``), and it is what makes
an artifact comment look and behave like a Markdown one: the button is the
page's own ``.fv-comment-trigger``, not a second pill drawn inside the frame.

- It watches ``selectionchange`` and reports each distinct non-empty selection
  once as ``action: 'selection'`` — the anchor (a CSS selector path plus
  character offsets into that element's text, and the quote) and the box of
  the selection's end in frame-viewport coordinates — and ``'selection-cleared'``
  when it collapses. It re-reports on scroll so the page's button follows.
  It re-reports on resize too, since the panel around the frame can change.
- While a selection is reported, a printable keystroke or a paste inside the
  frame is swallowed and posted as ``action: 'type'``: the page's
  type-to-comment listener lives on the page's document and never sees keys
  typed into the frame, so the frame has to forward them. Forwarding is
  one-shot: after it the reported selection is spent, and only the keys that
  follow before the page answers (``ciao:clear-selection`` or
  ``ciao:comments-busy``) are forwarded too, so a fast typist's next letters
  reach the composer instead of the artifact. While the page says it is busy
  (a composer is open) no key or paste is taken. Pasted files are never
  forwarded, only text.
- Alt-clicking any element still posts ``action: 'compose'`` for the element
  itself rather than its text.
- It re-applies durable comment highlights on request: the parent sends a
  ``ciao:apply-comments`` message after the frame loads or the comment list
  changes. Text highlights are painted with the CSS Custom Highlight API, which
  leaves the document's DOM alone; wrapping text in ``<mark>`` is only the
  fallback for an engine without it, and even then never inside table
  structure (a ``<mark>`` directly under a ``<tr>`` renders as an extra cell).
  The fallback stays because the API is recent: Safari only has it from 17.2,
  and iOS 16/17.0-17.1 Safari and older desktop-shell webviews still open
  artifacts.
  A whole-element anchor outlines the element instead — the node it points at
  (an SVG shape, a chart bar) may have no text to wrap at all.
- A click on a highlight is consumed (the highlight can sit inside a link or
  a button, whose default action would otherwise fire too) and opens one
  comment. Painted ranges are not elements, so clicks are hit-tested against
  the client rects of one sub-range per text node: a range that contains
  whole elements reports their full border boxes, which would turn a click
  anywhere in a commented paragraph or cell into a comment. Clicks on form
  controls, buttons and editable regions are never taken. Several comments can
  share one spot, so repeated clicks walk the list. ``::highlight`` cannot set
  a cursor, so a throttled mousemove runs the same hit-test to show a pointer.
- It posts ``action: 'ready'`` once the DOM is parsed. That is the handshake
  the parent waits for before its first highlight push: the script itself runs
  from ``<head>``, so anything pushed earlier would query a tree with no
  ``<body>`` and silently match nothing.

Handshake: the compose half (selection reports, typing and Alt+Click) is inert
until the parent posts ``ciao:comments-enable`` or any ``ciao:apply-comments``.
Swallowing keystrokes for a page that is not listening would break typing in
the artifact for nothing, so the bridge stays quiet until a parent has proved
it is listening. Highlight re-application is unaffected: it only ever acts on
comments the parent itself sent. ``ciao:clear-selection`` drops the native
selection once the page has opened its composer.

``window.ciao`` is available synchronously to authored scripts. Its chat
messages use plain ``type`` envelopes independent of the comment handshake.
Progress comes from the parent window. Managed artifacts accept data only
on the MessageChannel established by their first ``onUpdate`` subscription.

Trust model: authored scripts can forge any message. The parent must validate
the sending frame and payload and own authorization for navigation and chat actions. Comment
messages can only open a composer for review. Pasted files are not forwarded (the
page would upload them as comment images with no user action) and why ``type``
text is capped. The bridge makes no network requests
(impossible under the artifact CSP anyway) and touches nothing but the
highlights it owns.
"""

from __future__ import annotations

import hashlib
import re

# Marker attribute on the injected script tag; also the idempotency check.
_BRIDGE_MARKER = "data-ciao-artifact-bridge"

_LEADING_TRIVIA = re.compile(r"\s+|<!--.*?-->", re.DOTALL)
_OPENING_TAGS = tuple(
    re.compile(rf"""<{name}(?=[\s/>])(?:[^'">]|"[^"]*"|'[^']*')*>""", re.IGNORECASE)
    for name in ("!doctype", "html", "(?:head|body)")
)

# Plain ES5: the frame is a WKWebView/Chromium webview, but nothing here needs
# anything newer, and older webviews in the desktop shell are a real audience.
BRIDGE_SCRIPT = r"""(function () {
  if (window.__ciaoArtifactBridge) return
  window.__ciaoArtifactBridge = true

  var template = document.currentScript && document.currentScript.getAttribute('data-template')
  var stateTemplate = template || (document.currentScript && document.currentScript.getAttribute('data-state-template'))
  var statePort = null
  var stateRequested = false
  var stateListeners = []
  var pendingState
  var restoredState

  // The host offers a port once, on the frame's first load. No request or
  // storage access until authored code opts in. Keep only the latest early edit.
  function requestState() {
    if (!statePort || stateRequested || !stateTemplate) return
    stateRequested = true
    statePort.postMessage({ type: 'open', url: location.href.split('#')[0], template: stateTemplate })
  }

  listen(window, function (event) {
    if (statePort || event.source !== window.parent || !event.data ||
        event.data.type !== 'ciao:state-port' || !event.ports[0]) return
    statePort = event.ports[0]
    statePort.onmessage = function (reply) {
      if (!reply.data || reply.data.type !== 'restore' || restoredState !== undefined) return
      if (pendingState !== undefined) {
        statePort.postMessage({ type: 'save', value: pendingState })
        restoredState = pendingState
        pendingState = undefined
      } else {
        restoredState = reply.data.value
      }
      stateListeners.slice().forEach(function (callback) { callback(restoredState) })
    }
    if (stateListeners.length || pendingState !== undefined) requestState()
  })
  var updates = null
  function listen(target, callback) {
    target.addEventListener('message', callback)
    return function () { target.removeEventListener('message', callback) }
  }

  function isUpdate(payload) {
    return payload && payload.type === 'ciao:update' &&
      Object.prototype.hasOwnProperty.call(payload, 'data')
  }

  window.ciao = {
    answer: function (actionId, revision, answers) {
      window.parent.postMessage({ type: 'ciao:answer', actionId: actionId, revision: revision, answers: answers }, '*')
    },
    choices: function (actionId, revision) {
      window.parent.postMessage({ type: 'ciao:choices', actionId: actionId, revision: revision }, '*')
    },
    saveState: function (value) {
      if (value === undefined) return
      try {
        if (restoredState === undefined) {
          pendingState = structuredClone(value)
          requestState()
        } else {
          statePort.postMessage({ type: 'save', value: value })
          restoredState = value
        }
      } catch (e) { /* Non-cloneable input or detached port. */ }
    },
    onState: function (callback) {
      if (typeof callback !== 'function') return function () {}
      stateListeners.push(callback)
      if (restoredState !== undefined) callback(restoredState)
      else requestState()
      return function () {
        var i = stateListeners.indexOf(callback)
        if (i !== -1) stateListeners.splice(i, 1)
      }
    },
    send: function (message, context) {
      window.parent.postMessage({ type: 'ciao:send', message: message, context: context }, '*')
    },
    setContext: function (context) {
      window.parent.postMessage({ type: 'ciao:context', context: context }, '*')
    },
    onUpdate: function (callback) {
      if (!template) return function () {}
      if (!updates) {
        var channel = new MessageChannel()
        var data = document.getElementById('artifact-data')
        updates = channel.port1
        updates.onmessage = function (event) {
          if (isUpdate(event.data) && data) data.textContent = JSON.stringify(event.data.data)
        }
        window.parent.postMessage({ type: 'ciao:subscribe', template: template }, '*', [channel.port2])
      }
      return listen(updates, function (event) {
        if (isUpdate(event.data)) callback(event.data.data)
      })
    },
    onProgress: function (callback) {
      return listen(window, function (event) {
        var payload = event.data
        if (event.source === window.parent && payload && payload.type === 'ciao:progress' &&
            typeof payload.status === 'string') callback(payload.status)
      })
    }
  }

  // Fallback-only: text highlights are <mark> elements just when the engine
  // has no CSS Custom Highlight API (see paintRanges).
  var MARK_CLASS = 'ciao-comment-mark'
  // Name of the CSS highlight registered for text comments.
  var HIGHLIGHT_NAME = 'ciao-comment'
  // Whole-element anchors cannot be a highlight around text: the case they
  // exist for is a node with no text at all (an SVG shape, a chart bar). They
  // are an outline on the element itself instead, so they stay visible and
  // clickable.
  var EL_CLASS = 'ciao-comment-el'
  // Space-separated: several comments can anchor to the same whole element,
  // and storing only the last one left the earlier ones unclickable.
  var ID_ATTR = 'data-ciao-comment-id'
  // Which id the next click on this anchor should open (see nextId).
  var CURSOR_ATTR = 'data-ciao-comment-cursor'
  var MAX_QUOTE = 500
  var MAX_SELECTOR = 400
  // A text node directly under one of these is table structure, not cell
  // content: a <mark> there becomes an anonymous table cell and shifts the
  // row by a column.
  var TABLE_STRUCTURE = /^(TABLE|THEAD|TBODY|TFOOT|TR|COLGROUP)$/
  // One user-perceived printable character: a single UTF-16 unit or one
  // surrogate pair (what Array.from(key).length === 1 accepts on the page).
  var ONE_CHAR = /^(?:[\uD800-\uDBFF][\uDC00-\uDFFF]|[\s\S])$/
  // Longest text a `type` message carries (a paste): the composer is the
  // destination, and forged messages should not be able to stuff it.
  var MAX_TYPE_TEXT = 10000
  // Never take a click or show the comment cursor over these: they are the
  // artifact's own controls, and a comment highlight must not disable them.
  var CONTROLS = 'input, textarea, select, button, [contenteditable=""], [contenteditable="true"]'
  // Marks the root while the pointer is over a painted text highlight
  // (::highlight cannot set a cursor).
  var HOVER_CLASS = 'ciao-comment-hover'

  function hasHighlightApi() {
    return !!(window.CSS && window.CSS.highlights && typeof window.Highlight === 'function')
  }

  var css = document.createElement('style')
  css.setAttribute('data-ciao-bridge-style', '')
  css.textContent =
    'mark.' + MARK_CLASS + '{background:rgba(251,146,60,.28);color:inherit;' +
    'border-radius:2px;cursor:pointer;box-decoration-break:clone;-webkit-box-decoration-break:clone}' +
    '.' + EL_CLASS + '{outline:2px solid rgba(251,146,60,.85);outline-offset:1px;cursor:pointer}' +
    'html.' + HOVER_CLASS + ',html.' + HOVER_CLASS + ' *{cursor:pointer!important}' +
    // Last, and alone: an engine that cannot parse the pseudo-element drops
    // just this rule.
    '::highlight(' + HIGHLIGHT_NAME + '){background-color:rgba(251,146,60,.28)}'
  ;(document.head || document.documentElement).appendChild(css)

  function post(payload) {
    payload.frame = 'ciao-artifact'
    try { window.parent.postMessage(payload, '*') } catch (e) { /* parent gone */ }
  }

  function clampLen(value, max) {
    if (typeof value !== 'string') return ''
    return value.length > max ? value.slice(0, max) : value
  }

  // ── Anchor building ─────────────────────────────────────────────────
  // A stable-enough CSS path: tag + nth-of-type from the element up to body.
  // Not resilient to structural rewrites of the artifact — the quoted text is
  // the durable part of the anchor for the model; the selector only has to
  // re-find the highlight until the next revision reloads the frame.
  // Length-bounded by whole segments. A deep tree with long tag names
  // (`figcaption:nth-of-type(12) > ` is 29 chars) overruns MAX_SELECTOR well
  // inside the 16-level walk, and clamping the joined string cut a segment in
  // half: `document.querySelector` then either threw or matched some other
  // element, so the comment was stored with a permanently unresolvable anchor
  // and no error anywhere. Dropping outer ancestors instead keeps the selector
  // valid — less specific, which the quote check in `resolveSpan` covers.
  function cssPath(el) {
    var parts = []
    var length = 0
    var node = el
    var depth = 0
    var anchored = false
    while (node && node.nodeType === 1 && node !== document.body && depth < 16) {
      var tag = node.tagName.toLowerCase()
      var index = 1
      var sib = node.previousElementSibling
      while (sib) {
        if (sib.tagName === node.tagName) index++
        sib = sib.previousElementSibling
      }
      var segment = tag + ':nth-of-type(' + index + ')'
      var cost = segment.length + (parts.length ? 3 : 0)
      if (length + cost > MAX_SELECTOR) break
      parts.unshift(segment)
      length += cost
      node = node.parentElement
      depth++
    }
    // Anchor the path at body: an unanchored '>' chain matches the same
    // tag/index shape anywhere in the document, and a body-level anchor
    // element (a selection spanning two top-level blocks) would otherwise
    // produce an empty selector.
    if (node === document.body && length + (parts.length ? 7 : 4) <= MAX_SELECTOR) {
      parts.unshift('body')
      anchored = true
    }
    return anchored || parts.length ? parts.join(' > ') : ''
  }

  // A path that provably resolves back to the element it describes, else the
  // nearest ancestor whose path does, else ''.
  //
  // cssPath is length-bounded, and once it drops outer ancestors the remaining
  // '>' chain matches the same tag/index shape ANYWHERE in the document. For a
  // text comment that was survivable — applyComments re-finds the quote inside
  // whatever it matched. For a whole-element anchor it was not: that branch
  // never calls resolveSpan, so the outline landed on the first element in
  // document order with the same inner shape, which in any repeated structure
  // (cards, table rows) is a DIFFERENT element, and the comment opened from
  // somewhere the user never clicked with nothing to detect it.
  //
  // Walking up trades precision for correctness: an ancestor's path is shorter,
  // so it fits whole and identifies one element. The quote still pins a text
  // comment inside it, and an element outline covers the right region instead
  // of the wrong element.
  function verifiedPath(el) {
    var node = el
    var hops = 0
    while (node && node.nodeType === 1 && node !== document.body && hops < 6) {
      var path = cssPath(node)
      if (path) {
        var found = null
        try { found = document.querySelector(path) } catch (err) { found = null }
        if (found === node) return path
      }
      node = node.parentElement
      hops++
    }
    return ''
  }

  // Character offset of (node, offset) within element's full text content.
  function textOffset(el, node, offset) {
    var r = document.createRange()
    r.selectNodeContents(el)
    try { r.setEnd(node, offset) } catch (e) { return null }
    return r.toString().length
  }

  function elementOf(node) {
    if (!node) return null
    return node.nodeType === 1 ? node : node.parentElement
  }

  function collapse(value) {
    return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  }

  function selectionAnchor(sel) {
    var range = sel.getRangeAt(0)
    // The anchor element must contain BOTH endpoints. Anchoring to the start
    // container's parent breaks any selection that crosses an element
    // boundary: setEnd with a node outside that element collapses the range
    // instead of throwing, so the stored end offset is meaningless and
    // reapplication highlights only the first fragment.
    var el = elementOf(range.commonAncestorContainer)
    if (!el) return null
    var quote = clampLen(collapse(sel.toString()), MAX_QUOTE)
    if (!quote) return null
    var selector = verifiedPath(el)
    if (!selector) return null
    return {
      selector: selector,
      quote: quote,
      startOffset: textOffset(el, range.startContainer, range.startOffset),
      endOffset: textOffset(el, range.endContainer, range.endOffset),
      elementTag: el.tagName.toLowerCase()
    }
  }

  function rectsOf(range) {
    try { return range.getClientRects ? range.getClientRects() : [] } catch (e) { return [] }
  }

  // The box of the selection's END, where the cursor lands after a drag —
  // the page puts its Comment button there, as it does for Markdown.
  function endBox(range) {
    var rects = rectsOf(range)
    var r = rects.length ? rects[rects.length - 1] : range.getBoundingClientRect()
    if (!r || (!r.width && !r.height)) return null
    return {
      top: Math.round(r.top),
      left: Math.round(r.left),
      bottom: Math.round(r.bottom),
      right: Math.round(r.right)
    }
  }

  // ── Selection reporting ─────────────────────────────────────────────
  // Compose stays off until a parent proves it is listening (see Handshake in
  // artifact_bridge.py). Either message flips it, so an integrated parent
  // needs no extra call — ``ciao:apply-comments`` already proves someone is
  // on the line.
  var enabled = false
  // The selection last reported to the page ('' when none), and its anchor.
  var reportedKey = ''
  var current = null
  var selectTimer = null
  var scrollQueued = false
  // The painted draft outlives the native selection. Keep its final text
  // range (or fallback mark) until the parent replaces the highlights.
  var draftEnd = null
  // The page has a composer open: take no keys or pastes at all.
  var busy = false
  // A key was just forwarded and the page has not answered yet: keep
  // forwarding printable keys so a fast typist's next letters reach the
  // composer instead of the artifact.
  var burst = false

  function clearReported() {
    current = null
    if (!reportedKey) return
    reportedKey = ''
    post({ type: 'ciao:artifact-comment', action: 'selection-cleared' })
  }

  // Report the live selection. Each distinct selection goes out once; `moved`
  // re-sends the current one with a fresh box (the frame scrolled or resized
  // under it).
  function reportSelection(moved) {
    if (!enabled) return
    var sel = window.getSelection()
    if (!sel || sel.isCollapsed || sel.rangeCount === 0 || sel.toString().trim() === '') {
      clearReported()
      return
    }
    var box = endBox(sel.getRangeAt(0))
    var anchor = box ? selectionAnchor(sel) : null
    if (!anchor) {
      clearReported()
      return
    }
    var key = anchor.selector + '|' + anchor.startOffset + '|' + anchor.endOffset
    if (key === reportedKey && !moved) return
    reportedKey = key
    current = anchor
    post({
      type: 'ciao:artifact-comment',
      action: 'selection',
      selector: anchor.selector,
      quote: anchor.quote,
      startOffset: anchor.startOffset,
      endOffset: anchor.endOffset,
      elementTag: anchor.elementTag,
      rect: box
    })
  }

  // Settle a pending selectionchange now. A keystroke can follow a new
  // selection inside the debounce, and must not open a comment on the old one.
  function flushSelection() {
    if (!selectTimer) return
    clearTimeout(selectTimer)
    selectTimer = null
    reportSelection(false)
  }

  // Forget the selection without telling the page (it asked, or it already
  // took the selection with a forwarded key).
  function dropSelection() {
    if (selectTimer) { clearTimeout(selectTimer); selectTimer = null }
    reportedKey = ''
    current = null
  }

  document.addEventListener('selectionchange', function () {
    if (!enabled) return
    if (selectTimer) clearTimeout(selectTimer)
    selectTimer = setTimeout(function () {
      selectTimer = null
      reportSelection(false)
    }, 150)
  })

  // The page's button sits at the selection's end box, so re-report when that
  // box moves: a scroll (capture, so the artifact's own scrollers count) or a
  // resize of the frame (the panel around it was dragged, the window resized).
  function onMoved() {
    if ((!reportedKey && !draftEnd) || scrollQueued) return
    scrollQueued = true
    var run = function () {
      scrollQueued = false
      if (reportedKey) reportSelection(true)
      if (draftEnd) {
        var box = endBox(draftEnd)
        if (box) post({ type: 'ciao:artifact-comment', action: 'draft-moved', rect: box })
      }
    }
    if (window.requestAnimationFrame) window.requestAnimationFrame(run)
    else setTimeout(run, 16)
  }
  window.addEventListener('scroll', onMoved, true)
  window.addEventListener('resize', onMoved)

  // ── Type-to-comment ─────────────────────────────────────────────────
  // The page's type-to-comment listens on the page's document; keys typed
  // with focus in this frame never reach it. With a reported selection, the
  // first printable key or a paste is forwarded instead, and swallowed so it
  // does not also act on the artifact. On window, capturing, so the
  // artifact's own handlers never see a key that became a comment.
  function inControl(target) {
    var el = elementOf(target)
    if (!el) return false
    if (el.isContentEditable) return true
    return !!(el.closest && el.closest(CONTROLS))
  }

  function forward(e, text) {
    e.preventDefault()
    if (e.stopImmediatePropagation) e.stopImmediatePropagation()
    else e.stopPropagation()
    // One-shot: the selection is the page's now. Keys that follow before the
    // page answers are part of the same comment (see burst).
    dropSelection()
    burst = true
    post({ type: 'ciao:artifact-comment', action: 'type', text: clampLen(text, MAX_TYPE_TEXT) })
  }

  window.addEventListener('keydown', function (e) {
    if (!enabled || busy || inControl(e.target)) return
    // Same rule as the page's isTypeThrough: one printable character, no
    // modifier (Cmd/Ctrl+V arrives as a paste), not space, not mid-IME
    // (Safari reports a composing key as keyCode 229 without isComposing).
    if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing || e.keyCode === 229) return
    var key = e.key
    if (typeof key !== 'string' || key === ' ' || !ONE_CHAR.test(key)) return
    if (!burst) {
      flushSelection()
      if (!current) return
    }
    forward(e, key)
  }, true)

  // Text only. Forwarding pasted files would have the page upload them as
  // comment images with no user action, and a forged message could do the same.
  window.addEventListener('paste', function (e) {
    if (!enabled || busy || inControl(e.target)) return
    if (!burst) {
      flushSelection()
      if (!current) return
    }
    var data = e.clipboardData
    if (!data) return
    var text = data.getData('text/plain') || ''
    if (!text.trim()) return
    forward(e, text)
  }, true)

  // ── Clicks ──────────────────────────────────────────────────────────
  // Never let a link replace the preview, including synthetic and modified
  // clicks. Local fragments stay in the document. Comment handling below
  // gets first refusal before we offer a destination to the parent.
  function linkHref(e) {
    var el = elementOf(e.target)
    var link = el && el.closest('a[href], area[href]')
    return link ? link.getAttribute('href').trim() : null
  }
  function blockNavigation(e) {
    var href = linkHref(e)
    if (href !== null && href.charAt(0) !== '#') e.preventDefault()
  }
  window.addEventListener('click', blockNavigation, true)
  window.addEventListener('auxclick', blockNavigation, true)

  // Alt+Click comments the element itself (for non-text things: a chart node,
  // an SVG shape, a table cell the user cannot easily select). A plain click
  // on a highlight opens its comment.
  document.addEventListener('click', function (e) {
    if (!enabled) return
    if (e.altKey) {
      var el = elementOf(e.target)
      if (!el || el === document.body) return
      var selector = verifiedPath(el)
      if (!selector) return
      e.preventDefault()
      e.stopPropagation()
      var rect = el.getBoundingClientRect()
      // The quote is empty for a textless node — that is the case this path
      // exists for. Reapplication outlines the element, so an empty quote
      // still gets a visible, clickable anchor.
      post({
        type: 'ciao:artifact-comment',
        action: 'compose',
        selector: selector,
        quote: clampLen(collapse(el.textContent), 200),
        startOffset: 0,
        endOffset: el.textContent ? el.textContent.length : 0,
        elementTag: el.tagName.toLowerCase(),
        wholeElement: true,
        x: Math.round(rect.left),
        y: Math.round(rect.bottom)
      })
      return
    }
    // The artifact's own controls keep working under a highlight.
    if (inControl(e.target)) return
    var anchor = e.target && e.target.closest
      ? e.target.closest('mark.' + MARK_CLASS + ', .' + EL_CLASS)
      : null
    var id = ''
    var box = null
    if (anchor) {
      id = nextId(anchor)
      box = anchor.getBoundingClientRect()
    } else {
      // A drag that ends over a highlight is a selection, not a click on it.
      var sel = window.getSelection()
      if (sel && !sel.isCollapsed) return
      var hit = hitTest(e.clientX, e.clientY, true)
      if (hit) {
        id = hit.id
        box = hit.rect
      }
    }
    if (!id) return
    // Consume it. A highlight can sit inside a link, and letting the click
    // through would navigate the frame out from under the comment the user
    // was opening.
    e.preventDefault()
    e.stopPropagation()
    post({
      type: 'ciao:artifact-comment',
      action: 'open',
      id: id,
      x: Math.round(box.left),
      y: Math.round(box.bottom)
    })
  }, true)

  document.addEventListener('click', function (e) {
    if (!e.isTrusted || e.cancelBubble || e.button !== 0 || e.altKey ||
        e.ctrlKey || e.metaKey || e.shiftKey || inControl(e.target)) return
    var href = linkHref(e)
    if (!href || href.charAt(0) === '#' || href.length > 8192) return
    var sel = window.getSelection()
    if (sel && !sel.isCollapsed) return
    post({ type: 'ciao:artifact-link', href: href })
  }, true)

  // ::highlight cannot set a cursor, so show the pointer by hit-testing the
  // painted ranges as the mouse moves, at most once a frame.
  var hoverQueued = false
  var hoverPoint = null
  document.addEventListener('mousemove', function (e) {
    if (!painted.length && !hoverOn) return
    hoverPoint = { x: e.clientX, y: e.clientY, target: e.target }
    if (hoverQueued) return
    hoverQueued = true
    var run = function () {
      hoverQueued = false
      var p = hoverPoint
      var on = !!(p && enabled && !inControl(p.target) && hitTest(p.x, p.y, false))
      setHover(on)
    }
    if (window.requestAnimationFrame) window.requestAnimationFrame(run)
    else setTimeout(run, 16)
  })

  var hoverOn = false
  function setHover(on) {
    if (on === hoverOn) return
    hoverOn = on
    setClass(document.documentElement, HOVER_CLASS, on)
  }

  // Which comment a click on this anchor opens. An anchor usually holds one
  // id, but several whole-element comments can share one element, so the ids
  // are a list and repeated clicks walk it — otherwise every comment but the
  // last would have no clickable anchor at all.
  function nextId(anchor) {
    var ids = idsOf(anchor)
    if (!ids.length) return ''
    var cursor = parseInt(anchor.getAttribute(CURSOR_ATTR) || '0', 10)
    if (!(cursor >= 0) || cursor >= ids.length) cursor = 0
    anchor.setAttribute(CURSOR_ATTR, String((cursor + 1) % ids.length))
    return ids[cursor]
  }

  function idsOf(el) {
    var raw = (el.getAttribute(ID_ATTR) || '').split(/\s+/)
    var out = []
    for (var i = 0; i < raw.length; i++) {
      if (raw[i]) out.push(raw[i])
    }
    return out
  }

  // Painted text ranges ({ id, ranges }) — not elements, so a click finds
  // them by geometry. `ranges` holds one sub-range per text node: a range
  // that contains whole elements reports their full border boxes from
  // getClientRects, which would make every pixel of a commented paragraph or
  // cell (and every button in it) open the comment. The draft is painted but
  // not listed: it has no stored comment to open. Overlapping comments all
  // hit; repeated clicks on the same spot walk them, like nextId does for an
  // element.
  var painted = []
  var hitCursor = { key: '', next: 0 }

  function hitTest(x, y, advance) {
    if (typeof x !== 'number' || typeof y !== 'number') return null
    var hits = []
    for (var i = 0; i < painted.length; i++) {
      var rect = hitRanges(painted[i].ranges, x, y)
      if (rect) hits.push({ id: painted[i].id, rect: rect })
    }
    if (!hits.length) return null
    if (!advance) return hits[0]
    var ids = []
    for (var k = 0; k < hits.length; k++) ids.push(hits[k].id)
    var key = ids.join(' ')
    if (key !== hitCursor.key) hitCursor = { key: key, next: 0 }
    var pick = hits[hitCursor.next % hits.length]
    hitCursor.next = (hitCursor.next + 1) % hits.length
    return pick
  }

  function hitRanges(ranges, x, y) {
    for (var i = 0; i < ranges.length; i++) {
      var rects = rectsOf(ranges[i])
      for (var j = 0; j < rects.length; j++) {
        var r = rects[j]
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return r
      }
    }
    return null
  }

  // ── Highlight (re)application ───────────────────────────────────────
  function setClass(el, name, on) {
    if (el.classList) {
      if (on) el.classList.add(name)
      else el.classList.remove(name)
      return
    }
    // SVG elements in old webviews: className is an SVGAnimatedString, so the
    // attribute is the only writable path.
    var current = (el.getAttribute('class') || '').split(/\s+/)
    var kept = []
    for (var i = 0; i < current.length; i++) {
      if (current[i] && current[i] !== name) kept.push(current[i])
    }
    if (on) kept.push(name)
    el.setAttribute('class', kept.join(' '))
  }

  function clearMarks() {
    painted = []
    setHover(false)
    if (hasHighlightApi()) window.CSS.highlights['delete'](HIGHLIGHT_NAME)
    var marks = document.querySelectorAll('mark.' + MARK_CLASS)
    for (var i = 0; i < marks.length; i++) {
      var m = marks[i]
      var parent = m.parentNode
      if (!parent) continue
      parent.replaceChild(document.createTextNode(m.textContent || ''), m)
      parent.normalize()
    }
    var outlined = document.querySelectorAll('.' + EL_CLASS)
    for (var j = 0; j < outlined.length; j++) {
      setClass(outlined[j], EL_CLASS, false)
      outlined[j].removeAttribute(ID_ATTR)
      outlined[j].removeAttribute(CURSOR_ATTR)
    }
  }

  // A Range over [start, end) of el's text content, or null.
  // [start, end) of el's text content as one Range per text node it touches,
  // whitespace-only nodes left out. Painted together they look like one
  // highlight, and each reports only its own line boxes to getClientRects, so
  // hit-testing never sees the border box of an element the span contains.
  function textRanges(el, start, end) {
    var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null)
    var out = []
    var pos = 0
    var node
    while ((node = walker.nextNode())) {
      var len = node.nodeValue ? node.nodeValue.length : 0
      var nodeEnd = pos + len
      if (nodeEnd > start && pos < end && /\S/.test(node.nodeValue || '')) {
        var range = document.createRange()
        range.setStart(node, Math.max(0, start - pos))
        range.setEnd(node, Math.min(len, end - pos))
        if (!range.collapsed) out.push(range)
      }
      pos = nodeEnd
      if (pos >= end) break
    }
    return out
  }

  // Whether the <mark> fallback may wrap this text node. Whitespace between
  // blocks has nothing to show, and a text node that is table structure (the
  // indentation between <th>s, say) turns its <mark> into a phantom cell.
  function markable(node) {
    if (!node.nodeValue || !/\S/.test(node.nodeValue)) return false
    var parent = node.parentNode
    return !(parent && parent.nodeType === 1 && TABLE_STRUCTURE.test(parent.nodeName.toUpperCase()))
  }

  // Fallback only: wrap [start, end) of el's text content in one mark per
  // markable text node touched.
  function wrapRange(el, start, end, id) {
    var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null)
    var pos = 0
    var node
    var touched = []
    while ((node = walker.nextNode())) {
      var len = node.nodeValue ? node.nodeValue.length : 0
      var nodeEnd = pos + len
      if (nodeEnd > start && pos < end && markable(node)) touched.push({ node: node, pos: pos, len: len })
      pos = nodeEnd
      if (pos >= end) break
    }
    for (var i = touched.length - 1; i >= 0; i--) {
      var t = touched[i]
      var text = t.node.nodeValue || ''
      var from = Math.max(0, start - t.pos)
      var to = Math.min(text.length, end - t.pos)
      if (to <= from) continue
      var mark = document.createElement('mark')
      mark.className = MARK_CLASS
      mark.setAttribute(ID_ATTR, id)
      var mid = document.createTextNode(text.slice(from, to))
      mark.appendChild(mid)
      var parent = t.node.parentNode
      if (!parent) continue
      parent.replaceChild(mark, t.node)
      if (!id && !draftEnd) draftEnd = mark
      if (from > 0) parent.insertBefore(document.createTextNode(text.slice(0, from)), mark)
      if (to < text.length) parent.insertBefore(document.createTextNode(text.slice(to)), mark.nextSibling)
    }
  }

  // Locate the quote in el's raw text content. Quotes are stored
  // whitespace-collapsed, but textContent keeps the document's newlines and
  // indentation, so a plain indexOf misses every multi-line selection.
  function findQuote(text, quote, start) {
    if (!quote) return null
    var pattern = quote.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+')
    var re = new RegExp(pattern, 'g')
    // An edit can shift offsets without changing the selected element.
    // Prefer the nearest occurrence when the same text appears twice.
    var best = null
    var m
    while ((m = re.exec(text))) {
      if (!best || Math.abs(m.index - start) < Math.abs(best.start - start)) {
        best = { start: m.index, end: m.index + m[0].length }
      }
      if (m.index >= start) break
    }
    return best
  }

  // Prefer the stored offsets, but only when the text still sitting there is
  // the quoted text — otherwise the document moved under the anchor and the
  // quote search is the better guess.
  function resolveSpan(text, c) {
    var start = typeof c.startOffset === 'number' ? c.startOffset : -1
    var end = typeof c.endOffset === 'number' ? c.endOffset : -1
    if (start >= 0 && end > start && start < text.length) {
      var stop = Math.min(end, text.length)
      var here = collapse(text.slice(start, stop))
      var quote = collapse(c.quote)
      // A selection longer than MAX_QUOTE is stored quote-truncated while the
      // offsets still span the whole thing, so the equality below can never
      // hold for it and it fell through to `findQuote` — which matches the
      // 500-char prefix and highlighted under half of what the user picked.
      // A quote sitting at the cap is the truncated case; accept the offsets
      // when the stored prefix is still what is there.
      //
      // Measured on the STORED quote, before collapse(): the cap slice can
      // land on a space and collapse() trims, so a truncated 500-char quote
      // comes back 499 here and this test missed it — with roughly one space
      // per five or six characters of prose, about one long selection in six
      // still highlighted only its stored prefix.
      var stored = typeof c.quote === 'string' ? c.quote : ''
      var truncated = stored.length >= MAX_QUOTE
      if (here === quote || (truncated && here.indexOf(quote) === 0)) {
        return { start: start, end: stop }
      }
    }
    return findQuote(text, collapse(c.quote), start)
  }

  function applyComments(comments) {
    draftEnd = null
    clearMarks()
    if (!comments || !comments.length) return
    var api = hasHighlightApi()
    var highlight = api ? new window.Highlight() : null
    var paintedAny = false
    for (var i = 0; i < comments.length; i++) {
      var c = comments[i]
      if (!c || !c.selector) continue
      var el = null
      try { el = document.querySelector(c.selector) } catch (e) { el = null }
      if (!el) continue
      // The open draft is painted like any comment, but it has no stored
      // comment to open, so it never takes a click.
      var id = c.draft ? '' : String(c.id)
      // Whole-element anchors outline the element rather than painting text:
      // the case they exist for (an SVG shape, a chart bar) has no text to
      // paint, and an empty quote must still leave something clickable.
      if (c.wholeElement) {
        setClass(el, EL_CLASS, true)
        // Append: two comments can anchor to the same element, and replacing
        // the attribute left the first one with nothing to click.
        var have = idsOf(el)
        if (id) have.push(id)
        el.setAttribute(ID_ATTR, have.join(' '))
        el.removeAttribute(CURSOR_ATTR)
        continue
      }
      if (!c.quote) continue
      var span = resolveSpan(el.textContent || '', c)
      if (!span || span.end <= span.start) continue
      if (api) {
        var ranges = textRanges(el, span.start, span.end)
        for (var r = 0; r < ranges.length; r++) highlight.add(ranges[r])
        if (ranges.length) paintedAny = true
        if (ranges.length && id) painted.push({ id: id, ranges: ranges })
        if (ranges.length && c.draft) draftEnd = ranges[ranges.length - 1]
      } else {
        wrapRange(el, span.start, span.end, id)
      }
    }
    if (api && paintedAny) window.CSS.highlights.set(HIGHLIGHT_NAME, highlight)
  }

  window.addEventListener('message', function (e) {
    var data = e.data
    if (!data || data.frame !== 'ciao-artifact') return
    if (data.type === 'ciao:comments-enable') { enabled = true; return }
    if (data.type === 'ciao:comments-disable') {
      draftEnd = null
      clearReported()
      burst = false
      enabled = false
      return
    }
    if (data.type === 'ciao:clear-selection') {
      // The page opened its composer on the reported selection; drop the
      // native one so the draft highlight shows and no stale report lingers.
      // The page has answered, so a forwarded burst is over too.
      dropSelection()
      burst = false
      var sel = window.getSelection()
      if (sel) sel.removeAllRanges()
      return
    }
    if (data.type === 'ciao:comments-busy') {
      // A composer is open on the page: keys belong to it, not to comments.
      busy = !!data.busy
      burst = false
      return
    }
    if (data.type !== 'ciao:apply-comments') return
    enabled = true
    applyComments(data.comments)
  })

  // The bridge is injected into <head>, so the document is still parsing here.
  // Announcing readiness now would have the parent push its highlights at a
  // tree with no <body> yet, and every selector would miss. Wait for the DOM.
  function announceReady() {
    post({ type: 'ciao:artifact-comment', action: 'ready' })
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', announceReady)
  } else {
    announceReady()
  }
})()"""

# Real newlines around the script (a plain f-string, so ``\n`` is a newline and
# not a literal backslash): without them a trailing ``//`` line comment in the
# script would swallow the closing tag.
BRIDGE_TAG = f"<script {_BRIDGE_MARKER}>\n{BRIDGE_SCRIPT}\n</script>"


def inject_managed_bridge(html: str) -> tuple[str, str]:
    """Hash the store render including inlined images, omitting only the JSON.

    ArtifactStore._render prepends the data script and escapes every '<' in
    its contents. Insert immediately after it, before any authored markup.
    """
    opener = '<script type="application/json" id="artifact-data">'
    start = html.index(opener) + len(opener)
    end = html.index("</script>", start)
    template = hashlib.sha256((html[:start] + html[end:]).encode()).hexdigest()
    idx = end + len("</script>")
    tag = BRIDGE_TAG.replace(_BRIDGE_MARKER, f'{_BRIDGE_MARKER} data-template="{template}"', 1)
    return html[:idx] + tag + html[idx:], template


def inject_bridge(html: str) -> str:
    """Return ``html`` with the bridge script injected.

    Walk only the document prefix. Searching ahead for ``<body>`` can miss
    scripts in an implicit head or insert the bridge inside a script string.

    Never prepend to a document that starts with a doctype: a ``<script>``
    ahead of the doctype makes the parser ignore it and render the artifact in
    quirks mode — a different box model, ``line-height``, and percentage
    heights than the same file got before injection existed. Bare fragments
    (no doctype, no structural tags) are still prepended, which is what they
    want and costs nothing.

    An artifact that somehow already carries the marker is returned unchanged.
    """
    if f"<script {_BRIDGE_MARKER}" in html:
        return html
    idx = int(html.startswith("\ufeff"))
    for pattern in _OPENING_TAGS:
        while trivia := _LEADING_TRIVIA.match(html, idx):
            idx = trivia.end()
        match = pattern.match(html, idx)
        if match:
            idx = match.end()
    # The host verifies the complete GET body with only this attribute
    # removed. Include the bridge itself so authored lookalikes cannot
    # exclude arbitrary script from the fingerprint.
    digest = hashlib.sha256((html[:idx] + BRIDGE_TAG + html[idx:]).encode()).hexdigest()
    tag = BRIDGE_TAG.replace(_BRIDGE_MARKER, f'{_BRIDGE_MARKER} data-state-template="{digest}"', 1)
    return html[:idx] + tag + html[idx:]
