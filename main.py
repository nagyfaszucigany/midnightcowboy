import asyncio
import base64
import csv
import hashlib
import hmac
import io
import json
import logging
import os
import posixpath
import re
import secrets
import shlex
import tempfile
import time
import urllib.parse
import uuid
import weakref
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

import httpx
import uvicorn
from e2b import AsyncSandbox, PtySize
from e2b.exceptions import NotFoundException, SandboxException
from fastapi import FastAPI, HTTPException, Query, Request, Response, WebSocket
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field
from starlette.websockets import WebSocketDisconnect, WebSocketState

try:
    import websockets
except ImportError:
    websockets = None

logging.basicConfig(
    level=os.environ.get("LOG_LEVEL", "INFO").upper(),
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
)

logger = logging.getLogger("workspace-server")

WORKSPACE_ROOT = "/home/user/workspace"

DEFAULT_TEMPLATE = (
    os.environ.get("WORKSPACE_TEMPLATE")
    or os.environ.get("E2B_TEMPLATE")
    or "base"
)

DEFAULT_TIMEOUT_SECONDS = int(
    os.environ.get("WORKSPACE_TIMEOUT_SECONDS", "3600")
)

COMPILE_TIMEOUT_SECONDS = int(
    os.environ.get("WORKSPACE_COMPILE_TIMEOUT_SECONDS", "300")
)

PAUSED_RETENTION_SECONDS = int(
    os.environ.get("WORKSPACE_PAUSED_RETENTION_SECONDS", "2592000")
)

TIMEOUT_RENEW_INTERVAL_SECONDS = 15.0
MAX_RUN_BUFFER_CHARS = 200_000
MAX_AGENT_FILES = 30
MAX_HISTORY_MESSAGES = 12

SESSION_INDEX_PATH = Path(
    os.environ.get(
        "WORKSPACE_SESSION_INDEX",
        os.path.join(tempfile.gettempdir(), "e2b_workspace_sessions.json"),
    )
).expanduser().resolve()

DEPLOYMENTS_INDEX_PATH = Path(
    os.environ.get(
        "WORKSPACE_DEPLOYMENTS_INDEX",
        os.path.join(tempfile.gettempdir(), "workspace_deployments.json"),
    )
).expanduser().resolve()

SERVER_HOST = os.environ.get("WORKSPACE_HOST", "0.0.0.0")
SERVER_PORT = int(os.environ.get("PORT") or os.environ.get("WORKSPACE_PORT") or "8000")

RUNTIME_PATH_PREFIX = (
    'export PATH="$HOME/.local/bin:$HOME/.nix-profile/bin:/nix/var/nix/profiles/default/bin:'
    '$HOME/.cargo/bin:/usr/local/go/bin:/usr/local/zig:/usr/local/futhark/bin:$PATH"; '
    'if [ -f /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh ]; then '
    '. /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh >/dev/null 2>&1 || true; '
    'elif [ -f "$HOME/.nix-profile/etc/profile.d/nix.sh" ]; then '
    '. "$HOME/.nix-profile/etc/profile.d/nix.sh" >/dev/null 2>&1 || true; fi;'
)

ENSURE_SHELL_PROFILE_SNIPPET = (
    'for rc in "$HOME/.bashrc" "$HOME/.profile"; do touch "$rc"; '
    'if ! grep -q "workspace-ide-paths" "$rc" 2>/dev/null; then '
    'printf "\\nexport PATH=\\"\\$HOME/.local/bin:\\$HOME/.nix-profile/bin:/nix/var/nix/profiles/default/bin:'
    '\\$HOME/.cargo/bin:/usr/local/go/bin:/usr/local/zig:/usr/local/futhark/bin:\\$PATH\\"\\n'
    '[ -f /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh ] && '
    '. /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh >/dev/null 2>&1 || true\\n'
    '[ -f \\"\\$HOME/.nix-profile/etc/profile.d/nix.sh\\" ] && '
    '. \\"\\$HOME/.nix-profile/etc/profile.d/nix.sh\\" >/dev/null 2>&1 || true\\n" >> "$rc"; fi; done;'
)

ENSURE_UV_SNIPPET = (
    'if ! command -v uv >/dev/null 2>&1; then '
    'curl -LsSf https://astral.sh/uv/install.sh | sh; '
    'export PATH="$HOME/.local/bin:$PATH"; fi;'
)

ENSURE_NIX_SNIPPET = (
    'SUDO=""; if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi; '
    'if ! command -v nix >/dev/null 2>&1; then if command -v curl >/dev/null 2>&1; then '
    'curl --proto "=https" --tlsv1.2 -sSf -L https://install.determinate.systems/nix | sh -s -- install linux --init none --no-confirm || '
    '{ $SUDO mkdir -p /nix && $SUDO chown -R "$(id -u):$(id -g)" /nix && curl -L https://nixos.org/nix/install | sh -s -- --no-daemon --yes; }; '
    'else echo "curl is required to install Nix" >&2; exit 1; fi; fi; '
    'mkdir -p "$HOME/.config/nix"; '
    'if ! grep -q "experimental-features" "$HOME/.config/nix/nix.conf" 2>/dev/null; then '
    'echo "experimental-features = nix-command flakes" >> "$HOME/.config/nix/nix.conf"; fi; '
    'if [ -f /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh ]; then '
    '. /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh >/dev/null 2>&1 || true; '
    'elif [ -f "$HOME/.nix-profile/etc/profile.d/nix.sh" ]; then '
    '. "$HOME/.nix-profile/etc/profile.d/nix.sh" >/dev/null 2>&1 || true; fi; '
    'export PATH="$HOME/.nix-profile/bin:/nix/var/nix/profiles/default/bin:$PATH";'
)

WORKSPACE_RUNTIME_CATALOG = [
    {
        "id": "python",
        "label": "Python 3",
        "description": "Default project runtime with pip & uv.",
        "packageManager": "pip",
        "isDefault": True,
        "probeCmd": "python3 --version 2>/dev/null || python --version 2>/dev/null",
    },
    {
        "id": "nodejs",
        "label": "Node.js",
        "description": "JavaScript runtime with npm package manager.",
        "packageManager": "npm",
        "isDefault": False,
        "probeCmd": "node --version 2>/dev/null",
    },
    {
        "id": "typescript",
        "label": "TypeScript",
        "description": "TypeScript compiler (tsc) and tsx runner.",
        "packageManager": "npm",
        "isDefault": False,
        "probeCmd": "tsc --version 2>/dev/null",
    },
    {
        "id": "go",
        "label": "Go",
        "description": "Go toolchain and go modules.",
        "packageManager": "go",
        "isDefault": False,
        "probeCmd": "go version 2>/dev/null",
    },
    {
        "id": "rust",
        "label": "Rust",
        "description": "Rust compiler (rustc) and Cargo package manager.",
        "packageManager": "cargo",
        "isDefault": False,
        "probeCmd": "rustc --version 2>/dev/null",
    },
    {
        "id": "zig",
        "label": "Zig",
        "description": "Zig compiler and build system.",
        "packageManager": None,
        "isDefault": False,
        "probeCmd": "zig version 2>/dev/null",
    },
    {
        "id": "futhark",
        "label": "Futhark",
        "description": "Optimizing array language compiler (c & multicore backends).",
        "packageManager": None,
        "isDefault": False,
        "probeCmd": "futhark --version 2>/dev/null | head -n 1",
    },
    {
        "id": "c",
        "label": "C / C++",
        "description": "GCC / Clang native compiler toolchain.",
        "packageManager": None,
        "isDefault": False,
        "probeCmd": "gcc --version 2>/dev/null | head -n 1 || clang --version 2>/dev/null | head -n 1",
    },
]

SAFE_PACKAGE_REGEX = re.compile(r"^[a-zA-Z0-9._/@>=<~^!:\[\],+-]{1,160}$")
SAFE_NIX_ATTR_REGEX = re.compile(r"^[a-zA-Z0-9._+-]{1,128}$")
SAFE_PYTHON_VER_REGEX = re.compile(r"^(?:cpython-|pypy-)?[0-9]+(?:\.[0-9]+){0,2}(?:[a-z0-9._-]*)?$", re.IGNORECASE)
SAFE_SLUG_REGEX = re.compile(r"^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$")
SAFE_ENV_KEY_REGEX = re.compile(r"^[A-Z_][A-Z0-9_]*$")
CMD_TAG_REGEX = re.compile(
    r"^(CREATE|INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|GRANT|REVOKE|BEGIN|COMMIT|ROLLBACK|ANALYZE|VACUUM|COPY|SET|COMMENT|DO|DISCARD|LOCK|MERGE|REFRESH|REINDEX|SECURITY|UNLISTEN|NOTIFY|LISTEN)\b"
)


@dataclass
class ActiveRunState:
    command: str
    handle: Any = None
    buffer: str = ""
    buffer_total: int = 0
    listeners: set[WebSocket] = field(default_factory=set)
    status: str = "running"
    exit_code: int | None = None
    renew_task: asyncio.Task[Any] | None = None


@dataclass
class WorkspaceSession:
    workspace_id: str
    sandbox: AsyncSandbox
    template_id: str
    status: str
    created_at: float
    active_ptys: dict[str, Any] = field(default_factory=dict)
    last_timeout_renewed_at: float = 0.0
    terminal_pty_pid: int | None = None


class CreateWorkspaceRequest(BaseModel):
    workspace_id: str | None = Field(default=None, max_length=256)
    template: str | None = Field(default=None, max_length=512)


class WriteFileRequest(BaseModel):
    path: str = Field(min_length=1, max_length=4096)
    content: str


class CreateDirectoryRequest(BaseModel):
    path: str = Field(min_length=1, max_length=4096)


class MoveRequest(BaseModel):
    source: str = Field(min_length=1, max_length=4096)
    destination: str = Field(min_length=1, max_length=4096)


class CompileRequest(BaseModel):
    target_file: str = Field(min_length=1, max_length=4096)
    backend_type: Literal["c", "multicore"] = "multicore"


class ExecRequest(BaseModel):
    command: str = Field(min_length=1, max_length=4000)


class InstallRuntimeRequest(BaseModel):
    runtime: str = Field(min_length=1, max_length=160)


class InstallPackagesRequest(BaseModel):
    manager: str
    packages: list[str]


class InstallPythonRequest(BaseModel):
    version: str = Field(min_length=1, max_length=64)


class InstallNixRequest(BaseModel):
    packages: list[str]


class QueryDatabaseRequest(BaseModel):
    sql: str = Field(min_length=1, max_length=20000)
    target: str | None = None


workspaces: dict[str, WorkspaceSession] = {}
persisted_index: dict[str, dict[str, Any]] = {}
active_runs: dict[str, ActiveRunState] = {}
deployments_by_id: dict[str, dict[str, Any]] = {}
workspace_locks: weakref.WeakValueDictionary[str, asyncio.Lock] = weakref.WeakValueDictionary()
registry_lock = asyncio.Lock()


def get_e2b_api_key() -> str:
    return (os.environ.get("E2B_API_KEY") or "").strip()


def require_e2b_api_key() -> str:
    key = get_e2b_api_key()
    if not key:
        raise HTTPException(
            status_code=503,
            detail="E2B_API_KEY is not configured. Add E2B_API_KEY to .env or Secrets to run persistent cloud sandboxes.",
        )
    return key


def get_gemini_api_key() -> str:
    key = (os.environ.get("GEMINI_API_KEY") or "").strip()
    if not key or key == "MY_GEMINI_API_KEY":
        return ""
    return key


def get_workspace_lock(workspace_id: str) -> asyncio.Lock:
    lock = workspace_locks.get(workspace_id)
    if lock is None:
        lock = asyncio.Lock()
        workspace_locks[workspace_id] = lock
    return lock


def load_persisted_index() -> None:
    if not SESSION_INDEX_PATH.exists():
        return
    try:
        data = json.loads(SESSION_INDEX_PATH.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            return
        for ws_id, val in data.items():
            if not isinstance(ws_id, str) or not isinstance(val, dict):
                continue
            sandbox_id = val.get("sandboxId") or val.get("sandbox_id")
            if not isinstance(sandbox_id, str) or not sandbox_id:
                continue
            persisted_index[ws_id] = {
                "sandboxId": sandbox_id,
                "templateId": str(val.get("templateId") or val.get("template_id") or DEFAULT_TEMPLATE),
                "createdAt": float(val.get("createdAt") or val.get("created_at") or time.time() * 1000),
                "status": str(val.get("status") or "paused"),
            }
    except Exception:
        pass


def save_persisted_index() -> None:
    tmp_path: str | None = None
    try:
        SESSION_INDEX_PATH.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_path = tempfile.mkstemp(prefix=".workspace-sessions-", suffix=".json", dir=SESSION_INDEX_PATH.parent)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(persisted_index, handle, indent=2)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, SESSION_INDEX_PATH)
        tmp_path = None
    except Exception:
        pass
    finally:
        if tmp_path is not None:
            with suppress(FileNotFoundError):
                os.unlink(tmp_path)


def load_deployments_index() -> None:
    if not DEPLOYMENTS_INDEX_PATH.exists():
        return
    try:
        parsed = json.loads(DEPLOYMENTS_INDEX_PATH.read_text(encoding="utf-8"))
        if not isinstance(parsed, list):
            return
        for item in parsed:
            if isinstance(item, dict) and isinstance(item.get("id"), str) and isinstance(item.get("workspaceId"), str):
                deployments_by_id[item["id"]] = item
    except Exception:
        pass


def save_deployments_index() -> None:
    tmp_path: str | None = None
    try:
        DEPLOYMENTS_INDEX_PATH.parent.mkdir(parents=True, exist_ok=True)
        ordered = sorted(deployments_by_id.values(), key=lambda x: x.get("publishedAt", 0), reverse=True)[:100]
        fd, tmp_path = tempfile.mkstemp(prefix=".workspace-deployments-", suffix=".json", dir=DEPLOYMENTS_INDEX_PATH.parent)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(ordered, handle, indent=2)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, DEPLOYMENTS_INDEX_PATH)
        tmp_path = None
    except Exception:
        pass
    finally:
        if tmp_path is not None:
            with suppress(FileNotFoundError):
                os.unlink(tmp_path)


