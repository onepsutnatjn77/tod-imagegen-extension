# -*- coding: utf-8 -*-
"""Package and auto-publish TodBotAgent ImageGen Extension + Bridge to GitHub Releases (no browser needed)."""
from __future__ import annotations
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
REPO = "onepsutnatjn77/tod-imagegen-extension"
OUT_DIR = ROOT / "_release_out"
ZIP_NAME = "todbot-extension_update.zip"

TOP_FILES = [
    "bridge.py",
    "mcp_browser_server.py",
    "mcp-config.example.json",
    "restart-bridge.bat",
    "README.md",
]
SKIP_NAMES = {"bridge-config.json", "bridge-config.js", "extension-id.txt", "queue.sqlite"}
SKIP_PARTS = (".bak_", "__pycache__", "_release_out", "_update_staging", ".git/")


def read_manifest_version() -> str:
    mp = ROOT / "extension" / "manifest.json"
    data = json.loads(mp.read_text(encoding="utf-8-sig"))
    return str(data.get("version") or "1.0.0").strip()


def bump_manifest_version(new_version: str | None) -> str:
    mp = ROOT / "extension" / "manifest.json"
    raw = mp.read_text(encoding="utf-8-sig")
    data = json.loads(raw)
    if new_version:
        clean = new_version.lstrip("vV").strip()
        data["version"] = clean
        mp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        return clean
    return str(data.get("version") or "1.0.0").strip()


def collect_files() -> list[tuple[Path, str]]:
    files: list[tuple[Path, str]] = []
    for name in TOP_FILES:
        p = ROOT / name
        if p.is_file():
            files.append((p, f"todbot-imagegen/{name}"))
    ext_dir = ROOT / "extension"
    if not ext_dir.is_dir():
        raise FileNotFoundError(f"Không tìm thấy thư mục extension tại {ext_dir}")
    for p in ext_dir.rglob("*"):
        if not p.is_file():
            continue
        rel = p.relative_to(ROOT).as_posix()
        if p.name in SKIP_NAMES or any(x in rel.lower() for x in SKIP_PARTS):
            continue
        files.append((p, f"todbot-imagegen/{rel}"))
    return files


