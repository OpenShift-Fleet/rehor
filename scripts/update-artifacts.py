#!/usr/bin/env python3
"""Update artifacts.lock.yaml and its consumer pins from upstream releases.

Usage:
  scripts/update-artifacts.py            # apply updates
  scripts/update-artifacts.py --check    # report; exit 1 if updates exist

Version sources, chosen by the artifact URL:
  github.com/<owner>/<repo>/releases/...  GitHub releases/latest API
  nodejs.org/dist/vMAJOR/...              nodejs.org/dist/index.json (stays on MAJOR)
  dl.google.com/go/goMAJOR.MINOR...       go.dev/dl JSON (stays on MAJOR.MINOR)
  codeload.github.com/... (goenv)         skipped: pinned commit, bump by hand

Consumer pins — files that must contain the same version literal as the lock
entry — are listed in CONSUMERS below. tests/test_image_security.py verifies
the lock/consumer sync on every change, and the weekly dependency-refresh
workflow runs this script in apply mode and opens a PR with the result.

Only the version literals move; URLs, filenames and checksums are rewritten
from the downloaded files. No YAML library is needed: entries are replaced by
exact string substitution, which also preserves the file's comments.
"""

import argparse
import hashlib
import json
import os
import re
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LOCK = ROOT / "artifacts.lock.yaml"

# lock filename prefix -> files whose version literal must move with it
CONSUMERS = {
    "tini-": ["Dockerfile.runner"],
    "bubblewrap-": ["Dockerfile.runner"],
    "nvm-": ["presets/envs/node/install.sh"],
    "node-v": ["presets/envs/node/install.sh"],
    "go1.": ["Dockerfile.runner", "presets/envs/go/install.sh"],
    "golangci-lint-": ["presets/envs/go/install.sh"],
    "grype_": ["presets/envs/container-scan/install.sh"],
    "chromium-": ["presets/envs/browser/install.sh"],
    "headless-shell-": ["presets/envs/browser/install.sh"],
    "ffmpeg-": ["presets/envs/browser/install.sh"],
}

VERSION_IN_URL = re.compile(r"[/-]v?(\d+\.\d+\.\d+)(?:[/.]|$)")
GO_VERSION_IN_URL = re.compile(r"/go(\d+\.\d+\.\d+)\.")


def url_version(url):
    m = VERSION_IN_URL.search(url) or GO_VERSION_IN_URL.search(url)
    return m.group(1) if m else None


def fetch_json(url, token=None):
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.load(resp)


_LATEST_CACHE = {}  # one upstream query per source per run


def latest_version(url, old, token=None):
    """Latest upstream version for a lock URL, or None to stay put."""
    cache = _LATEST_CACHE
    if re.search(r"github\.com/([^/]+/[^/]+)/releases/", url):
        key = re.search(r"github\.com/([^/]+/[^/]+)/releases/", url).group(1)
        if key not in cache:
            tag = fetch_json(f"https://api.github.com/repos/{key}/releases/latest", token)["tag_name"]
            semver = re.search(r"(\d+\.\d+\.\d+)", tag)
            cache[key] = semver.group(1) if semver else None
        return cache[key]
    if re.search(r"nodejs\.org/dist/v(\d+)\.", url):
        key = "node:" + re.search(r"nodejs\.org/dist/v(\d+)\.", url).group(1)
        if key not in cache:
            for entry in fetch_json("https://nodejs.org/dist/index.json"):
                if entry["version"].startswith(f"v{key.split(':')[1]}."):
                    cache[key] = entry["version"][1:]
                    break
            else:
                cache[key] = None
        return cache[key]
    if re.search(r"dl\.google\.com/go/go(\d+)\.(\d+)\.", url):
        m = re.search(r"dl\.google\.com/go/go(\d+)\.(\d+)\.", url)
        key = f"go:{m.group(1)}.{m.group(2)}"
        if key not in cache:
            for release in fetch_json("https://go.dev/dl/?mode=json&include=all"):
                if release["version"].startswith(f"go{key[3:]}."):
                    cache[key] = release["version"][2:]
                    break
            else:
                cache[key] = None
        return cache[key]
    return None  # pinned commit (goenv) or unknown source


