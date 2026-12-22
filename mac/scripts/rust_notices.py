"""Regenerate or check Phonon's reviewed redistribution notices without compiling."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess


ROOT = Path(__file__).resolve().parents[1] / "Phonon"
NOTICES = ROOT / "RustNotices.txt"
TARGETS = ("aarch64-apple-darwin", "aarch64-apple-ios")


def cargo(*args):
    return subprocess.check_output(["cargo", *args, "--frozen"], cwd=ROOT, encoding="utf-8")


def runtime(target):
    # Cargo evaluates target predicates and features. Host tools, proc macros and
    # test dependencies can appear in metadata even with --filter-platform.
    tree = cargo("tree", "--target", target, "--edges", "normal,no-proc-macro", "--prefix", "none")
    root, *rows = tree.splitlines()
    if not root.startswith("ciao-toby ") or not rows:
        raise ValueError("Expected the Phonon runtime dependency tree")
    keys = {tuple(row.split()[:2]) for row in rows}
    packages = {}
    metadata = json.loads(cargo("metadata", "--format-version", "1", "--filter-platform", target))
    for package in metadata["packages"]:
        key = package["name"], "v" + package["version"]
        if key in keys:
            if key in packages or not package["license"]:
                raise ValueError(f"Ambiguous or unlicensed dependency: {key}")
            packages[key] = package
    if keys != packages.keys():
        raise ValueError(f"Missing Cargo metadata for {keys - packages.keys()}")
    return packages


# Supplemental notices outside the root licence files. Review on lock changes.
EXTRA = {
    "regex-syntax": ["src/unicode_tables/LICENSE-UNICODE"],
    "tracing-core": ["src/spin/LICENSE"],
}


def supplemental(name, directory):
    for path in EXTRA.get(name, []):
        yield (directory / path).read_text(encoding="utf-8")
    if name == "esaxx-rs":
        for header in ("esa.hxx", "sais.hxx"):
            text = (directory / "src" / header).read_text(encoding="utf-8")
            yield text[:text.index("*/") + 2]
    if name == "libm":
        math = directory / "src/math"
        # Include both SunPro and SunSoft and both forms of the 2004 notice.
        for file in ("atan", "log", "pow", "k_tan", "exp2", "cbrt"):
            text = (math / (file + ".rs")).read_text(encoding="utf-8")
            if file in ("atan", "log", "pow"):
                yield text[:text.index("*/", text.index("is preserved.")) + 2]
            else:
                yield text[:text.index("\n\n")]
    if name in ("fancy-regex", "xn"):
        lines = set()
        for file in (directory / "src").rglob("*.rs"):
            lines.update(re.findall(r"^// (Copyright .+)$", file.read_text(encoding="utf-8"), re.M))
        yield "\n".join(sorted(lines))


def texts(key, packages):
    name, version = key
    directory = Path(packages[key]["manifest_path"]).parent
    prefixes = ("LICENSE", "COPYING", "UNLICENSE", "COPYRIGHT", "NOTICE", "AUTHORS")
    files = sorted(p for p in directory.iterdir() if p.name.upper().startswith(prefixes))
    if not any(p.name.startswith("LICENSE") for p in files):
        # These archives omit the workspace licence. Select the declared Apache
        # option for dasp and xn; pulp supplies the MIT text at the same commit.
        if key in {("dasp_frame", "v0.11.0"), ("dasp_sample", "v0.11.0"), ("xn", "v0.2.16")}:
            if "Apache-2.0" not in packages[key]["license"]:
                raise ValueError(f"Review licence for {name}")
            sibling, filename = ("ahash", "v0.8.17"), "LICENSE-APACHE"
        elif key == ("pulp-wasm-simd-flag", "v0.1.1"):
            sibling, filename = ("pulp", "v0.22.3"), "LICENSE"
            other = Path(packages[sibling]["manifest_path"]).parent
            commits = [json.loads((d / ".cargo_vcs_info.json").read_bytes())["git"]["sha1"]
                       for d in (directory, other)]
            if commits[0] != commits[1]:
                raise ValueError("Review pulp workspace MIT licence")
        else:
            raise ValueError(f"No licence file for {name} {version}")
        files.append(Path(packages[sibling]["manifest_path"]).parent / filename)
    for file in files:
        yield file.read_text(encoding="utf-8")
    yield from supplemental(name, directory)


def generate():
    packages = runtime(TARGETS[0])
    ios = runtime(TARGETS[1])
    if {p["id"] for p in packages.values()} != {p["id"] for p in ios.values()}:
        raise ValueError("Review divergent Mac and iOS runtime dependencies")
    lock = hashlib.sha256((ROOT / "Cargo.lock").read_bytes()).hexdigest()
    lines = ["Phonon Rust dependencies", f"Cargo.lock SHA-256: {lock}", "",
             "dasp_frame, dasp_sample and xn are used under the Apache-2.0 option.",
             "pulp-wasm-simd-flag uses the MIT licence from the same pulp revision.",
             "Numbers refer to the licence texts and additional notices below.", ""]
    numbers = {}
    for key, package in sorted(packages.items()):
        refs = []
        for text in texts(key, packages):
            clean = "\n".join(line.rstrip() for line in text.splitlines()).strip()
            if not clean:
                raise ValueError(f"Empty notice for {key}")
            refs.append(str(numbers.setdefault(clean, len(numbers) + 1)))
        name, version = key
        lines.append(f"{name} {version} | {package['license']} | {', '.join(refs)}")
    for text, number in numbers.items():
        lines.extend(["", f"=== {number} ===", "", text])
    return ("\n".join(lines) + "\n").encode()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write", action="store_true", help="refresh for review after a dependency change")
    args = parser.parse_args()
    expected = generate()
    if args.write:
        NOTICES.write_bytes(expected)
    elif NOTICES.is_symlink() or not NOTICES.is_file() or NOTICES.read_bytes() != expected:
        raise SystemExit("Missing or stale RustNotices.txt; review dependencies and run rust_notices.py --write")
