"""Ciaobot personal assistant server."""

__all__ = ["__version__"]

# Kept in sync with pyproject.toml by the release tool, which bumps this
# top-level literal (scripts/release.py matches ``^__version__ = "..."``) and
# refuses to cut a release when the two disagree. Reading it here instead of
# asking importlib.metadata saves a site-packages scan on every process start.
__version__ = "1.10.0"
