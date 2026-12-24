#!/usr/bin/env python3
"""Build the translated website pages from the English ones.

The English pages in site/ are the source. Each language has a catalog in
scripts/site_i18n/<code>.json that maps English text to its translation, and its
pages are written to site/<code>/. Inline tags appear in the text as numbered
placeholders (<1>…</1>, or <1/> for an icon), so links and icons cannot drift.

    python scripts/site_i18n.py            write the pages
    python scripts/site_i18n.py --check    fail when a page is out of date
    python scripts/site_i18n.py --missing it    print the untranslated text

A changed English sentence no longer matches its catalog entry, so both commands
fail until the translation is updated.
"""

from __future__ import annotations

import argparse
import html
import json
import re
import sys
from collections.abc import Callable
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SITE = ROOT / "site"
CATALOGS = Path(__file__).resolve().parent / "site_i18n"
BASE_URL = "https://www.raffaelefarinaro.com/ciaobot/"
PAGES = ("index.html", "features.html")
LANGUAGES = {"en": "English", "it": "Italiano"}
LOCALES = {"en": "en_US", "it": "it_IT"}

_INLINE = frozenset({"a", "b", "code", "em", "q", "span", "strong"})
_ATTRIBUTES = ("aria-label", "alt", "data-label-open", "data-label-close", "data-label-dark", "data-label-light")
_META = re.compile(r'(?:name|property)="(?:description|(?:og|twitter):(?:title|description|image:alt))"')
_TOKEN = re.compile(
    r"(?P<raw><!--.*?--!?>|<!doctype[^>]*>|<script\b.*?</script\b[^>]*>|<style\b.*?</style\b[^>]*>)"
    r"|(?P<icon><svg\b(?![^>]*class=\"diagram\").*?</svg>)"
    r"|(?P<tag></?(?P<name>[a-zA-Z][\w-]*)[^>]*>)"
    r"|(?P<text>[^<]+)",
    re.DOTALL | re.IGNORECASE,
)
_PLACEHOLDER = re.compile(r"<(/?)(\d+)(/?)>")
Translate = Callable[[str], str]


class SiteTranslationError(ValueError):
    """A page or catalog cannot be turned into a translated page."""


def _segment(tokens: list[tuple[str, str, str]], translate: Translate) -> str:
    """Translate one run of text and inline tags, keeping its tags and outer whitespace."""
    source = "".join(value for _, _, value in tokens)
    if not re.search(r"[^\W\d_]", "".join(value for kind, _, value in tokens if kind == "text")):
        return source
    tags: dict[str, str] = {}
    stack: list[int] = []
    key = ""
    number = 0
    for kind, name, value in tokens:
        if kind == "text":
            key += value
        elif kind == "icon":
            number += 1
            tags[f"<{number}/>"] = value
            key += f"<{number}/>"
        elif value.startswith("</"):
            if not stack:
                raise SiteTranslationError(f"unbalanced </{name}> in: {source.strip()[:120]}")
            opened = stack.pop()
            tags[f"</{opened}>"] = value
            key += f"</{opened}>"
        else:
            number += 1
            stack.append(number)
            tags[f"<{number}>"] = value
            key += f"<{number}>"
    if stack:
        raise SiteTranslationError(f"unclosed inline tag in: {source.strip()[:120]}")
    lead = key[: len(key) - len(key.lstrip())]
    tail = key[len(key.rstrip()) :]
    # A run that is one element, such as a menu link, is keyed by its text alone.
    text, before, after = key.strip(), "", ""
    while (match := re.fullmatch(r"<(\d+)>(.*)</\1>", text, re.DOTALL)) and match[2].strip() == match[2]:
        before, text, after = before + f"<{match[1]}>", match[2], f"</{match[1]}>" + after
    first = min((int(found[2]) for found in _PLACEHOLDER.finditer(text)), default=1)
    shift = first - 1

    def renumber(value: str, by: int) -> str:
        return _PLACEHOLDER.sub(lambda m: f"<{m[1]}{int(m[2]) + by}{m[3]}>", value)

    # Line breaks between links are layout, not text.
    asked = re.sub(r"\s+", " ", html.unescape(renumber(text, -shift)))
    answer = translate(asked)
    if sorted(m[0] for m in _PLACEHOLDER.finditer(answer)) != sorted(m[0] for m in _PLACEHOLDER.finditer(asked)):
        raise SiteTranslationError(f"the translation changes the tags of: {asked}")
    parts = re.split(r"(</?\d+/?>)", answer)
    escaped = "".join(part if _PLACEHOLDER.fullmatch(part) else html.escape(part, quote=False) for part in parts)
    result = lead + before + renumber(escaped, shift) + after + tail
    return _PLACEHOLDER.sub(lambda m: tags[m[0]], result)


