"""Opt-in macOS guided upgrade rehearsal. Run with an independent Python 3.12 -I.

Needs a GUI session, uv, node/npm, network for the pinned builds, and local
release tags. Never run the app or install a login item. Only a random test
job is bootstrapped, by path, from outside the account's LaunchAgents folder.
The disposable engine uses HEAD's real bundle plus working-tree Python changes.
"""

from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import os
import plistlib
import re
import secrets
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
SYSTEM = "/usr/bin:/bin:/usr/sbin:/sbin"
DOMAIN = f"gui/{os.getuid()}"
NOTE = Path("memory-vault/personal/Projects/Rehearsal.md")
MOVED = Path("personal/memory-vault/Projects/Rehearsal.md")
CONTENT = b"# Rehearsal\n\nPreserve this untracked note.\n"


def check(ok, message):
    if not ok:
        raise RuntimeError(message)


def build(root, version, backend_tree, shared, revision):
    """All git exports, packaging, downloads and caches live in the scratch tree."""
    def run(*args, cwd=root):
        return subprocess.check_output(args, cwd=cwd, timeout=3600, text=True).strip()

    print(f"Installing v{version} in scratch", flush=True)
    old = root / "old"
    old.mkdir()
    archive = root / "old.tar"
    run("git", "-C", REPO, "archive", "-o", archive, f"refs/tags/v{version}")
    run("tar", "-xf", archive, cwd=old)
    run("uv", "sync", "--frozen", "--no-dev", "--no-editable", "--managed-python",
        "--python", "3.12", cwd=old)
    python = old / ".venv/bin/python"
    check(python.resolve(strict=True).is_relative_to(root), "Non-disposable Python")

    bundle = root / "Ciaobot.app/Contents/Resources/engine"
    bundle.parent.mkdir(parents=True)
    if shared.is_dir():
        shutil.copytree(shared, bundle, symlinks=True)
        return python, bundle / "bin/ciao"
    print("Building the Mac engine from a clean scratch clone", flush=True)
    clone = root / "source"
    if revision:
        check(re.fullmatch("[0-9a-f]{40}", revision) and backend_tree, "Pin both commit and backend tree")
        run("git", "init", "-q", clone)
        run("git", "fetch", "--depth=1", REPO, revision, cwd=clone)
        run("git", "checkout", "--detach", revision, cwd=clone)
    else:
        run("git", "clone", "--no-local", "--depth=1", "--single-branch", REPO, clone)
    commit = run("git", "rev-parse", "HEAD", cwd=clone)
    tree = run("git", "rev-parse", "HEAD:ciao", cwd=clone)
    print(f"Scratch commit {commit}, ciao tree {tree}", flush=True)
    check(not backend_tree or tree == backend_tree, "Scratch clone backend differs from pin")
    cache = root / "cache"
    cache.mkdir(mode=0o700)
    dest = root / "assembled"
    builder = (python, "-I", "-S", "mac/scripts/engine_build.py")
    for attempt in range(3):
        result = subprocess.run([*builder, "--cache", cache, "--destination", dest],
                                cwd=clone, timeout=3600, stderr=subprocess.PIPE, text=True)
        if not result.returncode:
            break
        print(result.stderr, file=sys.stderr)
        if "artifact fetch failed" not in result.stderr or attempt == 2:
            result.check_returncode()
    (dest / "engine").rename(bundle)
    run(*builder, "--verify", bundle, dest / "assembly-receipt.json", cwd=clone)
    site = bundle / "lib/python3.12/site-packages"
    # engine_build exports committed sources only. Overlay exactly the pending
    # backend changes without staging, committing or importing the checkout.
    changed = added = ""
    if not backend_tree:
        changed = run("git", "diff", "--name-only", commit, "--", "ciao", cwd=REPO)
        added = run("git", "ls-files", "--others", "--exclude-standard", "--", "ciao", cwd=REPO)
    digest = hashlib.sha256()
    for name in sorted(set(changed.splitlines() + added.splitlines())):
        if not name.endswith(".py"):
            continue
        src, dst = REPO / name, site / name
        check(src.resolve().is_relative_to(REPO / "ciao") and dst.resolve().is_relative_to(site),
              "Unexpected overlay path")
        if src.is_file():
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dst)
            digest.update(name.encode() + b"\0" + hashlib.sha256(dst.read_bytes()).digest())
        else:
            dst.unlink()
        print(f"Overlay: {name}", flush=True)
    if not backend_tree:
        print(f"Backend changes SHA-256: {digest.hexdigest()}", flush=True)
    # 2.x removed PWA_HOST for configured installs. Keep this rehearsal off
    # the LAN by changing only the scratch copy's bind default.
    config = site / "ciao/config.py"
    source = config.read_text()
    default = 'pwa_host: str = "0.0.0.0"'
    check(source.count(default) == 1, "Cannot enforce local-only app engine")
    config.write_text(source.replace(default, 'pwa_host: str = "127.0.0.1"'))
    shutil.copytree(bundle, shared, symlinks=True)
    return python, bundle / "bin/ciao"


