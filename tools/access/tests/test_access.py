from __future__ import annotations

import io
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))

from tools.access import cli  # noqa: E402
from tools.access.core import (  # noqa: E402
    AccessError,
    Manifest,
    Project,
    add_project,
    atomic_write_files,
    describe_authorized,
    ensure_master_key,
    generate_compose,
    init_workspace,
    key_status,
    read_manifest,
    remove_project,
    serialize_manifest,
    serialize_runtime_manifest,
    validate_manifest,
    write_generated,
)


def make_project(pid: str, slug: str, path: str) -> Project:
    return Project(
        id=pid,
        name=slug,
        slug=slug,
        hostProjectPath=path,
        hostTargetPath=os.path.join(path, ".opencode"),
        containerTargetPath=f"/targets/{pid}/.opencode",
    )


PID1 = "11111111-1111-4111-8111-111111111111"
PID2 = "22222222-2222-4222-8222-222222222222"


class ManifestValidationTests(unittest.TestCase):
    def test_accepts_empty_and_projects(self) -> None:
        self.assertEqual(validate_manifest({"schemaVersion": 1, "projects": []}).projects, ())
        p = make_project(PID1, "alpha", "/tmp/alpha")
        m = validate_manifest({"schemaVersion": 1, "projects": [p.to_json()]})
        self.assertEqual(m.projects, (p,))

    def test_rejects_malformed_shapes(self) -> None:
        cases = [
            [],
            {},
            {"schemaVersion": 1},
            {"schemaVersion": 1, "projects": [], "extra": True},
            {"schemaVersion": 2, "projects": []},
            {"schemaVersion": True, "projects": []},
            {"schemaVersion": 1, "projects": {}},
            {"schemaVersion": 1, "projects": ["x"]},
        ]
        for raw in cases:
            with self.subTest(raw=raw), self.assertRaises(AccessError):
                validate_manifest(raw)

    def test_rejects_field_errors(self) -> None:
        base = make_project(PID1, "alpha", "/tmp/alpha").to_json()
        variants = [
            {**base, "id": "not-a-uuid"},
            {**base, "id": ""},
            {**base, "slug": "Bad_Slug"},
            {**base, "name": ""},
            {**base, "hostProjectPath": "relative/path"},
            {**base, "hostProjectPath": "/tmp/../tmp/alpha"},
            {**base, "hostProjectPath": "/"},
            {**base, "hostTargetPath": "/tmp/other/.opencode"},
            {**base, "containerTargetPath": "/targets/wrong/.opencode"},
            {k: v for k, v in base.items() if k != "name"},
            {**base, "unknown": 1},
        ]
        for raw in variants:
            with self.subTest(raw=raw), self.assertRaises(AccessError):
                validate_manifest({"schemaVersion": 1, "projects": [raw]})

    def test_rejects_duplicates(self) -> None:
        p1 = make_project(PID1, "alpha", "/tmp/a")
        dup_id = make_project(PID1, "beta", "/tmp/b")
        dup_slug = make_project(PID2, "alpha", "/tmp/b")
        dup_target = make_project(PID2, "beta", "/tmp/a")
        for projects in ([p1, dup_id], [p1, dup_slug], [p1, dup_target]):
            with self.assertRaises(AccessError):
                validate_manifest({"schemaVersion": 1, "projects": [p.to_json() for p in projects]})

    def test_read_manifest_errors(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            missing = Path(td) / "missing.json"
            with self.assertRaises(AccessError):
                read_manifest(missing)
            bad = Path(td) / "access.json"
            bad.write_text("{nope", encoding="utf-8")
            with self.assertRaises(AccessError):
                read_manifest(bad)


class GenerationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.root.mkdir(exist_ok=True)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_init_idempotent_preserves_key_and_is_deterministic(self) -> None:
        m1 = init_workspace(self.root)
        self.assertEqual(m1.projects, ())
        key = self.root / ".secrets" / "master.key"
        self.assertEqual(len(key.read_bytes()), 32)
        self.assertEqual(stat.S_IMODE(key.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE((self.root / "data").stat().st_mode), 0o700)
        self.assertTrue((self.root / "data" / "tmp").is_dir())
        first_key = key.read_bytes()
        compose1 = (self.root / "docker-compose.yaml").read_text()
        runtime1 = (self.root / "generated" / "runtime-access.json").read_text()
        init_workspace(self.root)
        self.assertEqual(key.read_bytes(), first_key)
        self.assertEqual((self.root / "docker-compose.yaml").read_text(), compose1)
        self.assertEqual((self.root / "generated" / "runtime-access.json").read_text(), runtime1)
        self.assertIn("present", key_status(self.root))

    def test_empty_manifest_compose_mounts_exact(self) -> None:
        init_workspace(self.root)
        compose = (self.root / "docker-compose.yaml").read_text()
        self.assertNotIn("version:", compose)
        self.assertIn("./data:/data:rw", compose)
        self.assertIn("./generated/runtime-access.json:/app/config/access.json:ro", compose)
        self.assertIn("file: ./.secrets/master.key", compose)
        self.assertIn("read_only: true", compose)
        self.assertIn("no-new-privileges:true", compose)
        self.assertIn("cap_drop:", compose)
        self.assertIn("127.0.0.1:${CHANGENT_PORT:-3000}:3000", compose)
        self.assertEqual(compose.count("  - ./data"), 1)
        self.assertNotIn("docker.sock", compose)

    def test_multi_project_generation_is_deterministic_and_ordered(self) -> None:
        init_workspace(self.root)
        pa = self.root / "host-a"
        pb = self.root / "host-b"
        pa.mkdir()
        pb.mkdir()
        b = add_project(self.root, "zeta", str(pb))
        a = add_project(self.root, "alpha", str(pa))
        compose1 = (self.root / "docker-compose.yaml").read_text()
        runtime1 = (self.root / "generated" / "runtime-access.json").read_text()
        self.assertLess(compose1.index(a.containerTargetPath), compose1.index(b.containerTargetPath))
        manifest = read_manifest(self.root / "access.json")
        self.assertEqual(serialize_runtime_manifest(manifest), runtime1)
        write_generated(self.root, manifest)
        self.assertEqual((self.root / "docker-compose.yaml").read_text(), compose1)
        self.assertEqual((self.root / "generated" / "runtime-access.json").read_text(), runtime1)
        runtime = json.loads(runtime1)
        self.assertEqual(
            set(runtime["projects"][0].keys()),
            {"id", "name", "slug", "containerTargetPath"},
        )
        # access.json stays in insertion order, runtime manifest is sorted by slug
        raw = json.loads((self.root / "access.json").read_text())
        self.assertEqual([p["slug"] for p in raw["projects"]], ["zeta", "alpha"])
        self.assertEqual([p["slug"] for p in runtime["projects"]], ["alpha", "zeta"])

    def test_add_project_creates_only_missing_target_and_preserves_contents(self) -> None:
        init_workspace(self.root)
        project = self.root / "project"
        project.mkdir()
        created = add_project(self.root, "alpha", str(project))
        target = project / ".opencode"
        self.assertTrue(target.is_dir())
        self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o775)
        self.assertEqual(created.containerTargetPath, f"/targets/{created.id}/.opencode")
        (target / "keep.txt").write_text("keep")
        (target / "sub").mkdir()
        project2 = self.root / "project2"
        project2.mkdir()
        (project2 / ".opencode").mkdir()
        (project2 / ".opencode" / "existing.txt").write_text("unchanged")
        add_project(self.root, "beta", str(project2))
        self.assertEqual((project2 / ".opencode" / "existing.txt").read_text(), "unchanged")
        self.assertEqual((target / "keep.txt").read_text(), "keep")
        self.assertTrue((target / "sub").is_dir())

    def test_add_project_validation_failure_leaves_artifacts_byte_identical(self) -> None:
        init_workspace(self.root)
        before = {
            p: p.read_bytes()
            for p in [
                self.root / "access.json",
                self.root / "docker-compose.yaml",
                self.root / "generated" / "runtime-access.json",
            ]
        }
        good = self.root / "good"
        good.mkdir()
        add_project(self.root, "good", str(good))
        before = {
            p: p.read_bytes()
            for p in [
                self.root / "access.json",
                self.root / "docker-compose.yaml",
                self.root / "generated" / "runtime-access.json",
            ]
        }
        existing_file = self.root / "file-opencode"
        existing_file.mkdir()
        (existing_file / ".opencode").write_text("i am a file")
        symlink_parent = self.root / "symlink-parent"
        symlink_parent.mkdir()
        os.symlink("/tmp", symlink_parent / ".opencode")
        bad_cases = [
            ("Bad Slug", str(good)),
            ("good", str(good)),
            ("other", "relative/path"),
            ("other", str(good) + "/"),
            ("other", str(self.root / "missing")),
            ("other", str(existing_file)),
            ("other", str(symlink_parent)),
            ("other", "/"),
        ]
        for slug, path in bad_cases:
            with self.subTest(slug=slug, path=path), self.assertRaises(AccessError):
                add_project(self.root, slug, path)
            for p, content in before.items():
                self.assertEqual(p.read_bytes(), content)
        link = self.root / "project-link"
        link.mkdir()
        os.symlink(link, self.root / "linked-project")
        with self.assertRaises(AccessError):
            add_project(self.root, "linked", str(self.root / "linked-project"))

    def test_add_project_rolls_back_created_target_on_write_failure(self) -> None:
        init_workspace(self.root)
        project = self.root / "project"
        project.mkdir()
        with mock.patch("tools.access.core.atomic_write_files", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                add_project(self.root, "alpha", str(project))
        self.assertFalse((project / ".opencode").exists())
        self.assertEqual(read_manifest(self.root / "access.json").projects, ())

    def test_remove_project_by_name_and_id_keeps_host_files(self) -> None:
        init_workspace(self.root)
        p1 = self.root / "p1"
        p2 = self.root / "p2"
        p1.mkdir()
        p2.mkdir()
        a = add_project(self.root, "alpha", str(p1))
        b = add_project(self.root, "beta", str(p2))
        (p1 / ".opencode" / "file.txt").write_text("host")
        removed = remove_project(self.root, slug="alpha")
        self.assertEqual(removed.id, a.id)
        self.assertTrue((p1 / ".opencode" / "file.txt").exists())
        self.assertNotIn(a.containerTargetPath, (self.root / "docker-compose.yaml").read_text())
        self.assertNotIn("alpha", (self.root / "generated" / "runtime-access.json").read_text())
        removed2 = remove_project(self.root, project_id=b.id)
        self.assertEqual(removed2.slug, "beta")
        self.assertEqual(read_manifest(self.root / "access.json").projects, ())
        with self.assertRaises(AccessError):
            remove_project(self.root, slug="missing")
        with self.assertRaises(AccessError):
            remove_project(self.root)
        with self.assertRaises(AccessError):
            remove_project(self.root, slug="alpha", project_id=PID1)

    def test_atomic_write_rolls_back_on_replace_failure(self) -> None:
        a = self.root / "a.txt"
        b = self.root / "b.txt"
        a.write_text("old-a")
        calls = {"n": 0}
        real_replace = os.replace

        def flaky(src: str, dst: str) -> None:
            calls["n"] += 1
            if calls["n"] == 2:
                raise OSError("boom")
            real_replace(src, dst)

        with mock.patch("tools.access.core.os.replace", side_effect=flaky):
            with self.assertRaises(OSError):
                atomic_write_files({a: b"new-a", b: b"new-b"})
        self.assertEqual(a.read_text(), "old-a")
        self.assertFalse(b.exists())
        leftovers = [p for p in self.root.iterdir() if p.name.startswith(".")]
        self.assertEqual(leftovers, [])

    def test_atomic_write_removes_new_file_on_rollback(self) -> None:
        new_file = self.root / "new.txt"
        existing = self.root / "existing.txt"
        existing.write_text("old")
        # replace succeeds for new file, fails for existing
        real_replace = os.replace
        calls = {"n": 0}

        def flaky(src: str, dst: str) -> None:
            calls["n"] += 1
            if calls["n"] == 2:
                raise OSError("fail")
            real_replace(src, dst)

        with mock.patch("tools.access.core.os.replace", side_effect=flaky):
            with self.assertRaises(OSError):
                atomic_write_files({new_file: b"new", existing: b"changed"})
        self.assertFalse(new_file.exists())
        self.assertEqual(existing.read_text(), "old")

    def test_master_key_existing_invalid_path(self) -> None:
        (self.root / ".secrets").mkdir()
        os.mkdir(self.root / ".secrets" / "master.key")
        with self.assertRaises(AccessError):
            ensure_master_key(self.root)

    def test_master_key_symlink_rejected(self) -> None:
        (self.root / ".secrets").mkdir()
        target = self.root / "target"
        target.write_bytes(b"x")
        os.symlink(target, self.root / ".secrets" / "master.key")
        with self.assertRaises(AccessError):
            ensure_master_key(self.root)
        self.assertEqual(key_status(self.root), "invalid (not a regular file)")

    def test_key_status_missing(self) -> None:
        self.assertTrue(key_status(self.root).startswith("missing") or "present" in key_status(self.root))
        (self.root / ".secrets").mkdir()
        self.assertEqual(key_status(self.root), "missing")

    def test_generate_compose_special_characters_quoted(self) -> None:
        p = make_project(PID1, "alpha", "/tmp/my project")
        compose = generate_compose(Manifest(projects=(p,)))
        self.assertIn('"/tmp/my project/.opencode:/targets/' + PID1 + '/.opencode:rw"', compose)

    def test_describe_authorized_compares_running_mounts(self) -> None:
        p = make_project(PID1, "alpha", "/tmp/alpha")
        m = Manifest(projects=(p,))
        not_running = describe_authorized(m, None)
        self.assertIn("not running", not_running)
        self.assertNotIn("secret-value", not_running)
        desired = [
            {"Destination": "/data"},
            {"Destination": "/app/config/access.json"},
            {"Destination": "/run/secrets/app_master_key"},
            {"Destination": p.containerTargetPath},
        ]
        in_sync = describe_authorized(m, desired)
        self.assertIn("in sync", in_sync)
        drift = describe_authorized(m, desired[:3])
        self.assertIn("restart required", drift)
        self.assertIn(p.containerTargetPath, drift)
        extra = describe_authorized(m, desired + [{"Destination": "/targets/stale/.opencode"}])
        self.assertIn("Extra in running container", extra)

    def test_serialize_manifest_round_trip(self) -> None:
        p = make_project(PID1, "alpha", "/tmp/alpha")
        m = Manifest(projects=(p,))
        parsed = json.loads(serialize_manifest(m))
        self.assertEqual(validate_manifest(parsed), m)


class CliTests(unittest.TestCase):
    def test_cli_lifecycle(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            (root / "proj").mkdir()
            out = io.StringIO()
            with redirect_stdout(out):
                self.assertEqual(cli.main(["--root", str(root), "init"]), 0)
            self.assertIn("Master key", out.getvalue())
            out = io.StringIO()
            with redirect_stdout(out):
                self.assertEqual(
                    cli.main(["--root", str(root), "add-project", "--name", "alpha", "--path", str(root / "proj")]),
                    0,
                )
            self.assertIn("make restart", out.getvalue())
            out = io.StringIO()
            with redirect_stdout(out), mock.patch("tools.access.cli._running_mounts", return_value=None):
                self.assertEqual(cli.main(["--root", str(root), "authorized"]), 0)
            self.assertIn("not running", out.getvalue())
            out = io.StringIO()
            with redirect_stdout(out), mock.patch("tools.access.cli._running_mounts", return_value=[]), mock.patch("tools.access.cli._container_state", return_value="running"):
                self.assertEqual(cli.main(["--root", str(root), "status"]), 0)
            self.assertIn("Key status", out.getvalue())
            out = io.StringIO()
            with redirect_stdout(out):
                self.assertEqual(cli.main(["--root", str(root), "generate"]), 0)
            out = io.StringIO()
            with redirect_stdout(out):
                self.assertEqual(cli.main(["--root", str(root), "remove-project", "--name", "alpha"]), 0)
            err = io.StringIO()
            with redirect_stderr(err):
                self.assertEqual(cli.main(["--root", str(root), "add-project", "--name", "BAD", "--path", str(root / "proj")]), 1)
            self.assertIn("error:", err.getvalue())
            err = io.StringIO()
            with redirect_stderr(err):
                self.assertEqual(cli.main(["--root", str(root), "remove-project", "--name", "nope"]), 1)
            self.assertIn("error:", err.getvalue())
            err = io.StringIO()
            with redirect_stderr(err):
                self.assertEqual(cli.main(["--root", str(root), "remove-project", "--name", "a", "--id", PID1]), 1)
            err = io.StringIO()
            with redirect_stderr(err):
                self.assertEqual(cli.main(["--root", str(root), "remove-project"]), 1)

    def test_cli_running_mounts_in_sync_prints_no_warning(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            out = io.StringIO()
            with redirect_stdout(out):
                cli.main(["--root", str(root), "init"])
            mounts = [
                {"Destination": "/data"},
                {"Destination": "/app/config/access.json"},
                {"Destination": "/run/secrets/app_master_key"},
            ]
            out = io.StringIO()
            with redirect_stdout(out), mock.patch("tools.access.cli._running_mounts", return_value=mounts):
                self.assertEqual(cli.main(["--root", str(root), "authorized"]), 0)
            self.assertIn("in sync", out.getvalue())
            self.assertNotIn("WARNING", out.getvalue())

    def test_container_state_parsing(self) -> None:
        with mock.patch(
            "tools.access.cli.subprocess.run",
            return_value=subprocess.CompletedProcess(["docker"], 0, stdout="running\n", stderr=""),
        ):
            self.assertEqual(cli._container_state(), "running")
        with mock.patch(
            "tools.access.cli.subprocess.run",
            return_value=subprocess.CompletedProcess(["docker"], 1, stdout="", stderr="no"),
        ):
            self.assertEqual(cli._container_state(), "not running")

    def test_running_mounts_parses_docker_output(self) -> None:
        completed = subprocess.CompletedProcess(["docker"], 0, stdout='[{"Destination":"/data"}]', stderr="")
        with mock.patch("tools.access.cli.subprocess.run", return_value=completed):
            self.assertEqual(cli._running_mounts(), [{"Destination": "/data"}])
        bad = subprocess.CompletedProcess(["docker"], 1, stdout="", stderr="no such container")
        with mock.patch("tools.access.cli.subprocess.run", return_value=bad):
            self.assertIsNone(cli._running_mounts())
        with mock.patch("tools.access.cli.subprocess.run", return_value=subprocess.CompletedProcess(["docker"], 0, stdout="not json", stderr="")):
            self.assertIsNone(cli._running_mounts())
        with mock.patch("tools.access.cli.subprocess.run", return_value=subprocess.CompletedProcess(["docker"], 0, stdout='{"a":1}', stderr="")):
            self.assertIsNone(cli._running_mounts())


if __name__ == "__main__":
    unittest.main()