def translate_page(text: str, translate: Translate) -> str:
    """Return the page with every visible string passed through ``translate``."""

    def attribute(match: re.Match[str]) -> str:
        return f'{match[1]}="{html.escape(translate(html.unescape(match[2])))}"'

    def tag(value: str) -> str:
        if value.startswith("<meta") and _META.search(value):
            return re.sub(r'(content)="([^"]*)"', attribute, value)
        return re.sub(rf'(?<![\w-])({"|".join(_ATTRIBUTES)})="([^"]+)"', attribute, value)

    output: list[str] = []
    run: list[tuple[str, str, str]] = []

    def flush() -> None:
        # Inline tags wrapped around a block, such as a link around a button, stay outside the text.
        if run:
            output.append(_segment(run, translate))
            run.clear()

    end = 0
    for match in _TOKEN.finditer(text):
        if match.start() != end:
            raise SiteTranslationError(f"cannot read the page near: {text[end : end + 80]!r}")
        end = match.end()
        value = match[0]
        if match["text"] is not None:
            run.append(("text", "", value))
        elif match["icon"]:
            run.append(("icon", "", value))
        elif match["tag"] and match["name"].lower() in _INLINE:
            run.append(("tag", match["name"].lower(), tag(value)))
        else:
            flush()
            output.append(tag(value) if match["tag"] else value)
    flush()
    if end != len(text):
        raise SiteTranslationError(f"cannot read the page near: {text[end : end + 80]!r}")
    return "".join(output)


def _url(page: str, language: str) -> str:
    folder = "" if language == "en" else f"{language}/"
    return BASE_URL + folder + ("" if page == "index.html" else page)


def _localize_links(text: str, page: str, language: str) -> str:
    """Point a page in site/<language>/ at its assets, its siblings and the English-only pages."""

    def link(match: re.Match[str]) -> str:
        attribute, target = match[1], match[2]
        path = target.partition("#")[0]
        if not path or path == "./" or path in PAGES or re.match(r"[a-z]+:", target):
            return match[0]
        english = ' hreflang="en"' if attribute == "href" and path.endswith(".html") else ""
        return f'{attribute}="../{target}"{english}'

    text = re.sub(r'(?<![\w-])(href|src)="([^"]+)"', link, text)
    text = text.replace('<html lang="en">', f'<html lang="{language}">', 1)
    for name in ('<link rel="canonical" href=', '<meta property="og:url" content='):
        before = f'{name}"{_url(page, "en")}"'
        if before not in text:
            raise SiteTranslationError(f"{page}: missing {before}")
        text = text.replace(before, f'{name}"{_url(page, language)}"', 1)
    return text


def _alternates(page: str, language: str) -> str:
    lines = [f'<link rel="alternate" hreflang="{code}" href="{_url(page, code)}">' for code in LANGUAGES]
    lines.append(f'<link rel="alternate" hreflang="x-default" href="{_url(page, "en")}">')
    lines.append(f'<meta property="og:locale" content="{LOCALES[language]}">')
    return "".join(f"\n  {line}" for line in lines) + "\n  "


