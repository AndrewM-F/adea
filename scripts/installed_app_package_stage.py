"""Prepare an isolated, non-launching Electrobun acceptance package tree.

The caller supplies a fresh directory and verified local inputs. This prepares
configuration and an input manifest; it does not compile, package, or grant
native admission. Build and post-build custody remain separate steps.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import stat
import subprocess
import argparse
from pathlib import Path
from installed_app_canary_loopback import port_from_target


ELECTROBUN_VERSION = "2.0.5"
# Electrobun 2.0.5's package/src/shared/bun-version.ts.
BUNDLED_BUN_VERSION = "1.4.4"
SOURCE_COMMIT = "d06abc9edf0b4e55116129cabbfe17bf89e11791"
PATCH_SHA256 = "32ec73883cb5af03b1d8f832aa65939710deac85b17e6338fdbeddc55d69aefa"
# The 2.0.5 devkit manifest and the build tools are observed on the macOS build
# host (see src/acceptance/README.md). Until they are recorded, staging, the
# build and the receipt check all refuse.
DEVKIT_MANIFEST_SHA256: str | None = None
TOOLS: dict[str, str | None] = {
    "bun": None,
    "bundled_bun": None,
    "node": None,
    "hutch": None,
    "engine": None,
    "cottontail": None,
}


def require_recorded_devkit(devkit_manifest: str | None) -> None:
    """Refuse until the macOS host's 2.0.5 devkit manifest digest is pinned."""
    if devkit_manifest is None:
        raise ValueError(
            f"Electrobun {ELECTROBUN_VERSION} devkit manifest digest is not recorded"
        )


def require_recorded_tools(tools: dict) -> None:
    """Refuse until every macOS host build tool digest for 2.0.5 is pinned."""
    if any(value is None for value in tools.values()):
        raise ValueError(
            f"Electrobun {ELECTROBUN_VERSION} build tool digests are not recorded"
        )


