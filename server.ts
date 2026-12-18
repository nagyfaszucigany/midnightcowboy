import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import http, { type IncomingMessage } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import posixPath from 'node:path/posix';
import crypto from 'node:crypto';
import type { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  GoogleGenAI,
  ThinkingLevel,
  Type,
  createPartFromFunctionResponse,
  type Content,
  type FunctionDeclaration,
} from '@google/genai';
import {
  CommandExitError,
  FileType,
  Sandbox,
  type CommandHandle,
  type EntryInfo,
} from 'e2b';
import WebSocket, { WebSocketServer } from 'ws';

dotenv.config({ path: '.env.local' });
dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const WORKSPACE_ROOT = '/home/user/workspace';
const DEFAULT_TEMPLATE =
  process.env.WORKSPACE_TEMPLATE?.trim() ||
  process.env.E2B_TEMPLATE?.trim() ||
  'base';
const DEFAULT_TIMEOUT_MS = 3600_000;
const PAUSED_RETENTION_MS = 10 * 365 * 24 * 3600_000;
const TIMEOUT_RENEW_INTERVAL_MS = 15_000;
const SESSION_INDEX_FILE = path.resolve(
  process.cwd(),
  '.workspace-sessions.json',
);
const DEPLOYMENTS_INDEX_FILE = path.resolve(
  process.cwd(),
  '.workspace-deployments.json',
);

const SAFE_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/;
const SAFE_ENV_KEY_REGEX = /^[A-Z_][A-Z0-9_]{0,127}$/;
const SAFE_PACKAGE_REGEX = /^[a-zA-Z0-9._/@>=<~^!:\[\],+-]{1,160}$/;
const SAFE_NIX_ATTR_REGEX = /^[a-zA-Z0-9._+-]{1,128}$/;
const SAFE_PYTHON_VER_REGEX =
  /^(?:cpython-|pypy-)?[0-9]+(?:\.[0-9]+){0,2}(?:[a-z0-9._-]*)?$/i;

interface ActivePtyHandle {
  pid: number;
  kill: () => Promise<boolean>;
}

interface WorkspaceSession {
  workspaceId: string;
  sandbox: Sandbox;
  templateId: string;
  status: 'ready' | 'paused' | 'running' | 'terminated';
  createdAt: number;
  activePtys: Map<string, ActivePtyHandle>;
  lastTimeoutRenewedAt: number;
}

interface PersistedSessionEntry {
  sandboxId: string;
  templateId: string;
  createdAt: number;
  status: string;
}

interface ActiveRunState {
  command: string;
  handle: CommandHandle;
  buffer: string;
  bufferTotal: number;
  listeners: Set<WebSocket>;
  status: 'running' | 'exited';
  exitCode: number | null;
  renewTimer: ReturnType<typeof setInterval> | null;
}

type SupportedRuntimeId =
  | 'python'
  | 'nodejs'
  | 'typescript'
  | 'go'
  | 'rust'
  | 'zig'
  | 'futhark'
  | 'c';

type PackageManagerId = 'pip' | 'uv' | 'npm' | 'cargo' | 'go' | 'nix';

interface WorkspaceRuntimeEntry {
  id: string;
  label: string;
  description: string;
  packageManager: PackageManagerId | null;
  installed: boolean;
  version: string | null;
  isDefault: boolean;
}

interface NixSearchResult {
  attr: string;
  pname: string;
  version: string;
  description: string;
}

interface RuntimeCatalogSpec {
  id: SupportedRuntimeId;
  label: string;
  description: string;
  packageManager: PackageManagerId | null;
  isDefault: boolean;
  probeCmd: string;
}

interface WorkspaceDeploymentRecord {
  id: string;
  workspaceId: string;
  slug: string;
  url: string;
  directUrl: string;
  access: 'Public' | 'Private';
  deploymentType: 'Autoscale' | 'Reserved VM' | 'Static';
  buildCommand: string;
  runCommand: string;
  portMapping: string;
  port: number;
  pid: number | null;
  logPath: string;
  buildLog: string;
  status: 'Live' | 'Stopped' | 'Failed' | 'Superseded';
  publishedAt: number;
  accessToken?: string;
}

interface WorkspaceDatabaseStatus {
  postgresInstalled: boolean;
  postgresRunning: boolean;
  databaseUrlConfigured: boolean;
  maskedDatabaseUrl: string | null;
  sqliteFiles: string[];
}

interface WorkspaceDatabaseTableInfo {
  name: string;
  schema: string;
  rowCount: number;
  columns: { name: string; type: string; nullable: boolean }[];
}

const sessions = new Map<string, WorkspaceSession>();
const persistedIndex = new Map<string, PersistedSessionEntry>();
const MAX_RUN_BUFFER_CHARS = 200_000;
const activeRuns = new Map<string, ActiveRunState>();
const deploymentsById = new Map<string, WorkspaceDeploymentRecord>();

