# The browser terminal

## What the terminal is

- **A shell in the app, running on the engine's machine.** The terminal panel drives a real shell on the computer Ciaobot runs on, under the account the engine runs as, and streams its bytes to the browser. Nothing runs in the browser.
- **It is the user's shell, not the agent's.** The agent's own tools are governed by the CLI's permission mode. The terminal panel is a separate surface that the user opens; the agent cannot drive it or bypass permissions through it, and there is no `ciao terminal` command.
- **It is not sandboxed and not confined.** The shell is the engine account's own shell, with the engine's environment minus secrets (this applies to the terminal only: credential variables such as `*_TOKEN` and `*_API_KEY` are removed from the shell, while the agent's own processes keep the engine's environment). It is not restricted to the workspace folder, and it can reach anything the engine's account can reach. Say so plainly when a user asks whether it is contained.
- **The signed-in session is the terminal's trust boundary.** There is no second prompt: a browser that is signed in and on the engine's own page gets the terminal grant by itself, with no password to re-enter. The grant still binds the browser and still expires on its own 15-minute deadline, and a password change still ends every grant — but the grant no longer proves that anyone knows the password. **The consequence:** a workspace that denies the agent `Bash` no longer has a host-shell boundary, because a signed-in browser is enough to reach a shell on the engine. Do not tell a user that the terminal is behind a second lock.
- **A session belongs to one chat or one project.** The shell opens in a folder the engine resolves for that target: the repository (the chat's code-mode worktree, else the project's linked repository) or the workspace's agent root. When both exist the user picks one — the panel shows **Repository** and **Workspace** buttons — and otherwise the one that exists is used. The caller names a target and at most which of those two locations, never a folder, a path or a command.
- **Every chat and every project has a way in, and a repository is not required.** Chat details has a **Terminal** row in its **Open** section and a project page carries a **Terminal** section; neither sits inside the repository's, so a chat or a project with no linked folder still has one. The project's button is **Open in Terminal** and the chat's row is **Terminal**; either one opens the panel and adopts a running shell, or starts one when there is none. A chat or project with a linked repository asks first whether to open it in the workspace or the repository; **+** asks the same question for each further shell.
- **The panel follows the chat.** Switching to another chat hides it, as the pinned file does; coming back shows it again if it was open, and leaves it closed if it was closed. Hiding never ends the shell.
- **The shell** is `$SHELL`, or `/bin/sh` if unset, started as an interactive login shell in a real pty.

## Using the terminal

- **Collapse** folds the terminal into its header while the session stays open. Use **Expand** to see it again.

- **Where will my command run?** Check the host in the header. **Help** shows the full starting folder path, the warning about the engine account's unsandboxed access and keyboard shortcuts. Type `pwd` to check the current folder after changing directories.
- **How do I type on a phone?** Tap the prompt. The row below it includes Tab, Ctrl+C, Up, Down and Enter. Tap **More** for Esc, Left, Right and Ctrl+D. On a physical keyboard, Shift+Tab returns to the panel controls.
- **How do I paste?** **Paste** opens an editable field. If the browser allows clipboard access, the text appears there automatically. Otherwise paste into the field yourself. Pasting directly on the terminal also opens the field. Review it before choosing **Insert**. **Line breaks can run commands immediately, even a single newline at the end.** Cancel sends nothing.
- **How do I free a session slot?** Select the tab. Confirm **End** to stop the shell and discard its output, or **Remove** to discard an exited shell's output. Both kinds count toward the four-session limit. **Close** leaves a running shell available for reconnection.
- **How do I reconnect?** If input pauses after a connection loss, **Retry** reconnects to the same session. **Take over** gives this device control and disconnects the previous controller. If you see **Previous session unavailable**, choose a folder to start a fresh shell.

## When to use it, and when not to