def digest(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def replace_staged_native(
    native: Path, devkit: Path, name: str = "libNativeWrapper.dylib"
) -> None:
    """Replace only the copied regular file, never a link or another path."""
    destination = devkit / name
    named = destination.lstat()
    if not stat.S_ISREG(named.st_mode) or named.st_nlink != 1:
        raise ValueError("staged native destination must be an unlinked regular file")
    fd = os.open(destination, os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        held = os.fstat(fd)
        if (
            not stat.S_ISREG(held.st_mode)
            or held.st_nlink != 1
            or (held.st_dev, held.st_ino) != (named.st_dev, named.st_ino)
        ):
            raise ValueError("staged native destination changed")
        with native.open("rb") as source, os.fdopen(fd, "wb", closefd=False) as target:
            os.ftruncate(fd, 0)
            shutil.copyfileobj(source, target)
    finally:
        os.close(fd)


def stage_acceptance_config(shell: Path) -> None:
    """Stage only in a disposable source copy; preserve original configs."""
    original = shell / "electrobun.config.ts"
    hutch = shell / "hutch.config.ts"
    acceptance_path = shell / "acceptance-electrobun.config.ts"
    for path in (original, hutch, acceptance_path):
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("staged configuration must be a regular file")
    acceptance = acceptance_path.read_text()
    anchor = "'./electrobun.config'"
    spread = "  ...production,"
    if acceptance.count(anchor) != 1 or acceptance.count(spread) != 1:
        raise ValueError("acceptance configuration anchor mismatch")
    # Exclusive copies preserve the ordinary configs before replacing the
    # fixed-name files in this owned staging tree.
    with (shell / "electrobun.production.config.ts").open("x") as out:
        out.write(original.read_text())
    with (shell / "hutch.production.config.ts").open("x") as out:
        out.write(hutch.read_text())
    original.write_text(
        acceptance.replace(anchor, "'./electrobun.production.config'").replace(
            spread, spread + "\n  scripts: {},"
        )
    )
    hutch.write_text(
        f'export default {{ electrobun: {{ version: "{ELECTROBUN_VERSION}" }} }}\n'
    )


def prepare(
    source: Path, stage: Path, devkit: Path, native: Path, core: Path, observation: Path
) -> dict:
    """Copy exact HEAD and inputs into an empty, caller-owned directory."""
    source, stage, devkit, native, core, observation = map(
        lambda p: p.resolve(strict=True),
        (source, stage, devkit, native, core, observation),
    )
    require_recorded_devkit(DEVKIT_MANIFEST_SHA256)
    if not native.is_file() or not core.is_file() or not observation.is_file():
        raise ValueError("native output and compile observation must be files")
    if not stage.is_dir() or any(stage.iterdir()):
        raise ValueError("stage must be an existing empty directory")
    if stage == source or source in stage.parents:
        raise ValueError("stage must be outside the source checkout")
    if (
        os.stat(stage).st_uid != os.getuid()
        or (os.stat(stage).st_mode & 0o7777) != 0o700
    ):
        raise ValueError("stage must be private and owned")

    def git(*args: str) -> str:
        return subprocess.check_output(
            ["git", "-C", str(source), *args], text=True
        ).strip()

    if git("status", "--porcelain"):
        raise ValueError("source checkout must be clean")
    head = git("rev-parse", "HEAD")
    record = json.loads(observation.read_text())
    if (
        record.get("electrobun_commit") != SOURCE_COMMIT
        or record.get("patch_sha256") != PATCH_SHA256
        or record.get("canary_build") is not True
    ):
        raise ValueError(
            "native compile observation does not name the pinned source and patch"
        )
    if digest(native) != record.get("library_sha256"):
        raise ValueError("native output does not match its compile observation")
    if digest(core) != record.get("core_sha256"):
        raise ValueError("Core output does not match its compile observation")
    if digest(devkit / "native-devkit.json") != DEVKIT_MANIFEST_SHA256:
        raise ValueError("unexpected native devkit manifest")
    if (
        digest(
            source
            / f"apps/desktop/shell/patches/electrobun-{ELECTROBUN_VERSION}-acceptance-native.patch"
        )
        != PATCH_SHA256
    ):
        raise ValueError("native patch digest mismatch")
    archive = stage / "source.tar"
    with archive.open("xb") as out:
        subprocess.run(
            ["git", "-C", str(source), "archive", head], stdout=out, check=True
        )
    subprocess.run(["tar", "-xf", str(archive), "-C", str(stage)], check=True)
    shell = stage / "apps/desktop/shell"
    if any(
        path.is_symlink() for path in (stage / "apps", stage / "apps/desktop", shell)
    ):
        raise ValueError("staged shell path must not contain symlinks")
    stage_acceptance_config(shell)
    staged_devkit = stage / "acceptance-devkit"
    shutil.copytree(devkit, staged_devkit, symlinks=True)
    replace_staged_native(native, staged_devkit)
    replace_staged_native(core, staged_devkit, "libElectrobunCore.dylib")
    receipt = {
        "source_head": head,
        "native_compile_observation_sha256": digest(observation),
        "native_sha256": digest(native),
        "core_sha256": digest(core),
        "native_canary_build": True,
        "patch_sha256": PATCH_SHA256,
        "devkit_manifest_sha256": DEVKIT_MANIFEST_SHA256,
        "limitations": [
            "The supplied compile observation is not a verified build attestation.",
            "The package checks selected outputs, not every bundle byte, the loaded image or native operation.",
            "Copied dependencies may contain absolute or out-of-tree symlinks; dependency custody is not hermetic.",
        ],
    }
    with (stage / "acceptance-staging.json").open("x") as out:
        json.dump(receipt, out, indent=2)
        out.write("\n")
    return receipt


def tree_digest(root: Path) -> str:
    if not root.is_dir():
        raise ValueError("client directory is missing")
    h = hashlib.sha256()
    for path in sorted(root.rglob("*")):
        if path.is_symlink():
            raise ValueError("client contains a symlink")
        if path.is_file():
            h.update(str(path.relative_to(root)).encode() + b"\0")
            h.update(bytes.fromhex(digest(path)))
    return h.hexdigest()


def count_dependency_escapes(root: Path, dependency_roots: list[Path]) -> int:
    """Count links resolving outside the stage without recording host paths."""
    root = root.resolve(strict=True)
    count = 0
    for dependency_root in dependency_roots:
        for directory, dirs, files in os.walk(dependency_root, followlinks=False):
            for name in dirs + files:
                path = Path(directory) / name
                if path.is_symlink() and not path.resolve().is_relative_to(root):
                    count += 1
    return count


def build(
    source: Path, stage: Path, tools: dict[str, Path], canary_cloud_port: int
) -> dict:
    """Build only; call under the shared heavy lease. Never starts the app."""
    source, stage = source.resolve(strict=True), stage.resolve(strict=True)
    if type(canary_cloud_port) is not int or not 1 <= canary_cloud_port <= 65535:
        raise ValueError("invalid canary cloud port")
    require_recorded_tools(TOOLS)
    receipt = json.loads((stage / "acceptance-staging.json").read_text())
    if any(digest(tools[name]) != expected for name, expected in TOOLS.items()):
        raise ValueError("build tool digest mismatch")
    dependency_roots = []
    linked_dependency_roots = 0
    for group in ("", "apps", "packages"):
        root = source / group
        candidates = [root] if not group else [p for p in root.iterdir() if p.is_dir()]
        for project in candidates:
            deps = project / "node_modules"
            if deps.is_dir():
                if deps.is_symlink():
                    linked_dependency_roots += 1
                target = stage / deps.relative_to(source)
                shutil.copytree(deps, target, symlinks=True)
                dependency_roots.append(target)
    dependency_escapes = count_dependency_escapes(stage, dependency_roots)
    home = stage / "acceptance-hutch-home"
    bundled = home / f"toolchains/bun/{BUNDLED_BUN_VERSION}/macos-arm64"
    bundled.mkdir(parents=True)
    shutil.copyfile(tools["bundled_bun"], bundled / "bun")
    (bundled / "bun").chmod(0o755)
    (bundled / ".hutch-toolchain").write_text(BUNDLED_BUN_VERSION)
    env = {
        "PATH": os.pathsep.join(
            [
                str(tools["bun"].parent),
                str(tools["node"].parent),
                "/usr/bin",
                "/bin",
                "/usr/sbin",
                "/sbin",
                "/opt/homebrew/bin",
            ]
        ),
        "HOME": os.environ["HOME"],
        "HUTCH_HOME": str(home),
        "HUTCH_ELECTROBUN_DEVKIT_ROOT": str(stage / "acceptance-devkit"),
        "HUTCH_ENGINE_BINARY": str(tools["engine"]),
        "COTTONTAIL_BINARY": str(tools["cottontail"]),
        "DASH_RELEASE_OFFLINE": "1",
        "HUTCH_NO_UPDATE_CHECK": "1",
        "ADEA_CLOUD_ORIGIN": f"http://127.0.0.1:{canary_cloud_port}",
    }
    shell = stage / "apps/desktop/shell"
    with (stage / "acceptance-build.log").open("xb") as log:

        def run(args: list[str], cwd: Path) -> None:
            subprocess.run(
                args, cwd=cwd, env=env, stdout=log, stderr=subprocess.STDOUT, check=True
            )

        generator = "import {writeAcceptanceEntry} from './scripts/acceptance-entry.mjs'; writeAcceptanceEntry('.');"
        run([str(tools["node"]), "--input-type=module", "-e", generator], shell)
        run([str(tools["bun"]), "apps/desktop/scripts/client.mjs"], stage)
        client = stage / "apps/web/dist-desktop/client"
        if port_from_target(client / "adea-desktop-target.json") != canary_cloud_port:
            raise ValueError("client canary target does not match the requested port")
        client_before = tree_digest(client)
        run(
            [
                str(tools["bun"]),
                "build",
                "src/dev-runtime/terminal/sidecar/entry.ts",
                "--outdir",
                "build/sidecar-dist",
                "--target=bun",
                "--minify",
            ],
            shell,
        )
        run([str(tools["hutch"]), "electrobun", "build", "--env=dev"], shell)
    bundle = shell / "build/dev-macos-arm64/Adea-dev.app/Contents"
    native = bundle / "MacOS/libNativeWrapper.dylib"
    core = bundle / "MacOS/libElectrobunCore.dylib"
    launcher = bundle / "MacOS/launcher"
    bundled_bun = bundle / "MacOS/bun"
    build_json = bundle / "Resources/build.json"
    if digest(native) != receipt["native_sha256"]:
        raise ValueError("packaged native wrapper differs from staged input")
    if digest(core) != receipt["core_sha256"]:
        raise ValueError("packaged Core differs from staged input")
    if digest(launcher) != digest(stage / "acceptance-devkit/launcher"):
        raise ValueError("packaged launcher differs from staged input")
    if digest(bundled_bun) != TOOLS["bundled_bun"]:
        raise ValueError("packaged Bun differs from pinned input")
    metadata = json.loads(build_json.read_text())
    if (
        metadata.get("mainProcess") != "bun"
        or metadata.get("electrobunVersion") != ELECTROBUN_VERSION
        or metadata.get("runtimeVersions", {}).get("bun") != BUNDLED_BUN_VERSION
    ):
        raise ValueError("packaged build metadata does not select pinned Bun mode")
    if (
        tree_digest(client) != client_before
        or tree_digest(bundle / "Resources/app/client") != client_before
    ):
        raise ValueError("packaged client differs from built client")
    receipt.update(
        {
            "build_tools_sha256": {name: digest(path) for name, path in tools.items()},
            "client_tree_sha256": client_before,
            "launcher_sha256": digest(launcher),
            "bundled_bun_sha256": digest(bundled_bun),
            "build_json_sha256": digest(build_json),
            "worker_sha256": digest(bundle / "Resources/app/bun/index.js"),
            "build_log_sha256": digest(stage / "acceptance-build.log"),
            "out_of_stage_dependency_links": dependency_escapes,
            "linked_dependency_roots": linked_dependency_roots,
        }
    )
    receipt["limitations"].append(
        "Packaged launcher descriptor forwarding and the loaded image are unverified."
    )
    with (stage / "acceptance-package-observation.json").open("x") as out:
        json.dump(receipt, out, indent=2)
        out.write("\n")
    return receipt


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--stage", type=Path, required=True)
    parser.add_argument("--devkit", type=Path, required=True)
    parser.add_argument("--native", type=Path, required=True)
    parser.add_argument("--core", type=Path, required=True)
    parser.add_argument("--compile-observation", type=Path, required=True)
    parser.add_argument("--canary-cloud-port", type=int, required=True)
    for name in TOOLS:
        parser.add_argument("--" + name.replace("_", "-"), type=Path, required=True)
    args = parser.parse_args()
    prepare(
        args.source,
        args.stage,
        args.devkit,
        args.native,
        args.core,
        args.compile_observation,
    )
    tools = {name: getattr(args, name).resolve(strict=True) for name in TOOLS}
    print(json.dumps(build(args.source, args.stage, tools, args.canary_cloud_port)))


if __name__ == "__main__":
    main()
