"""Offline packaging smoke test after cargo fetch; no compiler, Xcode or models."""

import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


MAC = Path(__file__).resolve().parents[1]


class PackagingTests(unittest.TestCase):
    def test_decoder_packaging(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            tools = root / ".cargo/bin"
            tools.mkdir(parents=True)
            # Keep the real cargo tree and metadata, replacing only compilation,
            # the app binary linkage probe and the Swift model provisioner.
            for name, body in {
                "cargo": 'if [ "$1" != build ]; then exec "$REAL_CARGO" "$@"; fi',
                "nm": 'echo "00000000 T _toby_start"',
                "xcrun": 'for output do :; done\nprintf \'#!/bin/sh\\nmkdir -p "$1"\\n\' > "$output"\nchmod +x "$output"',
            }.items():
                path = tools / name
                path.write_text("#!/bin/sh\nset -eu\n" + body + "\n")
                path.chmod(0o755)
            env = dict(os.environ, HOME=temp, REAL_CARGO=shutil.which("cargo") or "",
                       CARGO_HOME=os.environ.get("CARGO_HOME", str(Path.home() / ".cargo")),
                       RUSTUP_HOME=os.environ.get("RUSTUP_HOME", str(Path.home() / ".rustup")))
            (root / ".build/toby").mkdir(parents=True)
            for item in ("scripts/phonon.sh", "scripts/rust_notices.py", "Phonon/Cargo.toml",
                         "Phonon/Cargo.lock", "Phonon/src/lib.rs", "Phonon/LICENSE-voices"):
                (root / item).parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(MAC / item, root / item)
            notices = root / "Phonon/RustNotices.txt"
            expected = (MAC / "Phonon/RustNotices.txt").read_bytes()
            contents = root / "Mac Test.app/Contents"
            app = root / "iOS Test.app"
            for resources, args in [
                (contents / "Resources", ["embed", contents, "CiaobotMac"]),
                (app, ["ios", app / "Phonon"]),
            ]:
                command = ["sh", root / "scripts/phonon.sh", *args]
                installed = resources / "ThirdPartyLicenses/RustNotices.txt"
                notices.write_bytes(expected[:-1])
                result = subprocess.run(command, env=env, capture_output=True, text=True)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("stale RustNotices.txt", result.stderr)
                self.assertFalse(installed.exists())
                notices.write_bytes(expected)
                subprocess.run(command, env=env, check=True)
                self.assertEqual(installed.read_bytes(), expected)


if __name__ == "__main__":
    unittest.main()
