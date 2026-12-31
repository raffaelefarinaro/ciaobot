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
if hashlib.sha256(notices).hexdigest() != "6c30061fcf18914c5f5858364aff67002db92ac84db067acafc79249868e99b6":
    raise SystemExit("Android Phonon dependencies changed; review notices before updating the digest")
destination = Path(sys.argv[1]) / "ThirdPartyLicenses/RustNotices.txt"
destination.parent.mkdir(parents=True, exist_ok=True)
destination.write_bytes(notices)