def package_release(version: str, build_id: str, title: str, notes: str) -> tuple[dict, Path, Path]:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    files = collect_files()
    tmp_zip = OUT_DIR / (ZIP_NAME + ".tmp")
    out_zip = OUT_DIR / ZIP_NAME

    with zipfile.ZipFile(tmp_zip, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        for src, arc in files:
            z.write(src, arc)

    with zipfile.ZipFile(tmp_zip) as z:
        if z.testzip() is not None:
            raise RuntimeError("Gói ZIP extension bị lỗi kiểm tra CRC.")
        names = z.namelist()
        for n in names:
            bn = Path(n).name.lower()
            if bn in ("bridge-config.json", "bridge-config.js"):
                raise RuntimeError(f"Từ chối đóng gói vì phát hiện file bí mật: {n}")

    h = hashlib.sha256()
    with open(tmp_zip, "rb") as f:
        while True:
            chunk = f.read(1 << 20)
            if not chunk:
                break
            h.update(chunk)
    sha256 = h.hexdigest()
    size = tmp_zip.stat().st_size
    os.replace(tmp_zip, out_zip)

    manifest = {
        "version": version,
        "build": build_id,
        "title": title or f"TodBotAgent Extension v{version}",
        "notes": notes or "",
        "filename": ZIP_NAME,
        "size": size,
        "sha256": sha256,
        "entries": len(names),
        "published_at": time.strftime("%Y-%m-%d %H:%M:%S"),
    }
    manifest_path = OUT_DIR / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return manifest, out_zip, manifest_path


def _get_git_credential_token(owner: str = "") -> str:
    payload = "protocol=https\nhost=github.com\n"
    if owner:
        payload += f"username={owner}\n"
    payload += "\n"
    try:
        p = subprocess.run(
            ["git", "credential", "fill"],
            input=payload,
            text=True,
            capture_output=True,
            timeout=15,
            env={**os.environ, "GIT_TERMINAL_PROMPT": "0", "GCM_INTERACTIVE": "never"},
        )
        if p.returncode == 0:
            for line in p.stdout.splitlines():
                if line.startswith("password="):
                    return line.split("=", 1)[1].strip()
    except Exception:
        pass
    return ""


def upload_via_api(repo: str, token: str, tag: str, title: str, notes: str, files: list[Path]) -> str:
    headers = {
        "User-Agent": "TodBotExtension-Release/1.0",
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
    }
    api_base = f"https://api.github.com/repos/{repo}/releases"
    rel = None
    try:
        req = urllib.request.Request(f"{api_base}/tags/{tag}", headers=headers, method="GET")
        with urllib.request.urlopen(req, timeout=20) as r:
            rel = json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        if e.code != 404:
            raise

    if rel is None:
        payload = json.dumps({
            "tag_name": tag,
            "name": title or tag,
            "body": notes or "",
            "draft": False,
            "prerelease": False,
        }).encode("utf-8")
        req = urllib.request.Request(api_base, data=payload, headers={**headers, "Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=30) as r:
            rel = json.loads(r.read().decode("utf-8"))

    existing = {a["name"]: a["id"] for a in rel.get("assets") or []}
    for f in files:
        if f.name in existing:
            del_req = urllib.request.Request(f"{api_base}/assets/{existing[f.name]}", headers=headers, method="DELETE")
            urllib.request.urlopen(del_req, timeout=20).close()

    upload_base = rel["upload_url"].split("{")[0]
    for f in files:
        ctype = "application/json" if f.suffix == ".json" else "application/zip"
        data = f.read_bytes()
        up_req = urllib.request.Request(
            f"{upload_base}?name={f.name}",
            data=data,
            headers={**headers, "Content-Type": ctype, "Content-Length": str(len(data))},
            method="POST",
        )
        with urllib.request.urlopen(up_req, timeout=120) as r:
            res = json.loads(r.read().decode("utf-8"))
            print(f"    Uploaded {f.name} -> {res.get('browser_download_url')}")
    return str(rel.get("html_url") or "")


def main() -> None:
    ap = argparse.ArgumentParser(description="Package & publish TodBotAgent Extension + Bridge to GitHub Releases.")
    ap.add_argument("--version", help="New version (updates extension/manifest.json), e.g. 1.11.1")
    ap.add_argument("--build-id", help="Optional build ID (default YYYYMMDD.1)")
    ap.add_argument("--title", default="", help="Release title")
    ap.add_argument("--notes", default="", help="Release notes")
    ap.add_argument("--repo", default=REPO, help=f"GitHub owner/repo (default: {REPO})")
    ap.add_argument("--no-upload", action="store_true", help="Only package into _release_out/")
    args = ap.parse_args()

    version = bump_manifest_version(args.version)
    build_id = (args.build_id or time.strftime("%Y%m%d.1")).strip()
    manifest, zip_path, manifest_path = package_release(version, build_id, args.title, args.notes)
    print(f">>> Packaged Extension v{version} ({build_id}) -> {zip_path} ({round(manifest['size']/1024, 1)} KB)")
    print(f"    SHA256: {manifest['sha256']}")

    if args.no_upload:
        return

    tag = f"v{version}"
    title = args.title or f"v{version} — TodBotAgent ImageGen Extension & Bridge"
    notes = args.notes or "Cập nhật Chrome Extension TodBotAgent ImageGen & Local Bridge."

    owner = args.repo.split("/", 1)[0] if "/" in args.repo else ""
    token = os.environ.get("GITHUB_TOKEN", "").strip() or _get_git_credential_token(owner)
    if token:
        url = upload_via_api(args.repo, token, tag, title, notes, [zip_path, manifest_path])
        print(f">>> Published GitHub Release: {url}")
        return

    if shutil.which("gh"):
        subprocess.run(
            ["gh", "release", "create", tag, str(zip_path), str(manifest_path), "--repo", args.repo, "--title", title, "--notes", notes],
            cwd=str(ROOT),
            check=True,
        )
        return

    raise SystemExit("Không tìm thấy GITHUB_TOKEN, Git Credential Manager hoặc gh CLI.")


if __name__ == "__main__":
    main()
