"""Access manifest validation and deterministic Compose/runtime generation.

Uses only the Python standard library. All mutations are validated fully before
any host artifact is changed, and multi-file writes are staged then replaced.
"""
from __future__ import annotations

import json
import os
import re
import stat
import tempfile
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

SLUG_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
)
MANIFEST_KEYS = {"schemaVersion", "projects"}
PROJECT_KEYS = {
    "id",
    "name",
    "slug",
    "hostProjectPath",
    "hostTargetPath",
    "containerTargetPath",
}
RUNTIME_KEYS = {"schemaVersion", "projects"}
RUNTIME_PROJECT_KEYS = {"id", "name", "slug", "containerTargetPath"}


class AccessError(Exception):
    """A validation or generation error safe to show to the host operator."""


@dataclass(frozen=True)
class Project:
    id: str
    name: str
    slug: str
    hostProjectPath: str
    hostTargetPath: str
    containerTargetPath: str

    def to_json(self) -> dict[str, str]:
        return {
            "id": self.id,
            "name": self.name,
            "slug": self.slug,
            "hostProjectPath": self.hostProjectPath,
            "hostTargetPath": self.hostTargetPath,
            "containerTargetPath": self.containerTargetPath,
        }

    def to_runtime_json(self) -> dict[str, str]:
        return {
            "id": self.id,
            "name": self.name,
            "slug": self.slug,
            "containerTargetPath": self.containerTargetPath,
        }


@dataclass(frozen=True)
class Manifest:
    projects: tuple[Project, ...]

    def to_json(self) -> dict[str, Any]:
        return {"schemaVersion": 1, "projects": [p.to_json() for p in self.projects]}

    def to_runtime_json(self) -> dict[str, Any]:
        ordered = sorted(self.projects, key=lambda p: p.slug)
        return {
            "schemaVersion": 1,
            "projects": [p.to_runtime_json() for p in ordered],
        }


def _require_str(value: Any, where: str) -> str:
    if not isinstance(value, str) or not value:
        raise AccessError(f"{where} must be a non-empty string")
    return value


def _validate_project(raw: Any, index: int) -> Project:
    if not isinstance(raw, dict):
        raise AccessError(f"projects[{index}] must be an object")
    unknown = set(raw.keys()) - PROJECT_KEYS
    if unknown:
        raise AccessError(
            f"projects[{index}] has unknown field(s): {', '.join(sorted(unknown))}"
        )
    missing = PROJECT_KEYS - set(raw.keys())
    if missing:
        raise AccessError(
            f"projects[{index}] is missing field(s): {', '.join(sorted(missing))}"
        )
    project_id = _require_str(raw["id"], f"projects[{index}].id")
    if not UUID_RE.match(project_id):
        raise AccessError(f"projects[{index}].id must be a canonical UUID")
    name = _require_str(raw["name"], f"projects[{index}].name")
    slug = _require_str(raw["slug"], f"projects[{index}].slug")
    if not SLUG_RE.match(slug):
        raise AccessError(
            f"projects[{index}].slug must match ^[a-z0-9]+(?:-[a-z0-9]+)*$"
        )
    host_project = _require_str(raw["hostProjectPath"], f"projects[{index}].hostProjectPath")
    host_target = _require_str(raw["hostTargetPath"], f"projects[{index}].hostTargetPath")
    container_target = _require_str(
        raw["containerTargetPath"], f"projects[{index}].containerTargetPath"
    )
    if not os.path.isabs(host_project) or os.path.normpath(host_project) != host_project:
        raise AccessError(f"projects[{index}].hostProjectPath must be absolute and normalized")
    if host_project == "/":
        raise AccessError(f"projects[{index}].hostProjectPath cannot be the filesystem root")
    if host_target != os.path.join(host_project, ".opencode"):
        raise AccessError(
            f"projects[{index}].hostTargetPath must equal <hostProjectPath>/.opencode"
        )
    expected_container = f"/targets/{project_id}/.opencode"
    if container_target != expected_container:
        raise AccessError(
            f"projects[{index}].containerTargetPath must be {expected_container}"
        )
    return Project(
        id=project_id,
        name=name,
        slug=slug,
        hostProjectPath=host_project,
        hostTargetPath=host_target,
        containerTargetPath=container_target,
    )