def launchctl(*args):
    return subprocess.run(["/bin/launchctl", *args], capture_output=True, text=True, timeout=15)


def wait_ready(port, *, job=None, child=None):
    deadline = time.monotonic() + 90
    while time.monotonic() < deadline:
        if child is not None:
            check(child.poll() is None, f"Bundled engine exited: {child.returncode}")
            pid = child.pid
        else:
            status = launchctl("print", job)
            match = re.search(r"(?m)^\s*pid = (\d+)$", status.stdout)
            if not match:
                check("last exit code =" not in status.stdout and "last terminating signal =" not in status.stdout,
                      "Test job exited before readiness")
                time.sleep(.25)
                continue
            pid = int(match[1])
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
        try:
            connection.request("GET", "/api/startup-status")
            payload = json.loads(connection.getresponse().read(65536))
            if payload.get("overall_ready") is True:
                check(payload.get("pid", pid) == pid, "Unexpected listener")
                print(f"Ready: {payload['version']} pid={pid} port={port}", flush=True)
                return payload["version"], pid
        except (OSError, http.client.HTTPException, ValueError):
            pass
        finally:
            connection.close()
        time.sleep(.25)
    raise RuntimeError("Engine did not become ready")


def rehearse(root, version, backend_tree, shared, revision):
    home, workspace, tmp = root / "home", root / "workspace", root / "tmp"
    agents, runtime = home / "Library/LaunchAgents", workspace / ".runtime"
    state = home / "Library/Application Support/Ciaobot/engine"
    for path in (agents, runtime, tmp, root / "memory", root / "bin"):
        path.mkdir(parents=True)
    env = {
        "HOME": str(home), "CFFIXED_USER_HOME": str(home), "TMPDIR": str(tmp),
        "PATH": SYSTEM, "LANG": "en_US.UTF-8", "CIAO_WORKSPACE": str(workspace),
        "CIAO_RUNTIME_ROOT": str(runtime), "CIAO_MEMORY_DIR": str(root / "memory"),
        "CIAO_LAUNCH_AGENTS_DIR": str(agents),
    }
    os.environ.clear()
    os.environ.update(env, PATH=f"/opt/homebrew/bin:/usr/local/bin:{SYSTEM}")
    os.chdir(root)
    python, launcher = build(root, version, backend_tree, shared, revision)
    os.environ.update(env)
    check(launcher.resolve(strict=True).is_relative_to(root), "Unsafe launcher")
    with socket.socket() as reservation:
        reservation.bind(("127.0.0.1", 0))
        port = reservation.getsockname()[1]
    check(port > 1024 and port != 8443, "Unsafe test port")
    env.update(CIAO_PORT=str(port), PWA_PORT=str(port))
    label = "test.ciaobot.rehearsal." + secrets.token_hex(16)
    job = f"{DOMAIN}/{label}"
    plist = agents / f"{label}.plist"
    print(f"Test job: {job}", flush=True)
    check(launchctl("print", job).returncode == 113, "Cannot establish test job absence")
    (workspace / NOTE).parent.mkdir(parents=True)
    (workspace / NOTE).write_bytes(CONTENT)
    (runtime / "workspaces.json").write_text('[{"name":"personal","vault_root":"personal"}]')
    (runtime / "app_settings.json").write_text('{"pwa_host":"127.0.0.1"}')
    password = secrets.token_urlsafe(32)
    (workspace / ".env").write_text(
        f"PWA_PORT={port}\nPWA_HOST=127.0.0.1\nPWA_AUTH_TOKEN={password}\n"
        f"CIAO_MEMORY_DIR={root / 'memory'}\nCIAO_VAULT_ROOT=memory-vault\n"
    )
    # The old engine attempts a git snapshot and re-root at startup. Rehearse
    # the real refusal on a Mac without git; no test commits or provider calls.
    profile = root / "service.sb"
    profile.write_text(f"""(version 1)
(allow default)
(deny file-read*)
(allow file-read* (literal "/") (subpath "{root}") (subpath "/System") (subpath "/usr")
 (subpath "/bin") (subpath "/sbin") (subpath "/dev") (subpath "/private/etc")
 (subpath "/Library/Apple") (subpath "/private/var/db/timezone"))
(allow file-read-metadata)
(deny file-write*)
(allow file-write* (subpath "{root}") (literal "/dev/null"))
(deny process-exec (literal "/usr/bin/git") (literal "/usr/bin/open")
 (literal "/usr/bin/security") (literal "/bin/launchctl"))
(deny network-outbound)
(allow network-outbound (remote ip "localhost:*"))
""")
    sandbox = ["/usr/bin/sandbox-exec", "-f", str(profile)]
    subprocess.run([*sandbox, python, "-I", "-c", "import ciao, ssl, asyncio; print(ciao.__version__)"],
                   check=True, env=env, cwd=workspace, timeout=15)
    # launchd can supply ambient environment variables. Scrub again at exec.
    wrapper = root / "bin/ciao"
    command = ["/usr/bin/env", "-i", *(f"{k}={v}" for k, v in env.items()),
               *sandbox, str(python), "-I", "-m", "ciao"]
    wrapper.write_text("#!/bin/sh\nexec " + shlex.join(command) + ' "$@"\n')
    wrapper.chmod(0o700)
    definition = plistlib.dumps({
        "Label": label, "ProgramArguments": [str(wrapper), "run"], "RunAtLoad": True,
        "WorkingDirectory": str(workspace), "EnvironmentVariables": env, "Umask": 0o077,
        "StandardOutPath": str(root / "legacy.out"), "StandardErrorPath": str(root / "legacy.err"),
    })
    plist.write_bytes(definition)
    sha = hashlib.sha256(definition).hexdigest()
    scope = ["--label", label, "--launch-agents-dir", str(agents)]

    def takeover(verb, *arguments, refusal=None):
        args = [str(launcher), "mac-takeover", verb, "--json", *arguments]
        if verb in {"plan", "apply"}:
            args.extend(scope)
        result = subprocess.run(args, env=env, cwd=root, capture_output=True, text=True, timeout=180)
        check(result.stdout, f"{verb} returned no JSON (exit {result.returncode})")
        info = json.loads(result.stdout)
        if refusal:
            check(result.returncode == 3 and info.get("reason") == refusal, f"Expected {refusal}")
        else:
            check(result.returncode == 0 and info.get("ok", verb == "plan"),
                  f"{verb}: {info.get('reason')} {info.get('advice') or info.get('message', '')}")
        return info

    def upgrade():
        actual, pid = wait_ready(port, job=job)
        check(actual == version and (workspace / NOTE).read_bytes() == CONTENT, "Wrong legacy fixture")
        plan = takeover("plan")
        expected = dict(action="takeover", label=label, plist_sha256=sha, workspace=str(workspace),
                        runtime_root=str(runtime), port=port, old_version=version, old_running=True)
        check(expected.items() <= plan.items() and plan.get("upgrade_token"), "Unexpected plan")
        args = ["--expect-sha256", sha]
        takeover("apply", *args, refusal="upgrade_confirmation_required")
        check(wait_ready(port, job=job)[1] == pid and plist.read_bytes() == definition,
              "Unconfirmed apply disturbed the service")
        applied = takeover("apply", *args, "--upgrade-token", plan["upgrade_token"])
        key = applied["id"]
        check(re.fullmatch("[a-zA-Z0-9-]{1,64}", key) and applied["state"] == "pointer_written",
              "Incomplete takeover")
        entry = state / "takeover" / key
        check(not plist.exists() and launchctl("print", job).returncode == 113, "Legacy service remains")
        check((entry / plist.name).read_bytes() == definition, "Plist backup mismatch")
        backup = entry / "workspace-backup"
        check((backup / "original" / NOTE).read_bytes() == CONTENT, "Original note missing in backup")
        check((backup / "seal.json").read_bytes() == (entry / "workspace-seal.json").read_bytes(),
              "Backup seals differ")
        check((workspace / MOVED).read_bytes() == CONTENT and not (workspace / NOTE).exists(),
              "Note did not migrate")
        for receipt in ("workspace-rooting", "logs-split"):
            path = runtime / "migration" / f"{receipt}.json"
            check(json.loads(path.read_text())["status"] == "migrated", f"Missing {receipt} migration")
        print("Verified consent, LaunchAgent removal, backups and migration", flush=True)
        return key

    try:
        check(launchctl("bootstrap", DOMAIN, str(plist)).returncode == 0, "Test bootstrap failed")
        first = upgrade()
        (workspace / MOVED).write_bytes(b"Simulated failed boot\n")
        takeover("rollback", "--id", first)
        check(plist.read_bytes() == definition and not (state / "workspace.json").exists(),
              "Rollback failed to restore service ownership")
        check((workspace / NOTE).read_bytes() == CONTENT and not (workspace / MOVED).exists(),
              "Rollback failed to restore workspace")
        print("Rollback restored original service definition and vault", flush=True)
        second = upgrade()
        check(first != second, "Rollback journal reused")
        read_fd, write_fd = os.pipe()
        with os.fdopen(read_fd, "rb") as ready, os.fdopen(write_fd, "wb") as writer, \
                (root / "app.log").open("wb") as log:
            child = subprocess.Popen(
                [*sandbox, launcher, "run", "--app-engine", "--app-engine-ready-fd", str(write_fd)],
                env=env, cwd=workspace, pass_fds=(write_fd,), stdout=log, stderr=log, start_new_session=True,
            )
            try:
                writer.close()
                app_version, pid = wait_ready(port, child=child)
                os.set_blocking(read_fd, False)
                check(app_version.startswith("2.") and json.loads(ready.readline())["pid"] == pid,
                      "Unexpected app engine readiness frame")
                check(not takeover("finish", "--id", second)["trash"], "Unexpected cleanup targets")
                takeover("finish", "--id", second, "--done")
                journal = state / "takeover" / second / "journal.json"
                check(json.loads(journal.read_text())["state"] == "finished", "Journal still open")
                check((workspace / MOVED).read_bytes() == CONTENT, "Note changed after app startup")
            finally:
                if child.poll() is None:
                    child.terminate()
                    try:
                        child.wait(timeout=20)
                    except subprocess.TimeoutExpired:
                        child.kill()
                        child.wait(timeout=10)
    except Exception:
        for name in ("legacy.err", "app.log"):
            path = root / name
            if path.is_file():
                for line in path.read_text(errors="replace").splitlines()[-40:]:
                    if re.search(r"Error:|Exception:|Permission denied|Operation not permitted|ERROR", line):
                        print(line.replace(password, "[redacted]")[:300], file=sys.stderr)
        raise
    finally:
        if launchctl("print", job).returncode != 113:
            launchctl("bootout", job)
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline and launchctl("print", job).returncode != 113:
                time.sleep(.25)
        check(launchctl("print", job).returncode == 113, f"Verify cleanup of {job}")
        print(f"Confirmed unloaded: {job}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--legacy", choices=("1.6.1", "1.9.0", "1.10.0"), nargs="+")
    parser.add_argument("--backend-tree", help="Require this exact HEAD:ciao tree and disable overlays")
    parser.add_argument("--revision", help="Full commit ID to fetch with --backend-tree")
    args = parser.parse_args()
    check(sys.platform == "darwin" and os.getuid() != 0 and sys.flags.isolated, "Use Python -I as a Mac user")
    os.umask(0o077)
    def interrupt(signum, frame):
        raise KeyboardInterrupt

    for sig in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, interrupt)
    with tempfile.TemporaryDirectory(prefix="ciao-rehearsal-") as folder:
        try:
            base = Path(folder).resolve()
            for version in args.legacy or ["1.9.0"]:
                with tempfile.TemporaryDirectory(dir=base) as case:
                    try:
                        rehearse(Path(case), version, args.backend_tree, base / "bundle", args.revision)
                    finally:
                        os.chdir(base)
        finally:
            os.chdir("/")
    print("PASS: rollback, fresh takeover, bundled engine finish and cleanup")


if __name__ == "__main__":
    main()
