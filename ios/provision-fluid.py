"""Copy the pinned local model to an installed development app, without downloading."""

import argparse
import runpy
import shutil
import subprocess
import tempfile
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("device", help="paired iPhone or iPad identifier")
    parser.add_argument("--bundle-id", default="com.raffaelefarinaro.ciaobot")
    parser.add_argument("--boosting", action="store_true", help="copy the CTC vocabulary model instead")
    args = parser.parse_args()
    installer = runpy.run_path(str(Path(__file__).resolve().parents[1] / "mac/scripts/install-fluid-speech.py"))
    source = installer["BOOST_DESTINATION" if args.boosting else "DESTINATION"]
    files = installer["BOOST_FILES" if args.boosting else "FILES"]
    destination = source.relative_to(Path.home())
    with tempfile.TemporaryDirectory() as tmp:
        # Never transfer unrelated files from the developer's model directory.
        stage = Path(tmp) / source.name
        for name, size, digest in files:
            target = stage / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source / name, target, follow_symlinks=False)
            installer["verify"](target, size, digest)
        subprocess.run([
            "xcrun", "devicectl", "device", "copy", "to", "--device", args.device,
            "--domain-type", "appDataContainer", "--domain-identifier", args.bundle_id,
            "--source", str(stage), "--destination", str(destination),
        ], check=True)


if __name__ == "__main__":
    main()
