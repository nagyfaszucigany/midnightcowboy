import fs from 'node:fs';
import path from 'node:path';
import posixPath from 'node:path/posix';
import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { CommandExitError, FileType, Sandbox, type CommandHandle, type EntryInfo } from 'e2b';
import WebSocket, { WebSocketServer } from 'ws';

export const WORKSPACE_ROOT = '/home/user/workspace';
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

export interface ActivePtyHandle {
  pid: number;
  kill: () => Promise<boolean>;
}

export interface WorkspaceSession {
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

const sessions = new Map<string, WorkspaceSession>();
const persistedIndex = new Map<string, PersistedSessionEntry>();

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

loadPersistedIndex();

export class HttpStatusError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function getE2bApiKey(): string {
  return process.env.E2B_API_KEY?.trim() || '';
}

export function getWorkspaceConfigInfo() {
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

export function resolveWorkspacePath(rawPath: string): string {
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

export function shellQuote(arg: string): string {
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

export async function runSandboxCommand(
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

export type SupportedRuntimeId =
  | 'python'
  | 'nodejs'
  | 'typescript'
  | 'go'
  | 'rust'
  | 'zig'
  | 'futhark'
  | 'c';

export type PackageManagerId = 'pip' | 'uv' | 'npm' | 'cargo' | 'go' | 'nix';

export interface WorkspaceRuntimeEntry {
  id: string;
  label: string;
  description: string;
  packageManager: PackageManagerId | null;
  installed: boolean;
  version: string | null;
  isDefault: boolean;
}

export interface NixSearchResult {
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

export const RUNTIME_PATH_PREFIX =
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
    probeCmd: 'gcc --version 2>/dev/null | head -n 1 || clang --version 2>/dev/null | head -n 1',
  },
];

const SAFE_PACKAGE_REGEX = /^[a-zA-Z0-9._/@>=<~^!:\[\],+-]{1,160}$/;
const SAFE_NIX_ATTR_REGEX = /^[a-zA-Z0-9._+-]{1,128}$/;
const SAFE_PYTHON_VER_REGEX = /^(?:cpython-|pypy-)?[0-9]+(?:\.[0-9]+){0,2}(?:[a-z0-9._-]*)?$/i;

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

export async function createOrResumeWorkspace(opts?: {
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

export async function getOrAwakeSession(
  workspaceId: string,
): Promise<WorkspaceSession> {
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

export async function getWorkspaceStatus(workspaceId: string) {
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

export async function pauseWorkspace(workspaceId: string) {
  const session = await getOrAwakeSession(workspaceId);
  await session.sandbox.setPausedRetention(PAUSED_RETENTION_MS).catch(() => undefined);
  await session.sandbox.pause();
  session.status = 'paused';
  persistSessionRecord(session);
  return { status: 'paused' };
}

export async function terminateWorkspace(workspaceId: string) {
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

export async function listWorkspaceFiles(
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

export async function readWorkspaceFile(workspaceId: string, filePath: string) {
  const session = await getOrAwakeSession(workspaceId);
  const resolved = resolveWorkspacePath(filePath);
  const content = await session.sandbox.files.read(resolved, {
    format: 'text',
  });
  return { path: resolved, content };
}

export async function writeWorkspaceFile(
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

export async function deleteWorkspaceFile(
  workspaceId: string,
  filePath: string,
) {
  const session = await getOrAwakeSession(workspaceId);
  const resolved = resolveWorkspacePath(filePath);
  if (resolved === WORKSPACE_ROOT) {
    throw new HttpStatusError(400, 'Cannot delete workspace root directory.');
  }
  await session.sandbox.files.remove(resolved);
  return { success: true };
}

export async function createWorkspaceDirectory(
  workspaceId: string,
  dirPath: string,
) {
  const session = await getOrAwakeSession(workspaceId);
  const resolved = resolveWorkspacePath(dirPath);
  await session.sandbox.files.makeDir(resolved);
  return { success: true };
}

export async function moveWorkspaceEntry(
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

export async function getWorkspacePreviewUrl(
  workspaceId: string,
  port = 3000,
) {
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

export async function detectOpenWorkspacePorts(workspaceId: string) {
  const session = await getOrAwakeSession(workspaceId);
  const cmd =
    "sh -lc 'ss -tlnH 2>/dev/null || netstat -tln 2>/dev/null || true'";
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

export async function compileWorkspaceTarget(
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

export async function listWorkspaceRuntimes(workspaceId: string): Promise<{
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

export async function installPythonVersion(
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
  if (!version || version.length > 32 || version.startsWith('-') || !SAFE_PYTHON_VER_REGEX.test(version)) {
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

export async function installNixPackages(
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
    throw new HttpStatusError(400, 'Provide at least one Nixpkgs package or language name.');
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

export async function searchNixPackages(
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

export async function installWorkspaceRuntime(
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

export async function installWorkspacePackages(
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
      throw new HttpStatusError(
        400,
        `Invalid package specifier "${pkg}".`,
      );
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

export async function runWorkspaceCommand(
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

export async function handlePreviewHttpProxy(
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

export function attachWorkspaceWebSockets(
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

  const terminalMatch = pathname.match(
    /^\/ws\/workspaces\/([^/]+)\/terminal$/,
  );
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
    const tail = rawUrl.replace(
      new RegExp(`^/preview-proxy/[^/]+/${previewWsMatch[2]}`),
      '',
    ) || '/';
    wss.handleUpgrade(request, socket, head, (ws) => {
      void handlePreviewWsProxy(ws, workspaceId, port, tail, request.headers);
    });
    return true;
  }

  const appWsMatch = pathname.match(/^\/apps\/([a-z0-9][a-z0-9-]{1,48}[a-z0-9])(\/.*)?$/i);
  if (appWsMatch?.[1] && resolveAppUpgrade) {
    const slug = appWsMatch[1].toLowerCase();
    const resolved = resolveAppUpgrade(slug, request);
    if (resolved) {
      const tail = rawUrl.replace(new RegExp(`^/apps/${appWsMatch[1]}`, 'i'), '') || '/';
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

const MAX_RUN_BUFFER_CHARS = 200_000;
const activeRuns = new Map<string, ActiveRunState>();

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
  const handle = await session.sandbox.commands.run(`bash -lc ${shellQuote(wrappedCommand)}`, {
    cwd: WORKSPACE_ROOT,
    timeoutMs: 0,
    background: true,
    onStdout: (data) => {
      appendRunOutput(state, 'stdout', data);
    },
    onStderr: (data) => {
      appendRunOutput(state, 'stderr', data);
    },
  });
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
    const start = Number.isFinite(offset) ? Math.max(0, Math.trunc(offset) - base) : 0;
    const replay = state.buffer.slice(Math.min(start, state.buffer.length));
    if (replay && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'stdout', data: replay, cursor: state.bufferTotal }));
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
          const offset =
            typeof parsed.offset === 'number' ? parsed.offset : 0;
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