class HttpStatusError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function loadPersistedIndex(): void {
  try {
    if (!fs.existsSync(SESSION_INDEX_FILE)) return;
    const raw = fs.readFileSync(SESSION_INDEX_FILE, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    for (const [key, val] of Object.entries(parsed)) {
      if (
        val &&
        typeof val === 'object' &&
        typeof (val as { sandboxId?: unknown }).sandboxId === 'string'
      ) {
        const entry = val as PersistedSessionEntry;
        persistedIndex.set(key, {
          sandboxId: entry.sandboxId,
          templateId:
            typeof entry.templateId === 'string'
              ? entry.templateId
              : DEFAULT_TEMPLATE,
          createdAt:
            typeof entry.createdAt === 'number' ? entry.createdAt : Date.now(),
          status: typeof entry.status === 'string' ? entry.status : 'paused',
        });
      }
    }
  } catch {
  }
}

function savePersistedIndex(): void {
  try {
    const obj: Record<string, PersistedSessionEntry> = {};
    for (const [k, v] of persistedIndex.entries()) {
      obj[k] = v;
    }
    const tmpFile = `${SESSION_INDEX_FILE}.tmp.${process.pid}`;
    fs.writeFileSync(tmpFile, JSON.stringify(obj, null, 2), 'utf-8');
    fs.renameSync(tmpFile, SESSION_INDEX_FILE);
  } catch {
  }
}

function loadDeploymentsIndex(): void {
  try {
    if (!fs.existsSync(DEPLOYMENTS_INDEX_FILE)) return;
    const raw = fs.readFileSync(DEPLOYMENTS_INDEX_FILE, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return;
    for (const item of parsed) {
      if (
        item &&
        typeof item === 'object' &&
        typeof (item as { id?: unknown }).id === 'string' &&
        typeof (item as { workspaceId?: unknown }).workspaceId === 'string' &&
        typeof (item as { slug?: unknown }).slug === 'string'
      ) {
        const rec = item as WorkspaceDeploymentRecord;
        deploymentsById.set(rec.id, rec);
      }
    }
  } catch {
  }
}

function saveDeploymentsIndex(): void {
  try {
    const list = Array.from(deploymentsById.values()).sort(
      (a, b) => b.publishedAt - a.publishedAt,
    );
    const tmpFile = `${DEPLOYMENTS_INDEX_FILE}.tmp.${process.pid}`;
    fs.writeFileSync(
      tmpFile,
      JSON.stringify(list.slice(0, 100), null, 2),
      'utf-8',
    );
    fs.renameSync(tmpFile, DEPLOYMENTS_INDEX_FILE);
  } catch {
  }
}

loadPersistedIndex();
loadDeploymentsIndex();

function getE2bApiKey(): string {
  return process.env.E2B_API_KEY?.trim() || '';
}

function getWorkspaceConfigInfo() {
  return {
    configured: Boolean(getE2bApiKey()),
    template: DEFAULT_TEMPLATE,
    rootPath: WORKSPACE_ROOT,
    defaultRuntime: 'python' as const,
  };
}

function requireE2bApiKey(): string {
  const key = getE2bApiKey();
  if (!key) {
    throw new HttpStatusError(
      503,
      'E2B_API_KEY is not configured. Add E2B_API_KEY to .env or Secrets to run persistent cloud sandboxes.',
    );
  }
  return key;
}

function resolveWorkspacePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return WORKSPACE_ROOT;
  if (trimmed.includes('\0')) {
    throw new HttpStatusError(400, 'Invalid file path.');
  }
  const candidate = trimmed.startsWith('/')
    ? trimmed
    : posixPath.join(WORKSPACE_ROOT, trimmed);
  const normalized = posixPath.normalize(candidate);
  if (
    normalized !== WORKSPACE_ROOT &&
    !normalized.startsWith(`${WORKSPACE_ROOT}/`)
  ) {
    throw new HttpStatusError(
      400,
      'Path must stay inside /home/user/workspace.',
    );
  }
  return normalized;
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

async function renewSessionTimeout(
  session: WorkspaceSession,
  force = false,
): Promise<void> {
  const now = Date.now();
  if (!force && now - session.lastTimeoutRenewedAt < TIMEOUT_RENEW_INTERVAL_MS) {
    return;
  }
  session.lastTimeoutRenewedAt = now;
  try {
    await session.sandbox.setTimeout(DEFAULT_TIMEOUT_MS);
  } catch {
    try {
      const apiKey = requireE2bApiKey();
      session.sandbox = await Sandbox.connect(session.sandbox.sandboxId, {
        apiKey,
        timeoutMs: DEFAULT_TIMEOUT_MS,
      });
      await session.sandbox
        .setPausedRetention(PAUSED_RETENTION_MS)
        .catch(() => undefined);
      session.status = 'ready';
      persistSessionRecord(session);
    } catch {
    }
  }
}

async function configurePausedRetention(sandbox: Sandbox): Promise<void> {
  try {
    await sandbox.setPausedRetention(PAUSED_RETENTION_MS);
  } catch {
  }
}

async function runSandboxCommand(
  sandbox: Sandbox,
  command: string,
  cwd = WORKSPACE_ROOT,
  timeoutMs = 120_000,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const res = await sandbox.commands.run(command, { cwd, timeoutMs });
    return {
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
      exitCode: res.exitCode ?? 0,
    };
  } catch (err: unknown) {
    if (err instanceof CommandExitError) {
      return {
        stdout: err.stdout ?? '',
        stderr: err.stderr ?? '',
        exitCode: err.exitCode ?? 1,
      };
    }
    throw err;
  }
}

const RUNTIME_PATH_PREFIX =
  'export PATH="$HOME/.local/bin:$HOME/.nix-profile/bin:/nix/var/nix/profiles/default/bin:$HOME/.cargo/bin:/usr/local/go/bin:/usr/local/zig:/usr/local/futhark/bin:$PATH"; if [ -f /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh ]; then . /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh >/dev/null 2>&1 || true; elif [ -f "$HOME/.nix-profile/etc/profile.d/nix.sh" ]; then . "$HOME/.nix-profile/etc/profile.d/nix.sh" >/dev/null 2>&1 || true; fi;';

const ENSURE_SHELL_PROFILE_SNIPPET =
  'for rc in "$HOME/.bashrc" "$HOME/.profile"; do touch "$rc"; if ! grep -q "workspace-ide-paths" "$rc" 2>/dev/null; then printf "\\n# workspace-ide-paths\\nexport PATH=\\"\\$HOME/.local/bin:\\$HOME/.nix-profile/bin:/nix/var/nix/profiles/default/bin:\\$HOME/.cargo/bin:/usr/local/go/bin:/usr/local/zig:/usr/local/futhark/bin:\\$PATH\\"\\n[ -f /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh ] && . /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh >/dev/null 2>&1 || true\\n[ -f \\"\\$HOME/.nix-profile/etc/profile.d/nix.sh\\" ] && . \\"\\$HOME/.nix-profile/etc/profile.d/nix.sh\\" >/dev/null 2>&1 || true\\n" >> "$rc"; fi; done;';

const ENSURE_UV_SNIPPET =
  'if ! command -v uv >/dev/null 2>&1; then curl -LsSf https://astral.sh/uv/install.sh | sh; export PATH="$HOME/.local/bin:$PATH"; fi;';

const ENSURE_NIX_SNIPPET =
  'SUDO=""; if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi; if ! command -v nix >/dev/null 2>&1; then if command -v curl >/dev/null 2>&1; then curl --proto "=https" --tlsv1.2 -sSf -L https://install.determinate.systems/nix | sh -s -- install linux --init none --no-confirm || { $SUDO mkdir -p /nix && $SUDO chown -R "$(id -u):$(id -g)" /nix && curl -L https://nixos.org/nix/install | sh -s -- --no-daemon --yes; }; else echo "curl is required to install Nix" >&2; exit 1; fi; fi; mkdir -p "$HOME/.config/nix"; if ! grep -q "experimental-features" "$HOME/.config/nix/nix.conf" 2>/dev/null; then echo "experimental-features = nix-command flakes" >> "$HOME/.config/nix/nix.conf"; fi; if [ -f /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh ]; then . /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh >/dev/null 2>&1 || true; elif [ -f "$HOME/.nix-profile/etc/profile.d/nix.sh" ]; then . "$HOME/.nix-profile/etc/profile.d/nix.sh" >/dev/null 2>&1 || true; fi; export PATH="$HOME/.nix-profile/bin:/nix/var/nix/profiles/default/bin:$PATH";';

const WORKSPACE_RUNTIME_CATALOG: RuntimeCatalogSpec[] = [
  {
    id: 'python',
    label: 'Python 3',
    description: 'Default project runtime with pip & uv.',
    packageManager: 'pip',
    isDefault: true,
    probeCmd: 'python3 --version 2>/dev/null || python --version 2>/dev/null',
  },
  {
    id: 'nodejs',
    label: 'Node.js',
    description: 'JavaScript runtime with npm package manager.',
    packageManager: 'npm',
    isDefault: false,
    probeCmd: 'node --version 2>/dev/null',
  },
  {
    id: 'typescript',
    label: 'TypeScript',
    description: 'TypeScript compiler (tsc) and tsx runner.',
    packageManager: 'npm',
    isDefault: false,
    probeCmd: 'tsc --version 2>/dev/null',
  },
  {
    id: 'go',
    label: 'Go',
    description: 'Go toolchain and go modules.',
    packageManager: 'go',
    isDefault: false,
    probeCmd: 'go version 2>/dev/null',
  },
  {
    id: 'rust',
    label: 'Rust',
    description: 'Rust compiler (rustc) and Cargo package manager.',
    packageManager: 'cargo',
    isDefault: false,
    probeCmd: 'rustc --version 2>/dev/null',
  },
  {
    id: 'zig',
    label: 'Zig',
    description: 'Zig compiler and build system.',
    packageManager: null,
    isDefault: false,
    probeCmd: 'zig version 2>/dev/null',
  },
  {
    id: 'futhark',
    label: 'Futhark',
    description: 'Optimizing array language compiler (c & multicore backends).',
    packageManager: null,
    isDefault: false,
    probeCmd: 'futhark --version 2>/dev/null | head -n 1',
  },
  {
    id: 'c',
    label: 'C / C++',
    description: 'GCC / Clang native compiler toolchain.',
    packageManager: null,
    isDefault: false,
    probeCmd:
      'gcc --version 2>/dev/null | head -n 1 || clang --version 2>/dev/null | head -n 1',
  },
];

async function ensureWorkspaceReady(
  sandbox: Sandbox,
  bootstrapPython = false,
): Promise<void> {
  await sandbox.files.makeDir(WORKSPACE_ROOT);
  if (!bootstrapPython) return;

  const probe = await runSandboxCommand(
    sandbox,
    `sh -lc '${RUNTIME_PATH_PREFIX} command -v python3 >/dev/null 2>&1 && python3 -m pip --version >/dev/null 2>&1 && command -v uv >/dev/null 2>&1'`,
    WORKSPACE_ROOT,
    20_000,
  );
  if (probe.exitCode === 0) return;

  await runSandboxCommand(
    sandbox,
    `sh -lc '${RUNTIME_PATH_PREFIX} ${ENSURE_SHELL_PROFILE_SNIPPET} SUDO=""; if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi; if ! command -v python3 >/dev/null 2>&1 || ! python3 -m pip --version >/dev/null 2>&1; then if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.python3 nixpkgs.python3Packages.pip >/dev/null 2>&1 || true; elif command -v apt-get >/dev/null 2>&1; then $SUDO apt-get update -qq && $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3 python3-pip python3-venv >/dev/null 2>&1 || true; fi; if command -v python3 >/dev/null 2>&1 && ! python3 -m pip --version >/dev/null 2>&1; then python3 -m ensurepip --upgrade >/dev/null 2>&1 || true; fi; fi; if ! command -v uv >/dev/null 2>&1 && command -v curl >/dev/null 2>&1; then curl -LsSf https://astral.sh/uv/install.sh | sh >/dev/null 2>&1 || true; fi'`,
    WORKSPACE_ROOT,
    180_000,
  );
}

function persistSessionRecord(session: WorkspaceSession): void {
  persistedIndex.set(session.workspaceId, {
    sandboxId: session.sandbox.sandboxId,
    templateId: session.templateId,
    createdAt: session.createdAt,
    status: session.status,
  });
  savePersistedIndex();
}

async function createOrResumeWorkspace(opts?: {
  workspaceId?: string;
  template?: string;
}): Promise<{
  workspace_id: string;
  sandbox_id: string;
  status: string;
  root_path: string;
  template_id: string;
  restored: boolean;
  default_runtime: string;
}> {
  const apiKey = requireE2bApiKey();
  const requestedId = opts?.workspaceId?.trim();
  const requestedTemplate = opts?.template?.trim() || DEFAULT_TEMPLATE;

  if (requestedId) {
    const existing = sessions.get(requestedId);
    if (existing) {
      try {
        existing.sandbox = await Sandbox.connect(existing.sandbox.sandboxId, {
          apiKey,
          timeoutMs: DEFAULT_TIMEOUT_MS,
        });
        await configurePausedRetention(existing.sandbox);
        await ensureWorkspaceReady(existing.sandbox);
        existing.status = 'ready';
        existing.lastTimeoutRenewedAt = Date.now();
        persistSessionRecord(existing);
        return {
          workspace_id: existing.workspaceId,
          sandbox_id: existing.sandbox.sandboxId,
          status: 'ready',
          root_path: WORKSPACE_ROOT,
          template_id: existing.templateId,
          restored: true,
          default_runtime: 'python',
        };
      } catch (err) {
        sessions.delete(requestedId);
        throw new HttpStatusError(
          404,
          err instanceof Error
            ? `Failed to resume workspace: ${err.message}`
            : 'Failed to resume workspace.',
        );
      }
    }

    const indexed = persistedIndex.get(requestedId);
    const targetSandboxId = indexed?.sandboxId || requestedId;
    try {
      const sandbox = await Sandbox.connect(targetSandboxId, {
        apiKey,
        timeoutMs: DEFAULT_TIMEOUT_MS,
      });
      await configurePausedRetention(sandbox);
      await ensureWorkspaceReady(sandbox);
      const session: WorkspaceSession = {
        workspaceId: requestedId,
        sandbox,
        templateId: indexed?.templateId || requestedTemplate,
        status: 'ready',
        createdAt: indexed?.createdAt || Date.now(),
        activePtys: new Map(),
        lastTimeoutRenewedAt: Date.now(),
      };
      sessions.set(requestedId, session);
      persistSessionRecord(session);
      return {
        workspace_id: requestedId,
        sandbox_id: sandbox.sandboxId,
        status: 'ready',
        root_path: WORKSPACE_ROOT,
        template_id: session.templateId,
        restored: true,
        default_runtime: 'python',
      };
    } catch (err) {
      throw new HttpStatusError(
        404,
        err instanceof Error
          ? `Workspace could not be resumed: ${err.message}`
          : 'Workspace not found.',
      );
    }
  }

  const workspaceId = crypto.randomUUID();
  let sandbox: Sandbox;
  let actualTemplate = requestedTemplate;
  try {
    sandbox = await Sandbox.create(requestedTemplate, {
      apiKey,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      lifecycle: {
        onTimeout: 'pause',
        autoResume: true,
        pausedRetentionMs: PAUSED_RETENTION_MS,
      },
      metadata: { workspace_id: workspaceId },
    });
  } catch (err) {
    if (requestedTemplate !== 'base' && !opts?.template) {
      actualTemplate = 'base';
      sandbox = await Sandbox.create('base', {
        apiKey,
        timeoutMs: DEFAULT_TIMEOUT_MS,
        lifecycle: {
          onTimeout: 'pause',
          autoResume: true,
          pausedRetentionMs: PAUSED_RETENTION_MS,
        },
        metadata: { workspace_id: workspaceId },
      });
    } else {
      throw err;
    }
  }

  await ensureWorkspaceReady(sandbox, true);
  await configurePausedRetention(sandbox);
  const session: WorkspaceSession = {
    workspaceId,
    sandbox,
    templateId: actualTemplate,
    status: 'ready',
    createdAt: Date.now(),
    activePtys: new Map(),
    lastTimeoutRenewedAt: Date.now(),
  };
  sessions.set(workspaceId, session);
  persistSessionRecord(session);

  return {
    workspace_id: workspaceId,
    sandbox_id: sandbox.sandboxId,
    status: 'ready',
    root_path: WORKSPACE_ROOT,
    template_id: actualTemplate,
    restored: false,
    default_runtime: 'python',
  };
}

async function getOrAwakeSession(workspaceId: string): Promise<WorkspaceSession> {
  const apiKey = requireE2bApiKey();
  const existing = sessions.get(workspaceId);
  if (existing) {
    if (existing.status === 'terminated') {
      throw new HttpStatusError(404, 'Workspace has been terminated.');
    }
    if (existing.status === 'paused') {
      existing.sandbox = await Sandbox.connect(existing.sandbox.sandboxId, {
        apiKey,
        timeoutMs: DEFAULT_TIMEOUT_MS,
      });
      await configurePausedRetention(existing.sandbox);
      existing.status = 'ready';
      existing.lastTimeoutRenewedAt = Date.now();
      persistSessionRecord(existing);
    }
    await renewSessionTimeout(existing);
    return existing;
  }

  const indexed = persistedIndex.get(workspaceId);
  const sandboxId = indexed?.sandboxId || workspaceId;
  try {
    const sandbox = await Sandbox.connect(sandboxId, {
      apiKey,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });
    await configurePausedRetention(sandbox);
    await ensureWorkspaceReady(sandbox);
    const session: WorkspaceSession = {
      workspaceId,
      sandbox,
      templateId: indexed?.templateId || DEFAULT_TEMPLATE,
      status: 'ready',
      createdAt: indexed?.createdAt || Date.now(),
      activePtys: new Map(),
      lastTimeoutRenewedAt: Date.now(),
    };
    sessions.set(workspaceId, session);
    persistSessionRecord(session);
    return session;
  } catch {
    throw new HttpStatusError(404, 'Workspace session not found.');
  }
}

async function getWorkspaceStatus(workspaceId: string) {
  const apiKey = requireE2bApiKey();
  const session = sessions.get(workspaceId);
  const indexed = persistedIndex.get(workspaceId);
  if (!session && !indexed) {
    throw new HttpStatusError(404, 'Workspace session not found.');
  }
  const sandboxId = session?.sandbox.sandboxId || indexed?.sandboxId || workspaceId;
  const templateId = session?.templateId || indexed?.templateId || DEFAULT_TEMPLATE;
  const rawInitialStatus = session?.status || indexed?.status || 'paused';
  let status: WorkspaceSession['status'] =
    rawInitialStatus === 'ready' ||
    rawInitialStatus === 'paused' ||
    rawInitialStatus === 'running' ||
    rawInitialStatus === 'terminated'
      ? rawInitialStatus
      : 'paused';
  try {
    const info = await Sandbox.getInfo(sandboxId, { apiKey });
    const state = String(info.state || '').toLowerCase();
    if (state.includes('paus')) status = 'paused';
    else if (state.includes('terminat') || state.includes('kill')) status = 'terminated';
    else if (state.includes('run')) status = 'running';
    if (session) {
      session.status = status;
      persistSessionRecord(session);
    } else if (indexed && indexed.status !== status) {
      indexed.status = status;
      savePersistedIndex();
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message.toLowerCase() : '';
    if (message.includes('not found') || message.includes('404')) {
      sessions.delete(workspaceId);
      persistedIndex.delete(workspaceId);
      savePersistedIndex();
      throw new HttpStatusError(404, 'Workspace sandbox no longer exists.');
    }
  }
  if (status === 'terminated') {
    throw new HttpStatusError(404, 'Workspace has been terminated.');
  }
  return {
    workspace_id: workspaceId,
    sandbox_id: sandboxId,
    status,
    template_id: templateId,
  };
}

async function pauseWorkspace(workspaceId: string) {
  const session = await getOrAwakeSession(workspaceId);
  await session.sandbox.setPausedRetention(PAUSED_RETENTION_MS).catch(() => undefined);
  await session.sandbox.pause();
  session.status = 'paused';
  persistSessionRecord(session);
  return { status: 'paused' };
}

async function terminateWorkspace(workspaceId: string) {
  const session = await getOrAwakeSession(workspaceId);
  const run = activeRuns.get(workspaceId);
  if (run) {
    if (run.renewTimer) {
      clearInterval(run.renewTimer);
      run.renewTimer = null;
    }
    run.listeners.clear();
    activeRuns.delete(workspaceId);
    await run.handle.kill().catch(() => undefined);
  }
  for (const [ptyId, pty] of session.activePtys.entries()) {
    try {
      await pty.kill();
    } catch {
    }
    session.activePtys.delete(ptyId);
  }
  await session.sandbox.kill();
  sessions.delete(workspaceId);
  persistedIndex.delete(workspaceId);
  savePersistedIndex();
  return { status: 'terminated' };
}

function mapEntryInfo(entry: EntryInfo, parentPath: string) {
  const isDirectory = entry.type === FileType.DIR;
  return {
    name: entry.name,
    path: entry.path || posixPath.join(parentPath, entry.name),
    is_directory: isDirectory,
    size: typeof entry.size === 'number' ? entry.size : null,
  };
}

async function listWorkspaceFiles(
  workspaceId: string,
  targetPath = WORKSPACE_ROOT,
  recursive = false,
) {
  const session = await getOrAwakeSession(workspaceId);
  const resolved = resolveWorkspacePath(targetPath);
  const depth = recursive ? 5 : 1;
  const entries = await session.sandbox.files.list(resolved, { depth });
  return entries.map((e) => mapEntryInfo(e, resolved));
}

async function readWorkspaceFile(workspaceId: string, filePath: string) {
  const session = await getOrAwakeSession(workspaceId);
  const resolved = resolveWorkspacePath(filePath);
  const content = await session.sandbox.files.read(resolved, {
    format: 'text',
  });
  return { path: resolved, content };
}

async function writeWorkspaceFile(
  workspaceId: string,
  filePath: string,
  content: string,
) {
  const session = await getOrAwakeSession(workspaceId);
  const resolved = resolveWorkspacePath(filePath);
  const parentDir = posixPath.dirname(resolved);
  if (parentDir && parentDir !== '/') {
    await session.sandbox.files.makeDir(parentDir);
  }
  await session.sandbox.files.write(resolved, content);
  return { success: true, path: resolved };
}

async function deleteWorkspaceFile(workspaceId: string, filePath: string) {
  const session = await getOrAwakeSession(workspaceId);
  const resolved = resolveWorkspacePath(filePath);
  if (resolved === WORKSPACE_ROOT) {
    throw new HttpStatusError(400, 'Cannot delete workspace root directory.');
  }
  await session.sandbox.files.remove(resolved);
  return { success: true };
}

async function createWorkspaceDirectory(workspaceId: string, dirPath: string) {
  const session = await getOrAwakeSession(workspaceId);
  const resolved = resolveWorkspacePath(dirPath);
  await session.sandbox.files.makeDir(resolved);
  return { success: true };
}

async function moveWorkspaceEntry(
  workspaceId: string,
  source: string,
  destination: string,
) {
  const session = await getOrAwakeSession(workspaceId);
  const src = resolveWorkspacePath(source);
  const dst = resolveWorkspacePath(destination);
  if (src === WORKSPACE_ROOT) {
    throw new HttpStatusError(400, 'Cannot move workspace root directory.');
  }
  const dstParent = posixPath.dirname(dst);
  if (dstParent && dstParent !== '/') {
    await session.sandbox.files.makeDir(dstParent);
  }
  const result = await runSandboxCommand(
    session.sandbox,
    `mv ${shellQuote(src)} ${shellQuote(dst)}`,
  );
  if (result.exitCode !== 0) {
    throw new HttpStatusError(
      400,
      result.stderr.trim() || result.stdout.trim() || 'Move failed.',
    );
  }
  return { success: true };
}

async function getWorkspacePreviewUrl(workspaceId: string, port = 3000) {
  const session = await getOrAwakeSession(workspaceId);
  const host = session.sandbox.getHost(port);
  const url =
    host.startsWith('http://') || host.startsWith('https://')
      ? host
      : `https://${host}`;
  return {
    port,
    url,
    proxy_url: `/preview-proxy/${encodeURIComponent(workspaceId)}/${port}/`,
    ws_proxy_path: `/preview-proxy/${encodeURIComponent(workspaceId)}/${port}/`,
  };
}

async function detectOpenWorkspacePorts(workspaceId: string) {
  const session = await getOrAwakeSession(workspaceId);
  const cmd = "sh -lc 'ss -tlnH 2>/dev/null || netstat -tln 2>/dev/null || true'";
  const res = await runSandboxCommand(session.sandbox, cmd, WORKSPACE_ROOT, 10_000);
  const found = new Set<number>();
  for (const line of res.stdout.split('\n')) {
    const match = line.match(/(?:0\.0\.0\.0|127\.0\.0\.1|\[::\]|::|\*):(\d+)\b/);
    if (match?.[1]) {
      const port = Number.parseInt(match[1], 10);
      if (port > 0 && port < 65536 && port !== 49983 && port !== 49982) {
        found.add(port);
      }
    }
  }
  return { ports: Array.from(found).sort((a, b) => a - b) };
}

async function compileWorkspaceTarget(
  workspaceId: string,
  targetFile: string,
  backendType: 'c' | 'multicore' = 'multicore',
) {
  const session = await getOrAwakeSession(workspaceId);
  const target = resolveWorkspacePath(targetFile);
  const ext = posixPath.extname(target).toLowerCase();
  const base = posixPath.basename(target);

  let command = '';
  if (ext === '.zig' || base === 'build.zig') {
    const hasBuildZig = await session.sandbox.files.exists(
      posixPath.join(WORKSPACE_ROOT, 'build.zig'),
    );
    command =
      hasBuildZig || base === 'build.zig'
        ? 'zig build run'
        : `zig run ${shellQuote(target)}`;
  } else if (ext === '.fut') {
    const backend = backendType === 'c' ? 'c' : 'multicore';
    command = `futhark ${backend} ${shellQuote(target)} -o program && ./program`;
  } else {
    throw new HttpStatusError(
      400,
      'Unsupported target file extension; expected .zig or .fut.',
    );
  }

  const result = await runSandboxCommand(
    session.sandbox,
    command,
    WORKSPACE_ROOT,
    300_000,
  );
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exit_code: result.exitCode,
  };
}

function normalizeRuntimeId(raw: string): SupportedRuntimeId | null {
  const cleaned = raw.trim().toLowerCase();
  const aliases: Record<string, SupportedRuntimeId> = {
    python: 'python',
    python3: 'python',
    py: 'python',
    node: 'nodejs',
    nodejs: 'nodejs',
    javascript: 'nodejs',
    js: 'nodejs',
    typescript: 'typescript',
    ts: 'typescript',
    go: 'go',
    golang: 'go',
    rust: 'rust',
    cargo: 'rust',
    zig: 'zig',
    futhark: 'futhark',
    c: 'c',
    cpp: 'c',
    'c++': 'c',
    gcc: 'c',
  };
  return aliases[cleaned] ?? null;
}

async function listWorkspaceRuntimes(workspaceId: string): Promise<{
  defaultRuntime: 'python';
  runtimes: WorkspaceRuntimeEntry[];
  uvInstalled: boolean;
  nixInstalled: boolean;
  pythonVersions: string[];
  nixPackages: string[];
}> {
  const session = await getOrAwakeSession(workspaceId);
  const probeScript = [
    RUNTIME_PATH_PREFIX,
    ...WORKSPACE_RUNTIME_CATALOG.map(
      (spec) =>
        `printf 'RT\\t%s\\t%s\\n' '${spec.id}' "$( (${spec.probeCmd}) | head -n 1 | tr '\\r\\n' '  ' )"`,
    ),
    'printf "META\\tuv\\t%s\\n" "$(command -v uv >/dev/null 2>&1 && uv --version 2>/dev/null | head -n 1 || true)"',
    'printf "META\\tnix\\t%s\\n" "$(command -v nix >/dev/null 2>&1 && nix --version 2>/dev/null | head -n 1 || true)"',
    'if command -v uv >/dev/null 2>&1; then uv python list --only-installed 2>/dev/null | awk \'{print "PYVER\\t" $1}\' || true; fi',
    'if command -v nix >/dev/null 2>&1; then (nix profile list 2>/dev/null | awk \'/Name:/{print "NIXPKG\\t" $2} /Store paths:/{next}\' || nix-env -q 2>/dev/null | awk \'{print "NIXPKG\\t" $1}\' || true); fi',
  ].join('\n');

  const res = await runSandboxCommand(
    session.sandbox,
    `sh -lc ${shellQuote(probeScript)}`,
    WORKSPACE_ROOT,
    25_000,
  );

  const versionMap = new Map<string, string>();
  let uvInstalled = false;
  let nixInstalled = false;
  const pythonVersions: string[] = [];
  const nixPackages: string[] = [];

  for (const line of res.stdout.split('\n')) {
    const parts = line.split('\t');
    const tag = parts[0]?.trim();
    if (tag === 'RT' && parts[1]) {
      const id = parts[1].trim();
      const ver = (parts[2] ?? '').trim();
      if (id && ver) versionMap.set(id, ver);
    } else if (tag === 'META' && parts[1]) {
      const key = parts[1].trim();
      const val = (parts[2] ?? '').trim();
      if (key === 'uv' && val) uvInstalled = true;
      if (key === 'nix' && val) nixInstalled = true;
    } else if (tag === 'PYVER' && parts[1]?.trim()) {
      const v = parts[1].trim();
      if (!pythonVersions.includes(v)) pythonVersions.push(v);
    } else if (tag === 'NIXPKG' && parts[1]?.trim()) {
      const p = parts[1].trim();
      if (!nixPackages.includes(p)) nixPackages.push(p);
    }
  }

  const runtimes: WorkspaceRuntimeEntry[] = WORKSPACE_RUNTIME_CATALOG.map((spec) => {
    const version = versionMap.get(spec.id) ?? null;
    return {
      id: spec.id,
      label: spec.label,
      description: spec.description,
      packageManager: spec.packageManager,
      installed: Boolean(version),
      version,
      isDefault: spec.isDefault,
    };
  });

  return {
    defaultRuntime: 'python',
    runtimes,
    uvInstalled,
    nixInstalled,
    pythonVersions,
    nixPackages,
  };
}

function normalizeNixAttr(raw: string): string {
  return raw.trim().replace(/^nixpkgs[#.]/i, '');
}

async function installPythonVersion(
  workspaceId: string,
  rawVersion: string,
): Promise<{
  version: string;
  activeVersion: string | null;
  pythonVersions: string[];
  stdout: string;
  stderr: string;
  exit_code: number;
}> {
  const version = rawVersion.trim().replace(/^python(?=\d)/i, '');
  if (
    !version ||
    version.length > 32 ||
    version.startsWith('-') ||
    !SAFE_PYTHON_VER_REGEX.test(version)
  ) {
    throw new HttpStatusError(
      400,
      `Invalid Python version "${rawVersion}". Examples: 3.13, 3.12, 3.11, 3.10, pypy3.10.`,
    );
  }

  const session = await getOrAwakeSession(workspaceId);
  const quotedVer = shellQuote(version);
  const script = [
    RUNTIME_PATH_PREFIX,
    ENSURE_SHELL_PROFILE_SNIPPET,
    ENSURE_UV_SNIPPET,
    `uv python install ${quotedVer} --default || { uv python install ${quotedVer} && uv python pin ${quotedVer}; }`,
    'python3 --version 2>/dev/null || true',
  ].join('\n');

  const res = await runSandboxCommand(
    session.sandbox,
    `sh -lc ${shellQuote(script)}`,
    WORKSPACE_ROOT,
    240_000,
  );

  const after = await listWorkspaceRuntimes(workspaceId);
  const activePy = after.runtimes.find((r) => r.id === 'python')?.version ?? null;

  return {
    version,
    activeVersion: activePy,
    pythonVersions: after.pythonVersions,
    stdout: res.stdout,
    stderr: res.stderr,
    exit_code: res.exitCode,
  };
}

async function installNixPackages(
  workspaceId: string,
  rawPackages: string[],
): Promise<{
  packages: string[];
  nixPackages: string[];
  stdout: string;
  stderr: string;
  exit_code: number;
}> {
  const packages = rawPackages
    .map(normalizeNixAttr)
    .filter(Boolean)
    .slice(0, 25);

  if (packages.length === 0) {
    throw new HttpStatusError(
      400,
      'Provide at least one Nixpkgs package or language name.',
    );
  }

  for (const pkg of packages) {
    if (pkg.startsWith('-') || !SAFE_NIX_ATTR_REGEX.test(pkg)) {
      throw new HttpStatusError(400, `Invalid Nix package attribute "${pkg}".`);
    }
  }

  const session = await getOrAwakeSession(workspaceId);
  const flakeRefs = packages.map((p) => shellQuote(`nixpkgs#${p}`)).join(' ');
  const legacyRefs = packages.map((p) => shellQuote(`nixpkgs.${p}`)).join(' ');

  const script = [
    RUNTIME_PATH_PREFIX,
    ENSURE_SHELL_PROFILE_SNIPPET,
    ENSURE_NIX_SNIPPET,
    `nix profile install ${flakeRefs} || nix-env -iA ${legacyRefs}`,
  ].join('\n');

  const res = await runSandboxCommand(
    session.sandbox,
    `sh -lc ${shellQuote(script)}`,
    WORKSPACE_ROOT,
    360_000,
  );

  const after = await listWorkspaceRuntimes(workspaceId);

  return {
    packages,
    nixPackages: after.nixPackages,
    stdout: res.stdout,
    stderr: res.stderr,
    exit_code: res.exitCode,
  };
}

async function searchNixPackages(
  workspaceId: string,
  rawQuery: string,
): Promise<{ query: string; results: NixSearchResult[] }> {
  const query = rawQuery.trim();
  if (!query || query.length > 100 || !/^[a-zA-Z0-9._+\s-]{1,100}$/.test(query)) {
    throw new HttpStatusError(400, 'Enter a valid Nixpkgs search term.');
  }

  const session = await getOrAwakeSession(workspaceId);
  const quotedQuery = shellQuote(query);

  const script = [
    RUNTIME_PATH_PREFIX,
    ENSURE_SHELL_PROFILE_SNIPPET,
    ENSURE_NIX_SNIPPET,
    `nix search nixpkgs ${quotedQuery} --json 2>/dev/null | head -c 262144`,
  ].join('\n');

  const res = await runSandboxCommand(
    session.sandbox,
    `sh -lc ${shellQuote(script)}`,
    WORKSPACE_ROOT,
    180_000,
  );

  const results: NixSearchResult[] = [];
  if (res.stdout.trim()) {
    try {
      const parsed = JSON.parse(res.stdout) as Record<
        string,
        { pname?: string; version?: string; description?: string }
      >;
      for (const [fullKey, meta] of Object.entries(parsed)) {
        const attr = fullKey.replace(/^legacyPackages\.[^.]+\./, '');
        results.push({
          attr,
          pname: meta?.pname || attr,
          version: meta?.version || '',
          description: meta?.description || '',
        });
        if (results.length >= 25) break;
      }
    } catch {
    }
  }

  return { query, results };
}

async function installWorkspaceRuntime(
  workspaceId: string,
  rawRuntimeId: string,
): Promise<{
  runtime: WorkspaceRuntimeEntry;
  stdout: string;
  stderr: string;
  exit_code: number;
}> {
  const cleaned = rawRuntimeId.trim();
  const runtimeId = normalizeRuntimeId(cleaned);
  if (!runtimeId) {
    const nixAttr = normalizeNixAttr(cleaned);
    if (!nixAttr || nixAttr.startsWith('-') || !SAFE_NIX_ATTR_REGEX.test(nixAttr)) {
      throw new HttpStatusError(
        400,
        `Invalid language or Nix package "${rawRuntimeId}".`,
      );
    }
    const nixRes = await installNixPackages(workspaceId, [nixAttr]);
    return {
      runtime: {
        id: nixAttr,
        label: nixAttr,
        description: 'Installed via Nixpkgs',
        packageManager: 'nix',
        installed: nixRes.exit_code === 0,
        version: nixRes.exit_code === 0 ? 'nixpkgs' : null,
        isDefault: false,
      },
      stdout: nixRes.stdout,
      stderr: nixRes.stderr,
      exit_code: nixRes.exit_code,
    };
  }

  const session = await getOrAwakeSession(workspaceId);
  const sudoInit =
    'SUDO=""; if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi;';

  const installSnippets: Record<SupportedRuntimeId, string> = {
    python:
      'if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.python3 nixpkgs.python3Packages.pip; elif command -v apt-get >/dev/null 2>&1; then $SUDO apt-get update -qq && $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3 python3-pip python3-venv; else echo "No supported system package manager found" >&2; exit 1; fi',
    nodejs:
      'if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.nodejs_22; elif command -v apt-get >/dev/null 2>&1; then $SUDO apt-get update -qq && $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates gnupg && curl -fsSL https://deb.nodesource.com/setup_22.x | $SUDO -E bash - && $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs; else echo "No supported system package manager found" >&2; exit 1; fi',
    typescript:
      'if ! command -v npm >/dev/null 2>&1; then if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.nodejs_22; elif command -v apt-get >/dev/null 2>&1; then $SUDO apt-get update -qq && $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates gnupg && curl -fsSL https://deb.nodesource.com/setup_22.x | $SUDO -E bash - && $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs; fi; fi; ($SUDO npm install -g typescript tsx || npm install -g typescript tsx)',
    go:
      'if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.go; elif command -v apt-get >/dev/null 2>&1; then $SUDO apt-get update -qq && $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq golang-go; else echo "No supported system package manager found" >&2; exit 1; fi',
    rust:
      'if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.rustc nixpkgs.cargo; else curl --proto "=https" --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y; fi',
    zig:
      'if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.zig; else ARCH=$(uname -m); ZVER=0.13.0; if [ "$ARCH" = "aarch64" ] || [ "$ARCH" = "arm64" ]; then ZARCH="aarch64"; else ZARCH="x86_64"; fi; curl -fsSL "https://ziglang.org/download/${ZVER}/zig-linux-${ZARCH}-${ZVER}.tar.xz" -o /tmp/zig.tar.xz && $SUDO rm -rf /usr/local/zig && $SUDO mkdir -p /usr/local/zig && $SUDO tar -xJf /tmp/zig.tar.xz --strip-components=1 -C /usr/local/zig && $SUDO ln -sf /usr/local/zig/zig /usr/local/bin/zig && rm -f /tmp/zig.tar.xz; fi',
    futhark:
      'if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.futhark; else FVER=0.25.27; curl -fsSL "https://futhark-lang.org/releases/futhark-${FVER}-linux-x86_64.tar.xz" -o /tmp/futhark.tar.xz && $SUDO rm -rf /usr/local/futhark && $SUDO mkdir -p /usr/local/futhark && $SUDO tar -xJf /tmp/futhark.tar.xz --strip-components=1 -C /usr/local/futhark && $SUDO ln -sf /usr/local/futhark/bin/futhark /usr/local/bin/futhark && rm -f /tmp/futhark.tar.xz; fi',
    c:
      'if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.gcc; elif command -v apt-get >/dev/null 2>&1; then $SUDO apt-get update -qq && $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq build-essential; else echo "No supported system package manager found" >&2; exit 1; fi',
  };

  const script = `${RUNTIME_PATH_PREFIX}\n${ENSURE_SHELL_PROFILE_SNIPPET}\n${sudoInit}\n${installSnippets[runtimeId]}`;
  const installRes = await runSandboxCommand(
    session.sandbox,
    `sh -lc ${shellQuote(script)}`,
    WORKSPACE_ROOT,
    300_000,
  );

  const after = await listWorkspaceRuntimes(workspaceId);
  const runtime = after.runtimes.find((r) => r.id === runtimeId)!;

  return {
    runtime,
    stdout: installRes.stdout,
    stderr: installRes.stderr,
    exit_code: installRes.exitCode,
  };
}

async function installWorkspacePackages(
  workspaceId: string,
  rawManager: string,
  rawPackages: string[],
): Promise<{
  manager: PackageManagerId;
  packages: string[];
  stdout: string;
  stderr: string;
  exit_code: number;
}> {
  const manager = rawManager.trim().toLowerCase();
  if (
    manager !== 'pip' &&
    manager !== 'uv' &&
    manager !== 'npm' &&
    manager !== 'cargo' &&
    manager !== 'go' &&
    manager !== 'nix'
  ) {
    throw new HttpStatusError(
      400,
      'Unsupported package manager. Expected pip, uv, npm, cargo, go, or nix.',
    );
  }

  if (manager === 'nix') {
    const nixRes = await installNixPackages(workspaceId, rawPackages);
    return {
      manager: 'nix',
      packages: nixRes.packages,
      stdout: nixRes.stdout,
      stderr: nixRes.stderr,
      exit_code: nixRes.exit_code,
    };
  }

  const packages = rawPackages
    .map((p) => p.trim())
    .filter(Boolean)
    .slice(0, 25);

  if (packages.length === 0) {
    throw new HttpStatusError(400, 'Provide at least one package name.');
  }

  for (const pkg of packages) {
    if (pkg.startsWith('-') || !SAFE_PACKAGE_REGEX.test(pkg)) {
      throw new HttpStatusError(400, `Invalid package specifier "${pkg}".`);
    }
  }

  const session = await getOrAwakeSession(workspaceId);
  const quoted = packages.map(shellQuote).join(' ');

  let cmd = '';
  if (manager === 'uv') {
    cmd = `${ENSURE_UV_SNIPPET}\nif [ -n "$VIRTUAL_ENV" ]; then uv pip install ${quoted}; else uv pip install --system ${quoted}; fi`;
  } else if (manager === 'pip') {
    cmd = `if python3 -m pip --version >/dev/null 2>&1; then if python3 -m pip install --help 2>/dev/null | grep -q -- '--break-system-packages'; then python3 -m pip install --break-system-packages ${quoted}; else python3 -m pip install ${quoted}; fi; else ${ENSURE_UV_SNIPPET} uv pip install --system --python "$(command -v python3)" ${quoted}; fi`;
  } else if (manager === 'npm') {
    cmd = `if [ ! -f package.json ]; then npm init -y >/dev/null 2>&1 || true; fi && npm install ${quoted}`;
  } else if (manager === 'cargo') {
    cmd = `if [ -f Cargo.toml ]; then cargo add ${quoted}; else cargo install ${quoted}; fi`;
  } else {
    cmd = `if [ ! -f go.mod ]; then go mod init workspace >/dev/null 2>&1 || true; fi && go get ${quoted}`;
  }

  const result = await runSandboxCommand(
    session.sandbox,
    `sh -lc ${shellQuote(`${RUNTIME_PATH_PREFIX}\n${cmd}`)}`,
    WORKSPACE_ROOT,
    240_000,
  );

  return {
    manager,
    packages,
    stdout: result.stdout,
    stderr: result.stderr,
    exit_code: result.exitCode,
  };
}

async function runWorkspaceCommand(
  workspaceId: string,
  rawCommand: string,
): Promise<{
  stdout: string;
  stderr: string;
  exit_code: number;
}> {
  const command = rawCommand.trim();
  if (!command || command.length > 4000) {
    throw new HttpStatusError(
      400,
      'Command must be between 1 and 4000 characters.',
    );
  }
  const session = await getOrAwakeSession(workspaceId);
  const wrappedCommand = `${RUNTIME_PATH_PREFIX}\nset -a; [ -f .env ] && . ./.env; set +a\n${command}`;
  const result = await runSandboxCommand(
    session.sandbox,
    `bash -lc ${shellQuote(wrappedCommand)}`,
    WORKSPACE_ROOT,
    180_000,
  );
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exit_code: result.exitCode,
  };
}

async function handlePreviewHttpProxy(
  workspaceId: string,
  port: number,
  subPath: string,
  req: {
    method: string;
    headers: Record<string, string | string[] | undefined>;
    body?: Buffer;
  },
): Promise<{
  status: number;
  headers: Record<string, string | string[]>;
  body: Buffer;
}> {
  const session = await getOrAwakeSession(workspaceId);
  const host = session.sandbox.getHost(port);
  const targetUrl = `https://${host}${subPath.startsWith('/') ? subPath : `/${subPath}`}`;

  const forwardHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const lower = k.toLowerCase();
    if (
      lower === 'host' ||
      lower === 'connection' ||
      lower === 'content-length' ||
      lower === 'accept-encoding'
    ) {
      continue;
    }
    if (typeof v === 'string') {
      forwardHeaders[k] = v;
    } else if (Array.isArray(v) && v.length > 0) {
      forwardHeaders[k] = v.join(', ');
    }
  }
  if (session.sandbox.trafficAccessToken) {
    forwardHeaders['e2b-traffic-access-token'] =
      session.sandbox.trafficAccessToken;
  }

  const method = req.method.toUpperCase();
  const response = await fetch(targetUrl, {
    method,
    headers: forwardHeaders,
    body:
      method !== 'GET' && method !== 'HEAD' && req.body && req.body.length > 0
        ? new Uint8Array(req.body)
        : undefined,
    redirect: 'manual',
  });

  const respHeaders: Record<string, string | string[]> = {};
  response.headers.forEach((val, key) => {
    const lower = key.toLowerCase();
    if (
      lower === 'content-encoding' ||
      lower === 'transfer-encoding' ||
      lower === 'content-length' ||
      lower === 'x-frame-options' ||
      lower === 'content-security-policy' ||
      lower === 'set-cookie'
    ) {
      return;
    }
    respHeaders[key] = val;
  });
  const setCookies =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [];
  if (setCookies.length > 0) {
    respHeaders['set-cookie'] = setCookies;
  } else {
    const singleCookie = response.headers.get('set-cookie');
    if (singleCookie) {
      respHeaders['set-cookie'] = singleCookie;
    }
  }

  const arrayBuf = await response.arrayBuffer();
  return {
    status: response.status,
    headers: respHeaders,
    body: Buffer.from(arrayBuf),
  };
}

function attachWorkspaceWebSockets(
  wss: WebSocketServer,
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  resolveAppUpgrade?: (
    slug: string,
    request: IncomingMessage,
  ) => { workspaceId: string; port: number } | null,
): boolean {
  const rawUrl = request.url || '/';
  let pathname = rawUrl;
  try {
    pathname = new URL(rawUrl, 'http://localhost').pathname;
  } catch {
    pathname = rawUrl.split('?')[0] || '/';
  }

  const terminalMatch = pathname.match(/^\/ws\/workspaces\/([^/]+)\/terminal$/);
  if (terminalMatch?.[1]) {
    const workspaceId = decodeURIComponent(terminalMatch[1]);
    wss.handleUpgrade(request, socket, head, (ws) => {
      void handleTerminalConnection(ws, workspaceId);
    });
    return true;
  }

  const runMatch = pathname.match(/^\/ws\/workspaces\/([^/]+)\/run$/);
  if (runMatch?.[1]) {
    const workspaceId = decodeURIComponent(runMatch[1]);
    wss.handleUpgrade(request, socket, head, (ws) => {
      void handleRunConnection(ws, workspaceId);
    });
    return true;
  }

  const previewWsMatch = pathname.match(
    /^\/preview-proxy\/([^/]+)\/(\d+)(\/.*)?$/,
  );
  if (previewWsMatch?.[1] && previewWsMatch?.[2]) {
    const workspaceId = decodeURIComponent(previewWsMatch[1]);
    const port = Number.parseInt(previewWsMatch[2], 10);
    const tail =
      rawUrl.replace(
        new RegExp(`^/preview-proxy/[^/]+/${previewWsMatch[2]}`),
        '',
      ) || '/';
    wss.handleUpgrade(request, socket, head, (ws) => {
      void handlePreviewWsProxy(ws, workspaceId, port, tail, request.headers);
    });
    return true;
  }

  const appWsMatch = pathname.match(
    /^\/apps\/([a-z0-9][a-z0-9-]{1,48}[a-z0-9])(\/.*)?$/i,
  );
  if (appWsMatch?.[1] && resolveAppUpgrade) {
    const slug = appWsMatch[1].toLowerCase();
    const resolved = resolveAppUpgrade(slug, request);
    if (resolved) {
      const tail =
        rawUrl.replace(new RegExp(`^/apps/${appWsMatch[1]}`, 'i'), '') || '/';
      wss.handleUpgrade(request, socket, head, (ws) => {
        void handlePreviewWsProxy(
          ws,
          resolved.workspaceId,
          resolved.port,
          tail,
          request.headers,
        );
      });
      return true;
    }
  }

  return false;
}

function looksLikeShellProcess(entry: {
  cmd?: string;
  args?: string[];
  cwd?: string;
}): boolean {
  const cmd = String(entry.cmd || '').trim();
  if (!cmd) return false;
  const args = Array.isArray(entry.args) ? entry.args : [];
  if (args.includes('-c')) return false;
  const base = (cmd.split(/\s+/)[0] || '').split('/').pop() || '';
  const candidates = new Set([
    'bash',
    'sh',
    'zsh',
    'fish',
    'dash',
    'ash',
    'login',
    '-bash',
    '-sh',
    '-zsh',
  ]);
  if (args.includes('-i')) return candidates.has(base) || base.startsWith('-');
  return false;
}

async function handleTerminalConnection(ws: WebSocket, workspaceId: string) {
  let session: WorkspaceSession;
  try {
    session = await getOrAwakeSession(workspaceId);
  } catch (err) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          type: 'output',
          data: `${err instanceof Error ? err.message : 'Unable to connect workspace'}\r\n`,
        }),
      );
      ws.close(1008);
    }
    return;
  }

  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: false });

  const sendOutput = (data: string) => {
    if (data && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'output', data }));
    }
  };

  let pid = 0;
  let streamHandle: CommandHandle | null = null;
  let streamActive = true;

  const openStream = async (targetPid: number): Promise<CommandHandle> => {
    return session.sandbox.pty.connect(targetPid, {
      timeoutMs: 0,
      onData: (chunk) => {
        if (!streamActive) return;
        const text = decoder.decode(chunk, { stream: true });
        if (text) sendOutput(text);
      },
    });
  };

  const listProcesses = async () => {
    try {
      return await session.sandbox.commands.list();
    } catch {
      return [];
    }
  };

  const findExistingPtyPid = async (): Promise<number | null> => {
    const processes = await listProcesses();
    if (processes.length === 0) return null;
    const alivePids = new Set(processes.map((entry) => entry.pid));
    for (const entry of session.activePtys.values()) {
      if (alivePids.has(entry.pid)) {
        return entry.pid;
      }
    }
    const shells = processes
      .filter((entry) => looksLikeShellProcess(entry))
      .sort((a, b) => {
        const aInWorkspace = String(a.cwd || '').startsWith(WORKSPACE_ROOT) ? 0 : 1;
        const bInWorkspace = String(b.cwd || '').startsWith(WORKSPACE_ROOT) ? 0 : 1;
        if (aInWorkspace !== bInWorkspace) return aInWorkspace - bInWorkspace;
        return a.pid - b.pid;
      });
    return shells[0]?.pid ?? null;
  };

  try {
    let attached = false;
    const existingPid = await findExistingPtyPid();
    if (existingPid !== null) {
      try {
        streamHandle = await openStream(existingPid);
        pid = existingPid;
        attached = true;
        if (!session.activePtys.has(String(pid))) {
          session.activePtys.set(String(pid), {
            pid,
            kill: () => session.sandbox.pty.kill(pid),
          });
        }
      } catch {
        streamHandle = null;
        attached = false;
      }
    }

    if (!attached) {
      const created = await session.sandbox.pty.create({
        cols: 80,
        rows: 24,
        cwd: WORKSPACE_ROOT,
        timeoutMs: 0,
        onData: (chunk) => {
          if (!streamActive) return;
          const text = decoder.decode(chunk, { stream: true });
          if (text) sendOutput(text);
        },
      });
      pid = created.pid;
      streamHandle = created;
      session.activePtys.set(String(pid), {
        pid,
        kill: () => session.sandbox.pty.kill(pid),
      });
    }

    const activeHandle = streamHandle;
    if (!activeHandle) {
      sendOutput('Failed to start PTY: no terminal available\r\n');
      ws.close(1011);
      return;
    }

    const detach = () => {
      if (!streamActive) return;
      streamActive = false;
      try {
        void activeHandle.disconnect().catch(() => undefined);
      } catch {
      }
    };

    ws.on('message', (raw) => {
      try {
        const parsed = JSON.parse(String(raw)) as {
          type?: unknown;
          data?: unknown;
          cols?: unknown;
          rows?: unknown;
        };
        if (parsed.type === 'input' && typeof parsed.data === 'string') {
          void session.sandbox.pty
            .sendInput(pid, encoder.encode(parsed.data))
            .catch(() => undefined);
        } else if (
          parsed.type === 'resize' &&
          typeof parsed.cols === 'number' &&
          typeof parsed.rows === 'number' &&
          parsed.cols > 0 &&
          parsed.rows > 0
        ) {
          void session.sandbox.pty
            .resize(pid, {
              cols: Math.trunc(parsed.cols),
              rows: Math.trunc(parsed.rows),
            })
            .catch(() => undefined);
        } else if (parsed.type === 'ping') {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'pong' }));
          }
          const now = Date.now();
          if (now - session.lastTimeoutRenewedAt >= TIMEOUT_RENEW_INTERVAL_MS) {
            session.lastTimeoutRenewedAt = now;
            void session.sandbox
              .setTimeout(DEFAULT_TIMEOUT_MS)
              .catch(() => undefined);
          }
        }
      } catch {
      }
    });

    const onSocketGone = () => {
      detach();
    };
    ws.on('close', onSocketGone);
    ws.on('error', onSocketGone);

    void activeHandle.wait().then(
      () => {
        if (!streamActive) return;
        streamActive = false;
        const current = session.activePtys.get(String(pid));
        if (current && typeof activeHandle.exitCode === 'number') {
          session.activePtys.delete(String(pid));
        }
        if (activeHandle.exitCode !== undefined) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.close(1000);
          }
        }
      },
      () => {
        if (!streamActive) return;
        streamActive = false;
        if (ws.readyState === WebSocket.OPEN) {
          ws.close(1011);
        }
      },
    );
  } catch (err) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          type: 'output',
          data: `Failed to start PTY: ${err instanceof Error ? err.message : 'Unknown error'}\r\n`,
        }),
      );
      ws.close(1011);
    }
  }
}

