#!/usr/bin/env python3
"""Checks the versions that Dependabot can't see (docs/RELEASING.md "Dependencies").

Every pin here is a version or a digest written into a script or a workflow, not into a manifest Dependabot reads:
libsodium of the Android app, the NDK, Caddy's Cloudflare module, the images the release and the image scan run, the
backup scripts' alpine, the Go and Node versions of the workflows, the Expo SDK and govulncheck. Prints one line per
pin that should move and, with --json FILE, writes them for .github/workflows/pins.yml, which keeps one issue per pin.

A newer release counts only once it has been out for COOLDOWN_DAYS, the same wait as .github/dependabot.yml.
Reads only public metadata (no downloads of the releases themselves); GH_TOKEN raises GitHub's rate limit.
Run from the repository root: python3 scripts/check-pins.py
"""
import datetime
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.request
from email.utils import parsedate_to_datetime

COOLDOWN_DAYS = 7
NOW = datetime.datetime.now(datetime.timezone.utc)
findings = []
errors = []


def read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def fetch(url, accept=None):
    req = urllib.request.Request(url, headers={"User-Agent": "cipherfilm-pin-check"})
    if accept:
        req.add_header("Accept", accept)
    token = os.environ.get("GH_TOKEN")
    if token and url.startswith("https://api.github.com/"):
        req.add_header("Authorization", "Bearer " + token)
    with urllib.request.urlopen(req, timeout=30) as r:
        return r.read().decode("utf-8"), r.headers


def vkey(v):
    return tuple(int(x) for x in re.findall(r"\d+", v))


def aged(when):
    return when is None or (NOW - when).days >= COOLDOWN_DAYS


def gh_latest(repo):
    body, _ = fetch(f"https://api.github.com/repos/{repo}/releases/latest", "application/vnd.github+json")
    rel = json.loads(body)
    return rel["tag_name"], datetime.datetime.fromisoformat(rel["published_at"].replace("Z", "+00:00"))


def gh_latest_tag(repo):
    """For projects that tag without publishing releases: the highest vX.Y.Z tag and its commit date."""
    body, _ = fetch(f"https://api.github.com/repos/{repo}/tags?per_page=100", "application/vnd.github+json")
    tags = [t for t in json.loads(body) if re.fullmatch(r"v\d+\.\d+\.\d+", t["name"])]
    top = max(tags, key=lambda t: vkey(t["name"]))
    body, _ = fetch(top["commit"]["url"], "application/vnd.github+json")
    date = json.loads(body)["commit"]["committer"]["date"]
    return top["name"], datetime.datetime.fromisoformat(date.replace("Z", "+00:00"))


def found(pid, title, where, current, latest, how):
    findings.append({"id": pid, "title": title, "where": where, "current": current, "latest": latest, "how": how})


def check(name, fn):
    try:
        fn()
    except Exception as e:  # one unreachable source must not hide the others
        errors.append(f"{name}: {e}")


def one(pattern, text, where):
    m = re.search(pattern, text, re.M)
    if not m:
        raise ValueError(f"pin not found in {where} ({pattern})")
    return m


# libsodium, built from its signed tarball for the Android app
def libsodium():
    where = "mobile/modules/cf-native/scripts/build-libsodium.sh"
    cur = one(r"^VERSION=(\S+)", read(where), where).group(1)
    body, _ = fetch("https://download.libsodium.org/libsodium/releases/")
    versions = sorted(set(re.findall(r"libsodium-(\d+\.\d+\.\d+)\.tar\.gz\"", body)), key=vkey)
    latest = versions[-1]
    if vkey(latest) <= vkey(cur):
        return
    _, h = fetch(f"https://download.libsodium.org/libsodium/releases/libsodium-{latest}.tar.gz.minisig")
    lm = h.get("Last-Modified")
    if aged(parsedate_to_datetime(lm) if lm else None):
        found("libsodium", f"libsodium {latest} for the Android app", where, cur, latest,
              "Set VERSION and SHA256 (the script checks the minisign signature first), read the ChangeLog against "
              "docs/CRYPTO.md, keep the web's libsodium-wrappers on the same release, run the Android build and the "
              "cross-implementation test vectors.")


# the NDK of the Android build
def ndk():
    where = ".github/workflows/android.yml"
    cur = one(r'^\s*NDK:\s*"([\d.]+)"', read(where), where).group(1)
    body, _ = fetch("https://dl.google.com/android/repository/repository2-3.xml")
    stable = []
    for m in re.finditer(r'<remotePackage path="ndk;([\d.]+)">(.*?)</remotePackage>', body, re.S):
        zips = re.findall(r"<url>(android-ndk-r\d+[a-z]?-linux(?:-x86_64)?\.zip)</url>", m.group(2))
        if zips and '<channelRef ref="channel-0"' in m.group(2):
            stable.append((m.group(1), zips[0]))
    latest, zipname = max(stable, key=lambda s: vkey(s[0]))
    if vkey(latest) > vkey(cur):
        found("ndk", f"Android NDK {latest}", where, cur, latest,
              f"Set NDK, NDK_ZIP ({zipname}) and NDK_SHA256 (compare with the SHA-1 in Google's repository2-3.xml), "
              "then build the app and run the canary.")


