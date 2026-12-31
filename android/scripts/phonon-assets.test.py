"""Offline packaging checks: python3 android/scripts/phonon-assets.test.py"""
import hashlib
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().with_name("phonon-assets.sh")
ROOT = SCRIPT.parents[2]
SWIFT = (ROOT / "mac/Phonon/Sources/CiaoPhonon/Assets.swift").read_text()
PINS = dict(re.findall(r'"([^"]+)": "([a-f0-9]{64})"', SWIFT))


class Packaging(unittest.TestCase):
    def test_apple_parity(self):
        script = SCRIPT.read_text()
        self.assertEqual(len(PINS), 5)
        for key in ("model", "voice"):
            url = re.search(rf'static let {key} = "([^"]+)"', SWIFT)[1]
            self.assertIn(f"{key}={url}\n", script)
        license_bytes = (ROOT / "mac/Phonon/LICENSE-voices").read_bytes()
        expected = {**PINS, "LICENSE-voices": hashlib.sha256(license_bytes).hexdigest()}
        self.assertEqual(dict(re.findall(r"^asset (\S+) (\S+)", script, re.M)), expected)

    def test_cache_and_integrity(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            env = dict(os.environ, HOME=directory, XDG_CACHE_HOME=directory,
                       PATH=f"{directory}:{os.environ['PATH']}")
            output = home / "output assets"
            script = home / "android/scripts/phonon-assets.sh"
            script.parent.mkdir(parents=True)
            (home / "mac").symlink_to(ROOT / "mac")
            # Use each URL basename as the small fixture body.
            text = SCRIPT.read_text()
            for name, digest in PINS.items():
                body = "dME3IWyZBvmh1n1q.safetensors" if "/" in name else name
                text = text.replace(digest, hashlib.sha256(body.encode()).hexdigest())
            script.write_text(text)
            curl = home / "curl"
            curl.write_text("""#!/bin/sh
while [ "$1" != --output ]; do shift; done
printf %s "${3##*/}" > "$2"
""")
            curl.chmod(0o755)
            command = ["sh", script, output]
            subprocess.run(command, env=env, check=True)
            self.assertEqual({str(p.relative_to(output)) for p in output.rglob("*") if p.is_file()},
                             {f"phonon/{n}" for n in PINS if n != "LICENSE"} |
                             {"ThirdPartyLicenses/LICENSE-phonon", "ThirdPartyLicenses/LICENSE-voices", "toby.sha256"})
            manifest = (output / "toby.sha256").read_text().splitlines()
            self.assertEqual(len(manifest), 4)
            for entry in manifest:
                digest, name = entry.split()
                self.assertEqual(digest, hashlib.sha256((output / "phonon" / name).read_bytes()).hexdigest())
            config = output / "phonon/config.json"
            config.write_text("bad output")
            curl.write_text("#!/bin/sh\nexit 1\n")
            subprocess.run(command, env=env, check=True)
            self.assertEqual(config.read_text(), "config.json")
            config.unlink()
            cache = next(home.glob("**/Phonon-*/config.json"))
            cache.write_text("bad cache")
            curl.write_text("#!/bin/sh\nexit 0\n")  # Empty response with successful exit.
            result = subprocess.run(command, env=env, capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(b"SHA-256 mismatch", result.stderr)
            self.assertFalse(config.exists())
            self.assertEqual(cache.read_text(), "bad cache")
            self.assertFalse(list(cache.parent.glob(".download.*")))


if __name__ == "__main__":
    unittest.main()
