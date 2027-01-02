"""Check the committed Phonon notices without requiring Rust in backend CI."""

import hashlib
from pathlib import Path
import re
import tomllib


ROOT = Path(__file__).resolve().parents[1] / "mac/Phonon"


def test_reviewed_rust_notices_match_lock_and_cover_runtime() -> None:
    lock = (ROOT / "Cargo.lock").read_bytes()
    packages = tomllib.loads(lock.decode())["package"]
    locked = {f"{p['name']} v{p['version']}" for p in packages}
    text = (ROOT / "RustNotices.txt").read_text(encoding="utf-8")
    index, *sections = re.split(r"^=== (\d+) ===$", text, flags=re.M)
    assert f"Cargo.lock SHA-256: {hashlib.sha256(lock).hexdigest()}" in index
    notices = dict(zip(sections[::2], sections[1::2], strict=True))
    rows = [line.split(" | ") for line in index.splitlines() if " | " in line]
    linked = {}
    for crate, licence, refs in rows:
        assert crate in locked and licence
        assert all(notices[n].strip() for n in refs.split(", "))
        linked[crate] = "\n".join(notices[n] for n in refs.split(", "))
    assert len(linked) == len(rows) == 94
    assert {"ptts v0.10.2", "xn v0.2.17", "bitflags v1.3.2", "bitflags v2.13.2"} <= linked.keys()
    assert "UNICODE, INC. LICENSE AGREEMENT" in linked["regex-syntax v0.8.12"]
    for crate in ("yoke v0.8.4", "zerofrom v0.1.8"):
        assert "UNICODE LICENSE V3" in linked[crate]
        assert "Copyright © 2020-2024 Unicode, Inc." in linked[crate]
    libm = linked["libm v0.2.16"]
    for marker in ("SunSoft", "SunPro", "2004 by Sun Microsystems", "2004 Sun Microsystems, Inc.",
                   "David Schultz", "Redistributions in binary form", "Alexei Sibidanov"):
        assert marker in libm
    assert libm.count("software is freely granted, provided that this notice") == 4
    assert "Mathijs van de Nes" in linked["tracing-core v0.1.37"]
    assert "Yuta Mori" in linked["esaxx-rs v0.1.10"]
    assert "Daisuke Okanohara" in linked["esaxx-rs v0.1.10"]
    assert "Apache License" in linked["xn v0.2.17"]
    assert linked["pulp-wasm-simd-flag v0.1.1"] == linked["pulp v0.22.3"]