def validate_manifest(raw: Any) -> Manifest:
    if not isinstance(raw, dict):
        raise AccessError("access manifest must be a JSON object")
    unknown = set(raw.keys()) - MANIFEST_KEYS
    if unknown:
        raise AccessError(f"access manifest has unknown field(s): {', '.join(sorted(unknown))}")
    if set(raw.keys()) != MANIFEST_KEYS:
        raise AccessError("access manifest requires schemaVersion and projects")
    if raw["schemaVersion"] != 1 or isinstance(raw["schemaVersion"], bool):
        raise AccessError("access manifest schemaVersion must be 1")
    projects_raw = raw["projects"]
    if not isinstance(projects_raw, list):
        raise AccessError("access manifest projects must be an array")
    projects = tuple(_validate_project(p, i) for i, p in enumerate(projects_raw))
    seen_ids: set[str] = set()
    seen_slugs: set[str] = set()
    seen_targets: set[str] = set()
    for p in projects:
        if p.id in seen_ids:
            raise AccessError(f"duplicate project id: {p.id}")
        if p.slug.lower() in seen_slugs:
            raise AccessError(f"duplicate project slug: {p.slug}")
        if p.hostTargetPath in seen_targets:
            raise AccessError(f"duplicate host target path: {p.hostTargetPath}")
        seen_ids.add(p.id)
        seen_slugs.add(p.slug.lower())
        seen_targets.add(p.hostTargetPath)
    return Manifest(projects=projects)


def read_manifest(path: Path) -> Manifest:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise AccessError(f"access manifest not found: {path}") from exc
    except json.JSONDecodeError as exc:
        raise AccessError(f"access manifest is not valid JSON: {exc.msg}") from exc
    return validate_manifest(raw)


def serialize_manifest(manifest: Manifest) -> str:
    return json.dumps(manifest.to_json(), indent=2, ensure_ascii=False) + "\n"


def serialize_runtime_manifest(manifest: Manifest) -> str:
    return json.dumps(manifest.to_runtime_json(), indent=2, ensure_ascii=False) + "\n"


def _q(value: str) -> str:
    """Quote a YAML scalar safely for deterministic output."""
    return json.dumps(value)


def generate_compose(manifest: Manifest) -> str:
    """Generate docker-compose.yaml. Only the mounts in SPEC §4.1 are declared."""
    ordered = sorted(manifest.projects, key=lambda p: p.slug)
    lines: list[str] = [
        "# Generated from access.json by tools/access. Do not edit by hand.",
        "services:",
        "  changent:",
        "    build:",
        "      context: .",
        "      dockerfile: Dockerfile",
        "    image: changent:local",
        "    container_name: changent-app",
        "    user: \"${APP_UID:-1000}:${APP_GID:-1000}\"",
        "    read_only: true",
        "    tmpfs:",
        "      - /tmp:size=64m,mode=1777",
        "    cap_drop:",
        "      - ALL",
        "    security_opt:",
        "      - no-new-privileges:true",
        "    restart: unless-stopped",
        "    ports:",
        "      - \"127.0.0.1:${CHANGENT_PORT:-3000}:3000\"",
        "    environment:",
        "      PORT: \"3000\"",
        "      HOST: \"0.0.0.0\"",
        "    volumes:",
        "      - ./data:/data:rw",
        "      - ./generated/runtime-access.json:/app/config/access.json:ro",
    ]
    for p in ordered:
        lines.append("      - " + _q(f"{p.hostTargetPath}:{p.containerTargetPath}:rw"))
    lines.extend(
        [
            "    secrets:",
            "      - source: app_master_key",
            "        target: /run/secrets/app_master_key",
            "    healthcheck:",
            "      test: [\"CMD\", \"node\", \"-e\", \"fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\"]",
            "      interval: 30s",
            "      timeout: 5s",
            "      retries: 3",
            "      start_period: 10s",
            "secrets:",
            "  app_master_key:",
            "    file: ./.secrets/master.key",
        ]
    )
    return "\n".join(lines) + "\n"