function broadcastRunEvent(
  state: ActiveRunState,
  payload: { type: string; data?: string; code?: number; cursor?: number },
): void {
  const raw = JSON.stringify(payload);
  for (const socket of state.listeners) {
    if (socket.readyState === WebSocket.OPEN) {
      try {
        socket.send(raw);
      } catch {
      }
    }
  }
}

function appendRunOutput(
  state: ActiveRunState,
  kind: 'stdout' | 'stderr',
  data: string,
): void {
  if (!data) return;
  state.buffer += data;
  state.bufferTotal += data.length;
  if (state.buffer.length > MAX_RUN_BUFFER_CHARS) {
    state.buffer = state.buffer.slice(-MAX_RUN_BUFFER_CHARS);
  }
  broadcastRunEvent(state, { type: kind, data, cursor: state.bufferTotal });
}

function finishRunState(state: ActiveRunState, exitCode: number): void {
  if (state.status === 'exited') return;
  state.status = 'exited';
  state.exitCode = exitCode;
  if (state.renewTimer) {
    clearInterval(state.renewTimer);
    state.renewTimer = null;
  }
  broadcastRunEvent(state, { type: 'exit', code: exitCode });
  state.listeners.clear();
}

async function startRunState(
  session: WorkspaceSession,
  workspaceId: string,
  command: string,
): Promise<ActiveRunState> {
  const state: ActiveRunState = {
    command,
    handle: null as unknown as CommandHandle,
    buffer: '',
    bufferTotal: 0,
    listeners: new Set(),
    status: 'running',
    exitCode: null,
    renewTimer: null,
  };
  const wrappedCommand = `${RUNTIME_PATH_PREFIX}
set -a; [ -f .env ] && . ./.env; set +a
${command}`;
  const handle = await session.sandbox.commands.run(
    `bash -lc ${shellQuote(wrappedCommand)}`,
    {
      cwd: WORKSPACE_ROOT,
      timeoutMs: 0,
      background: true,
      onStdout: (data) => {
        appendRunOutput(state, 'stdout', data);
      },
      onStderr: (data) => {
        appendRunOutput(state, 'stderr', data);
      },
    },
  );
  state.handle = handle;
  activeRuns.set(workspaceId, state);
  state.renewTimer = setInterval(() => {
    const now = Date.now();
    session.lastTimeoutRenewedAt = now;
    void session.sandbox.setTimeout(DEFAULT_TIMEOUT_MS).catch(() => undefined);
  }, 45_000);
  state.renewTimer.unref?.();
  void handle
    .wait()
    .then((result) => {
      finishRunState(state, result.exitCode ?? 0);
    })
    .catch((err: unknown) => {
      const code = err instanceof CommandExitError ? err.exitCode : 1;
      finishRunState(state, code);
    });
  return state;
}