# Caddy's Cloudflare DNS module, compiled in with xcaddy
def caddy_dns():
    where = "deploy/tailnet/domain/Dockerfile"
    cur = one(r"caddy-dns/cloudflare@(v[\d.]+)", read(where), where).group(1)
    tag, when = gh_latest_tag("caddy-dns/cloudflare")
    if vkey(tag) > vkey(cur) and aged(when):
        found("caddy-dns", f"Caddy Cloudflare module {tag}", where, cur, tag,
              "Change the version after xcaddy's --with, then run make prod-config and build the image.")


def github_release_tag(pid, title, where, pattern, repo, prefix=""):
    cur = one(pattern, read(where), where).group(1)
    tag, when = gh_latest(repo)
    tag = tag.removeprefix(prefix)
    if vkey(tag) > vkey(cur) and aged(when):
        found(pid, f"{title} {tag}", where, cur, tag,
              "Move the tag and its digest together (docker buildx imagetools inspect <image>:<tag> shows the digest).")


def digest_moved(pid, title, where, image):
    """A pinned tag@digest whose tag now points at another image (a rebuild with fixes)."""
    if not shutil.which("docker"):
        return
    ref = one(re.escape(image) + r":([^@\s]+)@(sha256:[0-9a-f]{64})", read(where), where)
    tag, pinned = ref.group(1), ref.group(2)
    out = subprocess.run(["docker", "buildx", "imagetools", "inspect", f"{image}:{tag}", "--format", "{{json .Manifest}}"],
                         capture_output=True, text=True, timeout=120)
    if out.returncode != 0:
        raise RuntimeError(out.stderr.strip()[:200])
    now = json.loads(out.stdout)["digest"]
    if now != pinned:
        found(pid + "-digest", f"{title}: {image}:{tag} was rebuilt", where, pinned[:19], now[:19],
              f"Pin {image}:{tag}@{now}.")


# images that the release, the image scan and the backup scripts run
def images():
    github_release_tag("trivy", "Trivy", ".github/workflows/image-scan.yml",
                       r"aquasecurity/trivy:([\d.]+)@", "aquasecurity/trivy", "v")
    github_release_tag("syft-scanner", "BuildKit SBOM scanner", ".github/workflows/release.yml",
                       r"buildkit-syft-scanner:([\d.]+)@", "docker/buildkit-syft-scanner", "v")
    for pid, title, where, image in [
        ("trivy", "Trivy", ".github/workflows/image-scan.yml", "ghcr.io/aquasecurity/trivy"),
        ("syft-scanner", "BuildKit SBOM scanner", ".github/workflows/release.yml", "docker.io/docker/buildkit-syft-scanner"),
        ("buildkit", "BuildKit daemon of the release", ".github/workflows/release.yml", "moby/buildkit"),
        ("binfmt", "QEMU of the release", ".github/workflows/release.yml", "docker.io/tonistiigi/binfmt"),
    ]:
        check(f"{pid} digest", lambda p=pid, t=title, w=where, i=image: digest_moved(p, t, w, i))


