#!/usr/bin/env python3
"""Count what /ciao-upkeep § 7 compares: story coverage and one-off UI.

Read-only. Run from anywhere: python3 skills/ciao-upkeep/references/ui-inventory.py
Lists are leads for a person to judge, not failures.
"""

import re
from collections import Counter
from pathlib import Path

WEB = Path(__file__).resolve().parents[3] / "web/src"
# Rule L1.2 in docs/DESIGN_SYSTEM.md, plus the `danger` modifier.
SANCTIONED = {"btn-primary", "btn-small", "btn-icon", "btn-chip", "danger"}
IMPORT = re.compile(r"""(?:from\s+|import\(\s*)['"](\.[^'"]+\.vue)['"]""")
COMMENT = re.compile(r"/\*.*?\*/|<!--.*?-->", re.S)
STYLE = re.compile(r"<style[^>]*>(.*?)</style>", re.S)
LITERALS = {
    "colour": r"#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\(",
    "font-size": r"font-size:\s*[\d.]+(?:px|rem|em)",
    "border-radius": r"border-radius:\s*[\d.]+(?:px|rem)",
}


def imports(path: Path) -> set[Path]:
    return {(path.parent / target).resolve() for target in IMPORT.findall(path.read_text(encoding="utf-8"))}


def main() -> None:
    components = {path.resolve(): path for path in sorted((WEB / "components").rglob("*.vue"))}
    stories = list(WEB.rglob("*.stories.ts"))
    hosts = list((WEB / "stories").rglob("*.vue"))  # wrappers a story mounts
    direct = set().union(*(imports(path) for path in stories + hosts)) & components.keys()
    reached, queue = set(direct), list(direct)
    while queue:
        for child in (imports(queue.pop()) & components.keys()) - reached:
            reached.add(child)
            queue.append(child)

    print(f"{len(components)} components, {len(stories)} story files")
    print(f"{len(direct)} imported by a story, {len(reached) - len(direct)} only through a parent, "
          f"{len(components) - len(reached)} in no story")
    for path in components:
        if path not in reached:
            print(f"  no story    {components[path].relative_to(WEB)}")
    for path in components:
        if path in reached and path not in direct:
            print(f"  parent only {components[path].relative_to(WEB)}")

    classes: Counter[str] = Counter()
    unnamed = 0
    literals: dict[str, Counter[str]] = {name: Counter() for name in LITERALS}
    for path in components.values():
        source = COMMENT.sub("", path.read_text(encoding="utf-8"))
        name = str(path.relative_to(WEB))
        for tag in re.findall(r"<button\b(?:[^>\"]|\"[^\"]*\")*>", source):
            static = re.search(r'(?<![:\w-])class="([^"]*)"', tag)
            classes.update(set(static.group(1).split()) if static else ())
            unnamed += not static
        css = "\n".join(STYLE.findall(source))
        for kind, pattern in LITERALS.items():
            if count := len(re.findall(pattern, css)):
                literals[kind][name] = count

    other = {name: count for name, count in classes.items() if name not in SANCTIONED}
    print(f"\n{len(other)} button classes outside the sanctioned set, {unnamed} buttons without a fixed class")
    for name, count in sorted(other.items(), key=lambda item: (-item[1], item[0])):
        print(f"  {count:4} {name}")
    for kind, files in literals.items():
        print(f"\n{sum(files.values())} {kind} literals in {len(files)} component styles")
        for name, count in files.most_common(10):
            print(f"  {count:4} {name}")


if __name__ == "__main__":
    main()