async function handleRunConnection(ws: WebSocket, workspaceId: string) {
  let session: WorkspaceSession;
  try {
    session = await getOrAwakeSession(workspaceId);
  } catch (err) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          type: 'stderr',
          data: `${err instanceof Error ? err.message : 'Workspace unavailable'}\n`,
        }),
      );
      ws.send(JSON.stringify({ type: 'exit', code: 1 }));
      ws.close(1008);
    }
    return;
  }

  let attached: ActiveRunState | null = null;
  let busy = false;

  const attachSocket = (state: ActiveRunState, offset = 0) => {
    attached = state;
    state.listeners.add(ws);
    const base = state.bufferTotal - state.buffer.length;
    const start = Number.isFinite(offset)
      ? Math.max(0, Math.trunc(offset) - base)
      : 0;
    const replay = state.buffer.slice(Math.min(start, state.buffer.length));
    if (replay && ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({ type: 'stdout', data: replay, cursor: state.bufferTotal }),
      );
    }
    if (state.status === 'exited' && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'exit', code: state.exitCode ?? 0 }));
    }
  };

  const detachSocket = () => {
    if (!attached) return;
    attached.listeners.delete(ws);
    attached = null;
  };

  ws.on('close', () => {
    detachSocket();
  });
  ws.on('error', () => {
    detachSocket();
  });

  ws.on('message', (raw) => {
    let parsed: {
      type?: unknown;
      command?: unknown;
      offset?: unknown;
    } | null = null;
    try {
      parsed = JSON.parse(String(raw)) as {
        type?: unknown;
        command?: unknown;
        offset?: unknown;
      };
    } catch {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'stderr', data: 'Invalid JSON payload\n' }));
        ws.send(JSON.stringify({ type: 'exit', code: 1 }));
      }
      return;
    }

    if (parsed && parsed.type === 'ping') {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'pong' }));
      }
      const now = Date.now();
      if (now - session.lastTimeoutRenewedAt >= TIMEOUT_RENEW_INTERVAL_MS) {
        session.lastTimeoutRenewedAt = now;
        void session.sandbox.setTimeout(DEFAULT_TIMEOUT_MS).catch(() => undefined);
      }
      return;
    }

    if (parsed && parsed.type === 'cancel') {
      const state = attached ?? activeRuns.get(workspaceId) ?? null;
      if (state && state.status === 'running') {
        void state.handle.kill().catch(() => undefined);
      }
      return;
    }

    if (busy) return;
    const processMessage = async () => {
      if (parsed && parsed.type === 'attach') {
        const state = activeRuns.get(workspaceId) ?? null;
        if (state) {
          const offset = typeof parsed.offset === 'number' ? parsed.offset : 0;
          detachSocket();
          attachSocket(state, offset);
        } else {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: 'stderr',
                data: 'No active workspace run found.\n',
              }),
            );
            ws.send(JSON.stringify({ type: 'exit', code: 1 }));
          }
        }
        return;
      }

      const command =
        parsed && typeof parsed.command === 'string' ? parsed.command.trim() : '';
      if (!command) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'stderr', data: 'Missing command\n' }));
          ws.send(JSON.stringify({ type: 'exit', code: 1 }));
        }
        return;
      }

      try {
        let state = activeRuns.get(workspaceId) ?? null;
        const offset =
          typeof parsed.offset === 'number' && Number.isFinite(parsed.offset)
            ? parsed.offset
            : 0;
        if (state && state.status === 'running' && state.command !== command) {
          state.listeners.clear();
          await state.handle.kill().catch(() => undefined);
          if (activeRuns.get(workspaceId) === state) {
            activeRuns.delete(workspaceId);
          }
          state = null;
        }
        if (state && state.status === 'running') {
          detachSocket();
          attachSocket(state, offset);
          return;
        }
        state = await startRunState(session, workspaceId, command);
        detachSocket();
        attachSocket(state, 0);
      } catch (err) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              type: 'stderr',
              data: `${err instanceof Error ? err.message : 'Command execution failed'}\n`,
            }),
          );
          ws.send(JSON.stringify({ type: 'exit', code: 1 }));
        }
      }
    };
    busy = true;
    void processMessage().finally(() => {
      busy = false;
    });
  });
}

