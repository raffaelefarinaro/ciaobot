"""Version the disposable 1.10 develop checkout for the first 2.0 rehearsal."""

import os
from pathlib import Path
import subprocess

from scripts.release import apply_release_files, read_versions


def main() -> None:
    if os.environ.get("GITHUB_ACTIONS") != "true" or os.environ.get("GITHUB_REF") != "refs/heads/develop":
        raise SystemExit("requires a develop workflow checkout")
    root = Path.cwd()
    if read_versions(root).pyproject != "1.10.0":
        return
    if subprocess.check_output(["git", "status", "--porcelain"]).strip():
        raise SystemExit("requires a clean rehearsal checkout")
    paths = apply_release_files(root, version="2.0.0", changelog_section="## v2.0.0 - rehearsal")
    # The Mac build exports HEAD and refuses uncommitted version metadata.
    subprocess.run(["git", "add", "--", *paths], check=True)
    subprocess.run(["git", "-c", "user.name=Release rehearsal", "-c",
                    "user.email=rehearsal@users.noreply.github.com", "commit", "-m",
                    "Prepare disposable 2.0.0 rehearsal candidate"], check=True)


if __name__ == "__main__":
    main()