def sanitize_deployment_record(rec: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in rec.items() if k != "logPath"}


def persist_session_record(session: WorkspaceSession) -> None:
    persisted_index[session.workspace_id] = {
        "sandboxId": session.sandbox.sandbox_id,
        "templateId": session.template_id,
        "createdAt": session.created_at,
        "status": session.status,
    }
    save_persisted_index()


def resolve_workspace_path(raw_path: str) -> str:
    trimmed = raw_path.strip() if isinstance(raw_path, str) else ""
    if not trimmed:
        return WORKSPACE_ROOT
    if "\x00" in trimmed:
        raise HTTPException(status_code=400, detail="Invalid file path.")
    candidate = trimmed if trimmed.startswith("/") else posixpath.join(WORKSPACE_ROOT, trimmed)
    normalized = posixpath.normpath(candidate)
    if normalized != WORKSPACE_ROOT and not normalized.startswith(WORKSPACE_ROOT + "/"):
        raise HTTPException(status_code=400, detail="Path must stay inside /home/user/workspace.")
    return normalized


def decode_output(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, (bytes, bytearray, memoryview)):
        return bytes(value).decode("utf-8", errors="replace")
    return str(value)


async def run_sandbox_command(
    sandbox: AsyncSandbox,
    command: str,
    cwd: str = WORKSPACE_ROOT,
    timeout: int = 120,
) -> tuple[str, str, int]:
    try:
        res = await sandbox.commands.run(command, cwd=cwd, timeout=timeout)
        return (
            decode_output(getattr(res, "stdout", None)),
            decode_output(getattr(res, "stderr", None)),
            int(getattr(res, "exit_code", 0) or 0),
        )
    except Exception as exc:
        code = getattr(exc, "exit_code", None)
        if isinstance(code, int):
            return (
                decode_output(getattr(exc, "stdout", None)),
                decode_output(getattr(exc, "stderr", None)),
                code,
            )
        raise


async def ensure_workspace_ready(sandbox: AsyncSandbox, bootstrap_python: bool = False) -> None:
    await sandbox.files.make_dir(WORKSPACE_ROOT)
    if not bootstrap_python:
        return
    _, _, probe_code = await run_sandbox_command(
        sandbox,
        f"sh -lc {shlex.quote(RUNTIME_PATH_PREFIX + ' command -v python3 >/dev/null 2>&1 && python3 -m pip --version >/dev/null 2>&1 && command -v uv >/dev/null 2>&1')}",
        WORKSPACE_ROOT,
        20,
    )
    if probe_code == 0:
        return
    install_cmd = (
        RUNTIME_PATH_PREFIX
        + " "
        + ENSURE_SHELL_PROFILE_SNIPPET
        + ' SUDO=""; if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi; '
        + 'if ! command -v python3 >/dev/null 2>&1 || ! python3 -m pip --version >/dev/null 2>&1; then '
        + 'if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.python3 nixpkgs.python3Packages.pip >/dev/null 2>&1 || true; '
        + 'elif command -v apt-get >/dev/null 2>&1; then $SUDO apt-get update -qq && $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3 python3-pip python3-venv >/dev/null 2>&1 || true; fi; '
        + 'if command -v python3 >/dev/null 2>&1 && ! python3 -m pip --version >/dev/null 2>&1; then python3 -m ensurepip --upgrade >/dev/null 2>&1 || true; fi; fi; '
        + 'if ! command -v uv >/dev/null 2>&1 && command -v curl >/dev/null 2>&1; then curl -LsSf https://astral.sh/uv/install.sh | sh >/dev/null 2>&1 || true; fi'
    )
    await run_sandbox_command(sandbox, f"sh -lc {shlex.quote(install_cmd)}", WORKSPACE_ROOT, 180)


async def configure_paused_retention(sandbox: AsyncSandbox) -> None:
    with suppress(Exception):
        await sandbox.set_paused_retention(PAUSED_RETENTION_SECONDS)


async def renew_session_timeout(session: WorkspaceSession, force: bool = False) -> None:
    now = time.monotonic()
    if not force and now - session.last_timeout_renewed_at < TIMEOUT_RENEW_INTERVAL_SECONDS:
        return
    session.last_timeout_renewed_at = now
    try:
        await session.sandbox.set_timeout(DEFAULT_TIMEOUT_SECONDS)
    except Exception:
        with suppress(Exception):
            api_key = require_e2b_api_key()
            session.sandbox = await AsyncSandbox.connect(
                session.sandbox.sandbox_id,
                timeout=DEFAULT_TIMEOUT_SECONDS,
                api_key=api_key,
            )
            await configure_paused_retention(session.sandbox)
            session.status = "ready"
            persist_session_record(session)


async def get_or_awake_session(workspace_id: str) -> WorkspaceSession:
    api_key = require_e2b_api_key()
    async with get_workspace_lock(workspace_id):
        existing = workspaces.get(workspace_id)
        if existing is not None:
            if existing.status == "terminated":
                raise HTTPException(status_code=404, detail="Workspace has been terminated.")
            if existing.status == "paused":
                existing.sandbox = await AsyncSandbox.connect(
                    existing.sandbox.sandbox_id,
                    timeout=DEFAULT_TIMEOUT_SECONDS,
                    api_key=api_key,
                )
                await configure_paused_retention(existing.sandbox)
                existing.status = "ready"
                existing.last_timeout_renewed_at = time.monotonic()
                persist_session_record(existing)
            await renew_session_timeout(existing)
            return existing

        indexed = persisted_index.get(workspace_id)
        sandbox_id = indexed["sandboxId"] if indexed else workspace_id
        try:
            sandbox = await AsyncSandbox.connect(
                sandbox_id,
                timeout=DEFAULT_TIMEOUT_SECONDS,
                api_key=api_key,
            )
            await configure_paused_retention(sandbox)
            await ensure_workspace_ready(sandbox)
            session = WorkspaceSession(
                workspace_id=workspace_id,
                sandbox=sandbox,
                template_id=indexed["templateId"] if indexed else DEFAULT_TEMPLATE,
                status="ready",
                created_at=float(indexed["createdAt"] if indexed else time.time() * 1000),
                last_timeout_renewed_at=time.monotonic(),
            )
            workspaces[workspace_id] = session
            persist_session_record(session)
            return session
        except Exception as exc:
            raise HTTPException(status_code=404, detail="Workspace session not found.") from exc


async def create_or_resume_workspace(workspace_id: str | None = None, template: str | None = None) -> dict[str, Any]:
    api_key = require_e2b_api_key()
    requested_id = (workspace_id or "").strip()
    requested_template = (template or "").strip() or DEFAULT_TEMPLATE

    if requested_id:
        existing = workspaces.get(requested_id)
        if existing is not None:
            try:
                existing.sandbox = await AsyncSandbox.connect(
                    existing.sandbox.sandbox_id,
                    timeout=DEFAULT_TIMEOUT_SECONDS,
                    api_key=api_key,
                )
                await configure_paused_retention(existing.sandbox)
                await ensure_workspace_ready(existing.sandbox)
                existing.status = "ready"
                existing.last_timeout_renewed_at = time.monotonic()
                persist_session_record(existing)
                return {
                    "workspace_id": existing.workspace_id,
                    "sandbox_id": existing.sandbox.sandbox_id,
                    "status": "ready",
                    "root_path": WORKSPACE_ROOT,
                    "template_id": existing.template_id,
                    "restored": True,
                    "default_runtime": "python",
                }
            except Exception as exc:
                workspaces.pop(requested_id, None)
                raise HTTPException(status_code=404, detail=f"Failed to resume workspace: {exc}") from exc

        indexed = persisted_index.get(requested_id)
        target_sandbox_id = indexed["sandboxId"] if indexed else requested_id
        try:
            sandbox = await AsyncSandbox.connect(
                target_sandbox_id,
                timeout=DEFAULT_TIMEOUT_SECONDS,
                api_key=api_key,
            )
            await configure_paused_retention(sandbox)
            await ensure_workspace_ready(sandbox)
            session = WorkspaceSession(
                workspace_id=requested_id,
                sandbox=sandbox,
                template_id=indexed["templateId"] if indexed else requested_template,
                status="ready",
                created_at=float(indexed["createdAt"] if indexed else time.time() * 1000),
                last_timeout_renewed_at=time.monotonic(),
            )
            workspaces[requested_id] = session
            persist_session_record(session)
            return {
                "workspace_id": requested_id,
                "sandbox_id": sandbox.sandbox_id,
                "status": "ready",
                "root_path": WORKSPACE_ROOT,
                "template_id": session.template_id,
                "restored": True,
                "default_runtime": "python",
            }
        except Exception as exc:
            raise HTTPException(status_code=404, detail=f"Workspace could not be resumed: {exc}") from exc

    new_workspace_id = str(uuid.uuid4())
    actual_template = requested_template
    try:
        sandbox = await AsyncSandbox.create(
            template=requested_template,
            timeout=DEFAULT_TIMEOUT_SECONDS,
            lifecycle={
                "on_timeout": "pause",
                "auto_resume": True,
                "paused_retention": PAUSED_RETENTION_SECONDS,
            },
            metadata={"workspace_id": new_workspace_id},
            api_key=api_key,
        )
    except Exception:
        if requested_template != "base" and not template:
            actual_template = "base"
            sandbox = await AsyncSandbox.create(
                template="base",
                timeout=DEFAULT_TIMEOUT_SECONDS,
                lifecycle={
                    "on_timeout": "pause",
                    "auto_resume": True,
                    "paused_retention": PAUSED_RETENTION_SECONDS,
                },
                metadata={"workspace_id": new_workspace_id},
                api_key=api_key,
            )
        else:
            raise

    await ensure_workspace_ready(sandbox, True)
    await configure_paused_retention(sandbox)
    session = WorkspaceSession(
        workspace_id=new_workspace_id,
        sandbox=sandbox,
        template_id=actual_template,
        status="ready",
        created_at=time.time() * 1000,
        last_timeout_renewed_at=time.monotonic(),
    )
    workspaces[new_workspace_id] = session
    persist_session_record(session)
    return {
        "workspace_id": new_workspace_id,
        "sandbox_id": sandbox.sandbox_id,
        "status": "ready",
        "root_path": WORKSPACE_ROOT,
        "template_id": actual_template,
        "restored": False,
        "default_runtime": "python",
    }


def normalize_runtime_id(raw: str) -> str | None:
    aliases = {
        "python": "python",
        "python3": "python",
        "py": "python",
        "node": "nodejs",
        "nodejs": "nodejs",
        "javascript": "nodejs",
        "js": "nodejs",
        "typescript": "typescript",
        "ts": "typescript",
        "go": "go",
        "golang": "go",
        "rust": "rust",
        "cargo": "rust",
        "zig": "zig",
        "futhark": "futhark",
        "c": "c",
        "cpp": "c",
        "c++": "c",
        "gcc": "c",
    }
    return aliases.get(raw.strip().lower())


def normalize_nix_attr(raw: str) -> str:
    return re.sub(r"^nixpkgs[#.]", "", raw.strip(), flags=re.IGNORECASE)


async def list_workspace_runtimes_impl(workspace_id: str) -> dict[str, Any]:
    session = await get_or_awake_session(workspace_id)
    probe_lines = [RUNTIME_PATH_PREFIX]
    for spec in WORKSPACE_RUNTIME_CATALOG:
        probe_lines.append(
            f"printf 'RT\\t%s\\t%s\\n' '{spec['id']}' \"$( ({spec['probeCmd']}) | head -n 1 | tr '\\r\\n' '  ' )\""
        )
    probe_lines.append(
        'printf "META\\tuv\\t%s\\n" "$(command -v uv >/dev/null 2>&1 && uv --version 2>/dev/null | head -n 1 || true)"'
    )
    probe_lines.append(
        'printf "META\\tnix\\t%s\\n" "$(command -v nix >/dev/null 2>&1 && nix --version 2>/dev/null | head -n 1 || true)"'
    )
    probe_lines.append(
        'if command -v uv >/dev/null 2>&1; then uv python list --only-installed 2>/dev/null | awk \'{print "PYVER\\t" $1}\' || true; fi'
    )
    probe_lines.append(
        'if command -v nix >/dev/null 2>&1; then (nix profile list 2>/dev/null | awk \'/Name:/{print "NIXPKG\\t" $2} /Store paths:/{next}\' || nix-env -q 2>/dev/null | awk \'{print "NIXPKG\\t" $1}\' || true); fi'
    )
    stdout, _, _ = await run_sandbox_command(
        session.sandbox,
        f"sh -lc {shlex.quote(chr(10).join(probe_lines))}",
        WORKSPACE_ROOT,
        25,
    )
    version_map: dict[str, str] = {}
    uv_installed = False
    nix_installed = False
    python_versions: list[str] = []
    nix_packages: list[str] = []
    for line in stdout.split("\n"):
        parts = line.split("\t")
        tag = parts[0].strip() if parts else ""
        if tag == "RT" and len(parts) >= 3:
            rid = parts[1].strip()
            ver = parts[2].strip()
            if rid and ver:
                version_map[rid] = ver
        elif tag == "META" and len(parts) >= 3:
            key = parts[1].strip()
            val = parts[2].strip()
            if key == "uv" and val:
                uv_installed = True
            if key == "nix" and val:
                nix_installed = True
        elif tag == "PYVER" and len(parts) >= 2 and parts[1].strip():
            ver = parts[1].strip()
            if ver not in python_versions:
                python_versions.append(ver)
        elif tag == "NIXPKG" and len(parts) >= 2 and parts[1].strip():
            pkg = parts[1].strip()
            if pkg not in nix_packages:
                nix_packages.append(pkg)

    runtimes = []
    for spec in WORKSPACE_RUNTIME_CATALOG:
        ver = version_map.get(spec["id"])
        runtimes.append({
            "id": spec["id"],
            "label": spec["label"],
            "description": spec["description"],
            "packageManager": spec["packageManager"],
            "installed": bool(ver),
            "version": ver,
            "isDefault": spec["isDefault"],
        })
    return {
        "defaultRuntime": "python",
        "runtimes": runtimes,
        "uvInstalled": uv_installed,
        "nixInstalled": nix_installed,
        "pythonVersions": python_versions,
        "nixPackages": nix_packages,
    }