async function handlePreviewWsProxy(
  clientWs: WebSocket,
  workspaceId: string,
  port: number,
  targetPath: string,
  incomingHeaders: IncomingMessage['headers'],
) {
  let session: WorkspaceSession;
  try {
    session = await getOrAwakeSession(workspaceId);
  } catch {
    clientWs.close(1008);
    return;
  }

  const host = session.sandbox.getHost(port);
  const upstreamUrl = `wss://${host}${targetPath.startsWith('/') ? targetPath : `/${targetPath}`}`;
  const protocolsHeader = incomingHeaders['sec-websocket-protocol'];
  const protocols =
    typeof protocolsHeader === 'string'
      ? protocolsHeader
          .split(',')
          .map((p) => p.trim())
          .filter(Boolean)
      : undefined;

  const headers: Record<string, string> = {};
  if (session.sandbox.trafficAccessToken) {
    headers['e2b-traffic-access-token'] = session.sandbox.trafficAccessToken;
  }

  const upstreamWs = new WebSocket(upstreamUrl, protocols, { headers });
  const pendingFromClient: { data: WebSocket.RawData; isBinary: boolean }[] = [];

  upstreamWs.on('open', () => {
    while (pendingFromClient.length > 0) {
      const item = pendingFromClient.shift();
      if (item && upstreamWs.readyState === WebSocket.OPEN) {
        upstreamWs.send(item.data, { binary: item.isBinary });
      }
    }
  });

  clientWs.on('message', (data, isBinary) => {
    if (upstreamWs.readyState === WebSocket.OPEN) {
      upstreamWs.send(data, { binary: isBinary });
    } else if (upstreamWs.readyState === WebSocket.CONNECTING) {
      pendingFromClient.push({ data, isBinary });
    }
  });

  upstreamWs.on('message', (data, isBinary) => {
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(data, { binary: isBinary });
    }
  });

  const closeBoth = () => {
    if (
      clientWs.readyState === WebSocket.OPEN ||
      clientWs.readyState === WebSocket.CONNECTING
    ) {
      clientWs.close();
    }
    if (
      upstreamWs.readyState === WebSocket.OPEN ||
      upstreamWs.readyState === WebSocket.CONNECTING
    ) {
      upstreamWs.close();
    }
  };

  clientWs.on('close', closeBoth);
  clientWs.on('error', closeBoth);
  upstreamWs.on('close', closeBoth);
  upstreamWs.on('error', closeBoth);
}

function sanitizeDeploymentClientRecord(
  rec: WorkspaceDeploymentRecord,
): Omit<WorkspaceDeploymentRecord, 'logPath'> {
  const { logPath: _ignored, ...rest } = rec;
  return rest;
}

function normalizeDeploySlug(raw: string): string {
  const cleaned =
    raw
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .split('/')[0]
      ?.split(':')[0] ?? '';

  const firstLabel = cleaned.includes('.')
    ? (cleaned.split('.')[0] ?? cleaned)
    : cleaned;
  const normalized = firstLabel
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);

  if (!SAFE_SLUG_REGEX.test(normalized)) {
    throw new HttpStatusError(
      400,
      'App slug/domain must contain 3-50 lowercase letters, numbers, or hyphens.',
    );
  }
  return normalized;
}

function parseContainerPort(portMapping: string): number {
  const match = portMapping.match(/(\d{2,5})/);
  if (!match?.[1]) return 3000;
  const parsed = Number.parseInt(match[1], 10);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 65535) return 3000;
  return parsed;
}

async function readSandboxEnvMap(
  sandbox: WorkspaceSession['sandbox'],
): Promise<Map<string, string>> {
  const envMap = new Map<string, string>();
  const envPath = posixPath.join(WORKSPACE_ROOT, '.env');
  try {
    const exists = await sandbox.files.exists(envPath);
    if (!exists) return envMap;
    const raw = await sandbox.files.read(envPath, { format: 'text' });
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
        val = val.slice(1, -1).replace(/'\\''/g, "'");
      } else if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
        val = val.slice(1, -1);
      }
      if (key) envMap.set(key, val);
    }
  } catch {
  }
  return envMap;
}

function formatEnvValue(val: string): string {
  const singleLine = val.replace(/\r?\n/g, '\\n');
  return `'${singleLine.replace(/'/g, `'\\''`)}'`;
}

async function upsertSandboxEnvVars(
  sandbox: WorkspaceSession['sandbox'],
  updates: Record<string, string>,
): Promise<void> {
  const existing = await readSandboxEnvMap(sandbox);
  for (const [k, v] of Object.entries(updates)) {
    if (SAFE_ENV_KEY_REGEX.test(k)) {
      existing.set(k, v.replace(/\r?\n/g, '\\n'));
    }
  }
  const serialized = Array.from(existing.entries())
    .map(([k, v]) => `${k}=${formatEnvValue(v)}`)
    .join('\n')
    .concat(existing.size > 0 ? '\n' : '');
  await sandbox.files.write(posixPath.join(WORKSPACE_ROOT, '.env'), serialized);
}

async function publishWorkspaceApp(
  workspaceId: string,
  params: {
    domain: string;
    access?: 'Public' | 'Private';
    deploymentType?: 'Autoscale' | 'Reserved VM' | 'Static';
    buildCommand?: string;
    runCommand?: string;
    portMapping?: string;
    secrets?: Record<string, string>;
  },
) {
  const session = await getOrAwakeSession(workspaceId);
  const slug = normalizeDeploySlug(params.domain);
  const access = params.access === 'Private' ? 'Private' : 'Public';
  const deploymentType =
    params.deploymentType === 'Reserved VM' || params.deploymentType === 'Static'
      ? params.deploymentType
      : 'Autoscale';
  const buildCommand = (params.buildCommand ?? '').trim();
  const runCommand = (params.runCommand ?? '').trim();
  const portMapping = (params.portMapping ?? '3000 -> 80').trim() || '3000 -> 80';
  const port = parseContainerPort(portMapping);

  if (buildCommand.length > 2000 || runCommand.length > 2000) {
    throw new HttpStatusError(400, 'Build and run commands must be under 2000 chars.');
  }
  if (!runCommand && deploymentType !== 'Static') {
    throw new HttpStatusError(
      400,
      'Run command is required to publish a live service.',
    );
  }

  if (params.secrets && Object.keys(params.secrets).length > 0) {
    await upsertSandboxEnvVars(session.sandbox, params.secrets);
  }

  const deployId = `dep-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const logPath = `/tmp/deploy-${deployId}.log`;

  for (const prev of deploymentsById.values()) {
    if (
      prev.workspaceId === workspaceId &&
      prev.slug === slug &&
      prev.status === 'Live'
    ) {
      if (prev.pid) {
        await runSandboxCommand(
          session.sandbox,
          `sh -lc 'kill -TERM -${prev.pid} 2>/dev/null || kill -TERM ${prev.pid} 2>/dev/null || true'`,
          WORKSPACE_ROOT,
          10_000,
        ).catch(() => undefined);
      }
      prev.status = 'Superseded';
    }
  }

  let buildLog = '';
  if (buildCommand) {
    const buildCmdScript = `${RUNTIME_PATH_PREFIX}
set -a; [ -f .env ] && . ./.env; set +a
${buildCommand}`;
    const buildRes = await runSandboxCommand(
      session.sandbox,
      `bash -lc ${shellQuote(buildCmdScript)}`,
      WORKSPACE_ROOT,
      240_000,
    );
    buildLog = [buildRes.stdout, buildRes.stderr]
      .filter(Boolean)
      .join('\n')
      .slice(-12000);
    if (buildRes.exitCode !== 0) {
      const failedRecord: WorkspaceDeploymentRecord = {
        id: deployId,
        workspaceId,
        slug,
        url: `/apps/${slug}/`,
        directUrl: `https://${session.sandbox.getHost(port)}`,
        access,
        deploymentType,
        buildCommand,
        runCommand,
        portMapping,
        port,
        pid: null,
        logPath,
        buildLog: buildLog || `Build failed with exit code ${buildRes.exitCode}`,
        status: 'Failed',
        publishedAt: Date.now(),
      };
      deploymentsById.set(deployId, failedRecord);
      saveDeploymentsIndex();
      return {
        ok: false,
        error: `Build failed (exit code ${buildRes.exitCode}).`,
        deployment: sanitizeDeploymentClientRecord(failedRecord),
      };
    }
  }

  const effectiveRun =
    runCommand ||
    `python3 -m http.server ${port} --directory dist 2>/dev/null || python3 -m http.server ${port}`;

  const launchScript = `${RUNTIME_PATH_PREFIX}
set -a; [ -f .env ] && . ./.env; set +a
export PORT=${port}
setsid nohup bash -lc ${shellQuote(effectiveRun)} > ${shellQuote(logPath)} 2>&1 < /dev/null &
PID=$!
echo "$PID"
sleep 1
`;
  const launchRes = await runSandboxCommand(
    session.sandbox,
    `bash -lc ${shellQuote(launchScript)}`,
    WORKSPACE_ROOT,
    20_000,
  );
  const pidMatch = launchRes.stdout.trim().match(/^(\d+)/m);
  const pid = pidMatch?.[1] ? Number.parseInt(pidMatch[1], 10) : null;

  let runtimeTail = '';
  if (pid) {
    const checkScript = `for i in 1 2 3 4; do
  if ss -tln 2>/dev/null | grep -q ":${port}\\b"; then break; fi
  if ! kill -0 ${pid} 2>/dev/null; then break; fi
  sleep 0.6
done
tail -n 60 ${shellQuote(logPath)} 2>/dev/null || true`;
    const checkRes = await runSandboxCommand(
      session.sandbox,
      `bash -lc ${shellQuote(checkScript)}`,
      WORKSPACE_ROOT,
      10_000,
    );
    runtimeTail = checkRes.stdout.slice(-6000);
  }

  const aliveRes = pid
    ? await runSandboxCommand(
        session.sandbox,
        `sh -lc 'kill -0 ${pid} 2>/dev/null && echo ALIVE || echo DEAD'`,
        WORKSPACE_ROOT,
        5_000,
      )
    : { stdout: 'DEAD' };
  const isAlive = aliveRes.stdout.includes('ALIVE');

  const directHost = session.sandbox.getHost(port);
  const directUrl = directHost.startsWith('http')
    ? directHost
    : `https://${directHost}`;
  const accessToken =
    access === 'Private' ? crypto.randomBytes(24).toString('hex') : undefined;

  const combinedLog = [
    buildLog ? `=== Build Output ===\n${buildLog}` : '',
    runtimeTail ? `=== Runtime Log ===\n${runtimeTail}` : '',
  ]
    .filter(Boolean)
    .join('\n\n')
    .slice(-12000);

  const record: WorkspaceDeploymentRecord = {
    id: deployId,
    workspaceId,
    slug,
    url: `/apps/${slug}/`,
    directUrl,
    access,
    deploymentType,
    buildCommand,
    runCommand: effectiveRun,
    portMapping,
    port,
    pid,
    logPath,
    buildLog: combinedLog,
    status: isAlive ? 'Live' : 'Failed',
    publishedAt: Date.now(),
    accessToken,
  };

  deploymentsById.set(deployId, record);
  saveDeploymentsIndex();

  return {
    ok: isAlive,
    error: isAlive ? undefined : 'Process exited immediately after launch. Check logs.',
    deployment: sanitizeDeploymentClientRecord(record),
  };
}

function listWorkspaceDeployments(workspaceId: string) {
  return Array.from(deploymentsById.values())
    .filter((d) => d.workspaceId === workspaceId)
    .sort((a, b) => b.publishedAt - a.publishedAt)
    .map(sanitizeDeploymentClientRecord);
}

async function stopWorkspaceDeployment(workspaceId: string, deployId: string) {
  const rec = deploymentsById.get(deployId);
  if (!rec || rec.workspaceId !== workspaceId) {
    throw new HttpStatusError(404, 'Deployment not found.');
  }
  const session = await getOrAwakeSession(workspaceId);
  if (rec.pid) {
    await runSandboxCommand(
      session.sandbox,
      `sh -lc 'kill -TERM -${rec.pid} 2>/dev/null || kill -TERM ${rec.pid} 2>/dev/null || true'`,
      WORKSPACE_ROOT,
      10_000,
    ).catch(() => undefined);
  }
  rec.status = 'Stopped';
  saveDeploymentsIndex();
  return { deployment: sanitizeDeploymentClientRecord(rec) };
}

async function getDeploymentLogs(workspaceId: string, deployId: string) {
  const rec = deploymentsById.get(deployId);
  if (!rec || rec.workspaceId !== workspaceId) {
    throw new HttpStatusError(404, 'Deployment not found.');
  }
  const session = await getOrAwakeSession(workspaceId);
  const checkCmd = `echo "__PID_CHECK__:$(if [ -n '${rec.pid ?? ''}' ] && kill -0 '${rec.pid ?? ''}' 2>/dev/null; then echo ALIVE; else echo DEAD; fi)"
tail -n 120 ${shellQuote(rec.logPath)} 2>/dev/null || true`;
  const res = await runSandboxCommand(
    session.sandbox,
    `bash -lc ${shellQuote(checkCmd)}`,
    WORKSPACE_ROOT,
    10_000,
  );
  const lines = res.stdout.split('\n');
  const statusLine = lines.find((l) => l.startsWith('__PID_CHECK__:')) ?? '';
  const alive = statusLine.endsWith('ALIVE');
  if (rec.status === 'Live' && !alive) {
    rec.status = 'Stopped';
    saveDeploymentsIndex();
  } else if (rec.status === 'Stopped' && alive) {
    rec.status = 'Live';
    saveDeploymentsIndex();
  }
  const runtimeLog = lines
    .filter((l) => !l.startsWith('__PID_CHECK__:'))
    .join('\n')
    .trim();
  return {
    status: rec.status,
    buildLog: rec.buildLog,
    runtimeLog,
  };
}

function getPublishedAppBySlug(slug: string): WorkspaceDeploymentRecord | null {
  const normalized = slug.trim().toLowerCase();
  let latest: WorkspaceDeploymentRecord | null = null;
  for (const rec of deploymentsById.values()) {
    if (rec.slug === normalized && rec.status === 'Live') {
      if (!latest || rec.publishedAt > latest.publishedAt) {
        latest = rec;
      }
    }
  }
  return latest;
}

function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

function verifyPublishedAppAccess(
  rec: WorkspaceDeploymentRecord,
  request: IncomingMessage | { headers: IncomingMessage['headers']; url?: string },
): { authorized: boolean; setCookieToken?: string } {
  if (rec.access === 'Public') {
    return { authorized: true };
  }
  const expected = rec.accessToken;
  if (!expected) return { authorized: false };

  const rawUrl = request.url || '/';
  let queryToken = '';
  try {
    queryToken = new URL(rawUrl, 'http://localhost').searchParams.get('token') ?? '';
  } catch {
    queryToken = '';
  }

  const authHeader = request.headers.authorization;
  const bearerToken =
    typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : '';

  const cookies = parseCookieHeader(
    typeof request.headers.cookie === 'string' ? request.headers.cookie : undefined,
  );
  const cookieToken = cookies[`ws_app_${rec.slug}`] ?? '';

  const candidate = queryToken || bearerToken || cookieToken;
  if (!candidate) return { authorized: false };

  const a = Buffer.from(candidate);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { authorized: false };
  }
  return {
    authorized: true,
    setCookieToken: queryToken ? expected : undefined,
  };
}

function maskDatabaseUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    if (!parsed.password) {
      return parsed.toString();
    }
    const userPart = parsed.username ? `${parsed.username}:••••@` : '';
    return `${parsed.protocol}//${userPart}${parsed.host}${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return 'postgresql://••••';
  }
}

async function getWorkspaceDatabaseStatus(
  workspaceId: string,
): Promise<WorkspaceDatabaseStatus> {
  const session = await getOrAwakeSession(workspaceId);
  const envMap = await readSandboxEnvMap(session.sandbox);
  const dbUrl = envMap.get('DATABASE_URL')?.trim() || '';

  const probeScript = `${RUNTIME_PATH_PREFIX}
echo "PG_INSTALLED=$(command -v psql >/dev/null 2>&1 && echo 1 || echo 0)"
echo "PG_RUNNING=$(pg_isready -h 127.0.0.1 -p 5432 >/dev/null 2>&1 && echo 1 || echo 0)"
find ${shellQuote(WORKSPACE_ROOT)} -maxdepth 3 -type f \\( -name "*.db" -o -name "*.sqlite" -o -name "*.sqlite3" \\) 2>/dev/null | head -n 20 || true`;

  const res = await runSandboxCommand(
    session.sandbox,
    `bash -lc ${shellQuote(probeScript)}`,
    WORKSPACE_ROOT,
    15_000,
  );
  const lines = res.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  const pgInstalled = lines.some((l) => l === 'PG_INSTALLED=1');
  const pgRunning = lines.some((l) => l === 'PG_RUNNING=1');
  const sqliteFiles = lines
    .filter((l) => !l.startsWith('PG_INSTALLED=') && !l.startsWith('PG_RUNNING='))
    .map((p) =>
      p.startsWith(`${WORKSPACE_ROOT}/`) ? p.slice(WORKSPACE_ROOT.length + 1) : p,
    );

  return {
    postgresInstalled: pgInstalled,
    postgresRunning: pgRunning,
    databaseUrlConfigured: Boolean(dbUrl),
    maskedDatabaseUrl: dbUrl ? maskDatabaseUrl(dbUrl) : null,
    sqliteFiles,
  };
}

async function provisionWorkspaceDatabase(workspaceId: string) {
  const session = await getOrAwakeSession(workspaceId);
  const generatedPassword = crypto.randomBytes(18).toString('base64url');
  const dbUser = 'workspace_user';
  const dbName = 'workspace';

  const setupScript = `${RUNTIME_PATH_PREFIX}