- **Use it** when the user wants to watch or drive a shell themselves: read a log, run a one-off command, watch a build finish. Point them at **Chat details → Open → Terminal**, or the project page's **Terminal** section and **Open in Terminal** button, and tell them it asks for nothing: the signed-in session is enough.
- **Do not offer it** as a way to give the agent a shell it does not have, since the agent has its own tools under the CLI's permission mode; to read a file, where the file viewer and the pinned panel are the surfaces; or to run something long, which a subagent does and reports back to the chat.
- **Do not confuse it with the native terminal window.** `/api/host/terminal` opens a real terminal *window* on the engine's desktop, and only a browser on the engine's own machine may ask for it. The browser terminal is a panel in the app and works from any device. Two different features with two different sets of rules.
- When a user asks "can you open a terminal for me?", the honest answer is that the agent cannot open the panel's shell: the user opens it from the chat or project they are in. The agent can say which folder it will open in and what the rules are, and provide a command for the user to review and run.

## Asking the user to run a command

- **Multiple commands.** Each distinct command has its own card. Running or dismissing one leaves the others available. Match the completion message to the card ID returned by `request_action`. For dependent steps, verify the first result before requesting the next command.
- **The agent asks; the user runs.** Raise the card with `request_action {action:'command', params:{command:'…', note:'why'}}`, whenever the user must run something you cannot (sudo, an interactive login, a GUI prompt). Never put a secret value in it. The same tool raises the other needs-you cards (`permission_mode`, `device_code`, `system_setting`, `restart`); its description lists their params.
- **Review from Home.** When a single suggested command is all a chat needs, its **Needs you** row can show **Review command →**. Selecting the row opens the suggestion in chat. It doesn’t type or run the command.
- After you choose **Type it in a terminal**, the same row reminds you to review the command and press Enter in the terminal. **Open chat** (a chevron on narrow screens) returns to the chat without running anything.
- **Suggested command — review before running.** The agent wrote the command and the engine has not checked it. **Type it in a terminal** opens this chat’s terminal and types the command at the prompt. The user reviews it there and presses Enter to run it. **Copy** copies it instead, and **Not now** dismisses the open card. A multi-line command is only typed when the shell accepts a bracketed paste; otherwise it is copied.
- **After it ran.** Choosing **I ran it** asks the chat to continue with a note that the command ran. The card never runs the command and never brings the exit status or shell output back into the chat. Check the result with your own tools, and never claim to have seen the output.
- **The plain entry is always there.** **Open in Terminal** works with or without a card, so a card adds a shortcut and is never a gate.
- **The card is transient.** It lives in the running engine only: it is not written into the chat's saved state, the audit log or a backup, it is not copied into a fork or a continued chat, and it is gone after a restart, a new provider session, an archive, a handover, or the user dismissing it. The provider's own transcript may still hold the tool arguments, so never promise that a suggested command leaves no trace anywhere.
- **No secret value goes in the card.** Put placeholders in the command: a real token, key or password belongs in the CLI or in a Settings field, never in a file the chat can read, in the card, or in a reply.

## The HTTP surface

Five routes. All of them carry the same door, in this order: the terminal's own policy, which is this engine's exact origin and HTTPS unless the caller is on the engine's own machine; then the signed session cookie; then a live terminal grant. A refusal never names a credential, and every answer is `no-store`.

- `GET /api/terminal/status` — whether this browser may use the terminal at all: `{available, reason, platform, host, unlock_expires_in, detached_ttl_seconds}`. It reports and it never grants, and it carries no credential.
- `POST /api/terminal/unlock` — no secret, and no body: a request that carries one is `400 bad_request` and one over 4096 bytes is `413`. On success the answer is `{ok: true, expires_in: 900}` and a `Set-Cookie` carrying the grant; the grant itself never appears in the JSON. A request without a signed session is `401`, one from another origin is `403`, and too many live grants is `429 capacity`.
- `GET /api/terminal/sessions?chat_id=…` or `?project_id=…` — the sessions opened for exactly that target, plus `locations`: the folders a new shell may start in, as `[{location: "repo"|"workspace", folder}]`, repo first. The record is `{session_id, folder, cols, rows, seq, attached, exited, exit_code}`: no output bytes and no connection id. Exactly one of the two target keys may be named, and a target that does not exist is a 404 rather than an empty list.
- `POST /api/terminal/sessions` — open a shell, with exactly `{"chat_id": "…"}` or exactly `{"project_id": "…"}` in the body, optionally with `"location": "workspace"` or `"repo"`, and the answer `{session: info}`. Without a location the repository is used when one exists; a location the target does not have is `409 folder_missing`. A body that names a folder, a path or a command is not a body this route accepts.
- `DELETE /api/terminal/sessions/{session_id}` — end the session: the shell is closed and the record removed. Ending a session that is not there is a 404, not a no-op.

