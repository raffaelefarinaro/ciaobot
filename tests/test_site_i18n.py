"""Keep the translated website pages in step with the English ones."""

import importlib.util
from pathlib import Path
from types import ModuleType

import pytest

ROOT = Path(__file__).parents[1]


def _load() -> ModuleType:
    spec = importlib.util.spec_from_file_location("site_i18n", ROOT / "scripts" / "site_i18n.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


site_i18n = _load()


def test_translated_pages_are_complete_and_current() -> None:
    assert site_i18n.problems() == []


def test_changed_english_text_is_reported_until_it_is_translated(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for page in site_i18n.PAGES:
        text = (ROOT / "site" / page).read_text(encoding="utf-8")
        (tmp_path / page).write_text(text.replace("Free and open source", "Free, open source"), encoding="utf-8")
    monkeypatch.setattr(site_i18n, "SITE", tmp_path)
    monkeypatch.setattr(site_i18n, "ROOT", tmp_path)

    found = site_i18n.problems()

    assert "it: not translated: Free, open source" in found
    assert "it: no longer on the English page: Free and open source" in found


def test_translation_keeps_links_icons_and_code_in_place() -> None:
    page = '<p>Read <a href="a.html">the guide <svg><path d="M0 0"/></svg></a> &amp; run <code>ciao</code>.</p>'
    seen: list[str] = []

    def translate(text: str) -> str:
        seen.append(text)
        return "Esegui <3>ciao</3> e leggi <1>la guida <2/></1> < ora."

    result = site_i18n.translate_page(page, translate)

    assert seen == ["Read <1>the guide <2/></1> & run <3>ciao</3>."]
    assert result == (
        '<p>Esegui <code>ciao</code> e leggi <a href="a.html">la guida <svg><path d="M0 0"/></svg></a> &lt; ora.</p>'
    )


def test_translation_that_drops_a_link_is_refused() -> None:
    with pytest.raises(site_i18n.SiteTranslationError, match="changes the tags"):
        site_i18n.translate_page('<p>Read <a href="a.html">this</a>.</p>', lambda _: "Leggi questo.")


def test_translated_attributes_are_escaped() -> None:
    result = site_i18n.translate_page('<img src="a.png" alt="A phone">', lambda _: 'Un "telefono"')
    assert result == '<img src="a.png" alt="Un &quot;telefono&quot;">'


@pytest.mark.parametrize(
    "raw",
    ["<!-- note --!>", "<!-- note -->", "<script>say('hi')</script >", "<style>p {}</style\n>"],
)
def test_comments_scripts_and_styles_end_where_a_browser_ends_them(raw: str) -> None:
    page = site_i18n.translate_page(f"{raw}<p>Hello</p>", str.upper)
    assert page == f"{raw}<p>HELLO</p>"
