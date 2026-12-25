"""Native apps, widgets and Share extensions are translated like the PWA.

The Swift tests run only on macOS, and the iOS ones not in CI, so the files are
checked here.
"""

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LANGUAGES = ("it", "de", "fr", "es", "tr")
LITERAL = r'"((?:[^"\\\n]|\\.)*)"'
# tr("…") plus the literals the system looks up itself in Localizable.strings.
KEYS = re.compile(
    r"(?:(?<![\w.])tr\(\s*"
    r"|\.configurationDisplayName\("
    r"|(?<=\))\s*\.description\("
    r"|LocalizedStringResource = "
    r"|TypeDisplayRepresentation = "
    r"|IntentDescription\("
    r"|needsValueError\("
    r"|\bdialog: "
    r"|\bshortTitle: "
    r"|\bSummary\("
    r"|@Parameter\(\s*title: )" + LITERAL
)

PHRASES = re.compile(r"\bphrases: \[([^\]]*)\]")


def _key(literal: str) -> str:
    """The key the system looks up for an interpolated App Intents literal."""
    literal = re.sub(r"\\\((?:\\)?\.\$?(\w+)\)", r"${\1}", literal)
    return re.sub(r"\\\([^()]*\)", "%@", literal)


def _strings(path: Path) -> dict[str, str]:
    text = re.sub(r"/\*.*?\*/", "", path.read_text(encoding="utf-8"), flags=re.S)
    pairs = re.findall(rf'^(?:{LITERAL}|(\w+)) = {LITERAL};$', text, flags=re.M)
    entries = {quoted or bare: value for quoted, bare, value in pairs}
    assert len(entries) == len(pairs), f"duplicate key in {path}"
    assert len(pairs) == len([line for line in text.splitlines() if line.strip()]), f"unparsed line in {path}"
    return entries


def _placeholders(text: str) -> list[str]:
    return sorted(re.findall(r"\$?\{\w+\}|%@", text))


def _sources() -> list[Path]:
    return [path for top in ("mac/Sources", "ios") for path in (ROOT / top).rglob("*.swift") if "Tests" not in path.parts]


def test_every_native_string_is_translated():
    used = {_key(match) for path in _sources() for match in KEYS.findall(path.read_text(encoding="utf-8"))}
    used.discard("%@")  # only a value, translated where it is made
    # Swift and .strings escape quotes the same way, so compare raw text.
    assert {"New chat", "Ask Ciaobot ${message}", "Sent to %@."} <= used
    for language in LANGUAGES:
        entries = _strings(ROOT / f"mac/Localization/{language}.lproj/Localizable.strings")
        assert not sorted(used - entries.keys()), language
        for english, translated in entries.items():
            assert translated.strip(), (language, english)
            assert _placeholders(translated) == _placeholders(english), (language, english)


def test_no_static_constant_keeps_the_first_language():
    stored = re.compile(r"static let [^\n]*=[^\n]*(?<![\w.])tr\(|static var [^{\n]*=[^\n]*(?<![\w.])tr\(")
    assert not [str(path) for path in _sources() if stored.search(path.read_text(encoding="utf-8"))]


def test_native_catalogs_have_the_same_keys():
    keys = {
        language: _strings(ROOT / f"mac/Localization/{language}.lproj/Localizable.strings").keys()
        for language in LANGUAGES
    }
    for language in LANGUAGES:
        assert keys[language] == keys["it"], language


def test_siri_phrases_are_translated():
    source = (ROOT / "ios/App/Intents.swift").read_text(encoding="utf-8")
    used = {_key(phrase) for phrases in PHRASES.findall(source) for phrase in re.findall(LITERAL, phrases)}
    assert "Ask ${applicationName}" in used
    for language in ("en", *LANGUAGES):
        entries = _strings(ROOT / f"ios/App/{language}.lproj/AppShortcuts.strings")
        assert entries.keys() == used, language
        # Siri drops a phrase without the app's name.
        assert all(phrase.count("${applicationName}") == 1 for phrase in entries.values()), language


def test_permission_prompts_are_translated():
    for folder in ("mac/Localization", "ios/App"):
        english = _strings(ROOT / folder / "en.lproj/InfoPlist.strings")
        source = (ROOT / ("mac/scripts/build-app.sh" if folder.startswith("mac") else "ios/project.yml")).read_text(encoding="utf-8")
        assert set(re.findall(r"NS\w+UsageDescription", source)) == english.keys()
        assert all(value in source for value in english.values())
        for language in LANGUAGES:
            assert _strings(ROOT / folder / f"{language}.lproj/InfoPlist.strings").keys() == english.keys()