The engine keeps at most four terminal sessions at once, and that count includes sessions whose shell has already exited but whose output and status are still on record.

## The socket

`WS /ws/terminal/{session_id}` carries the bytes. The credentials are cookies, the signed session and the `ciao_terminal` grant, and nothing in the query string is one. Every refusal is a close code, never a body.

- **The first frame** is the attach frame, due within five seconds and exactly `{"type": "attach", "offset": <int>, "takeover": <bool>}`. The offset is the absolute count of bytes the client has already consumed, not the index of the last byte, and it must not be in the future.
- **Then the server sends** `ready`, with `session_id`, `folder`, `cols`, `rows`, `seq`, `replay_start` and `truncated`; the replay as `output` frames; and `replay_end`, with `seq` and `truncated`. After that come live `output` frames, and `exit`, with the shell's `code`, when the shell ends. `pong` answers a `ping`, and `error`, with a `reason`, reports a refusal that leaves the socket open.
- **The client sends** `input`, strict base64 and at most 64 KiB decoded; `resize`, with `cols` and `rows`, between 20 and 500 columns and 5 and 200 rows; and `ping`.
- **The close codes** are `4403` for the terminal's own policy, `4401` for a missing or revoked grant, `4404` for a session that is gone, `4409` for a session another connection holds, `4413` for a client that fell behind the replay ring, and `1002` for a frame the protocol does not describe. The app's own socket authorization sits between the policy and the grant check, and answers `4001` for a missing session and `4003` for a foreign origin.

## The rules that matter

- **The engine decides the folder.** The caller names a target (and optionally a location), and `ciao.host_terminal.resolve_folder` resolves it from `folder_choices`. The same resolution decides whether the target exists: 400 for a target that names nothing, 404 for one that does not exist, 409 for one whose folder is gone.
- **One controller per session.** The controller is a random connection id minted per attachment, never a cookie and never a browser. A second connection needs `"takeover": true` and is otherwise closed with `4409`. Two tabs of one browser are two controllers, so the second one cannot silently steal the first one's shell.
- **Takeover is explicit.** Nothing displaces an attachment on its own; the new connection says so in its attach frame, and the old one then finds out with a `4409` of its own.
- **Close and disconnect both detach.** The engine prunes a detached session after fifteen minutes. Output does not extend that deadline.
- **The replay is bounded.** The engine keeps the last 256 KiB of a session's output. An attach whose offset has already been evicted is answered with a truncated snapshot of what is left, and the client resets its renderer and replays from `replay_start`; the bytes that are gone are gone. A live read that fell behind the ring is refused with `4413` rather than answered with a hole in the stream.
- **The grant is a browser credential, never an agent's.** The grant's bearer travels in one host-only, HttpOnly, SameSite=Strict `ciao_terminal` cookie and nowhere else: not in the JSON, not in a URL, not in a log line. The agent cannot read that cookie — it lives in the user's browser, not in the chat's session — cannot mint a grant, and must not treat the terminal API as if it were a `ciao` command. The local HTTP API is the PWA's and the operator's surface, not an in-chat agent's.
- **Interrupting a running program**: the shell is an interactive tty, so Ctrl+C is a byte the line discipline turns into an interrupt for the foreground job.

## What a session says, and what it does not

- **A record says** the folder a session opens in, its window size, the byte position its output has reached, whether somebody is attached, whether the shell has exited and with which code.
- **A record does not say** the output. No record, no refusal message and no log line carries the terminal's bytes, and none carries the connection id that holds a session. The agent cannot read a session's bytes at all, so what the shell prints reaches neither the chat nor the memory pass unless the user pastes it there themselves. Terminal output is the user's screen: do not claim to have seen it, and do not quote it from a record.
- **A refusal says** its reason, and the reasons are a closed vocabulary: `not_found`, `not_controller`, `taken_over`, `capacity`, `invalid_offset`, `invalid_limit`, `slow_consumer`, `invalid_target`, `invalid_size`, `invalid_input`, `spawn_failed`, `closed` and `io_failed`. A frame the protocol does not describe is answered with `bad_frame`, and the socket closes with `1002`.