async def install_nix_packages_impl(workspace_id: str, raw_packages: list[str]) -> dict[str, Any]:
    packages = [normalize_nix_attr(p) for p in raw_packages if normalize_nix_attr(p)][:25]
    if not packages:
        raise HTTPException(status_code=400, detail="Provide at least one Nixpkgs package or language name.")
    for pkg in packages:
        if pkg.startswith("-") or not SAFE_NIX_ATTR_REGEX.match(pkg):
            raise HTTPException(status_code=400, detail=f'Invalid Nix package attribute "{pkg}".')
    session = await get_or_awake_session(workspace_id)
    flake_refs = " ".join(shlex.quote(f"nixpkgs#{p}") for p in packages)
    legacy_refs = " ".join(shlex.quote(f"nixpkgs.{p}") for p in packages)
    script = "\n".join([
        RUNTIME_PATH_PREFIX,
        ENSURE_SHELL_PROFILE_SNIPPET,
        ENSURE_NIX_SNIPPET,
        f"nix profile install {flake_refs} || nix-env -iA {legacy_refs}",
    ])
    stdout, stderr, exit_code = await run_sandbox_command(
        session.sandbox,
        f"sh -lc {shlex.quote(script)}",
        WORKSPACE_ROOT,
        360,
    )
    after = await list_workspace_runtimes_impl(workspace_id)
    return {
        "packages": packages,
        "nixPackages": after["nixPackages"],
        "stdout": stdout,
        "stderr": stderr,
        "exit_code": exit_code,
    }


async def install_workspace_packages_impl(
    workspace_id: str,
    raw_manager: str,
    raw_packages: list[str],
) -> dict[str, Any]:
    manager = raw_manager.strip().lower()
    if manager not in {"pip", "uv", "npm", "cargo", "go", "nix"}:
        raise HTTPException(status_code=400, detail="Unsupported package manager. Expected pip, uv, npm, cargo, go, or nix.")
    if manager == "nix":
        nix_res = await install_nix_packages_impl(workspace_id, raw_packages)
        return {
            "manager": "nix",
            "packages": nix_res["packages"],
            "stdout": nix_res["stdout"],
            "stderr": nix_res["stderr"],
            "exit_code": nix_res["exit_code"],
        }
    packages = [p.strip() for p in raw_packages if isinstance(p, str) and p.strip()][:25]
    if not packages:
        raise HTTPException(status_code=400, detail="Provide at least one package name.")
    for pkg in packages:
        if pkg.startswith("-") or not SAFE_PACKAGE_REGEX.match(pkg):
            raise HTTPException(status_code=400, detail=f'Invalid package specifier "{pkg}".')
    session = await get_or_awake_session(workspace_id)
    quoted = " ".join(shlex.quote(p) for p in packages)
    if manager == "uv":
        cmd = f'{ENSURE_UV_SNIPPET}\nif [ -n "$VIRTUAL_ENV" ]; then uv pip install {quoted}; else uv pip install --system {quoted}; fi'
    elif manager == "pip":
        cmd = (
            f"if python3 -m pip --version >/dev/null 2>&1; then "
            f"if python3 -m pip install --help 2>/dev/null | grep -q -- '--break-system-packages'; then "
            f"python3 -m pip install --break-system-packages {quoted}; "
            f"else python3 -m pip install {quoted}; fi; "
            f"else {ENSURE_UV_SNIPPET} uv pip install --system --python \"$(command -v python3)\" {quoted}; fi"
        )
    elif manager == "npm":
        cmd = f"if [ ! -f package.json ]; then npm init -y >/dev/null 2>&1 || true; fi && npm install {quoted}"
    elif manager == "cargo":
        cmd = f"if [ -f Cargo.toml ]; then cargo add {quoted}; else cargo install {quoted}; fi"
    else:
        cmd = f"if [ ! -f go.mod ]; then go mod init workspace >/dev/null 2>&1 || true; fi && go get {quoted}"

    stdout, stderr, exit_code = await run_sandbox_command(
        session.sandbox,
        f"sh -lc {shlex.quote(RUNTIME_PATH_PREFIX + chr(10) + cmd)}",
        WORKSPACE_ROOT,
        240,
    )
    return {
        "manager": manager,
        "packages": packages,
        "stdout": stdout,
        "stderr": stderr,
        "exit_code": exit_code,
    }


def format_env_value(val: str) -> str:
    single_line = val.replace("\r\n", "\n").replace("\n", "\\n")
    return "'" + single_line.replace("'", "'\\''") + "'"


async def read_sandbox_env_map(sandbox: AsyncSandbox) -> dict[str, str]:
    env_map: dict[str, str] = {}
    env_path = posixpath.join(WORKSPACE_ROOT, ".env")
    try:
        if not await sandbox.files.exists(env_path):
            return env_map
        raw = await sandbox.files.read(env_path, format="text")
        for line in raw.splitlines():
            trimmed = line.strip()
            if not trimmed or trimmed.startswith("#"):
                continue
            if "=" not in trimmed:
                continue
            key, val = trimmed.split("=", 1)
            key = key.strip()
            val = val.strip()
            if val.startswith("'") and val.endswith("'") and len(val) >= 2:
                val = val[1:-1].replace("'\\''", "'")
            elif val.startswith('"') and val.endswith('"') and len(val) >= 2:
                val = val[1:-1]
            if key:
                env_map[key] = val
    except Exception:
        pass
    return env_map


async def upsert_sandbox_env_vars(sandbox: AsyncSandbox, updates: dict[str, str]) -> None:
    existing = await read_sandbox_env_map(sandbox)
    for key, val in updates.items():
        if SAFE_ENV_KEY_REGEX.match(key):
            existing[key] = val.replace("\r\n", "\n").replace("\n", "\\n")
    lines = [f"{k}={format_env_value(v)}" for k, v in existing.items()]
    serialized = "\n".join(lines) + ("\n" if lines else "")
    await sandbox.files.write(posixpath.join(WORKSPACE_ROOT, ".env"), serialized)


def mask_database_url(raw: str) -> str:
    try:
        parsed = urllib.parse.urlsplit(raw)
        if not parsed.password:
            return raw
        user_part = f"{parsed.username or ''}:••••@"
        host_port = parsed.hostname or ""
        if parsed.port:
            host_port = f"{host_port}:{parsed.port}"
        return urllib.parse.urlunsplit((parsed.scheme, f"{user_part}{host_port}", parsed.path, parsed.query, parsed.fragment))
    except Exception:
        return "postgresql://••••"


def normalize_deploy_slug(raw: str) -> str:
    cleaned = re.sub(r"^https?://", "", raw.strip().lower()).split("/")[0].split(":")[0]
    first_label = cleaned.split(".")[0] if "." in cleaned else cleaned
    normalized = re.sub(r"[^a-z0-9-]+", "-", first_label).strip("-")[:50]
    if not SAFE_SLUG_REGEX.match(normalized):
        raise HTTPException(
            status_code=400,
            detail="App slug/domain must contain 3-50 lowercase letters, numbers, or hyphens.",
        )
    return normalized


def parse_container_port(port_mapping: str) -> int:
    match = re.search(r"(\d{2,5})", port_mapping)
    if not match:
        return 3000
    port = int(match.group(1))
    return port if 1 <= port <= 65535 else 3000


def parse_cookie_header(header: str | None) -> dict[str, str]:
    out: dict[str, str] = {}
    if not header:
        return out
    for part in header.split(";"):
        if "=" not in part:
            continue
        k, v = part.split("=", 1)
        k = k.strip()
        v = v.strip()
        if k:
            out[k] = urllib.parse.unquote(v)
    return out


def verify_published_app_access(rec: dict[str, Any], headers: Any, raw_url: str) -> tuple[bool, str | None]:
    if rec.get("access") == "Public":
        return True, None
    expected = rec.get("accessToken")
    if not expected:
        return False, None
    query_token = ""
    with suppress(Exception):
        parsed = urllib.parse.urlsplit(raw_url)
        query_token = urllib.parse.parse_qs(parsed.query).get("token", [""])[0]
    auth_header = headers.get("authorization") or ""
    bearer_token = auth_header[7:].strip() if auth_header.startswith("Bearer ") else ""
    cookies = parse_cookie_header(headers.get("cookie"))
    cookie_token = cookies.get(f"ws_app_{rec['slug']}", "")
    candidate = query_token or bearer_token or cookie_token
    if not candidate:
        return False, None
    if not hmac.compare_digest(candidate.encode("utf-8"), str(expected).encode("utf-8")):
        return False, None
    return True, (expected if query_token else None)


def get_published_app_by_slug(slug: str) -> dict[str, Any] | None:
    normalized = slug.strip().lower()
    latest: dict[str, Any] | None = None
    for rec in deployments_by_id.values():
        if rec.get("slug") == normalized and rec.get("status") == "Live":
            if latest is None or rec.get("publishedAt", 0) > latest.get("publishedAt", 0):
                latest = rec
    return latest


async def proxy_http_to_sandbox(
    workspace_id: str,
    port: int,
    sub_path: str,
    request: Request,
) -> Response:
    session = await get_or_awake_session(workspace_id)
    host = session.sandbox.get_host(port)
    clean_sub = sub_path if sub_path.startswith("/") else f"/{sub_path}"
    target_url = f"https://{host}{clean_sub}"

    forward_headers: dict[str, str] = {}
    for k, v in request.headers.items():
        lower = k.lower()
        if lower in {"host", "connection", "content-length", "accept-encoding"}:
            continue
        forward_headers[k] = v
    traffic_token = getattr(session.sandbox, "traffic_access_token", None)
    if traffic_token:
        forward_headers["e2b-traffic-access-token"] = traffic_token

    method = request.method.upper()
    body_bytes = await request.body() if method not in {"GET", "HEAD"} else None

    async with httpx.AsyncClient(follow_redirects=False, timeout=60.0) as client:
        upstream = await client.request(
            method,
            target_url,
            headers=forward_headers,
            content=body_bytes if body_bytes else None,
        )

    resp = Response(content=upstream.content, status_code=upstream.status_code)
    for k, v in upstream.headers.multi_items():
        lower = k.lower()
        if lower in {"content-encoding", "transfer-encoding", "content-length", "x-frame-options", "content-security-policy"}:
            continue
        resp.headers.append(k, v)
    return resp


async def proxy_ws_to_sandbox(
    client_ws: WebSocket,
    workspace_id: str,
    port: int,
    sub_path: str,
) -> None:
    if websockets is None:
        await client_ws.close(code=1011)
        return
    try:
        session = await get_or_awake_session(workspace_id)
    except Exception:
        await client_ws.close(code=1008)
        return
    host = session.sandbox.get_host(port)
    clean_sub = sub_path if sub_path.startswith("/") else f"/{sub_path}"
    upstream_url = f"wss://{host}{clean_sub}"
    headers: dict[str, str] = {}
    traffic_token = getattr(session.sandbox, "traffic_access_token", None)
    if traffic_token:
        headers["e2b-traffic-access-token"] = traffic_token

    proto_header = client_ws.headers.get("sec-websocket-protocol")
    subprotocols = [p.strip() for p in proto_header.split(",") if p.strip()] if proto_header else None
    await client_ws.accept(subprotocol=subprotocols[0] if subprotocols else None)
    try:
        async with websockets.connect(
            upstream_url,
            additional_headers=headers,
            subprotocols=subprotocols,
        ) as upstream_ws:
            async def client_to_upstream() -> None:
                while True:
                    msg = await client_ws.receive()
                    if msg.get("type") == "websocket.disconnect":
                        break
                    if msg.get("text") is not None:
                        await upstream_ws.send(msg["text"])
                    elif msg.get("bytes") is not None:
                        await upstream_ws.send(msg["bytes"])

            async def upstream_to_client() -> None:
                async for data in upstream_ws:
                    if isinstance(data, bytes):
                        await client_ws.send_bytes(data)
                    else:
                        await client_ws.send_text(data)

            t1 = asyncio.create_task(client_to_upstream())
            t2 = asyncio.create_task(upstream_to_client())
            _, pending = await asyncio.wait({t1, t2}, return_when=asyncio.FIRST_COMPLETED)
            for task in pending:
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task
    except Exception:
        pass
    finally:
        with suppress(Exception):
            await client_ws.close()


def is_blocked_agent_path(raw_path: str) -> bool:
    normalized = raw_path.replace("\\", "/").lower()
    base_name = normalized.split("/")[-1]
    is_env_file = base_name == ".env" or (
        base_name.startswith(".env.")
        and base_name not in {".env.example", ".env.sample", ".env.template"}
    )
    is_cred = (
        ".ssh" in normalized.split("/")
        or bool(re.search(r"(^|/)(id_rsa|id_ed25519|id_ecdsa|id_dsa)(\.pub)?$", normalized))
        or bool(re.search(r"\.(pem|key|p12|pfx|keystore)$", base_name))
    )
    return is_env_file or is_cred


WORKSPACE_AGENT_TOOLS = [
    {
        "functionDeclarations": [
            {
                "name": "list_files",
                "description": "List files and directories inside /home/user/workspace or a subdirectory.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "path": {"type": "STRING", "description": "Relative or workspace path to list."}
                    },
                },
            },
            {
                "name": "read_file",
                "description": "Read a text file inside /home/user/workspace.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "path": {"type": "STRING", "description": "File path relative to /home/user/workspace."}
                    },
                    "required": ["path"],
                },
            },
            {
                "name": "write_file",
                "description": "Write or create a file inside /home/user/workspace.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "path": {"type": "STRING", "description": "File path relative to /home/user/workspace."},
                        "content": {"type": "STRING", "description": "Complete file content to write."},
                    },
                    "required": ["path", "content"],
                },
            },
            {
                "name": "run_command",
                "description": "Execute a shell command in /home/user/workspace inside the cloud sandbox.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "command": {"type": "STRING", "description": "Shell command to execute."}
                    },
                    "required": ["command"],
                },
            },
            {
                "name": "install_packages",
                "description": "Install packages using pip, uv, npm, cargo, go, or nix.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {
                        "manager": {"type": "STRING", "description": "pip, uv, npm, cargo, go, or nix."},
                        "packages": {"type": "ARRAY", "items": {"type": "STRING"}, "description": "Package names."},
                    },
                    "required": ["manager", "packages"],
                },
            },
            {
                "name": "search_nix",
                "description": "Search Nixpkgs for a tool or system package.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": {"query": {"type": "STRING", "description": "Search term."}},
                    "required": ["query"],
                },
            },
        ]
    }
]


