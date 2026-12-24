"""Keep the product documentation entrance and its website links navigable."""

import os
import re
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote, urlsplit

import pytest

ROOT = Path(__file__).parents[1]
SITE_URL = "https://www.raffaelefarinaro.com/ciaobot/"
REPO_URL = "https://github.com/raffaelefarinaro/ciaobot/blob/main/"


class PageLinks(HTMLParser):
    def __init__(self, text: str) -> None:
        super().__init__()
        self.links: list[str] = []
        self.ids: set[str] = set()
        self.videos: list[dict[str, str | None]] = []
        self.releases: list[tuple[str, str | None]] = []
        self.feed(text)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attributes = dict(attrs)
        if tag == "video":
            self.videos.append(attributes)
        if tag == "section" and (release := attributes.get("data-release")):
            self.releases.append((release, attributes.get("id")))
        if identifier := attributes.get("id"):
            self.ids.add(identifier)
        if tag == "a" and (href := attributes.get("href")):
            self.links.append(href)


def markdown_ids(text: str) -> set[str]:
    headings = re.findall(r"^#{1,6} (.+)$", text, re.MULTILINE)
    return {
        re.sub(r"[^\w\- ]", "", heading.lower()).replace(" ", "-")
        for heading in headings
    }


@pytest.mark.parametrize(
    "relative",
    ["README.md", "docs/README.md", "site/index.html", "site/models.html", "site/memory.html",
     "site/migrate.html", "site/features.html", "site/releases.html", "site/it/index.html", "site/it/features.html"],
)
def test_documentation_entry_links_resolve(relative: str) -> None:
    source = ROOT / relative
    text = source.read_text(encoding="utf-8")
    links = (
        PageLinks(text).links
        if source.suffix == ".html"
        else re.findall(r"\[[^\]]+\]\(([^)]+)\)", text)
    )
    assert links
    for href in links:
        if href.startswith(SITE_URL):
            base = ROOT / "site"
            href = href.removeprefix(SITE_URL)
            if not urlsplit(href).path:
                href = "index.html" + href
        elif href.startswith(REPO_URL):
            base = ROOT
            href = href.removeprefix(REPO_URL)
        else:
            base = source.parent
            if urlsplit(href).scheme or href.startswith("//"):
                continue
        url = urlsplit(href)
        target = base / unquote(url.path) if url.path else source
        if target.is_dir():
            target /= "index.html"
        assert target.is_file(), f"{relative}: missing target for {href}"
        if url.fragment:
            target_text = target.read_text(encoding="utf-8")
            ids = (
                PageLinks(target_text).ids
                if target.suffix == ".html"
                else markdown_ids(target_text)
            )
            assert unquote(url.fragment) in ids, f"{relative}: missing anchor for {href}"


def test_visual_notes_have_stable_version_links_in_changelog_order() -> None:
    page = PageLinks((ROOT / "site/releases.html").read_text(encoding="utf-8"))
    changelog = (ROOT / "CHANGELOG.md").read_text(encoding="utf-8")
    versions = re.findall(r"^## (v\d+\.\d+\.\d+) -", changelog, re.MULTILINE)
    releases = page.releases.copy()
    # The cut runs local tests after bumping the version but before the
    # release skill promotes the draft. The PR into main must be complete.
    if os.environ.get("GITHUB_BASE_REF") == "main":
        assert releases[0][0] == versions[0], "Publish the visual notes before merging"
    elif releases[0][1] == "next":
        releases.pop(0)
    archive = versions[versions.index(releases[0][0]):]
    assert releases == [(version, version.replace(".", "-")) for version in archive]


def test_release_demos_have_local_media_and_playback_controls() -> None:
    site = ROOT / "site"
    page = PageLinks((site / "releases.html").read_text(encoding="utf-8"))
    assert page.videos
    for video in page.videos:
        assert "controls" in video and "autoplay" not in video
        assert video.get("aria-label")
        for attr in ("src", "poster"):
            path = video.get(attr)
            assert path and (site / path).is_file(), path


def test_home_has_no_product_video() -> None:
    # The old demo showed a retired UI, so the home page has none. The video
    # files stay published: the app's onboarding still loads them by URL.
    text = (ROOT / "site/index.html").read_text(encoding="utf-8")
    assert not PageLinks(text).videos
    assert (ROOT / "site/assets/img/archive.mp4").is_file()
    assert (ROOT / "site/assets/img/archive-poster.webp").is_file()


def test_old_guide_redirects_to_the_migration_page() -> None:
    guide = (ROOT / "site/guide.html").read_text(encoding="utf-8")
    assert 'http-equiv="refresh"' in guide
    assert "url=migrate.html" in guide