def ensure_directories(root: Path) -> None:
    (root / "data").mkdir(parents=True, exist_ok=True)
    (root / "data" / "tmp").mkdir(parents=True, exist_ok=True)
    (root / "generated").mkdir(parents=True, exist_ok=True)
    os.chmod(root / "data", 0o700)
    os.chmod(root / "data" / "tmp", 0o700)


def ensure_master_key(root: Path) -> bool:
    """Create a 32-byte master key if absent, mode 0600. Returns True if created."""
    secrets_dir = root / ".secrets"
    secrets_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(secrets_dir, 0o700)
    key_path = secrets_dir / "master.key"
    if key_path.exists():
        if key_path.is_symlink() or not key_path.is_file():
            raise AccessError("master key path exists but is not a regular file")
        return False
    data = os.urandom(32)
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    fd = os.open(key_path, flags, 0o600)
    try:
        os.write(fd, data)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.chmod(key_path, 0o600)
    return True


def atomic_write_files(files: dict[Path, bytes]) -> None:
    """Write multiple files with per-file atomic replace and rollback on failure."""
    staged: dict[Path, Path] = {}
    backups: dict[Path, bytes | None] = {}
    replaced: list[Path] = []
    try:
        for target, content in files.items():
            target.parent.mkdir(parents=True, exist_ok=True)
            backups[target] = target.read_bytes() if target.exists() else None
            fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.", dir=str(target.parent))
            tmp_path = Path(tmp_name)
            try:
                with os.fdopen(fd, "wb") as handle:
                    handle.write(content)
                    handle.flush()
                    os.fsync(handle.fileno())
            except Exception:
                tmp_path.unlink(missing_ok=True)
                raise
            os.chmod(tmp_path, 0o644)
            staged[target] = tmp_path
        for target in files:
            os.replace(staged[target], target)
            replaced.append(target)
        for target in replaced:
            dir_fd = os.open(target.parent, os.O_RDONLY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
    except Exception:
        for target in replaced:
            previous = backups[target]
            if previous is None:
                target.unlink(missing_ok=True)
            else:
                target.write_bytes(previous)
        for tmp_path in staged.values():
            tmp_path.unlink(missing_ok=True)
        raise


def artifact_contents(root: Path, manifest: Manifest) -> dict[Path, bytes]:
    ensure_master_key(root)
    return {
        root / "generated" / "runtime-access.json": serialize_runtime_manifest(manifest).encode("utf-8"),
        root / "docker-compose.yaml": generate_compose(manifest).encode("utf-8"),
    }


def write_generated(root: Path, manifest: Manifest) -> None:
    contents = artifact_contents(root, manifest)
    atomic_write_files(contents)


def init_workspace(root: Path) -> Manifest:
    ensure_directories(root)
    ensure_master_key(root)
    access_path = root / "access.json"
    if not access_path.exists():
        initial = Manifest(projects=())
        atomic_write_files({access_path: serialize_manifest(initial).encode("utf-8")})
    manifest = read_manifest(access_path)
    write_generated(root, manifest)
    return manifest


def _validate_new_project_path(project_path: str) -> Path:
    if not os.path.isabs(project_path):
        raise AccessError("project path must be absolute")
    if os.path.normpath(project_path) != project_path:
        raise AccessError("project path must be normalized (no trailing slash or '..')")
    if project_path == "/":
        raise AccessError("project path cannot be the filesystem root")
    path = Path(project_path)
    if not path.exists():
        raise AccessError(f"project path does not exist: {project_path}")
    if path.is_symlink() or not path.is_dir():
        raise AccessError(f"project path must be a directory: {project_path}")
    target = path / ".opencode"
    if os.path.lexists(target):
        if target.is_symlink():
            raise AccessError(f"refusing symlinked .opencode target: {target}")
        if not target.is_dir():
            raise AccessError(f".opencode exists but is not a directory: {target}")
    return path


def add_project(root: Path, slug: str, project_path: str) -> Project:
    if not SLUG_RE.match(slug):
        raise AccessError("project name must be a lowercase slug matching ^[a-z0-9]+(?:-[a-z0-9]+)*$")
    path = _validate_new_project_path(project_path)
    access_path = root / "access.json"
    manifest = read_manifest(access_path)
    if any(p.slug.lower() == slug.lower() for p in manifest.projects):
        raise AccessError(f"project slug already exists: {slug}")
    host_target = str(path / ".opencode")
    if any(p.hostTargetPath == host_target for p in manifest.projects):
        raise AccessError(f"host target path is already authorized: {host_target}")
    project_id = str(uuid.uuid4())
    project = Project(
        id=project_id,
        name=slug,
        slug=slug,
        hostProjectPath=str(path),
        hostTargetPath=host_target,
        containerTargetPath=f"/targets/{project_id}/.opencode",
    )
    updated = Manifest(projects=manifest.projects + (project,))
    contents = artifact_contents(root, updated)
    contents[access_path] = serialize_manifest(updated).encode("utf-8")
    created_target = not os.path.lexists(path / ".opencode")
    if created_target:
        os.mkdir(path / ".opencode", 0o775)
        os.chmod(path / ".opencode", 0o775)
    try:
        atomic_write_files(contents)
    except Exception:
        if created_target:
            try:
                os.rmdir(path / ".opencode")
            except OSError:
                pass
        raise
    return project


def remove_project(root: Path, *, slug: str | None = None, project_id: str | None = None) -> Project:
    if bool(slug) == bool(project_id):
        raise AccessError("specify exactly one of project slug or project id")
    access_path = root / "access.json"
    manifest = read_manifest(access_path)
    removed: Project | None = None
    remaining: list[Project] = []
    for p in manifest.projects:
        match = p.id == project_id if project_id else p.slug == slug
        if match and removed is None:
            removed = p
        else:
            remaining.append(p)
    if removed is None:
        raise AccessError("authorized project not found")
    updated = Manifest(projects=tuple(remaining))
    contents = artifact_contents(root, updated)
    contents[access_path] = serialize_manifest(updated).encode("utf-8")
    atomic_write_files(contents)
    return removed


def describe_authorized(manifest: Manifest, running_mounts: list[dict[str, str]] | None = None) -> str:
    """Human-readable declaration of authorized mounts plus running-container comparison."""
    lines = [
        "Changent authorized mounts:",
        "  data        ./data                                    -> /data                            read-write",
        "  manifest    ./generated/runtime-access.json           -> /app/config/access.json          read-only",
        "  secret      ./.secrets/master.key                     -> /run/secrets/app_master_key      read-only",
    ]
    desired: list[tuple[str, str]] = [
        ("data", "/data"),
        ("manifest", "/app/config/access.json"),
        ("secret", "/run/secrets/app_master_key"),
    ]
    for p in sorted(manifest.projects, key=lambda item: item.slug):
        lines.append(
            f"  project     {p.slug} ({p.id})  {p.hostTargetPath} -> {p.containerTargetPath} read-write"
        )
        desired.append((p.slug, p.containerTargetPath))
    if running_mounts is None:
        lines.append("Status: not running (no running container mounts to compare).")
        return "\n".join(lines)
    actual_destinations = {m.get("Destination") for m in running_mounts}
    desired_destinations = {dest for _, dest in desired}
    missing = sorted(d for d in desired_destinations if d not in actual_destinations)
    extra = sorted(d for d in actual_destinations if d and d not in desired_destinations)
    if missing or extra:
        lines.append("Status: restart required (running mounts differ from declared mounts).")
        if missing:
            lines.append("  Missing in running container: " + ", ".join(missing))
        if extra:
            lines.append("  Extra in running container: " + ", ".join(extra))
        lines.append("  WARNING: restart required — run `make restart`.")
    else:
        lines.append("Status: in sync with running container.")
    return "\n".join(lines)


def key_status(root: Path) -> str:
    key_path = root / ".secrets" / "master.key"
    try:
        st = os.lstat(key_path)
    except FileNotFoundError:
        return "missing"
    if not stat.S_ISREG(st.st_mode):
        return "invalid (not a regular file)"
    return f"present ({st.st_size} bytes, mode {stat.S_IMODE(st.st_mode):04o})"