def sha256_of(url):
    h = hashlib.sha256()
    with urllib.request.urlopen(urllib.request.Request(url), timeout=120) as resp:
        for chunk in iter(lambda: resp.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# --- playwright paired pin -------------------------------------------------
# The browser preset's artifacts are not independently versioned: the pinned
# playwright release selects a browsers.json that fixes the chromium and
# ffmpeg revisions and the Chrome-for-Testing build id in the CDN URLs. The
# whole family moves together or the browsers silently mismatch the pin.

BROWSER_PRESET = ROOT / "presets/envs/browser/install.sh"
PW_ENTRY_PREFIXES = ("chromium-", "headless-shell-", "ffmpeg-")


def browser_pins_from_preset():
    """Current (playwright, chromium_rev, ffmpeg_rev, cft) pins in install.sh."""
    text = BROWSER_PRESET.read_text()

    def pin(name):
        m = re.search(rf"{name}=(\S+)", text)
        assert m, f"{name} pin missing from {BROWSER_PRESET}"
        return m.group(1)

    return pin("PLAYWRIGHT_VERSION"), pin("CHROMIUM_REVISION"), pin("FFMPEG_REVISION"), pin("CFT_VERSION")


def latest_browser_pins():
    """Latest (playwright, chromium_rev, ffmpeg_rev, cft) from npm + browsers.json."""
    import io
    import tarfile

    playwright = fetch_json("https://registry.npmjs.org/playwright/latest")["version"]
    core = fetch_json(f"https://registry.npmjs.org/playwright-core/{playwright}")
    with (
        urllib.request.urlopen(core["dist"]["tarball"], timeout=120) as resp,
        tarfile.open(fileobj=io.BytesIO(resp.read()), mode="r:gz") as tf,
    ):
        browsers = json.load(tf.extractfile("package/browsers.json"))
    revisions = {b["name"]: b for b in browsers["browsers"]}
    chromium = revisions["chromium"]
    return playwright, chromium["revision"], revisions["ffmpeg"]["revision"], chromium["browserVersion"]


def update_playwright_family(check):
    """Move the browser preset's paired pins; True if an update exists."""
    old = browser_pins_from_preset()
    new = latest_browser_pins()
    if old == new:
        return False

    pw_old, rev_old, ff_old, cft_old = old
    pw_new, rev_new, ff_new, cft_new = new
    print(f"update available: playwright {pw_old} -> {pw_new}")
    if check:
        print(f"    pin: {BROWSER_PRESET.relative_to(ROOT)}")
        return True

    print(f"updating playwright {pw_old} -> {pw_new}")
    updated = 0
    for entry in lock_entries():
        if not entry["filename"].startswith(PW_ENTRY_PREFIXES):
            continue
        updated += 1
        arch = "linux-arm64" if "arm64" in entry["filename"] else "linux64"
        shell = "headless-shell-" if entry["filename"].startswith("headless-shell") else "chromium-"
        if entry["filename"].startswith("ffmpeg-"):
            new_url = f"https://cdn.playwright.dev/dbazure/download/playwright/builds/ffmpeg/{ff_new}/ffmpeg-linux.zip"
            new_name = f"ffmpeg-linux-{ff_new}.zip"
        else:
            binary = "chrome-headless-shell" if shell == "headless-shell-" else "chrome"
            new_url = f"https://cdn.playwright.dev/builds/cft/{cft_new}/{arch}/{binary}-{arch}.zip"
            new_name = f"{shell}{arch}-{rev_new}.zip"
        checksum = sha256_of(new_url)
        text = LOCK.read_text()
        text = text.replace(entry["download_url"], new_url)
        text = text.replace(f"checksum: sha256:{entry['checksum']}", f"checksum: sha256:{checksum}")
        text = text.replace(f"filename: {entry['filename']}", f"filename: {new_name}")
        LOCK.write_text(text)

    text = BROWSER_PRESET.read_text()
    text = text.replace(f"PLAYWRIGHT_VERSION={pw_old}", f"PLAYWRIGHT_VERSION={pw_new}")
    text = text.replace(f"CHROMIUM_REVISION={rev_old}", f"CHROMIUM_REVISION={rev_new}")
    text = text.replace(f"FFMPEG_REVISION={ff_old}", f"FFMPEG_REVISION={ff_new}")
    text = text.replace(f"CFT_VERSION={cft_old}", f"CFT_VERSION={cft_new}")
    BROWSER_PRESET.write_text(text)
    assert updated == 5, f"expected 5 playwright artifacts in the lock, found {updated} — filenames drifted?"
    print("    5 artifact(s), 1 pinned file(s) updated")
    return True


def lock_entries():
    """Yield (url, checksum, filename) triples from artifacts.lock.yaml."""
    entries, current = [], {}
    for line in LOCK.read_text().splitlines():
        for key in ("download_url", "checksum", "filename"):
            m = re.match(rf"\s*-?\s*{key}:\s*(\S+)", line)
            if m:
                current[key] = m.group(1)
        if len(current) == 3:
            entries.append(current)
            current = {}
    return entries


def consumers_for(filename):
    return [ROOT / path for prefix, paths in CONSUMERS.items() if filename.startswith(prefix) for path in paths]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="report available updates, change nothing")
    args = parser.parse_args()
    token = os.environ.get("GITHUB_TOKEN")

    # one upstream query per source, then group lock entries by version move
    latest_by_url = {}
    updates = {}
    playwright_update = update_playwright_family(args.check)
    for entry in lock_entries():
        url = entry["download_url"]
        if "cdn.playwright.dev" in url:
            continue  # paired pin handled by update_playwright_family()
        if url not in latest_by_url:
            old = url_version(url)
            latest_by_url[url] = latest_version(url, old, token) if old else None
        old, new = url_version(url), latest_by_url[url]
        if not old or not new or new == old:
            continue
        acc = updates.setdefault((old, new), {"urls": [], "files": set()})
        acc["urls"].append(entry)
        acc["files"].update(consumers_for(entry["filename"]))

    if not updates and not playwright_update:
        print("artifacts.lock.yaml: up to date")
        return 0

    for (old, new), acc in sorted(updates.items()):
        if args.check:
            print(f"update available: {old} -> {new}")
            for path in sorted(acc["files"]):
                print(f"    pin: {path.relative_to(ROOT)}")
            continue
        print(f"updating {old} -> {new}")
        for entry in acc["urls"]:
            new_url = entry["download_url"].replace(old, new)
            new_name = entry["filename"].replace(old, new)
            checksum = sha256_of(new_url)
            text = LOCK.read_text()
            text = text.replace(entry["download_url"], new_url)
            text = text.replace(f"checksum: sha256:{entry['checksum']}", f"checksum: sha256:{checksum}")
            text = text.replace(f"filename: {entry['filename']}", f"filename: {new_name}")
            LOCK.write_text(text)
        for path in acc["files"]:
            path.write_text(path.read_text().replace(old, new))
        print(f"    {len(acc['urls'])} artifact(s), {len(acc['files'])} pinned file(s) updated")

    return 1 if args.check and (updates or playwright_update) else 0


if __name__ == "__main__":
    sys.exit(main())