async def execute_agent_tool(
    workspace_id: str,
    name: str,
    args: dict[str, Any],
    modified_files: set[str],
) -> tuple[dict[str, Any], str, bool]:
    try:
        session = await get_or_awake_session(workspace_id)
        if name == "list_files":
            target_path = resolve_workspace_path(str(args.get("path") or WORKSPACE_ROOT))
            entries = await session.sandbox.files.list(target_path, depth=1)
            filtered = []
            for e in entries:
                ep = getattr(e, "path", None) or posixpath.join(target_path, e.name)
                if not is_blocked_agent_path(ep):
                    filtered.append({
                        "name": e.name,
                        "path": ep,
                        "is_directory": str(getattr(e, "type", "")).lower().endswith("dir"),
                        "size": getattr(e, "size", None),
                    })
            return {"entries": filtered}, f"Listed {len(filtered)} entries", True

        if name == "read_file":
            file_path = str(args.get("path") or "").strip()
            if not file_path or is_blocked_agent_path(file_path):
                return {"error": "Access to requested file path is not allowed."}, f"Blocked read: {file_path}", False
            resolved = resolve_workspace_path(file_path)
            content = await session.sandbox.files.read(resolved, format="text")
            return {"path": resolved, "content": content[:40000]}, f"Read {file_path}", True

        if name == "write_file":
            file_path = str(args.get("path") or "").strip()
            content = str(args.get("content") or "")
            if not file_path or is_blocked_agent_path(file_path):
                return {"error": "Cannot write to protected path."}, f"Blocked write: {file_path}", False
            resolved = resolve_workspace_path(file_path)
            parent = posixpath.dirname(resolved)
            if parent and parent != "/":
                await session.sandbox.files.make_dir(parent)
            await session.sandbox.files.write(resolved, content)
            rel = resolved[len(WORKSPACE_ROOT) + 1:] if resolved.startswith(WORKSPACE_ROOT + "/") else resolved.lstrip("/")
            modified_files.add(rel)
            return {"ok": True, "path": resolved, "bytes": len(content)}, f"Wrote {file_path}", True

        if name == "run_command":
            command = str(args.get("command") or "").strip()
            if not command:
                return {"error": "Command cannot be empty."}, "Empty command", False
            wrapped = f"{RUNTIME_PATH_PREFIX}\nset -a; [ -f .env ] && . ./.env; set +a\n{command}"
            stdout, stderr, exit_code = await run_sandbox_command(
                session.sandbox,
                f"bash -lc {shlex.quote(wrapped)}",
                WORKSPACE_ROOT,
                180,
            )
            return {
                "exit_code": exit_code,
                "stdout": stdout[-8000:],
                "stderr": stderr[-4000:],
            }, f'Ran "{command[:60]}" (exit {exit_code})', exit_code == 0

        if name == "install_packages":
            manager = str(args.get("manager") or "").strip().lower()
            packages = [str(p) for p in (args.get("packages") or []) if isinstance(p, str) and p.strip()]
            res = await install_workspace_packages_impl(workspace_id, manager, packages)
            return {
                "exit_code": res["exit_code"],
                "stdout": res["stdout"][-4000:],
                "stderr": res["stderr"][-4000:],
            }, f"Installed {manager}: {', '.join(packages)} (exit {res['exit_code']})", res["exit_code"] == 0

        if name == "search_nix":
            query = str(args.get("query") or "").strip()
            if not query or len(query) > 100 or not re.match(r"^[a-zA-Z0-9._+\s-]{1,100}$", query):
                return {"error": "Invalid search term."}, "Invalid Nix search", False
            script = "\n".join([
                RUNTIME_PATH_PREFIX,
                ENSURE_SHELL_PROFILE_SNIPPET,
                ENSURE_NIX_SNIPPET,
                f"nix search nixpkgs {shlex.quote(query)} --json 2>/dev/null | head -c 262144",
            ])
            stdout, _, _ = await run_sandbox_command(session.sandbox, f"sh -lc {shlex.quote(script)}", WORKSPACE_ROOT, 180)
            results = []
            if stdout.strip():
                with suppress(Exception):
                    parsed = json.loads(stdout)
                    for full_key, meta in parsed.items():
                        attr = re.sub(r"^legacyPackages\.[^.]+\.", "", full_key)
                        results.append({
                            "attr": attr,
                            "pname": (meta or {}).get("pname") or attr,
                            "version": (meta or {}).get("version") or "",
                            "description": (meta or {}).get("description") or "",
                        })
                        if len(results) >= 15:
                            break
            return {"results": results}, f'Searched Nix for "{query}" ({len(results)} results)', True

        return {"error": f"Unknown tool: {name}"}, f"Unknown tool: {name}", False
    except Exception as exc:
        msg = str(getattr(exc, "detail", None) or exc)
        return {"error": msg}, f"{name} failed: {msg}", False


@asynccontextmanager
async def lifespan(_app: FastAPI):
    load_persisted_index()
    load_deployments_index()
    yield
    for state in list(active_runs.values()):
        if state.renew_task:
            state.renew_task.cancel()


