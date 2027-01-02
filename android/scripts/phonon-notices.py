"""Package the reviewed Android subset of the shared decoder's runtime notices."""
from pathlib import Path
import hashlib
import sys

repo = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(repo / "mac/scripts"))
import rust_notices

rust_notices.ROOT = repo / "android/phonon"
rust_notices.TARGETS = ("aarch64-linux-android", "x86_64-linux-android")
notices = rust_notices.generate()
if hashlib.sha256(notices).hexdigest() != "9c927e13d16be1899be670edabe38ff82ffa9ad2b5b76030937d3e3bdaeab356":
    raise SystemExit("Android Phonon dependencies changed; review notices before updating the digest")
destination = Path(sys.argv[1]) / "ThirdPartyLicenses/RustNotices.txt"
destination.parent.mkdir(parents=True, exist_ok=True)
destination.write_bytes(notices)