# what has to match the Dockerfile, which Dependabot does move
def matches_dockerfile():
    # the domain overlay's local Caddy image is tagged with its Dockerfile's Caddy version: a fixed tag that stayed
    # behind would let an update keep running the old local build
    caddy_df = "deploy/tailnet/domain/Dockerfile"
    caddy = one(r"^FROM caddy:([\d.]+)-alpine@", read(caddy_df), caddy_df).group(1)
    overlay = "deploy/tailnet/compose.domain.yaml"
    tag = one(r"image:\s*cipherfilm-caddy:(\S+)", read(overlay), overlay).group(1)
    if tag != caddy:
        found("caddy-tag", "Domain overlay's Caddy image tag differs from its Dockerfile", overlay, tag, caddy,
              f"Set image: cipherfilm-caddy:{caddy} in {overlay}.")
    docker = read("Dockerfile")
    alpine = one(r"^FROM (alpine:\S+@sha256:[0-9a-f]{64})", docker, "Dockerfile").group(1)
    for script in ["scripts/backup.sh", "scripts/restore.sh"]:
        for ref in set(re.findall(r"alpine:\S+@sha256:[0-9a-f]{64}", read(script))):
            if ref != alpine:
                found("scripts-alpine", "Backup scripts' alpine differs from the Dockerfile", script, ref, alpine,
                      "Use the Dockerfile's alpine (tag and digest) in scripts/backup.sh and scripts/restore.sh.")
    ndk_pin = one(r'^\s*NDK:\s*"([\d.]+)"', read(".github/workflows/android.yml"), "android.yml").group(1)
    gradle_pin = one(r"^\s*GRADLE_DIST:\s*(\S+)", read(".github/workflows/android.yml"), "android.yml").group(1)
    for wf in [".github/workflows/canary.yml", ".github/workflows/android-deps.yml"]:
        text = read(wf)
        for v in set(re.findall(r'^\s*NDK:\s*"([\d.]+)"', text, re.M)) - {ndk_pin}:
            found("ndk-match", "NDK differs from android.yml", wf, v, ndk_pin, "Use android.yml's NDK, zip and hash.")
        for v in set(re.findall(r"^\s*GRADLE_DIST:\s*(\S+)", text, re.M)) - {gradle_pin}:
            found("gradle-match", "Gradle differs from android.yml", wf, v, gradle_pin, "Use android.yml's Gradle and hash.")
    go = one(r"^FROM .*golang:(\d+\.\d+)-alpine", docker, "Dockerfile").group(1)
    node = one(r"^FROM .*node:(\d+)-alpine", docker, "Dockerfile").group(1)
    for wf in sorted(os.listdir(".github/workflows")):
        path = f".github/workflows/{wf}"
        text = read(path)
        for v in set(re.findall(r'go-version:\s*"(\d+\.\d+)"', text)):
            if v != go:
                found("go-version", f"Go {go} in the workflows", path, v, go,
                      "Set every go-version to the Dockerfile's Go (and the go lines of the go.mod files).")
        for v in set(re.findall(r'node-version:\s*"(\d+)"', text)):
            if v != node:
                found("node-version", f"Node {node} in the workflows", path, v, node,
                      "Set every node-version to the Dockerfile's Node.")


# the Expo SDK (React Native and its modules move with it; Dependabot leaves it alone)
def expo():
    where = "mobile/package.json"
    cur = one(r'"expo":\s*"[~^]?(\d+)\.', read(where), where).group(1)
    body, _ = fetch("https://registry.npmjs.org/expo")
    meta = json.loads(body)
    latest = meta["dist-tags"]["latest"]
    when = datetime.datetime.fromisoformat(meta["time"][latest].replace("Z", "+00:00"))
    if int(latest.split(".")[0]) > int(cur) and aged(when):
        found("expo-sdk", f"Expo SDK {latest.split('.')[0]}", where, cur, latest,
              "Upgrade by hand: npx expo install expo@^" + latest.split(".")[0] + " --fix, then expo prebuild, "
              "the Gradle pin in android.yml and android-deps.yml, and a test on a phone.")


# govulncheck, run with go run at a fixed version (govulncheck.yml, the Makefile): Dependabot can't see it
def govulncheck():
    wf = ".github/workflows/govulncheck.yml"
    cur = one(r"golang\.org/x/vuln/cmd/govulncheck@(v[\d.]+)", read(wf), wf).group(1)
    mk = one(r"golang\.org/x/vuln/cmd/govulncheck@(v[\d.]+)", read("Makefile"), "Makefile").group(1)
    if mk != cur:
        found("govulncheck-match", "govulncheck in the Makefile differs from govulncheck.yml", "Makefile", mk, cur,
              "Use govulncheck.yml's version in the Makefile's govulncheck target.")
    body, _ = fetch("https://proxy.golang.org/golang.org/x/vuln/@latest")
    meta = json.loads(body)
    latest = meta["Version"]
    when = datetime.datetime.fromisoformat(meta["Time"].replace("Z", "+00:00"))
    if vkey(latest) > vkey(cur) and aged(when):
        found("govulncheck", f"govulncheck {latest}", wf, cur, latest,
              "Set the version in .github/workflows/govulncheck.yml and the Makefile's govulncheck target.")


for name, fn in [("libsodium", libsodium), ("ndk", ndk), ("caddy-dns", caddy_dns), ("images", images),
                 ("dockerfile", matches_dockerfile), ("expo", expo),
                 ("govulncheck", govulncheck)]:
    check(name, fn)

for f in findings:
    print(f"{f['id']}: {f['title']} ({f['where']}: {f['current']} -> {f['latest']})")
for e in errors:
    print("could not check " + e, file=sys.stderr)
if not findings:
    print("every pin is current")
if len(sys.argv) == 3 and sys.argv[1] == "--json":
    with open(sys.argv[2], "w", encoding="utf-8") as f:
        json.dump({"findings": findings, "errors": errors}, f, indent=1)
sys.exit(2 if errors else 0)
