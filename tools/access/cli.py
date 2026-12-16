#!/usr/bin/env python3
"""CLI entry point for the host-owned Changent access tool."""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from tools.access.core import (  # noqa: E402
    AccessError,
    add_project,
    describe_authorized,
    init_workspace,
    key_status,
    read_manifest,
    remove_project,
    write_generated,
)


def _container_state() -> str:
    try:
        inspect = subprocess.run(
            ["docker", "inspect", "-f", "{{.State.Status}}", "changent-app"],
            capture_output=True,
            text=True,
            check=False,
        )
    except FileNotFoundError:
        return "unavailable (docker not installed)"
    if inspect.returncode != 0:
        return "not running"
    return inspect.stdout.strip() or "unknown"


def _running_mounts() -> list[dict[str, str]] | None:
    """Return docker inspect mount objects for the app container, or None if not running."""
    try:
        inspect = subprocess.run(
            ["docker", "inspect", "-f", "{{json .Mounts}}", "changent-app"],
            capture_output=True,
            text=True,
            check=False,
        )
    except FileNotFoundError:
        return None
    if inspect.returncode != 0:
        return None
    try:
        data = json.loads(inspect.stdout.strip() or "null")
    except json.JSONDecodeError:
        return None
    if not isinstance(data, list):
        return None
    return [m for m in data if isinstance(m, dict)]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="tools/access")
    parser.add_argument("--root", default=Path.cwd(), type=Path)
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("init")
    sub.add_parser("generate")
    sub.add_parser("authorized")
    sub.add_parser("status")
    p_add = sub.add_parser("add-project")
    p_add.add_argument("--name", required=True)
    p_add.add_argument("--path", required=True)
    p_remove = sub.add_parser("remove-project")
    p_remove.add_argument("--name")
    p_remove.add_argument("--id")

    args = parser.parse_args(argv)
    root: Path = args.root.resolve()
    try:
        if args.command == "init":
            manifest = init_workspace(root)
            print(f"Changent initialized: {len(manifest.projects)} project(s) authorized.")
            print(f"Master key: {key_status(root)} (stored in .secrets/master.key; never copied to data/).")
            return 0
        if args.command == "generate":
            manifest = read_manifest(root / "access.json")
            write_generated(root, manifest)
            print(f"Generated docker-compose.yaml and runtime manifest for {len(manifest.projects)} project(s).")
            return 0
        if args.command == "authorized":
            manifest = read_manifest(root / "access.json")
            mounts = _running_mounts()
            print(describe_authorized(manifest, mounts))
            desired = describe_authorized(manifest, None)
            if mounts is not None:
                actual = describe_authorized(manifest, mounts)
                if "restart required" in actual:
                    print("WARNING: running container mounts differ from access.json; run `make restart`.")
            return 0
        if args.command == "status":
            manifest = read_manifest(root / "access.json")
            mounts = _running_mounts()
            report = describe_authorized(manifest, mounts)
            print(report)
            print(f"Container state: {_container_state()}")
            print(f"Key status: {key_status(root)}")
            print(f"Local URL: http://127.0.0.1:{__import__('os').environ.get('CHANGENT_PORT', '3000')}")
            return 0
        if args.command == "add-project":
            project = add_project(root, args.name, args.path)
            print(f"Authorized project {project.slug} ({project.id}).")
            print(f"Host target: {project.hostTargetPath}")
            print(f"Container target: {project.containerTargetPath}")
            print("Run: make restart")
            return 0
        if args.command == "remove-project":
            if bool(args.name) == bool(args.id):
                raise AccessError("specify exactly one of --name or --id")
            removed = remove_project(root, slug=args.name, project_id=args.id)
            print(f"Removed authorization for {removed.slug} ({removed.id}). Host files and application data were kept.")
            print("Run: make restart")
            return 0
        raise AccessError(f"unknown command: {args.command}")
    except AccessError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
