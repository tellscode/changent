#!/usr/bin/env python3
"""Authorize projects in Changent and import their OpenCode config into the library.

Runs on the host where the Changent repository and Docker daemon live. Uses the
Makefile access targets for authorization and the loopback HTTP API for library
imports and profile creation. Never applies profiles or modifies existing
OpenCode config files.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import secrets
import subprocess
import sys
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

SLUG_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
RESERVED_AGENT_NAMES = {"build", "plan", "general", "explore", "compaction", "title", "summary"}
RESERVED_CONFIG_KEY = "instructions"
MAX_ITEM_BYTES = 1024 * 1024


class SyncError(Exception):
    pass


@dataclass
class DiscoveredConfig:
    configs: list[tuple[str, str, Any]] = field(default_factory=list)  # slug, key, value
    contexts: list[tuple[str, Path]] = field(default_factory=list)
    agents: list[tuple[str, Path]] = field(default_factory=list)
    skills: list[tuple[str, Path]] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


@dataclass
class ProjectPlan:
    path: Path
    slug: str
    project_id: str | None
    newly_authorized: bool
    config: DiscoveredConfig


def repo_root_from(start: Path) -> Path:
    for candidate in [start, *start.parents]:
        if (candidate / "Makefile").is_file() and (candidate / "tools" / "access" / "cli.py").is_file():
            return candidate
    raise SyncError("Could not locate the Changent repository root (pass --root).")


def slugify(value: str, fallback: str = "item") -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", value.lower())
    slug = re.sub(r"-+", "-", slug).strip("-")[:100].strip("-")
    return slug or fallback


def has_opencode_markers(path: Path) -> bool:
    return (
        (path / ".opencode").exists()
        or (path / ".opencode").is_symlink()
        or (path / "opencode.json").is_file()
        or (path / "opencode.jsonc").is_file()
    )


def discover_projects(inputs: list[str]) -> list[Path]:
    found: list[Path] = []
    seen: set[Path] = set()
    for raw in inputs:
        path = Path(raw).expanduser().resolve()
        if not path.is_dir():
            raise SyncError(f"Project path is not a directory: {path}")
        if has_opencode_markers(path):
            candidates = [path]
        else:
            candidates = sorted(
                child
                for child in path.iterdir()
                if child.is_dir() and not child.is_symlink() and not child.name.startswith(".") and has_opencode_markers(child)
            )
            if not candidates:
                candidates = [path]
        for candidate in candidates:
            resolved = candidate.resolve()
            if resolved not in seen:
                seen.add(resolved)
                found.append(resolved)
    return found


def read_manifest(root: Path) -> dict[str, Any]:
    path = root / "access.json"
    if not path.exists():
        return {"schemaVersion": 1, "projects": []}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise SyncError(f"Invalid access.json: {exc}") from exc
    if not isinstance(data, dict) or not isinstance(data.get("projects"), list):
        raise SyncError("access.json has an unexpected shape")
    return data


def read_text(path: Path, label: str, warnings: list[str]) -> str | None:
    if path.is_symlink():
        warnings.append(f"Skipped symlink {label}")
        return None
    try:
        data = path.read_bytes()
    except OSError as exc:
        warnings.append(f"Could not read {label}: {exc}")
        return None
    if len(data) > MAX_ITEM_BYTES:
        warnings.append(f"Skipped {label}: exceeds 1 MiB item limit")
        return None
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        warnings.append(f"Skipped {label}: not valid UTF-8 text")
        return None


def scan_config(project: Path) -> DiscoveredConfig:
    result = DiscoveredConfig()
    target = project / ".opencode"
    if target.is_symlink() or (target.exists() and not target.is_dir()):
        result.warnings.append(f"{target} must be a real directory; authorization will refuse it")
        return result
    if not target.exists():
        result.warnings.append(f"No .opencode directory yet; it will be created during authorization")
        return result

    context_dir = target / "context"
    if context_dir.is_dir() and not context_dir.is_symlink():
        for file in sorted(context_dir.iterdir()):
            if file.suffix != ".md" or not file.is_file():
                continue
            slug = file.stem
            if not SLUG_RE.match(slug):
                result.warnings.append(f"Skipped context file with invalid slug: {file}")
                continue
            body = read_text(file, f"context/{file.name}", result.warnings)
            if body is not None:
                result.contexts.append((slug, file))
                result.configs.append(("context", slug, body))
    elif context_dir.exists():
        result.warnings.append(f"Skipped non-directory context path: {context_dir}")

    agents_dir = target / "agents"
    if agents_dir.is_dir() and not agents_dir.is_symlink():
        for file in sorted(agents_dir.iterdir()):
            if file.suffix != ".md" or not file.is_file():
                continue
            slug = file.stem
            if not SLUG_RE.match(slug):
                result.warnings.append(f"Skipped agent file with invalid slug: {file}")
                continue
            if slug in RESERVED_AGENT_NAMES:
                result.warnings.append(f"Skipped reserved built-in agent name: {slug}")
                continue
            content = read_text(file, f"agents/{file.name}", result.warnings)
            if content is not None:
                result.agents.append((slug, file))
                result.configs.append(("agent", slug, content))
    elif agents_dir.exists():
        result.warnings.append(f"Skipped non-directory agents path: {agents_dir}")

    skills_dir = target / "skills"
    if skills_dir.is_dir() and not skills_dir.is_symlink():
        for entry in sorted(skills_dir.iterdir()):
            if entry.is_symlink() or not entry.is_dir():
                continue
            slug = entry.name
            if not SLUG_RE.match(slug):
                result.warnings.append(f"Skipped skill directory with invalid slug: {entry}")
                continue
            if not (entry / "SKILL.md").is_file():
                result.warnings.append(f"Skipped skill without SKILL.md: {entry}")
                continue
            result.skills.append((slug, entry))
            result.configs.append(("skill", slug, entry))
    elif skills_dir.exists():
        result.warnings.append(f"Skipped non-directory skills path: {skills_dir}")

    config_file = target / "opencode.json"
    if config_file.exists():
        text = read_text(config_file, ".opencode/opencode.json", result.warnings)
        if text is not None:
            try:
                parsed = json.loads(text)
            except json.JSONDecodeError as exc:
                result.warnings.append(f"Skipped .opencode/opencode.json: invalid JSON ({exc})")
                parsed = None
            if isinstance(parsed, dict):
                seen_config_slugs: set[str] = set()
                for key, value in parsed.items():
                    if key == RESERVED_CONFIG_KEY:
                        entries = value if isinstance(value, list) else []
                        for entry in entries:
                            if not (isinstance(entry, str) and entry.startswith(".opencode/context/") and entry.endswith(".md")):
                                result.warnings.append(f"Ignored non-context instructions entry: {entry!r}")
                        continue
                    if not isinstance(key, str) or len(key) > 128 or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in key):
                        result.warnings.append(f"Skipped invalid config key: {key!r}")
                        continue
                    slug = slugify(key, "config")
                    if slug in seen_config_slugs:
                        result.warnings.append(f"Skipped config key {key!r}: slug {slug!r} collides with another root key")
                        continue
                    seen_config_slugs.add(slug)
                    result.configs.append(("config", slug, (key, value)))
            elif parsed is not None:
                result.warnings.append("Skipped .opencode/opencode.json: root value must be a JSON object")

    for name in ("opencode.json", "opencode.jsonc"):
        root_file = project / name
        if root_file.exists():
            result.warnings.append(
                f"Found root {name} outside .opencode; Changent never reads or modifies it and OpenCode may load it too"
            )
    for ignored in ("commands", "plugins", "tools"):
        if (target / ignored).exists():
            result.warnings.append(f"Left unmanaged .opencode/{ignored} untouched")
    return result


def run_make(root: Path, *args: str) -> str:
    proc = subprocess.run(["make", *args], cwd=root, text=True, capture_output=True)
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout).strip()
        raise SyncError(f"`make {' '.join(args)}` failed: {detail}")
    return proc.stdout


def encode_multipart(fields: list[tuple[str, str]], files: list[tuple[str, str, bytes]]) -> tuple[bytes, str]:
    boundary = f"----changent-skill-{secrets.token_hex(12)}"
    chunks: list[bytes] = []
    for name, value in fields:
        chunks.append(f"--{boundary}\r\n".encode())
        chunks.append(f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode())
        chunks.append(value.encode("utf-8"))
        chunks.append(b"\r\n")
    for field_name, filename, content in files:
        chunks.append(f"--{boundary}\r\n".encode())
        chunks.append(
            f'Content-Disposition: form-data; name="{field_name}"; filename="{filename}"\r\n'.encode()
        )
        chunks.append(b"Content-Type: application/octet-stream\r\n\r\n")
        chunks.append(content)
        chunks.append(b"\r\n")
    chunks.append(f"--{boundary}--\r\n".encode())
    return b"".join(chunks), boundary


class ApiClient:
    def __init__(self, base_url: str):
        self.base_url = base_url.rstrip("/")
        self.csrf: str | None = None

    def _request(
        self,
        method: str,
        path: str,
        *,
        json_body: Any = None,
        multipart: tuple[bytes, str] | None = None,
    ) -> Any:
        headers = {"Accept": "application/json"}
        data: bytes | None = None
        if json_body is not None:
            data = json.dumps(json_body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        elif multipart is not None:
            data, boundary = multipart
            headers["Content-Type"] = f"multipart/form-data; boundary={boundary}"
        if method != "GET" and self.csrf:
            headers["X-Changent-CSRF"] = self.csrf
        request = urllib.request.Request(self.base_url + path, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                payload = response.read()
                return json.loads(payload.decode("utf-8")) if payload else None
        except urllib.error.HTTPError as exc:
            body = exc.read().decode("utf-8", "replace")
            message = body
            try:
                parsed = json.loads(body)
                message = f"{parsed.get('code', 'error')}: {parsed.get('message', body)}"
                if parsed.get("details"):
                    message += f" {json.dumps(parsed['details'])}"
            except json.JSONDecodeError:
                pass
            raise SyncError(f"API {method} {path} failed ({exc.code}): {message}") from exc
        except urllib.error.URLError as exc:
            raise SyncError(f"Could not reach Changent at {self.base_url}: {exc.reason}") from exc

    def bootstrap(self) -> dict[str, Any]:
        data = self._request("GET", "/api/bootstrap")
        self.csrf = data["csrfToken"]
        return data

    def wait_for_health(self, timeout: float = 90.0) -> None:
        deadline = time.monotonic() + timeout
        last_error: Exception | None = None
        while time.monotonic() < deadline:
            try:
                self._request("GET", "/api/health")
                return
            except SyncError as exc:
                last_error = exc
                time.sleep(1.0)
        raise SyncError(f"Changent did not become healthy at {self.base_url}: {last_error}")

    def list_projects(self) -> list[dict[str, Any]]:
        return list(self._request("GET", "/api/projects").get("projects", []))

    def list_items(self) -> dict[tuple[str, str], dict[str, Any]]:
        items: dict[tuple[str, str], dict[str, Any]] = {}
        offset = 0
        while True:
            page = self._request("GET", f"/api/items?includeArchived=true&limit=200&offset={offset}")
            for item in page.get("items", []):
                items[(item["category"], item["slug"])] = item
            next_offset = page.get("nextOffset")
            if next_offset is None:
                break
            offset = int(next_offset)
        return items

    def list_profiles(self) -> list[dict[str, Any]]:
        return list(self._request("GET", "/api/profiles").get("profiles", []))

    def create_item(self, payload: dict[str, Any]) -> dict[str, Any]:
        return self._request("POST", "/api/items", json_body=payload)

    def upload_skill(self, slug: str, display_name: str, directory: Path) -> dict[str, Any]:
        files: list[tuple[str, str, bytes]] = []
        root = directory.resolve()
        for path in sorted(root.rglob("*")):
            if path.is_symlink() or not path.is_file():
                continue
            rel = path.relative_to(root).as_posix()
            files.append(("file", rel, path.read_bytes()))
        fields = [("slug", slug), ("displayName", display_name)]
        return self._request("POST", "/api/items/upload-skill", multipart=encode_multipart(fields, files))

    def create_profile(self, payload: dict[str, Any]) -> dict[str, Any]:
        return self._request("POST", "/api/profiles", json_body=payload)

    def toggle_profile_item(self, profile_id: str, expected_token: str, item_id: str, enabled: bool) -> dict[str, Any]:
        return self._request(
            "POST",
            f"/api/profiles/{profile_id}/items",
            json_body={"expectedToken": expected_token, "itemId": item_id, "enabled": enabled},
        )


def print_project_plan(plan: ProjectPlan) -> None:
    status = "already authorized" if plan.project_id and not plan.newly_authorized else "will authorize"
    print(f"- {plan.path} -> slug {plan.slug} ({status})")
    config = plan.config
    print(
        f"  found: {len(config.configs) - len(config.contexts) - len(config.agents) - len(config.skills)} config block(s), "
        f"{len(config.contexts)} context doc(s), {len(config.agents)} agent(s), {len(config.skills)} skill(s)"
    )
    for warning in config.warnings:
        print(f"  warning: {warning}")


def import_config(api: ApiClient, item_index: dict[tuple[str, str], dict[str, Any]], config: DiscoveredConfig) -> tuple[list[str], list[str], list[str]]:
    created: list[str] = []
    existing: list[str] = []
    failed: list[str] = []
    touched: list[tuple[str, str]] = []

    def handle_create(category: str, slug: str, create: Any) -> None:
        key = (category, slug)
        if key in item_index:
            item = item_index[key]
            existing.append(f"{category}:{slug} ({item['id']})")
            touched.append((category, item["id"]))
            return
        try:
            item = create()
        except SyncError as exc:
            failed.append(f"{category}:{slug}: {exc}")
            return
        item_index[key] = item
        created.append(f"{category}:{slug} ({item['id']})")
        touched.append((category, item["id"]))

    for category, slug, content in config.configs:
        if category == "context":
            handle_create(
                "context",
                slug,
                lambda slug=slug, content=content: api.create_item(
                    {"category": "context", "slug": slug, "displayName": slug, "body": content}
                ),
            )
        elif category == "agent":
            handle_create(
                "agent",
                slug,
                lambda slug=slug, content=content: api.create_item(
                    {"category": "agent", "slug": slug, "displayName": slug, "content": content}
                ),
            )
        elif category == "skill":
            handle_create(
                "skill",
                slug,
                lambda slug=slug, directory=content: api.upload_skill(slug, slug, directory),
            )
        elif category == "config":
            config_key, value = content
            handle_create(
                "config",
                slug,
                lambda slug=slug, config_key=config_key, value=value: api.create_item(
                    {
                        "category": "config",
                        "slug": slug,
                        "displayName": config_key[:120],
                        "configKey": config_key,
                        "value": value,
                    }
                ),
            )
    return created, existing, failed, touched


def ensure_profile(api: ApiClient, project_slug: str, project_path: Path, touched: list[tuple[str, str]]) -> tuple[str, str, list[str]]:
    profile_name = f"imported-{project_slug}"[:120]
    profiles = api.list_profiles()
    existing = next((p for p in profiles if p["name"].lower() == profile_name.lower()), None)
    notes: list[str] = []
    if existing is None:
        enabled: dict[str, list[str]] = {"config": [], "context": [], "skill": [], "agent": []}
        for category, item_id in touched:
            if item_id not in enabled[category]:
                enabled[category].append(item_id)
        try:
            profile = api.create_profile(
                {
                    "name": profile_name,
                    "description": f"OpenCode config imported from {project_path}",
                    "enabled": enabled,
                }
            )
        except SyncError as exc:
            raise SyncError(f"Could not create profile {profile_name}: {exc}") from exc
        return profile["id"], profile["name"], notes

    profile = existing
    already = {item_id for ids in profile["enabled"].values() for item_id in ids}
    for category, item_id in touched:
        if item_id in already:
            continue
        if any(item_id in profile["enabled"].get(cat, []) for cat in profile["enabled"]):
            continue
        try:
            profile = api.toggle_profile_item(profile["id"], profile["token"], item_id, True)
            already.add(item_id)
        except SyncError as exc:
            notes.append(f"Could not add {category}:{item_id} to profile {profile_name}: {exc}")
    return profile["id"], profile["name"], notes


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("paths", nargs="+", help="Project directories or parent directories to scan")
    parser.add_argument("--root", type=Path, default=None, help="Changent repository root")
    parser.add_argument(
        "--url",
        default=os.environ.get("CHANGENT_URL") or f"http://127.0.0.1:{os.environ.get('CHANGENT_PORT', '3000')}",
        help="Changent base URL on the host (default http://127.0.0.1:3000)",
    )
    parser.add_argument("--dry-run", action="store_true", help="Show discovered projects and config without changing anything")
    args = parser.parse_args(argv)

    try:
        root = args.root.resolve() if args.root else repo_root_from(Path(__file__).resolve().parent)
        paths = discover_projects(args.paths)
        if not paths:
            raise SyncError("No project directories found")
        manifest = read_manifest(root)
        by_path = {
            str(Path(entry["hostProjectPath"]).resolve()): entry for entry in manifest["projects"]
        }
        taken_slugs = {entry["slug"].lower() for entry in manifest["projects"]}

        plans: list[ProjectPlan] = []
        for path in paths:
            config = scan_config(path)
            existing = by_path.get(str(path))
            if existing:
                slug = existing["slug"]
                project_id = existing["id"]
                newly = False
            else:
                base = slugify(path.name, "project")
                slug = base
                suffix = 2
                while slug.lower() in taken_slugs:
                    tail = f"-{suffix}"
                    slug = f"{base[: 100 - len(tail)]}{tail}".strip("-")
                    suffix += 1
                taken_slugs.add(slug.lower())
                project_id = None
                newly = True
            plans.append(ProjectPlan(path=path, slug=slug, project_id=project_id, newly_authorized=newly, config=config))

        print("Discovered projects:")
        for plan in plans:
            print_project_plan(plan)

        if args.dry_run:
            print("\nDry run: no files, authorization, container, or library state were changed.")
            return 0

        for plan in plans:
            if plan.newly_authorized:
                print(f"\nAuthorizing {plan.slug} at {plan.path}...")
                run_make(root, "add-project", f"NAME={plan.slug}", f"PROJECT_PATH={plan.path}")
                print(run_make(root, "authorized").strip())
            else:
                print(f"\nProject {plan.slug} is already authorized ({plan.project_id}).")

        manifest = read_manifest(root)
        by_path = {
            str(Path(entry["hostProjectPath"]).resolve()): entry for entry in manifest["projects"]
        }
        for plan in plans:
            entry = by_path.get(str(plan.path))
            if not entry:
                raise SyncError(f"Project {plan.path} missing from access.json after authorization")
            plan.project_id = entry["id"]
            plan.slug = entry["slug"]

        auth_report = run_make(root, "authorized")
        needs_restart = any(plan.newly_authorized for plan in plans) or "restart required" in auth_report or "not running" in auth_report
        if needs_restart:
            print("\nRestarting Changent to apply mount changes...")
            print(run_make(root, "restart").strip())
        else:
            print("\nChangent mounts already in sync.")

        api = ApiClient(args.url)
        api.wait_for_health()
        api.bootstrap()

        api_projects = {project["id"]: project for project in api.list_projects()}
        for plan in plans:
            listed = api_projects.get(plan.project_id or "")
            if not listed:
                raise SyncError(f"Authorized project {plan.slug} is not listed by the app; run `make authorized` / `make restart`")
            if not listed.get("available", False):
                print(f"WARNING: target for {plan.slug} is unavailable: {listed.get('unavailableReason', 'unknown reason')}")

        item_index = api.list_items()
        failures: list[str] = []
        for plan in plans:
            print(f"\nImporting config for {plan.slug}...")
            try:
                created, existing, failed, touched = import_config(api, item_index, plan.config)
            except Exception as exc:  # noqa: BLE001 - keep other projects processing
                failures.append(f"{plan.slug}: {exc}")
                print(f"  ERROR: {exc}")
                continue
            for line in created:
                print(f"  created {line}")
            for line in existing:
                print(f"  reused {line}")
            for line in failed:
                print(f"  FAILED {line}")
                failures.extend(f"{plan.slug}: {line}" for line in failed)
            if not touched:
                print("  no config items found to import")
            try:
                profile_id, profile_name, notes = ensure_profile(api, plan.slug, plan.path, touched)
                print(f"  profile {profile_name} ({profile_id}) includes {len(touched)} item(s)")
                for note in notes:
                    print(f"  WARNING: {note}")
                    failures.append(f"{plan.slug}: {note}")
            except SyncError as exc:
                print(f"  ERROR: {exc}")
                failures.append(f"{plan.slug}: {exc}")

        print("\nNext steps:")
        print("- Review imported items and the generated profile in Changent.")
        print("- Apply the profile explicitly in the UI; existing .opencode/opencode.json takeover requires confirmation.")
        if failures:
            print(f"\nCompleted with {len(failures)} error(s):")
            for failure in failures:
                print(f"- {failure}")
            return 1
        return 0
    except SyncError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
