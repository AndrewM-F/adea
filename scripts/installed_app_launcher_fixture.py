"""Exercise packaged launcher and Bun bytes with a harmless Worker only.

The private fixture contains no application entry or native wrapper. It is
preserved after execution; a bounded process-group cleanup precedes lease close.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from installed_app_native_lease import create_native_lease
from installed_app_package_stage import BUNDLED_BUN_VERSION, ELECTROBUN_VERSION, digest


def run_fixture_process(args, *, cwd, env, fds, timeout=15, observations=None):
    """Kill and check the cooperative process group before returning or raising."""
    events = observations if observations is not None else []
    child = subprocess.Popen(
        args,
        cwd=cwd,
        env=env,
        pass_fds=fds,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
    )
    events.append(
        {
            "event": "started",
            "pid": child.pid,
            "session": child.pid,
            "process_group": child.pid,
        }
    )
    try:
        result = child.communicate(timeout=timeout)
        events.append({"event": "exited", "returncode": child.returncode})
        return result, child.returncode
    except subprocess.TimeoutExpired:
        events.append({"event": "timeout", "seconds": timeout})
        raise
    finally:
        try:
            try:
                os.killpg(child.pid, signal.SIGKILL)
                events.append(
                    {"event": "group_kill_returned", "process_group": child.pid}
                )
            except ProcessLookupError:
                events.append(
                    {"event": "group_absent_before_kill", "process_group": child.pid}
                )
            except OSError as error:
                events.append({"event": "group_kill_error", "errno": error.errno})
                raise
            try:
                child.wait(timeout=3)
                events.append(
                    {"event": "parent_reaped", "returncode": child.returncode}
                )
            except subprocess.TimeoutExpired:
                events.append({"event": "parent_reap_timeout", "seconds": 3})
                raise
            deadline = time.monotonic() + 3
            while True:
                try:
                    os.killpg(child.pid, 0)
                except ProcessLookupError:
                    events.append({"event": "group_absent", "process_group": child.pid})
                    break
                except PermissionError as error:
                    events.append(
                        {
                            "event": "group_liveness_denied",
                            "errno": error.errno,
                            "process_group": child.pid,
                        }
                    )
                    raise RuntimeError(
                        "fixture process group termination could not be verified"
                    ) from error
                if time.monotonic() >= deadline:
                    events.append(
                        {
                            "event": "group_liveness_timeout",
                            "seconds": 3,
                            "process_group": child.pid,
                        }
                    )
                    raise RuntimeError("fixture process group did not terminate")
                time.sleep(0.05)
        finally:
            for stream in (child.stdout, child.stderr):
                if stream is not None:
                    stream.close()


def run_fixture(
    launcher: Path,
    launcher_sha: str,
    bun: Path,
    bun_sha: str,
    metadata: Path,
    metadata_sha: str,
) -> tuple[Path, bool]:
    for path, expected in (
        (launcher, launcher_sha),
        (bun, bun_sha),
        (metadata, metadata_sha),
    ):
        if digest(path) != expected:
            raise ValueError("fixture input digest mismatch")
    info = json.loads(metadata.read_text())
    if (
        info.get("mainProcess") != "bun"
        or info.get("electrobunVersion") != ELECTROBUN_VERSION
        or info.get("runtimeVersions", {}).get("bun") != BUNDLED_BUN_VERSION
    ):
        raise ValueError("fixture metadata is not pinned Bun mode")
    root = Path(tempfile.mkdtemp(prefix="adea-bun-launcher-fixture-")).resolve()
    print(f"fixture={root}", file=sys.stderr, flush=True)
    macos = root / "Fixture.app/Contents/MacOS"
    resources = root / "Fixture.app/Contents/Resources"
    macos.mkdir(parents=True)
    resources.mkdir(parents=True)
    for source, target, expected in (
        (launcher, macos / "launcher", launcher_sha),
        (bun, macos / "bun", bun_sha),
        (metadata, resources / "build.json", metadata_sha),
    ):
        shutil.copyfile(source, target)
        if digest(target) != expected:
            raise ValueError("copied fixture input digest mismatch")
    (macos / "launcher").chmod(0o700)
    (macos / "bun").chmod(0o700)
    # The substitute parent and Worker only inspect inherited descriptors. They
    # never import the packaged main.js, app entry or any native library.
    descriptor_code = (
        "const keys=['PARENT_FD','ROOT_FD','CEF_FD','LEASE_FD'];\n"
        "const ids=keys.map(k=>{const s=fstatSync(Number(process.env['ADEA_INSTALLED_ACCEPTANCE_'+k]));return [s.dev,s.ino]});\n"
    )
    (resources / "fixture-worker.js").write_text(
        "import {fstatSync} from 'node:fs';\n" + descriptor_code + "postMessage(ids);\n"
    )
    (resources / "main.js").write_text(
        "import {fstatSync,writeFileSync} from 'node:fs';\n"
        + descriptor_code
        + "const worker=new Worker(new URL('./fixture-worker.js',import.meta.url).href);\n"
        + "worker.onmessage=(event)=>{writeFileSync(process.env.ADEA_FIXTURE_OUTPUT,JSON.stringify({parent:ids,worker:event.data}));worker.terminate();};\n"
        + "worker.onerror=()=>process.exit(1);\n"
    )
    lease = create_native_lease(str(root))
    observations = []
    try:
        bindings, fds = lease.native_bindings()
        expected = [[os.fstat(fd).st_dev, os.fstat(fd).st_ino] for fd in fds]
        output = root / "child-descriptors.json"
        env = {
            "HOME": str(root),
            "PATH": "/usr/bin:/bin",
            "ADEA_FIXTURE_OUTPUT": str(output),
            **bindings,
        }
        (stdout, stderr), code = run_fixture_process(
            [str(macos / "launcher")],
            cwd=macos,
            env=env,
            fds=fds,
            observations=observations,
        )
        (root / "launcher.stdout").write_bytes(stdout)
        (root / "launcher.stderr").write_bytes(stderr)
        actual = json.loads(output.read_text()) if output.exists() else None
        return root, code == 0 and actual == {"parent": expected, "worker": expected}
    finally:
        try:
            with (root / "cleanup-observation.json").open("x") as output_file:
                json.dump({"events": observations}, output_file, indent=2)
                output_file.write("\n")
        finally:
            lease.close()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--launcher", type=Path, required=True)
    parser.add_argument("--launcher-sha256", required=True)
    parser.add_argument("--bun", type=Path, required=True)
    parser.add_argument("--bun-sha256", required=True)
    parser.add_argument("--build-json", type=Path, required=True)
    parser.add_argument("--build-json-sha256", required=True)
    args = parser.parse_args()
    root, passed = run_fixture(
        args.launcher,
        args.launcher_sha256,
        args.bun,
        args.bun_sha256,
        args.build_json,
        args.build_json_sha256,
    )
    print(json.dumps({"fixture": str(root), "passed": passed}))
    if not passed:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