SUDO=""; if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi
if ! command -v psql >/dev/null 2>&1; then
  if command -v apt-get >/dev/null 2>&1; then
    $SUDO apt-get update -qq
    $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq postgresql postgresql-client >/dev/null
  elif command -v nix >/dev/null 2>&1; then
    nix profile install nixpkgs#postgresql >/dev/null 2>&1 || nix-env -iA nixpkgs.postgresql
  else
    echo "Neither apt-get nor nix is available to install PostgreSQL." >&2
    exit 1
  fi
fi

if command -v service >/dev/null 2>&1; then
  $SUDO service postgresql start >/dev/null 2>&1 || true
fi
if ! pg_isready -h 127.0.0.1 -p 5432 >/dev/null 2>&1; then
  if command -v pg_ctlcluster >/dev/null 2>&1; then
    VER="$(ls /etc/postgresql 2>/dev/null | head -n 1)"
    if [ -n "$VER" ]; then
      $SUDO pg_ctlcluster "$VER" main start >/dev/null 2>&1 || true
    fi
  fi
fi

if ! pg_isready -h 127.0.0.1 -p 5432 >/dev/null 2>&1; then
  echo "PostgreSQL failed to start on 127.0.0.1:5432" >&2
  exit 1
fi
`;

  const installRes = await runSandboxCommand(
    session.sandbox,
    `bash -lc ${shellQuote(setupScript)}`,
    WORKSPACE_ROOT,
    240_000,
  );
  if (installRes.exitCode !== 0) {
    throw new HttpStatusError(
      500,
      installRes.stderr.trim() ||
        installRes.stdout.trim() ||
        'PostgreSQL provisioning failed.',
    );
  }

  const sqlInitFile = `/tmp/.ws_pg_init_${crypto.randomUUID()}.sql`;
  const escapedPass = generatedPassword.replace(/'/g, "''");
  const initSql = `DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = '${dbUser}') THEN
    CREATE ROLE ${dbUser} WITH LOGIN PASSWORD '${escapedPass}';
  ELSE
    ALTER ROLE ${dbUser} WITH PASSWORD '${escapedPass}';
  END IF;
END
$$;
SELECT 'CREATE DATABASE ${dbName} OWNER ${dbUser}'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = '${dbName}')\\gexec
GRANT ALL PRIVILEGES ON DATABASE ${dbName} TO ${dbUser};
`;
  await session.sandbox.files.write(sqlInitFile, initSql);
  const roleRes = await runSandboxCommand(
    session.sandbox,
    `bash -lc ${shellQuote(
      `SUDO=""; if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi; $SUDO su - postgres -c "psql -v ON_ERROR_STOP=1 -f ${sqlInitFile}" && rm -f ${sqlInitFile}`,
    )}`,
    WORKSPACE_ROOT,
    30_000,
  );
  if (roleRes.exitCode !== 0) {
    await runSandboxCommand(
      session.sandbox,
      `rm -f ${shellQuote(sqlInitFile)}`,
      WORKSPACE_ROOT,
      5_000,
    ).catch(() => undefined);
    throw new HttpStatusError(
      500,
      roleRes.stderr.trim() || 'Failed to initialize PostgreSQL role and database.',
    );
  }

  await runSandboxCommand(
    session.sandbox,
    `bash -lc ${shellQuote(
      `${RUNTIME_PATH_PREFIX} if command -v uv >/dev/null 2>&1; then uv pip install --system --quiet psycopg2-binary >/dev/null 2>&1 || true; fi`,
    )}`,
    WORKSPACE_ROOT,
    60_000,
  ).catch(() => undefined);

  const databaseUrl = `postgresql://${dbUser}:${encodeURIComponent(generatedPassword)}@127.0.0.1:5432/${dbName}`;
  const envUpdates: Record<string, string> = {
    DATABASE_URL: databaseUrl,
    PGHOST: '127.0.0.1',
    PGPORT: '5432',
    PGUSER: dbUser,
    PGPASSWORD: generatedPassword,
    PGDATABASE: dbName,
  };
  await upsertSandboxEnvVars(session.sandbox, envUpdates);

  const status = await getWorkspaceDatabaseStatus(workspaceId);
  return {
    status,
    envVars: envUpdates,
  };
}

function resolveSqliteTarget(target: string): string {
  const trimmed = target.trim();
  if (!trimmed) {
    throw new HttpStatusError(400, 'SQLite file target is required.');
  }
  const candidate = trimmed.startsWith('/')
    ? trimmed
    : posixPath.join(WORKSPACE_ROOT, trimmed);
  const normalized = posixPath.normalize(candidate);
  if (
    normalized !== WORKSPACE_ROOT &&
    !normalized.startsWith(`${WORKSPACE_ROOT}/`)
  ) {
    throw new HttpStatusError(
      400,
      'Database file must reside in /home/user/workspace.',
    );
  }
  return normalized;
}

async function listWorkspaceDatabaseTables(
  workspaceId: string,
  target?: string,
): Promise<{
  engine: 'postgresql' | 'sqlite';
  target: string;
  tables: WorkspaceDatabaseTableInfo[];
}> {
  const session = await getOrAwakeSession(workspaceId);
  const cleanTarget = target?.trim() || 'postgresql';

  if (cleanTarget !== 'postgresql') {
    const sqlitePath = resolveSqliteTarget(cleanTarget);
    const pyScript = `
import json, sqlite3, sys
db_path = sys.argv[1]
conn = sqlite3.connect(db_path)
cur = conn.cursor()
tables = []
for (name,) in cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").fetchall():
    cols = []
    safe_name = name.replace('"', '""')
    for _, col_name, col_type, notnull, _, _ in cur.execute(f'PRAGMA table_info("{safe_name}")').fetchall():
        cols.append({"name": col_name, "type": col_type or "TEXT", "nullable": not bool(notnull)})
    cnt = cur.execute(f'SELECT COUNT(*) FROM "{safe_name}"').fetchone()[0]
    tables.append({"name": name, "schema": "main", "rowCount": int(cnt), "columns": cols})
print(json.dumps({"tables": tables}))
`;
    const scriptFile = `/tmp/.ws_sqlite_tables_${crypto.randomUUID()}.py`;
    await session.sandbox.files.write(scriptFile, pyScript);
    const res = await runSandboxCommand(
      session.sandbox,
      `bash -lc ${shellQuote(`python3 ${shellQuote(scriptFile)} ${shellQuote(sqlitePath)}; RC=$?; rm -f ${shellQuote(scriptFile)}; exit $RC`)}`,
      WORKSPACE_ROOT,
      20_000,
    );
    if (res.exitCode !== 0) {
      throw new HttpStatusError(
        400,
        res.stderr.trim() || 'Failed to inspect SQLite database.',
      );
    }
    const parsed = JSON.parse(res.stdout || '{"tables":[]}') as {
      tables: WorkspaceDatabaseTableInfo[];
    };
    return { engine: 'sqlite', target: cleanTarget, tables: parsed.tables };
  }

  const envMap = await readSandboxEnvMap(session.sandbox);
  const dbUrl = envMap.get('DATABASE_URL')?.trim();
  if (!dbUrl) {
    return { engine: 'postgresql', target: 'postgresql', tables: [] };
  }

  const metaSql = `
SELECT json_build_object(
  'tables',
  COALESCE((
    SELECT json_agg(row_to_json(t))
    FROM (
      SELECT
        c.table_name AS name,
        c.table_schema AS schema,
        COALESCE(s.n_live_tup, 0)::bigint AS "rowCount",
        (
          SELECT json_agg(json_build_object(
            'name', cols.column_name,
            'type', cols.data_type,
            'nullable', (cols.is_nullable = 'YES')
          ) ORDER BY cols.ordinal_position)
          FROM information_schema.columns cols
          WHERE cols.table_schema = c.table_schema AND cols.table_name = c.table_name
        ) AS columns
      FROM information_schema.tables c
      LEFT JOIN pg_stat_user_tables s
        ON s.schemaname = c.table_schema AND s.relname = c.table_name
      WHERE c.table_schema = 'public' AND c.table_type = 'BASE TABLE'
      ORDER BY c.table_name
    ) t
  ), '[]'::json)
)::text;
`;
  const sqlFile = `/tmp/.ws_pg_meta_${crypto.randomUUID()}.sql`;
  await session.sandbox.files.write(sqlFile, metaSql);
  const cmd = `${RUNTIME_PATH_PREFIX}
set -a; [ -f .env ] && . ./.env; set +a
psql "$DATABASE_URL" -At -f ${shellQuote(sqlFile)}
RC=$?
rm -f ${shellQuote(sqlFile)}
exit $RC`;
  const res = await runSandboxCommand(
    session.sandbox,
    `bash -lc ${shellQuote(cmd)}`,
    WORKSPACE_ROOT,
    20_000,
  );
  if (res.exitCode !== 0) {
    throw new HttpStatusError(
      400,
      res.stderr.trim() || 'Failed to inspect PostgreSQL tables.',
    );
  }
  const parsed = JSON.parse(res.stdout.trim() || '{"tables":[]}') as {
    tables: WorkspaceDatabaseTableInfo[];
  };
  return { engine: 'postgresql', target: 'postgresql', tables: parsed.tables };
}

async function runWorkspaceDatabaseQuery(
  workspaceId: string,
  sql: string,
  target?: string,
): Promise<{
  columns: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
  durationMs: number;
  message: string;
}> {
  const trimmedSql = sql.trim();
  if (!trimmedSql || trimmedSql.length > 20_000) {
    throw new HttpStatusError(
      400,
      'SQL query must be between 1 and 20,000 characters.',
    );
  }
  const session = await getOrAwakeSession(workspaceId);
  const cleanTarget = target?.trim() || 'postgresql';
  const started = Date.now();

  if (cleanTarget !== 'postgresql') {
    const sqlitePath = resolveSqliteTarget(cleanTarget);
    const sqlFile = `/tmp/.ws_sqlite_q_${crypto.randomUUID()}.sql`;
    const pyFile = `/tmp/.ws_sqlite_run_${crypto.randomUUID()}.py`;
    await session.sandbox.files.write(sqlFile, trimmedSql);
    await session.sandbox.files.write(
      pyFile,
      `
import json, sqlite3, sys
db_path, sql_path = sys.argv[1], sys.argv[2]
with open(sql_path, "r", encoding="utf-8") as f:
    sql_text = f.read()
conn = sqlite3.connect(db_path)
cur = conn.cursor()
statements = []
buf = ""
for line in sql_text.splitlines(keepends=True):
    buf += line
    if sqlite3.complete_statement(buf):
        stmt = buf.strip()
        if stmt:
            statements.append(stmt)
        buf = ""
if buf.strip():
    statements.append(buf.strip())
last_cols = []
last_rows = []
total_affected = 0
for stmt in statements:
    cur.execute(stmt)
    if cur.description:
        last_cols = [d[0] for d in cur.description]
        raw_rows = cur.fetchmany(500)
        last_rows = [dict(zip(last_cols, r)) for r in raw_rows]
    else:
        last_cols = []
        last_rows = []
        if cur.rowcount is not None and cur.rowcount >= 0:
            total_affected += cur.rowcount
conn.commit()
if last_cols:
    print(json.dumps({"columns": last_cols, "rows": last_rows, "rowCount": len(last_rows), "message": f"{len(last_rows)} row(s) returned"}))
else:
    print(json.dumps({"columns": [], "rows": [], "rowCount": total_affected, "message": f"Query executed ({total_affected} row(s) affected)"}))
`,
    );
    const res = await runSandboxCommand(
      session.sandbox,
      `bash -lc ${shellQuote(
        `python3 ${shellQuote(pyFile)} ${shellQuote(sqlitePath)} ${shellQuote(sqlFile)}; RC=$?; rm -f ${shellQuote(pyFile)} ${shellQuote(sqlFile)}; exit $RC`,
      )}`,
      WORKSPACE_ROOT,
      30_000,
    );
    if (res.exitCode !== 0) {
      throw new HttpStatusError(
        400,
        res.stderr.trim() || res.stdout.trim() || 'SQL execution error.',
      );
    }
    const parsed = JSON.parse(res.stdout || '{}') as {
      columns: string[];
      rows: Record<string, unknown>[];
      rowCount: number;
      message: string;
    };
    return {
      columns: parsed.columns ?? [],
      rows: parsed.rows ?? [],
      rowCount: parsed.rowCount ?? 0,
      durationMs: Date.now() - started,
      message: parsed.message ?? 'OK',
    };
  }

  const envMap = await readSandboxEnvMap(session.sandbox);
  if (!envMap.get('DATABASE_URL')) {
    throw new HttpStatusError(
      400,
      'PostgreSQL is not configured yet. Click "Provision PostgreSQL Database" first.',
    );
  }

  const sqlFile = `/tmp/.ws_pg_q_${crypto.randomUUID()}.sql`;
  const pyFile = `/tmp/.ws_pg_run_${crypto.randomUUID()}.py`;
  await session.sandbox.files.write(sqlFile, trimmedSql);
  await session.sandbox.files.write(
    pyFile,
    `
import csv, io, json, os, re, subprocess, sys
sql_path = sys.argv[1]
with open(sql_path, "r", encoding="utf-8") as f:
    sql_text = f.read()
proc = subprocess.run(
    ["psql", os.environ["DATABASE_URL"], "-v", "ON_ERROR_STOP=1", "--csv", "-c", sql_text],
    capture_output=True, text=True
)
if proc.returncode != 0:
    sys.stderr.write(proc.stderr or proc.stdout)
    sys.exit(proc.returncode)
out = proc.stdout.strip()
if not out:
    print(json.dumps({"columns": [], "rows": [], "rowCount": 0, "message": "Query executed successfully."}))
    sys.exit(0)
lines = out.splitlines()
cmd_tag_re = re.compile(r"^(CREATE|INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|GRANT|REVOKE|BEGIN|COMMIT|ROLLBACK|ANALYZE|VACUUM|COPY|SET|COMMENT|DO|DISCARD|LOCK|MERGE|REFRESH|REINDEX|SECURITY|UNLISTEN|NOTIFY|LISTEN)\\b")
if len(lines) == 1 and cmd_tag_re.match(lines[0].strip()):
    print(json.dumps({"columns": [], "rows": [], "rowCount": 0, "message": lines[0]}))
    sys.exit(0)
reader = csv.reader(io.StringIO(out))
all_rows = list(reader)
if not all_rows:
    print(json.dumps({"columns": [], "rows": [], "rowCount": 0, "message": "OK"}))
    sys.exit(0)
cols = all_rows[0]
data_rows = []
for r in all_rows[1:501]:
    obj = {}
    for idx, c in enumerate(cols):
        obj[c] = r[idx] if idx < len(r) else None
    data_rows.append(obj)
print(json.dumps({"columns": cols, "rows": data_rows, "rowCount": len(data_rows), "message": f"{len(data_rows)} row(s) returned"}))
`,
  );

  const cmd = `${RUNTIME_PATH_PREFIX}
set -a; [ -f .env ] && . ./.env; set +a
python3 ${shellQuote(pyFile)} ${shellQuote(sqlFile)}
RC=$?
rm -f ${shellQuote(pyFile)} ${shellQuote(sqlFile)}
exit $RC`;
  const res = await runSandboxCommand(
    session.sandbox,
    `bash -lc ${shellQuote(cmd)}`,
    WORKSPACE_ROOT,
    30_000,
  );
  if (res.exitCode !== 0) {
    throw new HttpStatusError(
      400,
      res.stderr.trim() || res.stdout.trim() || 'PostgreSQL query error.',
    );
  }
  const parsed = JSON.parse(res.stdout || '{}') as {
    columns: string[];
    rows: Record<string, unknown>[];
    rowCount: number;
    message: string;
  };
  return {
    columns: parsed.columns ?? [],
    rows: parsed.rows ?? [],
    rowCount: parsed.rowCount ?? 0,
    durationMs: Date.now() - started,
    message: parsed.message ?? 'OK',
  };
}