app = FastAPI(title="Workspace IDE Server", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.exception_handler(HTTPException)
async def http_exception_handler(_request: Request, exc: HTTPException):
    return JSONResponse(status_code=exc.status_code, content={"error": exc.detail})


@app.get("/api/health")
@app.get("/health")
async def health():
    return {"ok": True}


@app.get("/api/workspaces/config")
async def workspaces_config():
    return {
        "configured": bool(get_e2b_api_key()),
        "template": DEFAULT_TEMPLATE,
        "rootPath": WORKSPACE_ROOT,
        "defaultRuntime": "python",
    }


@app.post("/api/workspaces")
async def create_workspace_route(req: CreateWorkspaceRequest | None = None):
    return await create_or_resume_workspace(
        req.workspace_id if req else None,
        req.template if req else None,
    )


@app.get("/api/workspaces/{workspace_id}")
async def get_workspace_status_route(workspace_id: str):
    api_key = require_e2b_api_key()
    session = workspaces.get(workspace_id)
    indexed = persisted_index.get(workspace_id)
    if not session and not indexed:
        raise HTTPException(status_code=404, detail="Workspace session not found.")
    sandbox_id = session.sandbox.sandbox_id if session else str(indexed["sandboxId"])
    template_id = session.template_id if session else str(indexed.get("templateId") or DEFAULT_TEMPLATE)
    status = session.status if session else str(indexed.get("status") or "paused")
    try:
        info = await AsyncSandbox.get_info(sandbox_id, api_key=api_key)
        raw_state = str(getattr(info, "state", "") or "").lower()
        if "paus" in raw_state:
            status = "paused"
        elif "terminat" in raw_state or "kill" in raw_state:
            status = "terminated"
        elif "run" in raw_state:
            status = "running"
        if session:
            session.status = status
            persist_session_record(session)
        elif indexed and indexed.get("status") != status:
            indexed["status"] = status
            save_persisted_index()
    except NotFoundException as exc:
        workspaces.pop(workspace_id, None)
        persisted_index.pop(workspace_id, None)
        save_persisted_index()
        raise HTTPException(status_code=404, detail="Workspace sandbox no longer exists.") from exc
    except Exception:
        pass
    if status == "terminated":
        raise HTTPException(status_code=404, detail="Workspace has been terminated.")
    return {
        "workspace_id": workspace_id,
        "sandbox_id": sandbox_id,
        "status": status,
        "template_id": template_id,
    }


@app.post("/api/workspaces/{workspace_id}/pause")
async def pause_workspace_route(workspace_id: str):
    session = await get_or_awake_session(workspace_id)
    await configure_paused_retention(session.sandbox)
    await session.sandbox.pause()
    session.status = "paused"
    persist_session_record(session)
    return {"status": "paused"}


@app.delete("/api/workspaces/{workspace_id}")
async def terminate_workspace_route(workspace_id: str):
    session = await get_or_awake_session(workspace_id)
    run = active_runs.pop(workspace_id, None)
    if run:
        if run.renew_task:
            run.renew_task.cancel()
        run.listeners.clear()
        if run.handle:
            with suppress(Exception):
                await run.handle.kill()
    for pty_id, pty_handle in list(session.active_ptys.items()):
        with suppress(Exception):
            await pty_handle.kill()
        session.active_ptys.pop(pty_id, None)
    await session.sandbox.kill()
    workspaces.pop(workspace_id, None)
    persisted_index.pop(workspace_id, None)
    save_persisted_index()
    return {"status": "terminated"}


@app.get("/api/workspaces/{workspace_id}/files")
async def list_files_route(
    workspace_id: str,
    path: str = Query(default=WORKSPACE_ROOT),
    recursive: str = Query(default="false"),
):
    session = await get_or_awake_session(workspace_id)
    resolved = resolve_workspace_path(path or WORKSPACE_ROOT)
    depth = 5 if recursive.lower() in {"true", "1"} else 1
    entries = await session.sandbox.files.list(resolved, depth=depth)
    mapped = []
    for e in entries:
        ep = getattr(e, "path", None) or posixpath.join(resolved, e.name)
        is_dir = "dir" in str(getattr(e, "type", "")).lower()
        size_val = getattr(e, "size", None)
        mapped.append({
            "name": e.name,
            "path": ep,
            "is_directory": is_dir,
            "size": size_val if isinstance(size_val, int) else None,
        })
    return mapped


@app.get("/api/workspaces/{workspace_id}/file")
async def read_file_route(workspace_id: str, path: str = Query(default="")):
    if not path.strip():
        raise HTTPException(status_code=400, detail="path query parameter is required.")
    session = await get_or_awake_session(workspace_id)
    resolved = resolve_workspace_path(path)
    content = await session.sandbox.files.read(resolved, format="text")
    return {"path": resolved, "content": content}


@app.post("/api/workspaces/{workspace_id}/file")
async def write_file_route(workspace_id: str, req: WriteFileRequest):
    session = await get_or_awake_session(workspace_id)
    resolved = resolve_workspace_path(req.path)
    parent = posixpath.dirname(resolved)
    if parent and parent != "/":
        await session.sandbox.files.make_dir(parent)
    await session.sandbox.files.write(resolved, req.content)
    return {"success": True, "path": resolved}


@app.delete("/api/workspaces/{workspace_id}/file")
async def delete_file_route(workspace_id: str, path: str = Query(default="")):
    if not path.strip():
        raise HTTPException(status_code=400, detail="path query parameter is required.")
    session = await get_or_awake_session(workspace_id)
    resolved = resolve_workspace_path(path)
    if resolved == WORKSPACE_ROOT:
        raise HTTPException(status_code=400, detail="Cannot delete workspace root directory.")
    await session.sandbox.files.remove(resolved)
    return {"success": True}


@app.post("/api/workspaces/{workspace_id}/directory")
async def create_directory_route(workspace_id: str, req: CreateDirectoryRequest):
    session = await get_or_awake_session(workspace_id)
    resolved = resolve_workspace_path(req.path)
    await session.sandbox.files.make_dir(resolved)
    return {"success": True}


@app.post("/api/workspaces/{workspace_id}/move")
async def move_entry_route(workspace_id: str, req: MoveRequest):
    session = await get_or_awake_session(workspace_id)
    src = resolve_workspace_path(req.source)
    dst = resolve_workspace_path(req.destination)
    if src == WORKSPACE_ROOT:
        raise HTTPException(status_code=400, detail="Cannot move workspace root directory.")
    dst_parent = posixpath.dirname(dst)
    if dst_parent and dst_parent != "/":
        await session.sandbox.files.make_dir(dst_parent)
    stdout, stderr, exit_code = await run_sandbox_command(
        session.sandbox,
        f"mv {shlex.quote(src)} {shlex.quote(dst)}",
    )
    if exit_code != 0:
        raise HTTPException(status_code=400, detail=stderr.strip() or stdout.strip() or "Move failed.")
    return {"success": True}


@app.get("/api/workspaces/{workspace_id}/preview")
async def preview_url_route(workspace_id: str, port: int = Query(default=3000, ge=1, le=65535)):
    session = await get_or_awake_session(workspace_id)
    host = session.sandbox.get_host(port)
    url = host if host.startswith("http://") or host.startswith("https://") else f"https://{host}"
    encoded_ws = urllib.parse.quote(workspace_id, safe="")
    return {
        "port": port,
        "url": url,
        "proxy_url": f"/preview-proxy/{encoded_ws}/{port}/",
        "ws_proxy_path": f"/preview-proxy/{encoded_ws}/{port}/",
    }


@app.get("/api/workspaces/{workspace_id}/ports")
async def scan_ports_route(workspace_id: str):
    session = await get_or_awake_session(workspace_id)
    stdout, _, _ = await run_sandbox_command(
        session.sandbox,
        "sh -lc 'ss -tlnH 2>/dev/null || netstat -tln 2>/dev/null || true'",
        WORKSPACE_ROOT,
        10,
    )
    ports = set()
    for line in stdout.split("\n"):
        match = re.search(r"(?:0\.0\.0\.0|127\.0\.0\.1|\[::\]|::|\*):(\d+)\b", line)
        if match:
            p = int(match.group(1))
            if 0 < p < 65536 and p not in {49982, 49983}:
                ports.add(p)
    return {"ports": sorted(ports)}


@app.post("/api/workspaces/{workspace_id}/compile")
async def compile_target_route(workspace_id: str, req: CompileRequest):
    session = await get_or_awake_session(workspace_id)
    target = resolve_workspace_path(req.target_file)
    ext = posixpath.splitext(target)[1].lower()
    base = posixpath.basename(target)
    if ext == ".zig" or base == "build.zig":
        has_build = await session.sandbox.files.exists(posixpath.join(WORKSPACE_ROOT, "build.zig"))
        cmd = "zig build run" if (has_build or base == "build.zig") else f"zig run {shlex.quote(target)}"
    elif ext == ".fut":
        backend = "c" if req.backend_type == "c" else "multicore"
        cmd = f"futhark {backend} {shlex.quote(target)} -o program && ./program"
    else:
        raise HTTPException(status_code=400, detail="Unsupported target file extension; expected .zig or .fut.")
    wrapped = f"{RUNTIME_PATH_PREFIX}\n{cmd}"
    stdout, stderr, exit_code = await run_sandbox_command(
        session.sandbox,
        f"bash -lc {shlex.quote(wrapped)}",
        WORKSPACE_ROOT,
        COMPILE_TIMEOUT_SECONDS,
    )
    return {"stdout": stdout, "stderr": stderr, "exit_code": exit_code}


@app.get("/api/workspaces/{workspace_id}/runtimes")
async def runtimes_route(workspace_id: str):
    return await list_workspace_runtimes_impl(workspace_id)


@app.post("/api/workspaces/{workspace_id}/runtimes/install")
async def install_runtime_route(workspace_id: str, req: InstallRuntimeRequest):
    cleaned = req.runtime.strip()
    runtime_id = normalize_runtime_id(cleaned)
    if not runtime_id:
        nix_attr = normalize_nix_attr(cleaned)
        if not nix_attr or nix_attr.startswith("-") or not SAFE_NIX_ATTR_REGEX.match(nix_attr):
            raise HTTPException(status_code=400, detail=f'Invalid language or Nix package "{req.runtime}".')
        nix_res = await install_nix_packages_impl(workspace_id, [nix_attr])
        return {
            "runtime": {
                "id": nix_attr,
                "label": nix_attr,
                "description": "Installed via Nixpkgs",
                "packageManager": "nix",
                "installed": nix_res["exit_code"] == 0,
                "version": "nixpkgs" if nix_res["exit_code"] == 0 else None,
                "isDefault": False,
            },
            "stdout": nix_res["stdout"],
            "stderr": nix_res["stderr"],
            "exit_code": nix_res["exit_code"],
        }

    session = await get_or_awake_session(workspace_id)
    sudo_init = 'SUDO=""; if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi;'
    snippets = {
        "python": 'if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.python3 nixpkgs.python3Packages.pip; elif command -v apt-get >/dev/null 2>&1; then $SUDO apt-get update -qq && $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3 python3-pip python3-venv; else echo "No supported system package manager found" >&2; exit 1; fi',
        "nodejs": 'if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.nodejs_22; elif command -v apt-get >/dev/null 2>&1; then $SUDO apt-get update -qq && $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates gnupg && curl -fsSL https://deb.nodesource.com/setup_22.x | $SUDO -E bash - && $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs; else echo "No supported system package manager found" >&2; exit 1; fi',
        "typescript": 'if ! command -v npm >/dev/null 2>&1; then if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.nodejs_22; elif command -v apt-get >/dev/null 2>&1; then $SUDO apt-get update -qq && $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates gnupg && curl -fsSL https://deb.nodesource.com/setup_22.x | $SUDO -E bash - && $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs; fi; fi; ($SUDO npm install -g typescript tsx || npm install -g typescript tsx)',
        "go": 'if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.go; elif command -v apt-get >/dev/null 2>&1; then $SUDO apt-get update -qq && $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq golang-go; else echo "No supported system package manager found" >&2; exit 1; fi',
        "rust": 'if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.rustc nixpkgs.cargo; else curl --proto "=https" --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y; fi',
        "zig": 'if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.zig; else ARCH=$(uname -m); ZVER=0.13.0; if [ "$ARCH" = "aarch64" ] || [ "$ARCH" = "arm64" ]; then ZARCH="aarch64"; else ZARCH="x86_64"; fi; curl -fsSL "https://ziglang.org/download/${ZVER}/zig-linux-${ZARCH}-${ZVER}.tar.xz" -o /tmp/zig.tar.xz && $SUDO rm -rf /usr/local/zig && $SUDO mkdir -p /usr/local/zig && $SUDO tar -xJf /tmp/zig.tar.xz --strip-components=1 -C /usr/local/zig && $SUDO ln -sf /usr/local/zig/zig /usr/local/bin/zig && rm -f /tmp/zig.tar.xz; fi',
        "futhark": 'if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.futhark; else FVER=0.25.27; curl -fsSL "https://futhark-lang.org/releases/futhark-${FVER}-linux-x86_64.tar.xz" -o /tmp/futhark.tar.xz && $SUDO rm -rf /usr/local/futhark && $SUDO mkdir -p /usr/local/futhark && $SUDO tar -xJf /tmp/futhark.tar.xz --strip-components=1 -C /usr/local/futhark && $SUDO ln -sf /usr/local/futhark/bin/futhark /usr/local/bin/futhark && rm -f /tmp/futhark.tar.xz; fi',
        "c": 'if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.gcc; elif command -v apt-get >/dev/null 2>&1; then $SUDO apt-get update -qq && $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq build-essential; else echo "No supported system package manager found" >&2; exit 1; fi',
    }
    script = f"{RUNTIME_PATH_PREFIX}\n{ENSURE_SHELL_PROFILE_SNIPPET}\n{sudo_init}\n{snippets[runtime_id]}"
    stdout, stderr, exit_code = await run_sandbox_command(
        session.sandbox,
        f"sh -lc {shlex.quote(script)}",
        WORKSPACE_ROOT,
        300,
    )
    after = await list_workspace_runtimes_impl(workspace_id)
    rt = next((r for r in after["runtimes"] if r["id"] == runtime_id), None)
    return {"runtime": rt, "stdout": stdout, "stderr": stderr, "exit_code": exit_code}


@app.post("/api/workspaces/{workspace_id}/packages/install")
async def install_packages_route(workspace_id: str, req: InstallPackagesRequest):
    return await install_workspace_packages_impl(workspace_id, req.manager, req.packages)


@app.post("/api/workspaces/{workspace_id}/exec")
async def exec_route(workspace_id: str, req: ExecRequest):
    command = req.command.strip()
    if not command or len(command) > 4000:
        raise HTTPException(status_code=400, detail="Command must be between 1 and 4000 characters.")
    session = await get_or_awake_session(workspace_id)
    wrapped = f"{RUNTIME_PATH_PREFIX}\nset -a; [ -f .env ] && . ./.env; set +a\n{command}"
    stdout, stderr, exit_code = await run_sandbox_command(
        session.sandbox,
        f"bash -lc {shlex.quote(wrapped)}",
        WORKSPACE_ROOT,
        180,
    )
    return {"stdout": stdout, "stderr": stderr, "exit_code": exit_code}


@app.post("/api/workspaces/{workspace_id}/python/install")
async def install_python_route(workspace_id: str, req: InstallPythonRequest):
    version = re.sub(r"^python(?=\d)", "", req.version.strip(), flags=re.IGNORECASE)
    if not version or len(version) > 32 or version.startswith("-") or not SAFE_PYTHON_VER_REGEX.match(version):
        raise HTTPException(status_code=400, detail=f'Invalid Python version "{req.version}".')
    session = await get_or_awake_session(workspace_id)
    qv = shlex.quote(version)
    script = "\n".join([
        RUNTIME_PATH_PREFIX,
        ENSURE_SHELL_PROFILE_SNIPPET,
        ENSURE_UV_SNIPPET,
        f"uv python install {qv} --default || {{ uv python install {qv} && uv python pin {qv}; }}",
        "python3 --version 2>/dev/null || true",
    ])
    stdout, stderr, exit_code = await run_sandbox_command(session.sandbox, f"sh -lc {shlex.quote(script)}", WORKSPACE_ROOT, 240)
    after = await list_workspace_runtimes_impl(workspace_id)
    active_py = next((r["version"] for r in after["runtimes"] if r["id"] == "python"), None)
    return {
        "version": version,
        "activeVersion": active_py,
        "pythonVersions": after["pythonVersions"],
        "stdout": stdout,
        "stderr": stderr,
        "exit_code": exit_code,
    }


@app.post("/api/workspaces/{workspace_id}/nix/install")
async def install_nix_route(workspace_id: str, req: InstallNixRequest):
    return await install_nix_packages_impl(workspace_id, req.packages)


@app.get("/api/workspaces/{workspace_id}/nix/search")
async def search_nix_route(workspace_id: str, q: str = Query(default="")):
    query = q.strip()
    if not query or len(query) > 100 or not re.match(r"^[a-zA-Z0-9._+\s-]{1,100}$", query):
        raise HTTPException(status_code=400, detail="Enter a valid Nixpkgs search term.")
    session = await get_or_awake_session(workspace_id)
    script = "\n".join([
        RUNTIME_PATH_PREFIX,
        ENSURE_SHELL_PROFILE_SNIPPET,
        ENSURE_NIX_SNIPPET,
        f"nix search nixpkgs {shlex.quote(query)} --json 2>/dev/null | head -c 262144",
    ])
    stdout, _, _ = await run_sandbox_command(session.sandbox, f"sh -lc {shlex.quote(script)}", WORKSPACE_ROOT, 180)
    results = []
    if stdout.strip():
        with suppress(Exception):
            parsed = json.loads(stdout)
            for full_key, meta in parsed.items():
                attr = re.sub(r"^legacyPackages\.[^.]+\.", "", full_key)
                results.append({
                    "attr": attr,
                    "pname": (meta or {}).get("pname") or attr,
                    "version": (meta or {}).get("version") or "",
                    "description": (meta or {}).get("description") or "",
                })
                if len(results) >= 25:
                    break
    return {"query": query, "results": results}


@app.get("/api/workspaces/{workspace_id}/deployments")
async def list_deployments_route(workspace_id: str):
    items = [sanitize_deployment_record(d) for d in deployments_by_id.values() if d.get("workspaceId") == workspace_id]
    items.sort(key=lambda d: d.get("publishedAt", 0), reverse=True)
    return {"deployments": items}


@app.post("/api/workspaces/{workspace_id}/deployments")
async def publish_deployment_route(workspace_id: str, request: Request):
    body = await request.json()
    if not isinstance(body, dict) or not isinstance(body.get("domain"), str) or not body["domain"].strip():
        raise HTTPException(status_code=400, detail="domain or app slug is required.")
    session = await get_or_awake_session(workspace_id)
    slug = normalize_deploy_slug(body["domain"])
    access = "Private" if body.get("access") == "Private" else "Public"
    dep_type = body.get("deploymentType")
    deployment_type = dep_type if dep_type in {"Reserved VM", "Static"} else "Autoscale"
    build_cmd = str(body.get("buildCommand") or "").strip()
    run_cmd = str(body.get("runCommand") or "").strip()
    port_mapping = str(body.get("portMapping") or "3000 -> 80").strip() or "3000 -> 80"
    port = parse_container_port(port_mapping)

    if len(build_cmd) > 2000 or len(run_cmd) > 2000:
        raise HTTPException(status_code=400, detail="Build and run commands must be under 2000 chars.")
    if not run_cmd and deployment_type != "Static":
        raise HTTPException(status_code=400, detail="Run command is required to publish a live service.")

    raw_secrets = body.get("secrets")
    if isinstance(raw_secrets, dict) and raw_secrets:
        str_secrets = {str(k): str(v) for k, v in raw_secrets.items() if isinstance(v, str)}
        if str_secrets:
            await upsert_sandbox_env_vars(session.sandbox, str_secrets)

    deploy_id = f"dep-{int(time.time() * 1000)}-{secrets.token_hex(3)}"
    log_path = f"/tmp/deploy-{deploy_id}.log"

    for prev in deployments_by_id.values():
        if prev.get("workspaceId") == workspace_id and prev.get("slug") == slug and prev.get("status") == "Live":
            pid = prev.get("pid")
            if pid:
                with suppress(Exception):
                    await run_sandbox_command(
                        session.sandbox,
                        f"sh -lc 'kill -TERM -{pid} 2>/dev/null || kill -TERM {pid} 2>/dev/null || true'",
                        WORKSPACE_ROOT,
                        10,
                    )
            prev["status"] = "Superseded"

    build_log = ""
    if build_cmd:
        build_script = f"{RUNTIME_PATH_PREFIX}\nset -a; [ -f .env ] && . ./.env; set +a\n{build_cmd}"
        b_out, b_err, b_code = await run_sandbox_command(
            session.sandbox,
            f"bash -lc {shlex.quote(build_script)}",
            WORKSPACE_ROOT,
            240,
        )
        build_log = "\n".join(x for x in [b_out, b_err] if x)[-12000:]
        if b_code != 0:
            failed = {
                "id": deploy_id,
                "workspaceId": workspace_id,
                "slug": slug,
                "url": f"/apps/{slug}/",
                "directUrl": f"https://{session.sandbox.get_host(port)}",
                "access": access,
                "deploymentType": deployment_type,
                "buildCommand": build_cmd,
                "runCommand": run_cmd,
                "portMapping": port_mapping,
                "port": port,
                "pid": None,
                "logPath": log_path,
                "buildLog": build_log or f"Build failed with exit code {b_code}",
                "status": "Failed",
                "publishedAt": int(time.time() * 1000),
            }
            deployments_by_id[deploy_id] = failed
            save_deployments_index()
            return JSONResponse(
                status_code=422,
                content={
                    "ok": False,
                    "error": f"Build failed (exit code {b_code}).",
                    "deployment": sanitize_deployment_record(failed),
                },
            )

    effective_run = run_cmd or f"python3 -m http.server {port} --directory dist 2>/dev/null || python3 -m http.server {port}"
    launch_script = (
        f"{RUNTIME_PATH_PREFIX}\n"
        f"set -a; [ -f .env ] && . ./.env; set +a\n"
        f"export PORT={port}\n"
        f"setsid nohup bash -lc {shlex.quote(effective_run)} > {shlex.quote(log_path)} 2>&1 < /dev/null &\n"
        f"PID=$!\n"
        f'echo "$PID"\n'
        f"sleep 1\n"
    )
    l_out, _, _ = await run_sandbox_command(session.sandbox, f"bash -lc {shlex.quote(launch_script)}", WORKSPACE_ROOT, 20)
    pid_match = re.search(r"^(\d+)", l_out.strip(), flags=re.MULTILINE)
    pid = int(pid_match.group(1)) if pid_match else None

    runtime_tail = ""
    if pid:
        check_script = (
            f"for i in 1 2 3 4; do\n"
            f'  if ss -tln 2>/dev/null | grep -q ":{port}\\b"; then break; fi\n'
            f"  if ! kill -0 {pid} 2>/dev/null; then break; fi\n"
            f"  sleep 0.6\n"
            f"done\n"
            f"tail -n 60 {shlex.quote(log_path)} 2>/dev/null || true"
        )
        r_out, _, _ = await run_sandbox_command(session.sandbox, f"bash -lc {shlex.quote(check_script)}", WORKSPACE_ROOT, 10)
        runtime_tail = r_out[-6000:]

    is_alive = False
    if pid:
        a_out, _, _ = await run_sandbox_command(
            session.sandbox,
            f"sh -lc 'kill -0 {pid} 2>/dev/null && echo ALIVE || echo DEAD'",
            WORKSPACE_ROOT,
            5,
        )
        is_alive = "ALIVE" in a_out

    direct_host = session.sandbox.get_host(port)
    direct_url = direct_host if direct_host.startswith("http") else f"https://{direct_host}"
    access_token = secrets.token_hex(24) if access == "Private" else None
    combined_log = "\n\n".join(
        x
        for x in [
            f"=== Build Output ===\n{build_log}" if build_log else "",
            f"=== Runtime Log ===\n{runtime_tail}" if runtime_tail else "",
        ]
        if x
    )[-12000:]

    record: dict[str, Any] = {
        "id": deploy_id,
        "workspaceId": workspace_id,
        "slug": slug,
        "url": f"/apps/{slug}/",
        "directUrl": direct_url,
        "access": access,
        "deploymentType": deployment_type,
        "buildCommand": build_cmd,
        "runCommand": effective_run,
        "portMapping": port_mapping,
        "port": port,
        "pid": pid,
        "logPath": log_path,
        "buildLog": combined_log,
        "status": "Live" if is_alive else "Failed",
        "publishedAt": int(time.time() * 1000),
    }
    if access_token:
        record["accessToken"] = access_token
    deployments_by_id[deploy_id] = record
    save_deployments_index()
    payload = {
        "ok": is_alive,
        "deployment": sanitize_deployment_record(record),
    }
    if not is_alive:
        payload["error"] = "Process exited immediately after launch. Check logs."
    return JSONResponse(status_code=200 if is_alive else 422, content=payload)


@app.post("/api/workspaces/{workspace_id}/deployments/{deploy_id}/stop")
async def stop_deployment_route(workspace_id: str, deploy_id: str):
    rec = deployments_by_id.get(deploy_id)
    if not rec or rec.get("workspaceId") != workspace_id:
        raise HTTPException(status_code=404, detail="Deployment not found.")
    session = await get_or_awake_session(workspace_id)
    pid = rec.get("pid")
    if pid:
        with suppress(Exception):
            await run_sandbox_command(
                session.sandbox,
                f"sh -lc 'kill -TERM -{pid} 2>/dev/null || kill -TERM {pid} 2>/dev/null || true'",
                WORKSPACE_ROOT,
                10,
            )
    rec["status"] = "Stopped"
    save_deployments_index()
    return {"deployment": sanitize_deployment_record(rec)}


@app.get("/api/workspaces/{workspace_id}/deployments/{deploy_id}/logs")
async def deployment_logs_route(workspace_id: str, deploy_id: str):
    rec = deployments_by_id.get(deploy_id)
    if not rec or rec.get("workspaceId") != workspace_id:
        raise HTTPException(status_code=404, detail="Deployment not found.")
    session = await get_or_awake_session(workspace_id)
    pid_val = rec.get("pid") or ""
    check_cmd = (
        f"echo \"__PID_CHECK__:$(if [ -n '{pid_val}' ] && kill -0 '{pid_val}' 2>/dev/null; then echo ALIVE; else echo DEAD; fi)\"\n"
        f"tail -n 120 {shlex.quote(rec['logPath'])} 2>/dev/null || true"
    )
    stdout, _, _ = await run_sandbox_command(session.sandbox, f"bash -lc {shlex.quote(check_cmd)}", WORKSPACE_ROOT, 10)
    lines = stdout.split("\n")
    alive = any(l.startswith("__PID_CHECK__:") and l.endswith("ALIVE") for l in lines)
    if rec.get("status") == "Live" and not alive:
        rec["status"] = "Stopped"
        save_deployments_index()
    elif rec.get("status") == "Stopped" and alive:
        rec["status"] = "Live"
        save_deployments_index()
    runtime_log = "\n".join(l for l in lines if not l.startswith("__PID_CHECK__:")).strip()
    return {
        "status": rec["status"],
        "buildLog": rec.get("buildLog", ""),
        "runtimeLog": runtime_log,
    }


@app.api_route("/apps/{slug}", methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"])
@app.api_route("/apps/{slug}/{sub_path:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"])
async def proxy_published_app(slug: str, request: Request, sub_path: str = ""):
    rec = get_published_app_by_slug(slug)
    if not rec:
        return Response(content=f'Published app "{slug}" is not currently live.', status_code=404)
    authorized, cookie_token = verify_published_app_access(rec, request.headers, str(request.url))
    if not authorized:
        return Response(
            content=f'Private deployment "{slug}" requires an access token (?token=... or Authorization: Bearer).',
            status_code=401,
        )
    sub = f"/{sub_path}" if sub_path else "/"
    params = dict(request.query_params)
    params.pop("token", None)
    if params:
        sub = f"{sub}?{urllib.parse.urlencode(params)}"
    resp = await proxy_http_to_sandbox(rec["workspaceId"], int(rec["port"]), sub, request)
    if cookie_token:
        resp.set_cookie(
            key=f"ws_app_{rec['slug']}",
            value=cookie_token,
            path=f"/apps/{rec['slug']}",
            httponly=True,
            samesite="lax",
        )
    return resp


@app.api_route("/preview-proxy/{workspace_id}/{port}", methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"])
@app.api_route("/preview-proxy/{workspace_id}/{port}/{sub_path:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"])
async def preview_proxy_route(workspace_id: str, port: int, request: Request, sub_path: str = ""):
    if port <= 0 or port > 65535:
        return Response(content="Invalid preview port.", status_code=400)
    sub = f"/{sub_path}" if sub_path else "/"
    if request.url.query:
        sub = f"{sub}?{request.url.query}"
    return await proxy_http_to_sandbox(workspace_id, port, sub, request)


async def get_db_status_impl(workspace_id: str) -> dict[str, Any]:
    session = await get_or_awake_session(workspace_id)
    env_map = await read_sandbox_env_map(session.sandbox)
    db_url = env_map.get("DATABASE_URL", "").strip()
    probe = (
        f"{RUNTIME_PATH_PREFIX}\n"
        'echo "PG_INSTALLED=$(command -v psql >/dev/null 2>&1 && echo 1 || echo 0)"\n'
        'echo "PG_RUNNING=$(pg_isready -h 127.0.0.1 -p 5432 >/dev/null 2>&1 && echo 1 || echo 0)"\n'
        f'find {shlex.quote(WORKSPACE_ROOT)} -maxdepth 3 -type f \\( -name "*.db" -o -name "*.sqlite" -o -name "*.sqlite3" \\) 2>/dev/null | head -n 20 || true'
    )
    stdout, _, _ = await run_sandbox_command(session.sandbox, f"bash -lc {shlex.quote(probe)}", WORKSPACE_ROOT, 15)
    lines = [l.strip() for l in stdout.split("\n") if l.strip()]
    pg_installed = "PG_INSTALLED=1" in lines
    pg_running = "PG_RUNNING=1" in lines
    sqlite_files = []
    for l in lines:
        if not l.startswith("PG_INSTALLED=") and not l.startswith("PG_RUNNING="):
            sqlite_files.append(l[len(WORKSPACE_ROOT) + 1:] if l.startswith(WORKSPACE_ROOT + "/") else l)
    return {
        "postgresInstalled": pg_installed,
        "postgresRunning": pg_running,
        "databaseUrlConfigured": bool(db_url),
        "maskedDatabaseUrl": mask_database_url(db_url) if db_url else None,
        "sqliteFiles": sqlite_files,
    }


@app.get("/api/workspaces/{workspace_id}/database/status")
async def database_status_route(workspace_id: str):
    return await get_db_status_impl(workspace_id)


@app.post("/api/workspaces/{workspace_id}/database/provision")
async def database_provision_route(workspace_id: str):
    session = await get_or_awake_session(workspace_id)
    generated_pw = base64.urlsafe_b64encode(secrets.token_bytes(18)).decode("ascii").rstrip("=")
    db_user = "workspace_user"
    db_name = "workspace"
    setup_script = (
        f"{RUNTIME_PATH_PREFIX}\n"
        'SUDO=""; if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi\n'
        "if ! command -v psql >/dev/null 2>&1; then\n"
        "  if command -v apt-get >/dev/null 2>&1; then\n"
        "    $SUDO apt-get update -qq\n"
        "    $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq postgresql postgresql-client >/dev/null\n"
        "  elif command -v nix >/dev/null 2>&1; then\n"
        "    nix profile install nixpkgs#postgresql >/dev/null 2>&1 || nix-env -iA nixpkgs.postgresql\n"
        "  else\n"
        '    echo "Neither apt-get nor nix is available to install PostgreSQL." >&2; exit 1\n'
        "  fi\n"
        "fi\n"
        "if command -v service >/dev/null 2>&1; then $SUDO service postgresql start >/dev/null 2>&1 || true; fi\n"
        "if ! pg_isready -h 127.0.0.1 -p 5432 >/dev/null 2>&1; then\n"
        "  if command -v pg_ctlcluster >/dev/null 2>&1; then\n"
        '    VER="$(ls /etc/postgresql 2>/dev/null | head -n 1)"\n'
        '    if [ -n "$VER" ]; then $SUDO pg_ctlcluster "$VER" main start >/dev/null 2>&1 || true; fi\n'
        "  fi\n"
        "fi\n"
        'if ! pg_isready -h 127.0.0.1 -p 5432 >/dev/null 2>&1; then echo "PostgreSQL failed to start on 127.0.0.1:5432" >&2; exit 1; fi\n'
    )
    stdout, stderr, code = await run_sandbox_command(session.sandbox, f"bash -lc {shlex.quote(setup_script)}", WORKSPACE_ROOT, 240)
    if code != 0:
        raise HTTPException(status_code=500, detail=stderr.strip() or stdout.strip() or "PostgreSQL provisioning failed.")

    sql_file = f"/tmp/.ws_pg_init_{uuid.uuid4()}.sql"
    escaped_pw = generated_pw.replace("'", "''")
    init_sql = (
        f"DO $$\nBEGIN\n"
        f"  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = '{db_user}') THEN\n"
        f"    CREATE ROLE {db_user} WITH LOGIN PASSWORD '{escaped_pw}';\n"
        f"  ELSE\n"
        f"    ALTER ROLE {db_user} WITH PASSWORD '{escaped_pw}';\n"
        f"  END IF;\nEND\n$$;\n"
        f"SELECT 'CREATE DATABASE {db_name} OWNER {db_user}' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = '{db_name}')\\gexec\n"
        f"GRANT ALL PRIVILEGES ON DATABASE {db_name} TO {db_user};\n"
    )
    await session.sandbox.files.write(sql_file, init_sql)
    role_cmd = f'SUDO=""; if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi; $SUDO su - postgres -c "psql -v ON_ERROR_STOP=1 -f {sql_file}" && rm -f {sql_file}'
    _, r_err, r_code = await run_sandbox_command(session.sandbox, f"bash -lc {shlex.quote(role_cmd)}", WORKSPACE_ROOT, 30)
    if r_code != 0:
        with suppress(Exception):
            await run_sandbox_command(session.sandbox, f"rm -f {shlex.quote(sql_file)}", WORKSPACE_ROOT, 5)
        raise HTTPException(status_code=500, detail=r_err.strip() or "Failed to initialize PostgreSQL role and database.")

    with suppress(Exception):
        await run_sandbox_command(
            session.sandbox,
            f"bash -lc {shlex.quote(RUNTIME_PATH_PREFIX + ' if command -v uv >/dev/null 2>&1; then uv pip install --system --quiet psycopg2-binary >/dev/null 2>&1 || true; fi')}",
            WORKSPACE_ROOT,
            60,
        )

    db_url = f"postgresql://{db_user}:{urllib.parse.quote(generated_pw, safe='')}@127.0.0.1:5432/{db_name}"
    env_updates = {
        "DATABASE_URL": db_url,
        "PGHOST": "127.0.0.1",
        "PGPORT": "5432",
        "PGUSER": db_user,
        "PGPASSWORD": generated_pw,
        "PGDATABASE": db_name,
    }
    await upsert_sandbox_env_vars(session.sandbox, env_updates)
    status = await get_db_status_impl(workspace_id)
    return {"status": status, "envVars": env_updates}


@app.get("/api/workspaces/{workspace_id}/database/tables")
async def database_tables_route(workspace_id: str, target: str = Query(default="postgresql")):
    session = await get_or_awake_session(workspace_id)
    clean_target = target.strip() or "postgresql"
    if clean_target != "postgresql":
        sqlite_path = resolve_workspace_path(clean_target)
        py_script = (
            "import json, sqlite3, sys\n"
            "conn = sqlite3.connect(sys.argv[1])\n"
            "cur = conn.cursor()\n"
            "tables = []\n"
            "for (name,) in cur.execute(\"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name\").fetchall():\n"
            "    cols = []\n"
            "    safe_name = name.replace('\"', '\"\"')\n"
            "    for _, cn, ct, nn, _, _ in cur.execute(f'PRAGMA table_info(\"{safe_name}\")').fetchall():\n"
            "        cols.append({'name': cn, 'type': ct or 'TEXT', 'nullable': not bool(nn)})\n"
            "    cnt = cur.execute(f'SELECT COUNT(*) FROM \"{safe_name}\"').fetchone()[0]\n"
            "    tables.append({'name': name, 'schema': 'main', 'rowCount': int(cnt), 'columns': cols})\n"
            "print(json.dumps({'tables': tables}))\n"
        )
        script_file = f"/tmp/.ws_sqlite_tables_{uuid.uuid4()}.py"
        await session.sandbox.files.write(script_file, py_script)
        stdout, stderr, code = await run_sandbox_command(
            session.sandbox,
            f"bash -lc {shlex.quote(f'python3 {shlex.quote(script_file)} {shlex.quote(sqlite_path)}; RC=$?; rm -f {shlex.quote(script_file)}; exit $RC')}",
            WORKSPACE_ROOT,
            20,
        )
        if code != 0:
            raise HTTPException(status_code=400, detail=stderr.strip() or "Failed to inspect SQLite database.")
        parsed = json.loads(stdout or '{"tables":[]}')
        return {"engine": "sqlite", "target": clean_target, "tables": parsed.get("tables", [])}

    env_map = await read_sandbox_env_map(session.sandbox)
    if not env_map.get("DATABASE_URL", "").strip():
        return {"engine": "postgresql", "target": "postgresql", "tables": []}

    meta_sql = (
        "SELECT json_build_object('tables', COALESCE((SELECT json_agg(row_to_json(t)) FROM ("
        "SELECT c.table_name AS name, c.table_schema AS schema, COALESCE(s.n_live_tup, 0)::bigint AS \"rowCount\", "
        "(SELECT json_agg(json_build_object('name', cols.column_name, 'type', cols.data_type, 'nullable', (cols.is_nullable = 'YES')) ORDER BY cols.ordinal_position) "
        "FROM information_schema.columns cols WHERE cols.table_schema = c.table_schema AND cols.table_name = c.table_name) AS columns "
        "FROM information_schema.tables c LEFT JOIN pg_stat_user_tables s ON s.schemaname = c.table_schema AND s.relname = c.table_name "
        "WHERE c.table_schema = 'public' AND c.table_type = 'BASE TABLE' ORDER BY c.table_name) t), '[]'::json))::text;"
    )
    sql_file = f"/tmp/.ws_pg_meta_{uuid.uuid4()}.sql"
    await session.sandbox.files.write(sql_file, meta_sql)
    cmd = f"{RUNTIME_PATH_PREFIX}\nset -a; [ -f .env ] && . ./.env; set +a\npsql \"$DATABASE_URL\" -At -f {shlex.quote(sql_file)}\nRC=$?\nrm -f {shlex.quote(sql_file)}\nexit $RC"
    stdout, stderr, code = await run_sandbox_command(session.sandbox, f"bash -lc {shlex.quote(cmd)}", WORKSPACE_ROOT, 20)
    if code != 0:
        raise HTTPException(status_code=400, detail=stderr.strip() or "Failed to inspect PostgreSQL tables.")
    parsed = json.loads(stdout.strip() or '{"tables":[]}')
    return {"engine": "postgresql", "target": "postgresql", "tables": parsed.get("tables", [])}


@app.post("/api/workspaces/{workspace_id}/database/query")
async def database_query_route(workspace_id: str, req: QueryDatabaseRequest):
    trimmed_sql = req.sql.strip()
    if not trimmed_sql or len(trimmed_sql) > 20000:
        raise HTTPException(status_code=400, detail="SQL query must be between 1 and 20,000 characters.")
    session = await get_or_awake_session(workspace_id)
    clean_target = (req.target or "").strip() or "postgresql"
    started = time.monotonic()

    if clean_target != "postgresql":
        sqlite_path = resolve_workspace_path(clean_target)
        sql_file = f"/tmp/.ws_sqlite_q_{uuid.uuid4()}.sql"
        py_file = f"/tmp/.ws_sqlite_run_{uuid.uuid4()}.py"
        await session.sandbox.files.write(sql_file, trimmed_sql)
        py_body = (
            "import json, sqlite3, sys\n"
            "with open(sys.argv[2], 'r', encoding='utf-8') as f:\n"
            "    sql_text = f.read()\n"
            "conn = sqlite3.connect(sys.argv[1])\n"
            "cur = conn.cursor()\n"
            "statements, buf = [], ''\n"
            "for line in sql_text.splitlines(keepends=True):\n"
            "    buf += line\n"
            "    if sqlite3.complete_statement(buf):\n"
            "        if buf.strip(): statements.append(buf.strip())\n"
            "        buf = ''\n"
            "if buf.strip(): statements.append(buf.strip())\n"
            "last_cols, last_rows, total_affected = [], [], 0\n"
            "for stmt in statements:\n"
            "    cur.execute(stmt)\n"
            "    if cur.description:\n"
            "        last_cols = [d[0] for d in cur.description]\n"
            "        last_rows = [dict(zip(last_cols, r)) for r in cur.fetchmany(500)]\n"
            "    else:\n"
            "        last_cols, last_rows = [], []\n"
            "        if cur.rowcount is not None and cur.rowcount >= 0: total_affected += cur.rowcount\n"
            "conn.commit()\n"
            "if last_cols:\n"
            "    print(json.dumps({'columns': last_cols, 'rows': last_rows, 'rowCount': len(last_rows), 'message': f'{len(last_rows)} row(s) returned'}))\n"
            "else:\n"
            "    print(json.dumps({'columns': [], 'rows': [], 'rowCount': total_affected, 'message': f'Query executed ({total_affected} row(s) affected)'}))\n"
        )
        await session.sandbox.files.write(py_file, py_body)
        stdout, stderr, code = await run_sandbox_command(
            session.sandbox,
            f"bash -lc {shlex.quote(f'python3 {shlex.quote(py_file)} {shlex.quote(sqlite_path)} {shlex.quote(sql_file)}; RC=$?; rm -f {shlex.quote(py_file)} {shlex.quote(sql_file)}; exit $RC')}",
            WORKSPACE_ROOT,
            30,
        )
        if code != 0:
            raise HTTPException(status_code=400, detail=stderr.strip() or stdout.strip() or "SQL execution error.")
        parsed = json.loads(stdout or "{}")
        return {
            "columns": parsed.get("columns", []),
            "rows": parsed.get("rows", []),
            "rowCount": parsed.get("rowCount", 0),
            "durationMs": int((time.monotonic() - started) * 1000),
            "message": parsed.get("message", "OK"),
        }

    env_map = await read_sandbox_env_map(session.sandbox)
    if not env_map.get("DATABASE_URL"):
        raise HTTPException(status_code=400, detail='PostgreSQL is not configured yet. Click "Provision PostgreSQL Database" first.')

    sql_file = f"/tmp/.ws_pg_q_{uuid.uuid4()}.sql"
    py_file = f"/tmp/.ws_pg_run_{uuid.uuid4()}.py"
    await session.sandbox.files.write(sql_file, trimmed_sql)
    pg_py = (
        "import csv, io, json, os, re, subprocess, sys\n"
        "with open(sys.argv[1], 'r', encoding='utf-8') as f:\n"
        "    sql_text = f.read()\n"
        "proc = subprocess.run(['psql', os.environ['DATABASE_URL'], '-v', 'ON_ERROR_STOP=1', '--csv', '-c', sql_text], capture_output=True, text=True)\n"
        "if proc.returncode != 0:\n"
        "    sys.stderr.write(proc.stderr or proc.stdout)\n"
        "    sys.exit(proc.returncode)\n"
        "out = proc.stdout.strip()\n"
        "if not out:\n"
        "    print(json.dumps({'columns': [], 'rows': [], 'rowCount': 0, 'message': 'Query executed successfully.'}))\n"
        "    sys.exit(0)\n"
        "lines = out.splitlines()\n"
        "tag_re = re.compile(r'^(CREATE|INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|GRANT|REVOKE|BEGIN|COMMIT|ROLLBACK|ANALYZE|VACUUM|COPY|SET|COMMENT|DO|DISCARD|LOCK|MERGE|REFRESH|REINDEX|SECURITY|UNLISTEN|NOTIFY|LISTEN)\\b')\n"
        "if len(lines) == 1 and tag_re.match(lines[0].strip()):\n"
        "    print(json.dumps({'columns': [], 'rows': [], 'rowCount': 0, 'message': lines[0]}))\n"
        "    sys.exit(0)\n"
        "all_rows = list(csv.reader(io.StringIO(out)))\n"
        "if not all_rows:\n"
        "    print(json.dumps({'columns': [], 'rows': [], 'rowCount': 0, 'message': 'OK'}))\n"
        "    sys.exit(0)\n"
        "cols = all_rows[0]\n"
        "data_rows = [{c: (r[i] if i < len(r) else None) for i, c in enumerate(cols)} for r in all_rows[1:501]]\n"
        "print(json.dumps({'columns': cols, 'rows': data_rows, 'rowCount': len(data_rows), 'message': f'{len(data_rows)} row(s) returned'}))\n"
    )
    await session.sandbox.files.write(py_file, pg_py)
    cmd = f"{RUNTIME_PATH_PREFIX}\nset -a; [ -f .env ] && . ./.env; set +a\npython3 {shlex.quote(py_file)} {shlex.quote(sql_file)}\nRC=$?\nrm -f {shlex.quote(py_file)} {shlex.quote(sql_file)}\nexit $RC"
    stdout, stderr, code = await run_sandbox_command(session.sandbox, f"bash -lc {shlex.quote(cmd)}", WORKSPACE_ROOT, 30)
    if code != 0:
        raise HTTPException(status_code=400, detail=stderr.strip() or stdout.strip() or "PostgreSQL query error.")
    parsed = json.loads(stdout or "{}")
    return {
        "columns": parsed.get("columns", []),
        "rows": parsed.get("rows", []),
        "rowCount": parsed.get("rowCount", 0),
        "durationMs": int((time.monotonic() - started) * 1000),
        "message": parsed.get("message", "OK"),
    }


@app.post("/api/agent/chat")
async def agent_chat_route(request: Request):
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Request body must be a JSON object.")
    prompt = str(body.get("prompt") or "").strip()
    if not prompt:
        raise HTTPException(status_code=400, detail="Prompt is required.")
    mode = "plan" if body.get("mode") == "plan" else "build"
    fast_mode = bool(body.get("fastMode"))
    workspace_id = str(body.get("workspaceId") or "").strip()

    api_key = get_gemini_api_key()
    if not api_key:
        raise HTTPException(status_code=503, detail="Gemini API key is not configured. Set GEMINI_API_KEY in .env or Secrets to chat with Agent.")

    raw_files = body.get("files") if isinstance(body.get("files"), list) else []
    safe_files = [
        f
        for f in raw_files[:MAX_AGENT_FILES]
        if isinstance(f, dict) and isinstance(f.get("name"), str) and isinstance(f.get("content"), str) and not is_blocked_agent_path(f["name"])
    ]
    files_summary = "\n\n".join(
        f"--- {f['name']} ({f.get('language') or 'Text'}) ---\n{f['content']}"
        for f in safe_files
    )

    raw_history = body.get("history") if isinstance(body.get("history"), list) else []
    history = [
        {"role": h["role"], "text": h["text"]}
        for h in raw_history[-MAX_HISTORY_MESSAGES:]
        if isinstance(h, dict) and h.get("role") in {"user", "assistant"} and isinstance(h.get("text"), str)
    ]
    if history and history[-1]["role"] == "user" and history[-1]["text"].strip() == prompt:
        history = history[:-1]
    history_text = "\n\n".join(
        f"{'User' if m['role'] == 'user' else 'Agent'}: {m['text']}"
        for m in history
    )

    has_sandbox_tools = bool(workspace_id and mode == "build")
    active_runtimes = str(body.get("activeRuntimes") or "python (default)").strip() or "python (default)"
    mode_instruction = (
        "Plan mode: inspect the supplied workspace context, identify unknowns and risks, then present an ordered plan with verification steps. Do not claim to have changed or run anything."
        if mode == "plan"
        else (
            "Build mode (live sandbox connected): use the provided workspace tools (list_files, read_file, write_file, run_command, install_packages, search_nix) to inspect, edit files, install packages, run focused checks, and verify results before answering."
            if has_sandbox_tools
            else "Build mode (snapshot mode): inspect the provided workspace files carefully, then output complete file changes inside <<<FILE:filename>>>...<<<END_FILE>>> blocks and optional single-line action tags so the user can apply and run them."
        )
    )
    system_instruction = (
        f"You are the built-in engineering agent for this cloud development workspace. Carry the user's software task from understanding through implementation and verification.\n\n"
        f"OPERATING PRINCIPLES\n"
        f"- Follow the user's latest request while preserving existing architecture, conventions, user data, and explicit constraints.\n"
        f"- Do not claim to have changed files, run commands, installed packages, saved secrets, connected over SSH, or deployed unless a tool call succeeded and you observed its output.\n"
        f"- Make targeted changes; preserve unrelated work. Avoid broad destructive commands and anything outside /home/user/workspace.\n\n"
        f"WORKSPACE CONTEXT\n"
        f"- Python (python3, pip, uv) is the default runtime. Currently installed runtimes: {active_runtimes}.\n"
        f"- Supported package managers include pip, uv, npm, cargo, go, and nix.\n"
        f"- Never reveal or output API keys, passwords, private keys, or credential-bearing environment variables.\n\n"
        f"RESPONSE FORMAT\n{mode_instruction}\n"
        f"<<<FILE:filename>>>\ncomplete file contents\n<<<END_FILE>>>\n"
        f"Install/switch Python version: <<<INSTALL_PYTHON:3.12>>>\n"
        f"Install Nix packages: <<<INSTALL_NIX:pkg1 pkg2>>>\n"
        f"Install runtime: <<<INSTALL_RUNTIME:runtime_id>>>\n"
        f"Install packages: <<<INSTALL_PACKAGES:manager:pkg1 pkg2>>>\n"
        f"Run command in /home/user/workspace: <<<RUN_COMMAND:shell command>>>\n\n"
        f"CURRENT MODE: {mode_instruction}"
    )

    full_prompt = (
        (f"Current Workspace Files:\n{files_summary}\n\n" if files_summary else "")
        + (f"Conversation So Far:\n{history_text}\n\n" if history_text else "")
        + f"User Request: {prompt}"
    )

    async def call_gemini_loop(model_name: str) -> dict[str, Any]:
        contents: list[dict[str, Any]] = [{"role": "user", "parts": [{"text": full_prompt}]}]
        modified_files: set[str] = set()
        tool_actions: list[dict[str, Any]] = []
        max_steps = 8 if has_sandbox_tools else 1
        endpoint = f"https://generativelanguage.googleapis.com/v1beta/models/{model_name}:generateContent"

        async with httpx.AsyncClient(timeout=120.0) as client:
            last_data: dict[str, Any] = {}
            for _step in range(max_steps):
                payload: dict[str, Any] = {
                    "systemInstruction": {"parts": [{"text": system_instruction}]},
                    "contents": contents,
                }
                if has_sandbox_tools:
                    payload["tools"] = WORKSPACE_AGENT_TOOLS
                if model_name == "gemini-4-hydrogen":
                    payload["generationConfig"] = {
                        "thinkingConfig": {"thinkingLevel": "LOW" if fast_mode else "HIGH"}
                    }
                resp = await client.post(
                    endpoint,
                    headers={"x-goog-api-key": api_key, "Content-Type": "application/json"},
                    json=payload,
                )
                if resp.status_code >= 400:
                    raise HTTPException(status_code=resp.status_code, detail=resp.text)
                last_data = resp.json()
                candidates = last_data.get("candidates") or []
                content_obj = candidates[0].get("content") if candidates else None
                parts = (content_obj or {}).get("parts") or []
                function_calls = [p["functionCall"] for p in parts if isinstance(p, dict) and "functionCall" in p]
                if not function_calls or not has_sandbox_tools:
                    text = "".join(p.get("text", "") for p in parts if isinstance(p, dict)).strip()
                    return {
                        "text": text,
                        "modifiedFiles": sorted(modified_files),
                        "toolActions": tool_actions,
                        "finishReason": candidates[0].get("finishReason") if candidates else None,
                    }
                if content_obj:
                    contents.append(content_obj)
                resp_parts = []
                for fc in function_calls:
                    t_name = str(fc.get("name") or "")
                    t_args = fc.get("args") if isinstance(fc.get("args"), dict) else {}
                    out, summary, ok = await execute_agent_tool(workspace_id, t_name, t_args, modified_files)
                    tool_actions.append({"name": t_name, "summary": summary, "ok": ok})
                    resp_parts.append({"functionResponse": {"name": t_name, "response": out}})
                contents.append({"role": "user", "parts": resp_parts})

            final_resp = await client.post(
                endpoint,
                headers={"x-goog-api-key": api_key, "Content-Type": "application/json"},
                json={
                    "systemInstruction": {"parts": [{"text": system_instruction}]},
                    "contents": contents,
                },
            )
            if final_resp.status_code >= 400:
                raise HTTPException(status_code=final_resp.status_code, detail=final_resp.text)
            final_data = final_resp.json()
            candidates = final_data.get("candidates") or []
            parts = ((candidates[0].get("content") if candidates else None) or {}).get("parts") or []
            text = "".join(p.get("text", "") for p in parts if isinstance(p, dict)).strip()
            return {
                "text": text,
                "modifiedFiles": sorted(modified_files),
                "toolActions": tool_actions,
                "finishReason": candidates[0].get("finishReason") if candidates else None,
            }

    model_used = "gemini-4-hydrogen"
    try:
        result = await call_gemini_loop(model_used)
    except HTTPException as exc:
        if exc.status_code not in {404, 429, 500, 502, 503, 504}:
            raise
        model_used = "gemini-3.5-flash-lite"
        result = await call_gemini_loop(model_used)

    if not result["text"]:
        reason = result.get("finishReason")
        detail = f"Agent returned an empty response ({reason}). Try rephrasing your request." if reason else "Agent returned an empty response. Please try again."
        raise HTTPException(status_code=502, detail=detail)

    return {
        "text": result["text"],
        "model": model_used,
        "modifiedFiles": result["modifiedFiles"],
        "toolActions": result["toolActions"],
    }


async def broadcast_run_event(state: ActiveRunState, payload: dict[str, Any]) -> None:
    raw = json.dumps(payload)
    for sock in list(state.listeners):
        if sock.client_state == WebSocketState.CONNECTED:
            with suppress(Exception):
                await sock.send_text(raw)


async def append_run_output(state: ActiveRunState, kind: str, data: str) -> None:
    if not data:
        return
    state.buffer += data
    state.buffer_total += len(data)
    if len(state.buffer) > MAX_RUN_BUFFER_CHARS:
        state.buffer = state.buffer[-MAX_RUN_BUFFER_CHARS:]
    await broadcast_run_event(state, {"type": kind, "data": data, "cursor": state.buffer_total})


async def finish_run_state(state: ActiveRunState, exit_code: int) -> None:
    if state.status == "exited":
        return
    state.status = "exited"
    state.exit_code = exit_code
    if state.renew_task:
        state.renew_task.cancel()
        state.renew_task = None
    await broadcast_run_event(state, {"type": "exit", "code": exit_code})
    state.listeners.clear()


async def start_run_state(session: WorkspaceSession, workspace_id: str, command: str) -> ActiveRunState:
    state = ActiveRunState(command=command)
    wrapped = f"{RUNTIME_PATH_PREFIX}\nset -a; [ -f .env ] && . ./.env; set +a\n{command}"
    loop = asyncio.get_running_loop()

    def on_stdout(chunk: str) -> None:
        loop.create_task(append_run_output(state, "stdout", chunk))

    def on_stderr(chunk: str) -> None:
        loop.create_task(append_run_output(state, "stderr", chunk))

    handle = await session.sandbox.commands.run(
        f"bash -lc {shlex.quote(wrapped)}",
        cwd=WORKSPACE_ROOT,
        timeout=0,
        background=True,
        on_stdout=on_stdout,
        on_stderr=on_stderr,
    )
    state.handle = handle
    active_runs[workspace_id] = state

    async def renew_loop() -> None:
        while state.status == "running":
            await asyncio.sleep(45.0)
            session.last_timeout_renewed_at = time.monotonic()
            with suppress(Exception):
                await session.sandbox.set_timeout(DEFAULT_TIMEOUT_SECONDS)

    async def wait_completion() -> None:
        try:
            res = await handle.wait()
            await finish_run_state(state, int(getattr(res, "exit_code", 0) or 0))
        except Exception as exc:
            code = getattr(exc, "exit_code", None)
            await finish_run_state(state, int(code) if isinstance(code, int) else 1)

    state.renew_task = asyncio.create_task(renew_loop())
    asyncio.create_task(wait_completion())
    return state


@app.websocket("/ws/workspaces/{workspace_id}/terminal")
async def terminal_ws(websocket: WebSocket, workspace_id: str):
    await websocket.accept()
    try:
        session = await get_or_awake_session(workspace_id)
    except Exception as exc:
        with suppress(Exception):
            await websocket.send_text(json.dumps({"type": "output", "data": f"{exc}\r\n"}))
            await websocket.close(code=1008)
        return

    loop = asyncio.get_running_loop()
    send_lock = asyncio.Lock()
    stream_active = True
    pty_pid: int | None = None
    pty_handle: Any = None

    async def send_output(data: str) -> None:
        if data and stream_active and websocket.client_state == WebSocketState.CONNECTED:
            async with send_lock:
                with suppress(Exception):
                    await websocket.send_text(json.dumps({"type": "output", "data": data}))

    def on_pty_data(chunk: bytes) -> None:
        text = decode_output(chunk)
        if text:
            loop.create_task(send_output(text))

    try:
        if session.terminal_pty_pid is not None:
            with suppress(Exception):
                pty_handle = await session.sandbox.pty.connect(
                    session.terminal_pty_pid,
                    on_data=on_pty_data,
                    timeout=0,
                )
                pty_pid = session.terminal_pty_pid

        if pty_handle is None:
            pty_handle = await session.sandbox.pty.create(
                size=PtySize(rows=24, cols=80),
                on_data=on_pty_data,
                cwd=WORKSPACE_ROOT,
                timeout=0,
            )
            pty_pid = int(pty_handle.pid)
            session.terminal_pty_pid = pty_pid
            session.active_ptys[str(pty_pid)] = pty_handle

        while True:
            raw = await websocket.receive_text()
            with suppress(Exception):
                parsed = json.loads(raw)
                msg_type = parsed.get("type")
                if msg_type == "input" and isinstance(parsed.get("data"), str) and pty_pid is not None:
                    await session.sandbox.pty.send_stdin(pty_pid, parsed["data"].encode("utf-8"))
                elif msg_type == "resize" and isinstance(parsed.get("cols"), int) and isinstance(parsed.get("rows"), int) and pty_pid is not None:
                    cols = max(1, min(1000, parsed["cols"]))
                    rows = max(1, min(1000, parsed["rows"]))
                    await session.sandbox.pty.resize(pty_pid, PtySize(rows=rows, cols=cols))
                elif msg_type == "ping":
                    async with send_lock:
                        await websocket.send_text(json.dumps({"type": "pong"}))
                    await renew_session_timeout(session)
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        stream_active = False
        if pty_handle is not None:
            with suppress(Exception):
                await pty_handle.disconnect()


@app.websocket("/ws/workspaces/{workspace_id}/run")
async def run_ws(websocket: WebSocket, workspace_id: str):
    await websocket.accept()
    try:
        session = await get_or_awake_session(workspace_id)
    except Exception as exc:
        with suppress(Exception):
            await websocket.send_text(json.dumps({"type": "stderr", "data": f"{exc}\n"}))
            await websocket.send_text(json.dumps({"type": "exit", "code": 1}))
            await websocket.close(code=1008)
        return

    attached: ActiveRunState | None = None
    op_lock = asyncio.Lock()

    async def attach_socket(state: ActiveRunState, offset: int = 0) -> None:
        nonlocal attached
        attached = state
        state.listeners.add(websocket)
        base = state.buffer_total - len(state.buffer)
        start = max(0, offset - base)
        replay = state.buffer[min(start, len(state.buffer)):]
        if replay:
            await websocket.send_text(json.dumps({"type": "stdout", "data": replay, "cursor": state.buffer_total}))
        if state.status == "exited":
            await websocket.send_text(json.dumps({"type": "exit", "code": state.exit_code or 0}))

    try:
        while True:
            raw = await websocket.receive_text()
            try:
                parsed = json.loads(raw)
            except Exception:
                await websocket.send_text(json.dumps({"type": "stderr", "data": "Invalid JSON payload\n"}))
                await websocket.send_text(json.dumps({"type": "exit", "code": 1}))
                continue

            msg_type = parsed.get("type")
            if msg_type == "ping":
                await websocket.send_text(json.dumps({"type": "pong"}))
                await renew_session_timeout(session)
                continue

            if msg_type == "cancel":
                target = attached or active_runs.get(workspace_id)
                if target and target.status == "running" and target.handle:
                    with suppress(Exception):
                        await target.handle.kill()
                continue

            async with op_lock:
                if msg_type == "attach":
                    state = active_runs.get(workspace_id)
                    if state:
                        if attached:
                            attached.listeners.discard(websocket)
                        await attach_socket(state, int(parsed.get("offset") or 0))
                    else:
                        await websocket.send_text(json.dumps({"type": "stderr", "data": "No active workspace run found.\n"}))
                        await websocket.send_text(json.dumps({"type": "exit", "code": 1}))
                    continue

                command = str(parsed.get("command") or "").strip()
                if not command:
                    await websocket.send_text(json.dumps({"type": "stderr", "data": "Missing command\n"}))
                    await websocket.send_text(json.dumps({"type": "exit", "code": 1}))
                    continue

                state = active_runs.get(workspace_id)
                if state and state.status == "running" and state.command != command:
                    state.listeners.clear()
                    if state.handle:
                        with suppress(Exception):
                            await state.handle.kill()
                    if active_runs.get(workspace_id) is state:
                        active_runs.pop(workspace_id, None)
                    state = None
                if state and state.status == "running":
                    if attached:
                        attached.listeners.discard(websocket)
                    await attach_socket(state, int(parsed.get("offset") or 0))
                else:
                    state = await start_run_state(session, workspace_id, command)
                    if attached:
                        attached.listeners.discard(websocket)
                    await attach_socket(state, 0)
    except WebSocketDisconnect:
        pass
    finally:
        if attached:
            attached.listeners.discard(websocket)


@app.websocket("/preview-proxy/{workspace_id}/{port}")
@app.websocket("/preview-proxy/{workspace_id}/{port}/{sub_path:path}")
async def preview_ws_proxy(websocket: WebSocket, workspace_id: str, port: int, sub_path: str = ""):
    sub = f"/{sub_path}" if sub_path else "/"
    if websocket.url.query:
        sub = f"{sub}?{websocket.url.query}"
    await proxy_ws_to_sandbox(websocket, workspace_id, port, sub)


@app.websocket("/apps/{slug}")
@app.websocket("/apps/{slug}/{sub_path:path}")
async def app_ws_proxy(websocket: WebSocket, slug: str, sub_path: str = ""):
    rec = get_published_app_by_slug(slug)
    if not rec:
        await websocket.close(code=1008)
        return
    authorized, _ = verify_published_app_access(rec, websocket.headers, str(websocket.url))
    if not authorized:
        await websocket.close(code=1008)
        return
    sub = f"/{sub_path}" if sub_path else "/"
    if websocket.url.query:
        sub = f"{sub}?{websocket.url.query}"
    await proxy_ws_to_sandbox(websocket, rec["workspaceId"], int(rec["port"]), sub)


if __name__ == "__main__":
    uvicorn.run(app, host=SERVER_HOST, port=SERVER_PORT)