def _menu(page: str, language: str) -> str:
    home = "" if language == "en" else "../"
    links = []
    for code, name in LANGUAGES.items():
        folder = home if code == "en" else ("" if code == language else f"{home}{code}/")
        target = (folder or "./") if page == "index.html" else folder + page
        current = ' aria-current="page"' if code == language else ""
        links.append(f'<a href="{target}" lang="{code}" hreflang="{code}"{current}>{name}</a>')
    return "".join(f"\n          {link}" for link in links) + "\n        "


def _fill(text: str, name: str, value: str, page: str) -> str:
    pattern = re.compile(rf"(<!-- {name} -->).*?(<!-- /{name} -->)", re.DOTALL)
    text, count = pattern.subn(lambda m: m[1] + value + m[2], text)
    if count != 1:
        raise SiteTranslationError(f"{page}: expected one <!-- {name} --> block, found {count}")
    return text


def load_catalog(language: str) -> dict[str, str]:
    catalog: dict[str, str] = json.loads((CATALOGS / f"{language}.json").read_text(encoding="utf-8"))
    empty = [key for key, value in catalog.items() if not isinstance(value, str) or not value.strip()]
    if empty:
        raise SiteTranslationError(f"{language}: empty translation for: {empty[0]}")
    return catalog


def build() -> tuple[dict[Path, str], dict[str, list[str]], dict[str, list[str]]]:
    """Return the wanted pages, then the missing and the unused text per language."""
    pages: dict[Path, str] = {}
    missing: dict[str, list[str]] = {}
    unused: dict[str, list[str]] = {}
    sources = {page: (SITE / page).read_text(encoding="utf-8") for page in PAGES}
    for page, source in sources.items():
        source = _fill(source, "languages", "", page)
        source = _fill(source, "alternates", "", page)
        sources[page] = source
    for language in LANGUAGES:
        catalog = {} if language == "en" else load_catalog(language)
        absent: dict[str, None] = {}
        used: set[str] = set()

        def translate(text: str) -> str:
            used.add(text)
            if text not in catalog:
                absent[text] = None
            return catalog.get(text, text)

        for page, source in sources.items():
            text = source
            if language != "en":
                text = _localize_links(translate_page(text, translate), page, language)
            text = _fill(text, "languages", _menu(page, language), page)
            text = _fill(text, "alternates", _alternates(page, language), page)
            pages[SITE / ("" if language == "en" else language) / page] = text
        if language != "en":
            missing[language] = list(absent)
            unused[language] = [key for key in catalog if key not in used]
    return pages, missing, unused


def problems() -> list[str]:
    pages, missing, unused = build()
    found = [f"{code}: not translated: {text}" for code, texts in missing.items() for text in texts]
    found += [f"{code}: no longer on the English page: {text}" for code, texts in unused.items() for text in texts]
    for path, text in pages.items():
        if not path.is_file() or path.read_text(encoding="utf-8") != text:
            found.append(f"{path.relative_to(ROOT).as_posix()}: out of date, run python scripts/site_i18n.py")
    return found


def main() -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    parser.add_argument("--check", action="store_true", help="Report problems without writing")
    parser.add_argument("--missing", metavar="CODE", help="Print the untranslated text as JSON")
    args = parser.parse_args()
    pages, missing, unused = build()
    if args.missing:
        print(json.dumps({text: "" for text in missing[args.missing]}, ensure_ascii=False, indent=2))
        return 0
    if args.check:
        found = problems()
    else:
        found = [f"{code}: not translated: {text}" for code, texts in missing.items() for text in texts]
        found += [f"{code}: no longer on the English page: {t}" for code, texts in unused.items() for t in texts]
        if not found:
            for path, text in pages.items():
                path.parent.mkdir(exist_ok=True)
                path.write_text(text, encoding="utf-8", newline="\n")
    for line in found:
        print(line, file=sys.stderr)
    return 1 if found else 0


if __name__ == "__main__":
    raise SystemExit(main())