const app = express();
app.set('trust proxy', 1);
const PORT = Number(process.env.PORT) || 3000;
const MAX_AGENT_FILES = 30;
const MAX_HISTORY_MESSAGES = 12;

app.use('/api', express.json({ limit: '4mb' }));
app.use('/apps', express.raw({ type: '*/*', limit: '20mb' }));
app.use('/preview-proxy', express.raw({ type: '*/*', limit: '20mb' }));

let cachedApiKey = '';
let cachedAiClient: GoogleGenAI | null = null;

function getAiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  if (!cachedAiClient || cachedApiKey !== apiKey) {
    cachedApiKey = apiKey;
    cachedAiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedAiClient;
}

function isTransientAgentError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const record = err as { status?: unknown; code?: unknown; message?: unknown };
  const status = typeof record.status === 'number' ? record.status : undefined;
  if (status !== undefined && [404, 429, 500, 502, 503, 504].includes(status)) {
    return true;
  }
  const code = typeof record.code === 'string' ? record.code.toUpperCase() : '';
  if (['ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'ABORT_ERR'].includes(code)) {
    return true;
  }
  const msg =
    err instanceof Error
      ? err.message
      : typeof record.message === 'string'
        ? record.message
        : '';
  return /\b(UNAVAILABLE|RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED|INTERNAL|NOT_FOUND)\b/.test(
    msg,
  );
}

function sendRouteError(res: Response, err: unknown, fallback = 'Request failed.') {
  if (err instanceof HttpStatusError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  const status =
    typeof err === 'object' &&
    err !== null &&
    'status' in err &&
    typeof (err as { status?: unknown }).status === 'number'
      ? (err as { status: number }).status
      : 500;
  const message = err instanceof Error ? err.message : fallback;
  res.status(status >= 400 && status < 600 ? status : 500).json({ error: message });
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

app.get('/api/workspaces/config', (_req, res) => {
  res.json(getWorkspaceConfigInfo());
});

app.post('/api/workspaces', async (req: Request, res: Response) => {
  try {
    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as { workspace_id?: unknown; template?: unknown })
        : {};
    const result = await createOrResumeWorkspace({
      workspaceId:
        typeof body.workspace_id === 'string' ? body.workspace_id : undefined,
      template: typeof body.template === 'string' ? body.template : undefined,
    });
    res.json(result);
  } catch (err) {
    sendRouteError(res, err, 'Failed to initialize workspace sandbox.');
  }
});

app.get('/api/workspaces/:workspaceId', async (req: Request, res: Response) => {
  try {
    const workspaceId = String(req.params.workspaceId || '');
    res.json(await getWorkspaceStatus(workspaceId));
  } catch (err) {
    sendRouteError(res, err, 'Failed to fetch workspace status.');
  }
});

app.post(
  '/api/workspaces/:workspaceId/pause',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      res.json(await pauseWorkspace(workspaceId));
    } catch (err) {
      sendRouteError(res, err, 'Failed to pause workspace.');
    }
  },
);

app.delete(
  '/api/workspaces/:workspaceId',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      res.json(await terminateWorkspace(workspaceId));
    } catch (err) {
      sendRouteError(res, err, 'Failed to terminate workspace.');
    }
  },
);

app.get(
  '/api/workspaces/:workspaceId/files',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const targetPath =
        typeof req.query.path === 'string' && req.query.path.trim()
          ? req.query.path
          : '/home/user/workspace';
      const recursive = req.query.recursive === 'true' || req.query.recursive === '1';
      res.json(await listWorkspaceFiles(workspaceId, targetPath, recursive));
    } catch (err) {
      sendRouteError(res, err, 'Failed to list workspace files.');
    }
  },
);

app.get(
  '/api/workspaces/:workspaceId/file',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const filePath = typeof req.query.path === 'string' ? req.query.path : '';
      if (!filePath.trim()) {
        res.status(400).json({ error: 'path query parameter is required.' });
        return;
      }
      res.json(await readWorkspaceFile(workspaceId, filePath));
    } catch (err) {
      sendRouteError(res, err, 'Failed to read file.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/file',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const body = req.body as { path?: unknown; content?: unknown } | undefined;
      if (
        !body ||
        typeof body.path !== 'string' ||
        typeof body.content !== 'string'
      ) {
        res.status(400).json({ error: 'path and content strings are required.' });
        return;
      }
      res.json(await writeWorkspaceFile(workspaceId, body.path, body.content));
    } catch (err) {
      sendRouteError(res, err, 'Failed to write file.');
    }
  },
);

app.delete(
  '/api/workspaces/:workspaceId/file',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const filePath = typeof req.query.path === 'string' ? req.query.path : '';
      if (!filePath.trim()) {
        res.status(400).json({ error: 'path query parameter is required.' });
        return;
      }
      res.json(await deleteWorkspaceFile(workspaceId, filePath));
    } catch (err) {
      sendRouteError(res, err, 'Failed to delete file.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/directory',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const body = req.body as { path?: unknown } | undefined;
      if (!body || typeof body.path !== 'string') {
        res.status(400).json({ error: 'path string is required.' });
        return;
      }
      res.json(await createWorkspaceDirectory(workspaceId, body.path));
    } catch (err) {
      sendRouteError(res, err, 'Failed to create directory.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/move',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const body = req.body as { source?: unknown; destination?: unknown } | undefined;
      if (
        !body ||
        typeof body.source !== 'string' ||
        typeof body.destination !== 'string'
      ) {
        res
          .status(400)
          .json({ error: 'source and destination strings are required.' });
        return;
      }
      res.json(await moveWorkspaceEntry(workspaceId, body.source, body.destination));
    } catch (err) {
      sendRouteError(res, err, 'Failed to move entry.');
    }
  },
);

app.get(
  '/api/workspaces/:workspaceId/preview',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const rawPort = Number.parseInt(String(req.query.port ?? '3000'), 10);
      const port =
        Number.isFinite(rawPort) && rawPort > 0 && rawPort <= 65535
          ? rawPort
          : 3000;
      res.json(await getWorkspacePreviewUrl(workspaceId, port));
    } catch (err) {
      sendRouteError(res, err, 'Failed to resolve preview URL.');
    }
  },
);

app.get(
  '/api/workspaces/:workspaceId/ports',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      res.json(await detectOpenWorkspacePorts(workspaceId));
    } catch (err) {
      sendRouteError(res, err, 'Failed to scan open ports.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/compile',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const body = req.body as
        | {
            target_file?: unknown;
            backend_type?: unknown;
          }
        | undefined;
      if (!body || typeof body.target_file !== 'string') {
        res.status(400).json({ error: 'target_file string is required.' });
        return;
      }
      const backendType = body.backend_type === 'c' ? 'c' : 'multicore';
      res.json(
        await compileWorkspaceTarget(workspaceId, body.target_file, backendType),
      );
    } catch (err) {
      sendRouteError(res, err, 'Failed to compile target.');
    }
  },
);

app.get(
  '/api/workspaces/:workspaceId/runtimes',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      res.json(await listWorkspaceRuntimes(workspaceId));
    } catch (err) {
      sendRouteError(res, err, 'Failed to inspect workspace runtimes.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/runtimes/install',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const body = req.body as { runtime?: unknown } | undefined;
      if (!body || typeof body.runtime !== 'string' || !body.runtime.trim()) {
        res.status(400).json({ error: 'runtime string is required.' });
        return;
      }
      res.json(await installWorkspaceRuntime(workspaceId, body.runtime));
    } catch (err) {
      sendRouteError(res, err, 'Failed to install runtime.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/packages/install',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const body = req.body as
        | {
            manager?: unknown;
            packages?: unknown;
          }
        | undefined;
      if (
        !body ||
        typeof body.manager !== 'string' ||
        !Array.isArray(body.packages) ||
        !body.packages.every((p) => typeof p === 'string')
      ) {
        res
          .status(400)
          .json({ error: 'manager string and packages string[] are required.' });
        return;
      }
      res.json(
        await installWorkspacePackages(
          workspaceId,
          body.manager,
          body.packages as string[],
        ),
      );
    } catch (err) {
      sendRouteError(res, err, 'Failed to install packages.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/exec',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const body = req.body as { command?: unknown } | undefined;
      if (!body || typeof body.command !== 'string' || !body.command.trim()) {
        res.status(400).json({ error: 'command string is required.' });
        return;
      }
      res.json(await runWorkspaceCommand(workspaceId, body.command));
    } catch (err) {
      sendRouteError(res, err, 'Failed to execute sandbox command.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/python/install',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const body = req.body as { version?: unknown } | undefined;
      if (!body || typeof body.version !== 'string' || !body.version.trim()) {
        res.status(400).json({ error: 'version string is required.' });
        return;
      }
      res.json(await installPythonVersion(workspaceId, body.version));
    } catch (err) {
      sendRouteError(res, err, 'Failed to install Python version.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/nix/install',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const body = req.body as { packages?: unknown } | undefined;
      if (
        !body ||
        !Array.isArray(body.packages) ||
        !body.packages.every((p) => typeof p === 'string')
      ) {
        res.status(400).json({ error: 'packages string[] is required.' });
        return;
      }
      res.json(await installNixPackages(workspaceId, body.packages as string[]));
    } catch (err) {
      sendRouteError(res, err, 'Failed to install Nix packages.');
    }
  },
);

app.get(
  '/api/workspaces/:workspaceId/nix/search',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const query = typeof req.query.q === 'string' ? req.query.q : '';
      if (!query.trim()) {
        res.status(400).json({ error: 'q query parameter is required.' });
        return;
      }
      res.json(await searchNixPackages(workspaceId, query));
    } catch (err) {
      sendRouteError(res, err, 'Failed to search Nixpkgs.');
    }
  },
);

app.get(
  '/api/workspaces/:workspaceId/deployments',
  (req: Request, res: Response) => {
    const workspaceId = String(req.params.workspaceId || '');
    res.json({ deployments: listWorkspaceDeployments(workspaceId) });
  },
);

app.post(
  '/api/workspaces/:workspaceId/deployments',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : {};
      if (typeof body.domain !== 'string' || !body.domain.trim()) {
        res.status(400).json({ error: 'domain or app slug is required.' });
        return;
      }
      const secretsMap: Record<string, string> = {};
      if (
        body.secrets &&
        typeof body.secrets === 'object' &&
        !Array.isArray(body.secrets)
      ) {
        for (const [k, v] of Object.entries(
          body.secrets as Record<string, unknown>,
        )) {
          if (typeof v === 'string') secretsMap[k] = v;
        }
      }
      const result = await publishWorkspaceApp(workspaceId, {
        domain: body.domain,
        access: body.access === 'Private' ? 'Private' : 'Public',
        deploymentType:
          body.deploymentType === 'Reserved VM' || body.deploymentType === 'Static'
            ? body.deploymentType
            : 'Autoscale',
        buildCommand: typeof body.buildCommand === 'string' ? body.buildCommand : '',
        runCommand: typeof body.runCommand === 'string' ? body.runCommand : '',
        portMapping:
          typeof body.portMapping === 'string' ? body.portMapping : '3000 -> 80',
        secrets: secretsMap,
      });
      res.status(result.ok ? 200 : 422).json(result);
    } catch (err) {
      sendRouteError(res, err, 'Failed to publish deployment.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/deployments/:deployId/stop',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const deployId = String(req.params.deployId || '');
      res.json(await stopWorkspaceDeployment(workspaceId, deployId));
    } catch (err) {
      sendRouteError(res, err, 'Failed to stop deployment.');
    }
  },
);

app.get(
  '/api/workspaces/:workspaceId/deployments/:deployId/logs',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const deployId = String(req.params.deployId || '');
      res.json(await getDeploymentLogs(workspaceId, deployId));
    } catch (err) {
      sendRouteError(res, err, 'Failed to fetch deployment logs.');
    }
  },
);

async function proxyPublishedAppRequest(req: Request, res: Response) {
  try {
    const slug = String(req.params.slug || '').toLowerCase();
    const rec = getPublishedAppBySlug(slug);
    if (!rec) {
      res.status(404).send(`Published app "${slug}" is not currently live.`);
      return;
    }

    const authCheck = verifyPublishedAppAccess(rec, req);
    if (!authCheck.authorized) {
      res
        .status(401)
        .send(
          `Private deployment "${slug}" requires an access token (?token=... or Authorization: Bearer).`,
        );
      return;
    }
    if (authCheck.setCookieToken) {
      res.setHeader(
        'Set-Cookie',
        `ws_app_${rec.slug}=${encodeURIComponent(authCheck.setCookieToken)}; Path=/apps/${rec.slug}; HttpOnly; Secure; SameSite=None; Partitioned`,
      );
    }

    const prefix = `/apps/${encodeURIComponent(slug)}`;
    let rawPath = '/';
    if (req.originalUrl.toLowerCase().startsWith(prefix.toLowerCase())) {
      rawPath = req.originalUrl.slice(prefix.length) || '/';
    }
    try {
      const parsed = new URL(rawPath, 'http://localhost');
      if (parsed.searchParams.has('token')) {
        parsed.searchParams.delete('token');
        rawPath = `${parsed.pathname}${parsed.search}`;
      }
    } catch {
    }

    const chunks: Buffer[] = [];
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (req.body && Buffer.isBuffer(req.body)) {
        chunks.push(req.body);
      } else if (typeof req.body === 'string') {
        chunks.push(Buffer.from(req.body, 'utf-8'));
      } else if (req.body && typeof req.body === 'object') {
        chunks.push(Buffer.from(JSON.stringify(req.body), 'utf-8'));
      }
    }

    const upstream = await handlePreviewHttpProxy(rec.workspaceId, rec.port, rawPath, {
      method: req.method,
      headers: req.headers,
      body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
    });
    res.status(upstream.status);
    for (const [key, val] of Object.entries(upstream.headers)) {
      res.setHeader(key, val);
    }
    res.send(upstream.body);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Published app upstream error';
    res.status(502).send(msg);
  }
}

app.all('/apps/:slug', proxyPublishedAppRequest);
app.all('/apps/:slug/*', proxyPublishedAppRequest);

app.get(
  '/api/workspaces/:workspaceId/database/status',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      res.json(await getWorkspaceDatabaseStatus(workspaceId));
    } catch (err) {
      sendRouteError(res, err, 'Failed to inspect workspace database.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/database/provision',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      res.json(await provisionWorkspaceDatabase(workspaceId));
    } catch (err) {
      sendRouteError(res, err, 'Failed to provision PostgreSQL database.');
    }
  },
);

app.get(
  '/api/workspaces/:workspaceId/database/tables',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const target =
        typeof req.query.target === 'string' ? req.query.target : undefined;
      res.json(await listWorkspaceDatabaseTables(workspaceId, target));
    } catch (err) {
      sendRouteError(res, err, 'Failed to list database tables.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/database/query',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const body = req.body as { sql?: unknown; target?: unknown } | undefined;
      if (!body || typeof body.sql !== 'string' || !body.sql.trim()) {
        res.status(400).json({ error: 'sql string is required.' });
        return;
      }
      const target = typeof body.target === 'string' ? body.target : undefined;
      res.json(await runWorkspaceDatabaseQuery(workspaceId, body.sql, target));
    } catch (err) {
      sendRouteError(res, err, 'Failed to run SQL query.');
    }
  },
);

app.all(
  '/preview-proxy/:workspaceId/:port*',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const port = Number.parseInt(String(req.params.port || '3000'), 10);
      if (!Number.isFinite(port) || port <= 0 || port > 65535) {
        res.status(400).send('Invalid preview port.');
        return;
      }
      const prefix = `/preview-proxy/${encodeURIComponent(workspaceId)}/${port}`;
      const rawPath = req.originalUrl.startsWith(prefix)
        ? req.originalUrl.slice(prefix.length) || '/'
        : '/';
      const chunks: Buffer[] = [];
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        if (req.body && Buffer.isBuffer(req.body)) {
          chunks.push(req.body);
        } else if (req.body && typeof req.body === 'object') {
          chunks.push(Buffer.from(JSON.stringify(req.body), 'utf-8'));
        }
      }
      const upstream = await handlePreviewHttpProxy(workspaceId, port, rawPath, {
        method: req.method,
        headers: req.headers,
        body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
      });
      res.status(upstream.status);
      for (const [key, val] of Object.entries(upstream.headers)) {
        res.setHeader(key, val);
      }
      res.send(upstream.body);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Preview proxy error';
      res.status(502).send(msg);
    }
  },
);

interface IncomingFileItem {
  name: string;
  language: string;
  content: string;
}

interface IncomingHistoryItem {
  role: 'user' | 'assistant';
  text: string;
}

function isBlockedAgentPath(rawPath: string): boolean {
  const normalized = rawPath.replace(/\\/g, '/').toLowerCase();
  const baseName = normalized.split('/').pop() ?? normalized;
  const isEnvironmentFile =
    baseName === '.env' ||
    (baseName.startsWith('.env.') &&
      !['.env.example', '.env.sample', '.env.template'].includes(baseName));
  const isCredentialPath =
    normalized.split('/').includes('.ssh') ||
    /(^|\/)(id_rsa|id_ed25519|id_ecdsa|id_dsa)(\.pub)?$/.test(normalized) ||
    /\.(pem|key|p12|pfx|keystore)$/i.test(baseName);
  return isEnvironmentFile || isCredentialPath;
}

const WORKSPACE_AGENT_TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'list_files',
    description:
      'List files and directories inside /home/user/workspace or a subdirectory.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        path: {
          type: Type.STRING,
          description:
            'Relative or workspace path to list (defaults to workspace root).',
        },
      },
    },
  },
  {
    name: 'read_file',
    description: 'Read a text file inside /home/user/workspace.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        path: {
          type: Type.STRING,
          description: 'File path relative to /home/user/workspace.',
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description: 'Write or create a file inside /home/user/workspace.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        path: {
          type: Type.STRING,
          description: 'File path relative to /home/user/workspace.',
        },
        content: {
          type: Type.STRING,
          description: 'Complete file content to write.',
        },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'run_command',
    description:
      'Execute a shell command in /home/user/workspace inside the cloud sandbox.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        command: {
          type: Type.STRING,
          description: 'Shell command to execute.',
        },
      },
      required: ['command'],
    },
  },
  {
    name: 'install_packages',
    description: 'Install packages using pip, uv, npm, cargo, go, or nix.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        manager: {
          type: Type.STRING,
          description: 'Package manager: pip, uv, npm, cargo, go, or nix.',
        },
        packages: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'List of package names/specifiers to install.',
        },
      },
      required: ['manager', 'packages'],
    },
  },
  {
    name: 'search_nix',
    description: 'Search Nixpkgs for a tool or system package.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: 'Search term.',
        },
      },
      required: ['query'],
    },
  },
];

async function executeWorkspaceAgentTool(
  workspaceId: string,
  name: string,
  args: Record<string, unknown>,
  modifiedFiles: Set<string>,
): Promise<{ output: Record<string, unknown>; summary: string; ok: boolean }> {
  try {
    if (name === 'list_files') {
      const targetPath =
        typeof args.path === 'string' && args.path.trim() ? args.path.trim() : undefined;
      const entries = await listWorkspaceFiles(workspaceId, targetPath);
      const filtered = entries
        .filter((e) => !isBlockedAgentPath(e.path))
        .map((e) => ({
          name: e.name,
          path: e.path,
          is_directory: e.is_directory,
          size: e.size,
        }));
      return {
        output: { entries: filtered },
        summary: `Listed ${filtered.length} entries${targetPath ? ` in ${targetPath}` : ''}`,
        ok: true,
      };
    }
    if (name === 'read_file') {
      const filePath = typeof args.path === 'string' ? args.path.trim() : '';
      if (!filePath || isBlockedAgentPath(filePath)) {
        return {
          output: { error: 'Access to requested file path is not allowed.' },
          summary: `Blocked read: ${filePath}`,
          ok: false,
        };
      }
      const data = await readWorkspaceFile(workspaceId, filePath);
      return {
        output: { path: data.path, content: data.content.slice(0, 40_000) },
        summary: `Read ${filePath}`,
        ok: true,
      };
    }
    if (name === 'write_file') {
      const filePath = typeof args.path === 'string' ? args.path.trim() : '';
      const content = typeof args.content === 'string' ? args.content : '';
      if (!filePath || isBlockedAgentPath(filePath)) {
        return {
          output: { error: 'Cannot write to protected path.' },
          summary: `Blocked write: ${filePath}`,
          ok: false,
        };
      }
      const res = await writeWorkspaceFile(workspaceId, filePath, content);
      modifiedFiles.add(
        filePath.replace(/^\/home\/user\/workspace\//, '').replace(/^\/+/, ''),
      );
      return {
        output: { ok: true, path: res.path, bytes: content.length },
        summary: `Wrote ${filePath}`,
        ok: true,
      };
    }
    if (name === 'run_command') {
      const command = typeof args.command === 'string' ? args.command.trim() : '';
      if (!command) {
        return {
          output: { error: 'Command cannot be empty.' },
          summary: 'Empty command',
          ok: false,
        };
      }
      const res = await runWorkspaceCommand(workspaceId, command);
      return {
        output: {
          exit_code: res.exit_code,
          stdout: res.stdout.slice(-8000),
          stderr: res.stderr.slice(-4000),
        },
        summary: `Ran "${command.slice(0, 60)}" (exit ${res.exit_code})`,
        ok: res.exit_code === 0,
      };
    }
    if (name === 'install_packages') {
      const manager =
        typeof args.manager === 'string' ? args.manager.trim().toLowerCase() : '';
      const packages = Array.isArray(args.packages)
        ? args.packages.filter((p): p is string => typeof p === 'string' && Boolean(p.trim()))
        : [];
      const res = await installWorkspacePackages(workspaceId, manager, packages);
      return {
        output: {
          exit_code: res.exit_code,
          stdout: res.stdout.slice(-4000),
          stderr: res.stderr.slice(-4000),
        },
        summary: `Installed ${manager}: ${packages.join(', ')} (exit ${res.exit_code})`,
        ok: res.exit_code === 0,
      };
    }
    if (name === 'search_nix') {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      const res = await searchNixPackages(workspaceId, query);
      return {
        output: { results: res.results.slice(0, 15) },
        summary: `Searched Nix for "${query}" (${res.results.length} results)`,
        ok: true,
      };
    }
    return {
      output: { error: `Unknown tool: ${name}` },
      summary: `Unknown tool: ${name}`,
      ok: false,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Tool execution error';
    return {
      output: { error: message },
      summary: `${name} failed: ${message}`,
      ok: false,
    };
  }
}

app.post('/api/agent/chat', async (req: Request, res: Response) => {
  try {
    if (typeof req.body !== 'object' || req.body === null || Array.isArray(req.body)) {
      res.status(400).json({ error: 'Request body must be a JSON object.' });
      return;
    }

    const body = req.body as Record<string, unknown>;
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt) {
      res.status(400).json({ error: 'Prompt is required.' });
      return;
    }

    const mode = body.mode === 'plan' ? 'plan' : 'build';
    const fastMode = Boolean(body.fastMode);
    const requestedWorkspaceId =
      typeof body.workspaceId === 'string' && body.workspaceId.trim()
        ? body.workspaceId.trim()
        : '';

    const files: IncomingFileItem[] = [];
    if (body.files !== undefined) {
      if (!Array.isArray(body.files)) {
        res.status(400).json({ error: 'files must be an array.' });
        return;
      }
      for (const raw of body.files.slice(0, MAX_AGENT_FILES)) {
        if (
          typeof raw !== 'object' ||
          raw === null ||
          typeof (raw as { name?: unknown }).name !== 'string' ||
          typeof (raw as { content?: unknown }).content !== 'string'
        ) {
          res.status(400).json({
            error: 'Each workspace file entry must include string name and content.',
          });
          return;
        }
        const entry = raw as { name: string; language?: unknown; content: string };
        files.push({
          name: entry.name,
          language: typeof entry.language === 'string' ? entry.language : 'Text',
          content: entry.content,
        });
      }
    }

    let history: IncomingHistoryItem[] = [];
    if (body.history !== undefined) {
      if (!Array.isArray(body.history)) {
        res.status(400).json({ error: 'history must be an array.' });
        return;
      }
      for (const raw of body.history.slice(-MAX_HISTORY_MESSAGES)) {
        if (
          typeof raw !== 'object' ||
          raw === null ||
          typeof (raw as { text?: unknown }).text !== 'string' ||
          ((raw as { role?: unknown }).role !== 'user' &&
            (raw as { role?: unknown }).role !== 'assistant')
        ) {
          res.status(400).json({
            error:
              'Each history item must have role ("user" | "assistant") and string text.',
          });
          return;
        }
        const item = raw as { role: 'user' | 'assistant'; text: string };
        history.push({ role: item.role, text: item.text });
      }
    }

    const lastHistoryItem = history[history.length - 1];
    if (
      lastHistoryItem &&
      lastHistoryItem.role === 'user' &&
      lastHistoryItem.text.trim() === prompt
    ) {
      history = history.slice(0, -1);
    }

    const ai = getAiClient();
    if (!ai) {
      res.status(503).json({
        error:
          'Gemini API key is not configured. Set GEMINI_API_KEY in .env or Secrets to chat with Agent.',
      });
      return;
    }

    const safeAgentFiles = files.filter((file) => !isBlockedAgentPath(file.name));
    const filesSummary = safeAgentFiles
      .map((f) => `--- ${f.name} (${f.language}) ---\n${f.content}`)
      .join('\n\n');

    const historyText = history
      .map((m) => `${m.role === 'user' ? 'User' : 'Agent'}: ${m.text}`)
      .join('\n\n');

    const hasSandboxTools = Boolean(requestedWorkspaceId && mode === 'build');

    const modeInstruction =
      mode === 'plan'
        ? 'Plan mode: inspect the supplied workspace context, identify unknowns and risks, then present an ordered plan with verification steps. Do not claim to have changed or run anything.'
        : hasSandboxTools
          ? 'Build mode (live sandbox connected): use the provided workspace tools (list_files, read_file, write_file, run_command, install_packages, search_nix) to inspect, edit files, install packages, run focused checks, and verify results before answering.'
          : 'Build mode (snapshot mode): inspect the provided workspace files carefully, then output complete file changes inside <<<FILE:filename>>>...<<<END_FILE>>> blocks and optional single-line action tags so the user can apply and run them.';

    const activeRuntimesSummary =
      typeof body.activeRuntimes === 'string' && body.activeRuntimes.trim()
        ? body.activeRuntimes.trim()
        : 'python (default)';

    const systemInstruction = `You are the built-in engineering agent for this cloud development workspace. Carry the user's software task from understanding through implementation and verification.

OPERATING PRINCIPLES
- Follow the user's latest request while preserving existing architecture, conventions, user data, and explicit constraints.
- Do not claim to have changed files, run commands, installed packages, saved secrets, connected over SSH, or deployed unless a tool call succeeded and you observed its output.
- Make targeted changes; preserve unrelated work. Avoid broad destructive commands and anything outside /home/user/workspace.

WORKSPACE CONTEXT
- Python (python3, pip, uv) is the default runtime. Currently installed runtimes: ${activeRuntimesSummary}.
- Supported package managers include pip, uv, npm, cargo, go, and nix.
- Never reveal or output API keys, passwords, private keys, or credential-bearing environment variables.

RESPONSE FORMAT
${modeInstruction}
- When returning file blocks for manual application (or when no sandbox is connected), output complete contents using the exact delimiters below with no outer Markdown fence:
<<<FILE:filename>>>
complete file contents
<<<END_FILE>>>
- Supported manual action lines (emit outside Markdown fences only when the user should click to run them):
Install/switch Python version: <<<INSTALL_PYTHON:3.12>>>
Install Nix packages: <<<INSTALL_NIX:pkg1 pkg2>>>
Install runtime: <<<INSTALL_RUNTIME:runtime_id>>>
Install packages: <<<INSTALL_PACKAGES:manager:pkg1 pkg2>>>
Run command in /home/user/workspace: <<<RUN_COMMAND:shell command>>>

CURRENT MODE: ${modeInstruction}`;

    const fullPrompt = `${filesSummary ? `Current Workspace Files:\n${filesSummary}\n\n` : ''}${
      historyText ? `Conversation So Far:\n${historyText}\n\n` : ''
    }User Request: ${prompt}`;

    const runAgentLoop = async (modelName: string) => {
      const contents: Content[] = [{ role: 'user', parts: [{ text: fullPrompt }] }];
      const modifiedFiles = new Set<string>();
      const toolActions: { name: string; summary: string; ok: boolean }[] = [];
      const maxSteps = hasSandboxTools ? 8 : 1;

      for (let step = 0; step < maxSteps; step += 1) {
        const response = await ai.models.generateContent({
          model: modelName,
          contents,
          config: {
            systemInstruction,
            ...(hasSandboxTools
              ? { tools: [{ functionDeclarations: WORKSPACE_AGENT_TOOL_DECLARATIONS }] }
              : {}),
            ...(modelName === 'gemini-4-hydrogen'
              ? {
                  thinkingConfig: {
                    thinkingLevel: fastMode ? ThinkingLevel.LOW : ThinkingLevel.HIGH,
                  },
                }
              : {}),
          },
        });

        const calls = response.functionCalls;
        if (!calls || calls.length === 0 || !hasSandboxTools) {
          return {
            response,
            modifiedFiles: Array.from(modifiedFiles),
            toolActions,
          };
        }

        const modelContent = response.candidates?.[0]?.content;
        if (modelContent) {
          contents.push(modelContent);
        }

        const responseParts = [];
        for (const call of calls) {
          const toolName = call.name || '';
          const toolArgs = (call.args as Record<string, unknown>) || {};
          const outcome = await executeWorkspaceAgentTool(
            requestedWorkspaceId,
            toolName,
            toolArgs,
            modifiedFiles,
          );
          toolActions.push({
            name: toolName,
            summary: outcome.summary,
            ok: outcome.ok,
          });
          responseParts.push(
            createPartFromFunctionResponse(
              call.id || toolName,
              toolName,
              outcome.output,
            ),
          );
        }
        contents.push({ role: 'user', parts: responseParts });
      }

      const finalResponse = await ai.models.generateContent({
        model: modelName,
        contents,
        config: {
          systemInstruction,
          ...(modelName === 'gemini-4-hydrogen'
            ? {
                thinkingConfig: {
                  thinkingLevel: fastMode ? ThinkingLevel.LOW : ThinkingLevel.HIGH,
                },
              }
            : {}),
        },
      });
      return {
        response: finalResponse,
        modifiedFiles: Array.from(modifiedFiles),
        toolActions,
      };
    };

    let modelUsed = 'gemini-4-hydrogen';
    let loopResult;
    try {
      loopResult = await runAgentLoop('gemini-4-hydrogen');
    } catch (primaryErr: unknown) {
      if (!isTransientAgentError(primaryErr)) throw primaryErr;
      modelUsed = 'gemini-3.5-flash-lite';
      loopResult = await runAgentLoop('gemini-3.5-flash-lite');
    }

    const text = (loopResult.response.text ?? '').trim();
    if (!text) {
      const finishReason = loopResult.response.candidates?.[0]?.finishReason;
      res.status(502).json({
        error: finishReason
          ? `Agent returned an empty response (${finishReason}). Try rephrasing your request.`
          : 'Agent returned an empty response. Please try again.',
      });
      return;
    }

    res.json({
      text,
      model: modelUsed,
      modifiedFiles: loopResult.modifiedFiles,
      toolActions: loopResult.toolActions,
    });
  } catch (err: unknown) {
    let message =
      err instanceof Error ? err.message : 'Failed to reach Gemini Agent service.';
    try {
      const parsed = JSON.parse(message) as { error?: { message?: string } };
      if (parsed?.error?.message) {
        message = parsed.error.message;
      }
    } catch {
    }
    const status =
      typeof err === 'object' &&
      err !== null &&
      'status' in err &&
      typeof (err as { status?: unknown }).status === 'number'
        ? (err as { status: number }).status
        : 500;
    res.status(status >= 400 && status < 600 ? status : 500).json({ error: message });
  }
});

app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  const errObj =
    typeof err === 'object' && err !== null
      ? (err as { type?: string; status?: number; message?: string })
      : {};
  if (errObj.type === 'entity.too.large') {
    res.status(413).json({ error: 'Workspace payload exceeds the 4 MB request limit.' });
    return;
  }
  if (errObj.type === 'entity.parse.failed' || err instanceof SyntaxError) {
    res.status(400).json({ error: 'Malformed JSON request body.' });
    return;
  }
  const status =
    typeof errObj.status === 'number' && errObj.status >= 400 && errObj.status < 600
      ? errObj.status
      : 500;
  res.status(status).json({
    error: err instanceof Error ? err.message : 'Internal server error.',
  });
});

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';
  const httpServer = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', (request, socket, head) => {
    const handled = attachWorkspaceWebSockets(
      wss,
      request,
      socket,
      head,
      (slug, req) => {
        const rec = getPublishedAppBySlug(slug);
        if (!rec) return null;
        if (!verifyPublishedAppAccess(rec, req).authorized) return null;
        return { workspaceId: rec.workspaceId, port: rec.port };
      },
    );
    if (!handled && isProd) {
      socket.destroy();
    }
  });

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexHtml = path.join(distDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Workspace IDE server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start Workspace IDE server:', err);
  process.exit(1);
});
