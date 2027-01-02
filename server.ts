import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import http, { type IncomingMessage } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import posixPath from 'node:path/posix';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Readable, type Duplex } from 'node:stream';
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
import Redis from 'ioredis';

dotenv.config({ path: '.env.local', override: true });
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
const IDE_STATE_DB_FILE = path.resolve(
  process.cwd(),
  '.workspace-ide.db',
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
  buffer: string;
  listeners: Set<WebSocket>;
  handle: CommandHandle | null;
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

interface PersistedEditorState {
  tabs?: Array<{ id: string; type: string; fileName?: string; title?: string }>;
  activeTabId?: string;
  activeFileName?: string;
  previewPort?: number;
  previewSourceMode?: string;
  cursorByFile?: Record<string, { start: number; end: number }>;
  scrollByFile?: Record<string, number>;
  updatedAt?: number;
}

interface PersistedPackageManifest {
  pip: string[];
  uv: string[];
  npm: string[];
  cargo: string[];
  go: string[];
  nix: string[];
  pythonVersions: string[];
  runtimes: string[];
  updatedAt: number;
}

interface PersistedSessionEntry {
  sandboxId: string;
  templateId: string;
  createdAt: number;
  status: string;
  appId?: string;
  label?: string;
  lastOpenedAt?: number;
  editorState?: PersistedEditorState;
  packages?: PersistedPackageManifest;
}

interface RunOutputSegment {
  kind: 'stdout' | 'stderr';
  data: string;
  start: number;
  end: number;
}

interface ActiveRunState {
  command: string;
  handle: CommandHandle;
  buffer: string;
  bufferTotal: number;
  segments: RunOutputSegment[];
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
}

const NON_HTTP_PREVIEW_PORTS = new Set<number>([
  22, 25, 53, 111, 137, 138, 139, 445, 587, 993, 995, 3306, 5432, 6379, 27017,
  49982, 49983,
]);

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

const VALID_SESSION_STATUSES = new Set<WorkspaceSession['status']>([
  'ready',
  'paused',
  'running',
  'terminated',
]);

let persistedIndexLoadedCleanly = true;
let deploymentsIndexLoadedCleanly = true;
let sessionWriteChain: Promise<void> = Promise.resolve();
let sessionWritePending = false;
let deploymentWriteChain: Promise<void> = Promise.resolve();
let deploymentWritePending = false;

class HttpStatusError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function sanitizePackageManifest(
  raw: unknown,
): PersistedPackageManifest | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const arr = (val: unknown): string[] =>
    Array.isArray(val)
      ? Array.from(
          new Set(
            val
              .filter((x): x is string => typeof x === 'string')
              .map((x) => x.trim())
              .filter(Boolean),
          ),
        ).slice(0, 500)
      : [];
  return {
    pip: arr(r.pip),
    uv: arr(r.uv),
    npm: arr(r.npm),
    cargo: arr(r.cargo),
    go: arr(r.go),
    nix: arr(r.nix),
    pythonVersions: arr(r.pythonVersions),
    runtimes: arr(r.runtimes),
    updatedAt:
      typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt)
        ? r.updatedAt
        : Date.now(),
  };
}

function emptyPackageManifest(): PersistedPackageManifest {
  return {
    pip: [],
    uv: [],
    npm: [],
    cargo: [],
    go: [],
    nix: [],
    pythonVersions: [],
    runtimes: [],
    updatedAt: Date.now(),
  };
}

function sanitizeEditorState(raw: unknown): PersistedEditorState | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const state: PersistedEditorState = {
    updatedAt:
      typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt)
        ? r.updatedAt
        : Date.now(),
  };
  const prioritizedFiles = new Set<string>();
  if (Array.isArray(r.tabs)) {
    const seenTabIds = new Set<string>();
    const rawTabs = r.tabs
      .filter((t): t is Record<string, unknown> => !!t && typeof t === 'object')
      .map((t) => {
        const id = typeof t.id === 'string' && t.id.length > 0 && t.id.length <= 512 ? t.id : '';
        const type =
          typeof t.type === 'string' && t.type.length > 0 && t.type.length <= 64
            ? t.type
            : 'editor';
        const fileName =
          typeof t.fileName === 'string' && t.fileName.length > 0 && t.fileName.length <= 1024
            ? t.fileName
            : undefined;
        const title =
          typeof t.title === 'string' && t.title.length > 0 && t.title.length <= 240
            ? t.title
            : undefined;
        return { id, type, fileName, title };
      })
      .filter((t) => {
        if (!t.id || seenTabIds.has(t.id)) return false;
        seenTabIds.add(t.id);
        return true;
      });

    const requestedActiveId =
      typeof r.activeTabId === 'string' && r.activeTabId.length > 0 && r.activeTabId.length <= 512
        ? r.activeTabId
        : undefined;
    let keptTabs = rawTabs.slice(0, 100);
    if (
      requestedActiveId &&
      rawTabs.some((t) => t.id === requestedActiveId) &&
      !keptTabs.some((t) => t.id === requestedActiveId)
    ) {
      const activeEntry = rawTabs.find((t) => t.id === requestedActiveId);
      if (activeEntry) {
        keptTabs = [...keptTabs.slice(0, 99), activeEntry];
      }
    }
    state.tabs = keptTabs;
    for (const tab of keptTabs) {
      if (tab.fileName) prioritizedFiles.add(tab.fileName);
    }
  }
  if (
    typeof r.activeTabId === 'string' &&
    r.activeTabId.length > 0 &&
    r.activeTabId.length <= 512
  ) {
    if (!state.tabs || state.tabs.length === 0 || state.tabs.some((t) => t.id === r.activeTabId)) {
      state.activeTabId = r.activeTabId;
    } else {
      state.activeTabId = state.tabs[0]?.id;
    }
  }
  if (
    typeof r.activeFileName === 'string' &&
    r.activeFileName.length > 0 &&
    r.activeFileName.length <= 1024
  ) {
    state.activeFileName = r.activeFileName;
    prioritizedFiles.add(r.activeFileName);
  }
  if (
    typeof r.previewPort === 'number' &&
    Number.isFinite(r.previewPort) &&
    r.previewPort > 0 &&
    r.previewPort <= 65535 &&
    !NON_HTTP_PREVIEW_PORTS.has(Math.trunc(r.previewPort))
  ) {
    state.previewPort = Math.trunc(r.previewPort);
  }
  if (typeof r.previewSourceMode === 'string' && r.previewSourceMode.length <= 32) {
    state.previewSourceMode = r.previewSourceMode;
  }
  if (
    r.cursorByFile &&
    typeof r.cursorByFile === 'object' &&
    !Array.isArray(r.cursorByFile)
  ) {
    const out: Record<string, { start: number; end: number }> = {};
    const entries = Object.entries(r.cursorByFile as Record<string, unknown>)
      .filter(([k]) => k.length > 0 && k.length <= 1024)
      .sort(([a], [b]) => {
        const aPrio = prioritizedFiles.has(a) ? 0 : 1;
        const bPrio = prioritizedFiles.has(b) ? 0 : 1;
        return aPrio - bPrio;
      })
      .slice(0, 250);
    for (const [k, v] of entries) {
      if (v && typeof v === 'object') {
        const c = v as { start?: unknown; end?: unknown };
        if (
          typeof c.start === 'number' &&
          typeof c.end === 'number' &&
          Number.isFinite(c.start) &&
          Number.isFinite(c.end)
        ) {
          const a = Math.max(0, Math.trunc(c.start));
          const b = Math.max(0, Math.trunc(c.end));
          out[k] = {
            start: Math.min(a, b),
            end: Math.max(a, b),
          };
        }
      }
    }
    state.cursorByFile = out;
  }
  if (
    r.scrollByFile &&
    typeof r.scrollByFile === 'object' &&
    !Array.isArray(r.scrollByFile)
  ) {
    const out: Record<string, number> = {};
    const entries = Object.entries(r.scrollByFile as Record<string, unknown>)
      .filter(([k]) => k.length > 0 && k.length <= 1024)
      .sort(([a], [b]) => {
        const aPrio = prioritizedFiles.has(a) ? 0 : 1;
        const bPrio = prioritizedFiles.has(b) ? 0 : 1;
        return aPrio - bPrio;
      })
      .slice(0, 250);
    for (const [k, v] of entries) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
        out[k] = Math.round(v);
      }
    }
    state.scrollByFile = out;
  }
  return state;
}

function loadPersistedIndex(): void {
  try {
    if (!fs.existsSync(SESSION_INDEX_FILE)) return;
    const raw = fs.readFileSync(SESSION_INDEX_FILE, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      persistedIndexLoadedCleanly = false;
      console.error('Invalid workspace session index format; refusing to overwrite existing file.');
      return;
    }
    for (const [key, val] of Object.entries(parsed)) {
      if (
        val &&
        typeof val === 'object' &&
        typeof (val as { sandboxId?: unknown }).sandboxId === 'string'
      ) {
        const entry = val as PersistedSessionEntry;
        const rawStatus =
          typeof entry.status === 'string' ? entry.status.trim() : 'paused';
        const status: WorkspaceSession['status'] = VALID_SESSION_STATUSES.has(
          rawStatus as WorkspaceSession['status'],
        )
          ? (rawStatus as WorkspaceSession['status'])
          : 'paused';
        persistedIndex.set(key, {
          sandboxId: entry.sandboxId,
          templateId:
            typeof entry.templateId === 'string' && entry.templateId.trim()
              ? entry.templateId.trim()
              : DEFAULT_TEMPLATE,
          createdAt:
            typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt)
              ? entry.createdAt
              : Date.now(),
          status,
          appId:
            typeof entry.appId === 'string' && entry.appId.trim()
              ? entry.appId.trim()
              : undefined,
          label:
            typeof entry.label === 'string' && entry.label.trim()
              ? entry.label.trim()
              : undefined,
          lastOpenedAt:
            typeof entry.lastOpenedAt === 'number' &&
            Number.isFinite(entry.lastOpenedAt)
              ? entry.lastOpenedAt
              : undefined,
          editorState: sanitizeEditorState(entry.editorState),
          packages: sanitizePackageManifest(entry.packages),
        });
      }
    }
  } catch (err) {
    persistedIndexLoadedCleanly = false;
    console.error('Failed to load workspace session index:', err);
  }
}

async function flushPersistedIndexNow(): Promise<void> {
  if (!persistedIndexLoadedCleanly) {
    return;
  }
  const obj: Record<string, PersistedSessionEntry> = {};
  for (const [k, v] of persistedIndex.entries()) {
    obj[k] = v;
  }
  const payload = JSON.stringify(obj, null, 2);
  const tmpFile = `${SESSION_INDEX_FILE}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    await fs.promises.writeFile(tmpFile, payload, 'utf-8');
    await fs.promises.rename(tmpFile, SESSION_INDEX_FILE);
  } catch (err) {
    console.error('Failed to persist workspace session index:', err);
    await fs.promises.unlink(tmpFile).catch(() => undefined);
  }
}

function savePersistedIndex(): void {
  if (!persistedIndexLoadedCleanly || sessionWritePending) return;
  sessionWritePending = true;
  sessionWriteChain = sessionWriteChain.then(async () => {
    sessionWritePending = false;
    await flushPersistedIndexNow();
  });
}

function loadDeploymentsIndex(): void {
  try {
    if (!fs.existsSync(DEPLOYMENTS_INDEX_FILE)) return;
    const raw = fs.readFileSync(DEPLOYMENTS_INDEX_FILE, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      deploymentsIndexLoadedCleanly = false;
      console.error('Invalid deployments index format; refusing to overwrite existing file.');
      return;
    }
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
  } catch (err) {
    deploymentsIndexLoadedCleanly = false;
    console.error('Failed to load workspace deployments index:', err);
  }
}

async function flushDeploymentsIndexNow(): Promise<void> {
  if (!deploymentsIndexLoadedCleanly) {
    return;
  }
  const list = Array.from(deploymentsById.values()).sort((a, b) => {
    const aLive = a.status === 'Live' ? 1 : 0;
    const bLive = b.status === 'Live' ? 1 : 0;
    if (aLive !== bLive) return bLive - aLive;
    return b.publishedAt - a.publishedAt;
  });
  const kept = list.slice(0, 100);
  if (deploymentsById.size > kept.length) {
    const keptIds = new Set(kept.map((d) => d.id));
    for (const id of deploymentsById.keys()) {
      if (!keptIds.has(id)) {
        deploymentsById.delete(id);
      }
    }
  }
  const payload = JSON.stringify(kept, null, 2);
  const tmpFile = `${DEPLOYMENTS_INDEX_FILE}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    await fs.promises.writeFile(tmpFile, payload, 'utf-8');
    await fs.promises.rename(tmpFile, DEPLOYMENTS_INDEX_FILE);
  } catch (err) {
    console.error('Failed to persist workspace deployments index:', err);
    await fs.promises.unlink(tmpFile).catch(() => undefined);
  }
}

function saveDeploymentsIndex(): void {
  if (!deploymentsIndexLoadedCleanly || deploymentWritePending) return;
  deploymentWritePending = true;
  deploymentWriteChain = deploymentWriteChain.then(async () => {
    deploymentWritePending = false;
    await flushDeploymentsIndexNow();
  });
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
      'Nincs konfigurálva a munkaterület háttérkulcs (E2B_API_KEY).',
    );
  }
  return key;
}

function resolveWorkspacePath(rawPath: string): string {
  if (!rawPath || !rawPath.trim()) return WORKSPACE_ROOT;
  if (rawPath.includes('\0')) {
    throw new HttpStatusError(400, 'Invalid file path.');
  }
  const candidate = rawPath.startsWith('/')
    ? rawPath
    : posixPath.join(WORKSPACE_ROOT, rawPath);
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

function classifySandboxError(err: unknown, defaultStatus = 502): HttpStatusError {
  if (err instanceof HttpStatusError) return err;
  const record =
    typeof err === 'object' && err !== null
      ? (err as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown })
      : {};
  const rawStatus =
    typeof record.status === 'number'
      ? record.status
      : typeof record.statusCode === 'number'
        ? record.statusCode
        : undefined;
  const msg = err instanceof Error ? err.message : String(record.message || 'Sandbox error.');
  const lower = msg.toLowerCase();
  if (rawStatus === 404 || lower.includes('not found') || lower.includes('404')) {
    return new HttpStatusError(404, msg);
  }
  if (rawStatus === 401 || lower.includes('unauthorized') || lower.includes('invalid api key')) {
    return new HttpStatusError(401, msg);
  }
  if (rawStatus === 403 || lower.includes('forbidden')) {
    return new HttpStatusError(403, msg);
  }
  if (rawStatus === 429 || lower.includes('rate limit') || lower.includes('429')) {
    return new HttpStatusError(429, msg);
  }
  if (rawStatus && rawStatus >= 400 && rawStatus < 600) {
    return new HttpStatusError(rawStatus, msg);
  }
  if (lower.includes('timeout') || lower.includes('econnreset') || lower.includes('enotfound') || lower.includes('fetch failed')) {
    return new HttpStatusError(503, msg);
  }
  return new HttpStatusError(defaultStatus, msg);
}

function isMissingOrInvalidSandboxError(err: unknown): boolean {
  const classified = classifySandboxError(err);
  const msg = classified.message.toLowerCase();
  return (
    classified.status === 404 ||
    classified.status === 400 ||
    msg.includes('not found') ||
    msg.includes('invalid sandbox') ||
    msg.includes('invalid id') ||
    msg.includes('malformed') ||
    msg.includes('does not exist') ||
    msg.includes('no longer exists') ||
    msg.includes('expired') ||
    msg.includes('terminated')
  );
}

function looksLikeUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    value.trim(),
  );
}

const inFlightCreateById = new Map<string, Promise<Awaited<ReturnType<typeof createOrResumeWorkspaceInner>>>>();
const inFlightCreateByAppId = new Map<string, Promise<Awaited<ReturnType<typeof createOrResumeWorkspaceInner>>>>();
const inFlightAwakeByWorkspaceId = new Map<string, Promise<WorkspaceSession>>();
const inFlightRunByWorkspaceId = new Map<string, Promise<void>>();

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
  } catch (timeoutErr) {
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
    } catch (reconnectErr) {
      const classified = classifySandboxError(reconnectErr);
      if (classified.status === 404) {
        session.status = 'terminated';
        persistSessionRecord(session);
      } else {
        console.error('Failed to renew sandbox timeout or reconnect:', timeoutErr, reconnectErr);
      }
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

const DEVICE_BRIDGE_ROOT = '/home/user/workspace/.device_bridge';
const DEVICE_BRIDGE_RPC_DIR = '/tmp/.device_rpc';

const RUNTIME_PATH_PREFIX =
  'export PATH="$HOME/.venv/bin:$HOME/.local/bin:$HOME/.nix-profile/bin:/nix/var/nix/profiles/default/bin:$HOME/.cargo/bin:/usr/local/go/bin:/usr/local/zig:/usr/local/futhark/bin:$PATH"; if [ -d "$HOME/.venv/bin" ]; then export VIRTUAL_ENV="$HOME/.venv"; fi; export PYTHONPATH="/home/user/workspace/.device_bridge${PYTHONPATH:+:$PYTHONPATH}"; export DEVICE_BRIDGE_DIR="/tmp/.device_rpc"; if [ -f /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh ]; then . /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh >/dev/null 2>&1 || true; elif [ -f "$HOME/.nix-profile/etc/profile.d/nix.sh" ]; then . "$HOME/.nix-profile/etc/profile.d/nix.sh" >/dev/null 2>&1 || true; fi;';

const ENSURE_SHELL_PROFILE_SNIPPET = [
  'for rc in "$HOME/.bashrc" "$HOME/.profile"; do',
  '  touch "$rc"',
  '  if ! grep -q "WORKSPACE_IDE_PATHS_V3" "$rc" 2>/dev/null || ! sh -n "$rc" >/dev/null 2>&1; then',
  "    awk '",
  '      /^# >>> WORKSPACE_IDE_ENV >>>$/ { skip=1; next }',
  '      /^# <<< WORKSPACE_IDE_ENV <<<$/ { skip=0; next }',
  '      skip { next }',
  '      /^export WORKSPACE_ENV_AUTO_V2=1$/ { in_env=1; next }',
  '      /^WORKSPACE_SYNC_ENV\\(\\)/ { in_env=1; next }',
  '      in_env && /^case ";\\$\\{PROMPT_COMMAND:-\\};" in/ { in_env=0; next }',
  '      in_env { next }',
  '      /^export WORKSPACE_IDE_PATHS(_V2)?=1$/ { next }',
  '      /^export PATH="\\$HOME\\/(\\.venv|\\.local)\\/bin:/ { next }',
  '      /^\\[ -d "\\$HOME\\/\\.venv\\/bin" \\] && export VIRTUAL_ENV=/ { next }',
  '      /^\\[ -f \\/nix\\/var\\/nix\\/profiles\\/default\\/etc\\/profile\\.d\\/nix-daemon\\.sh \\]/ { next }',
  '      /^\\[ -f "\\$HOME\\/\\.nix-profile\\/etc\\/profile\\.d\\/nix\\.sh" \\]/ { next }',
  '      /^export PYTHONPATH="\\/home\\/user\\/workspace\\/\\.device_bridge/ { next }',
  '      /^export DEVICE_BRIDGE_DIR="\\/tmp\\/\\.device_rpc"$/ { next }',
  '      { print }',
  '    \' "$rc" > "$rc.ws_tmp" && mv "$rc.ws_tmp" "$rc" || true',
  '    printf "%s\\n" \\',
  '      "# >>> WORKSPACE_IDE_ENV >>>" \\',
  '      "export WORKSPACE_IDE_PATHS_V3=1" \\',
  '      "export PATH=\\"\\$HOME/.venv/bin:\\$HOME/.local/bin:\\$HOME/.nix-profile/bin:/nix/var/nix/profiles/default/bin:\\$HOME/.cargo/bin:/usr/local/go/bin:/usr/local/zig:/usr/local/futhark/bin:\\$PATH\\"" \\',
  '      "if [ -d \\"\\$HOME/.venv/bin\\" ]; then export VIRTUAL_ENV=\\"\\$HOME/.venv\\"; fi" \\',
  '      "[ -f /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh ] && . /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh >/dev/null 2>&1 || true" \\',
  '      "[ -f \\"\\$HOME/.nix-profile/etc/profile.d/nix.sh\\" ] && . \\"\\$HOME/.nix-profile/etc/profile.d/nix.sh\\" >/dev/null 2>&1 || true" \\',
  '      "export PYTHONPATH=\\"/home/user/workspace/.device_bridge\\${PYTHONPATH:+:\\$PYTHONPATH}\\"" \\',
  '      "export DEVICE_BRIDGE_DIR=\\"/tmp/.device_rpc\\"" \\',
  '      "export WORKSPACE_ENV_AUTO_V3=1" \\',
  '      "WORKSPACE_SYNC_ENV() { local f=/home/user/workspace/.env; if [ -f \\"\\$f\\" ]; then local m; m=\\$(stat -c \'%Y:%s\' \\"\\$f\\" 2>/dev/null || wc -c < \\"\\$f\\" 2>/dev/null || echo 1); if [ \\"\\$m\\" != \\"\\${_WS_ENV_STAMP:-}\\" ]; then _WS_ENV_STAMP=\\"\\$m\\"; set -a; . \\"\\$f\\" >/dev/null 2>&1 || true; set +a; fi; elif [ -n \\"\\${_WS_ENV_STAMP:-}\\" ]; then _WS_ENV_STAMP=\\"\\"; fi; }" \\',
  '      "WORKSPACE_SYNC_ENV" \\',
  '      "case \\";\\${PROMPT_COMMAND:-};\\" in *WORKSPACE_SYNC_ENV*) ;; *) PROMPT_COMMAND=\\"WORKSPACE_SYNC_ENV\\${PROMPT_COMMAND:+;\\$PROMPT_COMMAND}\\";; esac" \\',
  '      "# <<< WORKSPACE_IDE_ENV <<<" >> "$rc"',
  '  fi',
  'done;',
].join('\n');

const ENSURE_UV_SNIPPET =
  'if ! command -v uv >/dev/null 2>&1 && command -v curl >/dev/null 2>&1; then (curl -LsSf https://astral.sh/uv/install.sh | sh) >/dev/null 2>&1 || true; export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"; fi;';

const ENSURE_PYTHON_VENV_SNIPPET =
  'WS_VENV="$HOME/.venv"; if [ ! -x "$WS_VENV/bin/python3" ]; then if command -v uv >/dev/null 2>&1; then uv venv --seed "$WS_VENV" >/dev/null 2>&1 || uv venv "$WS_VENV" >/dev/null 2>&1 || true; fi; if [ ! -x "$WS_VENV/bin/python3" ] && command -v python3 >/dev/null 2>&1; then python3 -m venv "$WS_VENV" >/dev/null 2>&1 || python3 -m venv --without-pip "$WS_VENV" >/dev/null 2>&1 || true; fi; fi; if [ -x "$WS_VENV/bin/python3" ]; then if ! "$WS_VENV/bin/python3" -m pip --version >/dev/null 2>&1; then "$WS_VENV/bin/python3" -m ensurepip --upgrade >/dev/null 2>&1 || true; fi; export VIRTUAL_ENV="$WS_VENV"; export PATH="$WS_VENV/bin:$PATH"; fi;';

const ANSI_CONTROL_REGEX = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;

function stripAnsiText(input: string): string {
  return input
    .replace(ANSI_CONTROL_REGEX, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
}

const ENSURE_NIX_SNIPPET = [
  'SUDO=""; if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi;',
  'if ! command -v nix >/dev/null 2>&1 && [ ! -x /nix/var/nix/profiles/default/bin/nix ] && [ ! -x "$HOME/.nix-profile/bin/nix" ]; then',
  '  if command -v curl >/dev/null 2>&1; then',
  '    if ! (curl --proto "=https" --tlsv1.2 -sSf -L https://install.determinate.systems/nix | sh -s -- install linux --init none --no-confirm) >/tmp/ws-nix-install.log 2>&1; then',
  '      if ! ($SUDO mkdir -p /nix && $SUDO chown -R "$(id -u):$(id -g)" /nix && curl -sSfL https://nixos.org/nix/install | sh -s -- --no-daemon --yes) >>/tmp/ws-nix-install.log 2>&1; then',
  '        cat /tmp/ws-nix-install.log >&2; exit 1;',
  '      fi;',
  '    fi;',
  '  else',
  '    echo "curl is required to install Nix" >&2; exit 1;',
  '  fi;',
  'fi;',
  'mkdir -p "$HOME/.config/nix";',
  'if ! grep -q "experimental-features" "$HOME/.config/nix/nix.conf" 2>/dev/null; then echo "experimental-features = nix-command flakes" >> "$HOME/.config/nix/nix.conf"; fi;',
  'if [ -d /etc/nix ] || $SUDO mkdir -p /etc/nix >/dev/null 2>&1; then if ! grep -q "experimental-features" /etc/nix/nix.conf 2>/dev/null; then echo "experimental-features = nix-command flakes" | $SUDO tee -a /etc/nix/nix.conf >/dev/null 2>&1 || true; fi; fi;',
  'if [ -f /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh ]; then . /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh >/dev/null 2>&1 || true; elif [ -f "$HOME/.nix-profile/etc/profile.d/nix.sh" ]; then . "$HOME/.nix-profile/etc/profile.d/nix.sh" >/dev/null 2>&1 || true; fi;',
  'export PATH="$HOME/.nix-profile/bin:/nix/var/nix/profiles/default/bin:$PATH";',
  'if [ -x /nix/var/nix/profiles/default/bin/nix-daemon ] || command -v nix-daemon >/dev/null 2>&1; then',
  '  NIX_DAEMON_BIN=$(command -v nix-daemon 2>/dev/null || echo /nix/var/nix/profiles/default/bin/nix-daemon);',
  '  if [ ! -S /nix/var/nix/daemon-socket/socket ]; then',
  '    $SUDO sh -c "nohup \'$NIX_DAEMON_BIN\' >/tmp/nix-daemon.log 2>&1 </dev/null &" >/dev/null 2>&1 || true;',
  '    _nw=0; while [ ! -S /nix/var/nix/daemon-socket/socket ] && [ "$_nw" -lt 20 ]; do sleep 0.25; _nw=$((_nw + 1)); done;',
  '  fi;',
  'fi;',
].join(' ');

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

const DEVICE_BRIDGE_PYTHON_SOURCE = `import base64
import json
import mimetypes
import os
import sys
import time
import types
import uuid


class DeviceBridgeError(RuntimeError):
    pass


def _rpc_dir():
    d = os.environ.get("DEVICE_BRIDGE_DIR") or "/tmp/.device_rpc"
    os.makedirs(d, exist_ok=True)
    return d


def _rpc(module, method, args=None, timeout_sec=60.0):
    rpc_dir = _rpc_dir()
    req_id = str(uuid.uuid4())
    req_tmp = os.path.join(rpc_dir, req_id + ".req.tmp")
    req_path = os.path.join(rpc_dir, req_id + ".req.json")
    res_path = os.path.join(rpc_dir, req_id + ".res.json")
    payload = {
        "id": req_id,
        "module": module,
        "method": method,
        "args": args or {},
        "created_at": time.time(),
    }
    with open(req_tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f)
    os.replace(req_tmp, req_path)

    deadline = time.monotonic() + float(timeout_sec)
    try:
        while time.monotonic() < deadline:
            if os.path.exists(res_path):
                with open(res_path, "r", encoding="utf-8") as f:
                    data = json.load(f)
                if not data.get("ok"):
                    raise DeviceBridgeError(str(data.get("error") or "Device bridge RPC failed"))
                return data.get("result")
            time.sleep(0.05)
        raise TimeoutError(
            "No connected browser device bridge responded within " + str(timeout_sec) + "s"
        )
    finally:
        for p in (req_tmp, req_path, res_path):
            try:
                if os.path.exists(p):
                    os.remove(p)
            except OSError:
                pass


def _resolve_media_src(src, default_mime="application/octet-stream", max_bytes=10485760):
    if not isinstance(src, str) or not src.strip():
        raise DeviceBridgeError("Media source string is required")
    trimmed = src.strip()
    if trimmed.startswith(("http://", "https://", "data:", "blob:")):
        return trimmed
    candidate = trimmed if os.path.isabs(trimmed) else os.path.join(os.getcwd(), trimmed)
    if not os.path.isfile(candidate):
        raise DeviceBridgeError("File not found: " + trimmed)
    size = os.path.getsize(candidate)
    if size > max_bytes:
        raise DeviceBridgeError("Media file exceeds 10 MB limit: " + trimmed)
    mime, _ = mimetypes.guess_type(candidate)
    with open(candidate, "rb") as f:
        encoded = base64.b64encode(f.read()).decode("ascii")
    return "data:" + (mime or default_mime) + ";base64," + encoded


def _make_submodule(name, attrs):
    mod = types.ModuleType("device_bridge." + name)
    for k, v in attrs.items():
        setattr(mod, k, v)
    sys.modules["device_bridge." + name] = mod
    return mod


clipboard = _make_submodule(
    "clipboard",
    {
        "get": lambda: _rpc("clipboard", "get"),
        "set": lambda text: _rpc("clipboard", "set", {"text": str(text)}),
    },
)

device = _make_submodule(
    "device",
    {
        "info": lambda: _rpc("device", "info"),
    },
)

location = _make_submodule(
    "location",
    {
        "get": lambda enable_high_accuracy=True, timeout_ms=10000: _rpc(
            "location",
            "get",
            {
                "enableHighAccuracy": bool(enable_high_accuracy),
                "timeoutMs": int(timeout_ms),
            },
            timeout_sec=max(15.0, float(timeout_ms) / 1000.0 + 5.0),
        ),
    },
)

motion = _make_submodule(
    "motion",
    {
        "sample": lambda duration_ms=500: _rpc(
            "motion",
            "sample",
            {"durationMs": int(duration_ms)},
            timeout_sec=max(15.0, float(duration_ms) / 1000.0 + 10.0),
        ),
    },
)

contacts = _make_submodule(
    "contacts",
    {
        "pick": lambda multiple=False: _rpc(
            "contacts",
            "pick",
            {"multiple": bool(multiple)},
            timeout_sec=90.0,
        ),
    },
)

photos = _make_submodule(
    "photos",
    {
        "pick": lambda multiple=False, accept="image/*,video/*": _rpc(
            "photos",
            "pick",
            {"multiple": bool(multiple), "accept": str(accept)},
            timeout_sec=120.0,
        ),
    },
)

sound = _make_submodule(
    "sound",
    {
        "beep": lambda frequency=880, duration_ms=180: _rpc(
            "sound",
            "beep",
            {"frequency": float(frequency), "durationMs": int(duration_ms)},
        ),
        "speak": lambda text, lang="hu-HU": _rpc(
            "sound",
            "speak",
            {"text": str(text), "lang": str(lang)},
        ),
    },
)

notifications = _make_submodule(
    "notifications",
    {
        "send": lambda title, body="": _rpc(
            "notifications",
            "send",
            {"title": str(title), "body": str(body)},
        ),
    },
)

share = _make_submodule(
    "share",
    {
        "text": lambda text, title="": _rpc(
            "share",
            "text",
            {"text": str(text), "title": str(title)},
            timeout_sec=90.0,
        ),
        "url": lambda url, title="", text="": _rpc(
            "share",
            "url",
            {"url": str(url), "title": str(title), "text": str(text)},
            timeout_sec=90.0,
        ),
    },
)

bluetooth = _make_submodule(
    "bluetooth",
    {
        "request_device": lambda accept_all=True, filters=None, optional_services=None: _rpc(
            "bluetooth",
            "request_device",
            {
                "acceptAllDevices": bool(accept_all),
                "filters": filters,
                "optionalServices": optional_services or [],
            },
            timeout_sec=90.0,
        ),
    },
)

dialogs = _make_submodule(
    "dialogs",
    {
        "alert": lambda title, message="": _rpc(
            "dialogs",
            "alert",
            {"title": str(title), "message": str(message)},
            timeout_sec=120.0,
        ),
        "confirm": lambda title, message="": _rpc(
            "dialogs",
            "confirm",
            {"title": str(title), "message": str(message)},
            timeout_sec=120.0,
        ),
        "prompt": lambda title, message="", default_value="": _rpc(
            "dialogs",
            "prompt",
            {
                "title": str(title),
                "message": str(message),
                "defaultValue": str(default_value),
            },
            timeout_sec=120.0,
        ),
        "picker": lambda title, options, message="": _rpc(
            "dialogs",
            "picker",
            {
                "title": str(title),
                "options": [str(x) for x in options],
                "message": str(message),
            },
            timeout_sec=120.0,
        ),
    },
)

preview = _make_submodule(
    "preview",
    {
        "image": lambda src, title="Kép előnézet": _rpc(
            "preview",
            "image",
            {"src": _resolve_media_src(src, "image/png"), "title": str(title)},
            timeout_sec=120.0,
        ),
        "video": lambda src, title="Videó előnézet": _rpc(
            "preview",
            "video",
            {"src": _resolve_media_src(src, "video/mp4"), "title": str(title)},
            timeout_sec=120.0,
        ),
        "web": lambda url, title="Web előnézet": _rpc(
            "preview",
            "web",
            {"url": str(url), "title": str(title)},
            timeout_sec=120.0,
        ),
    },
)

shortcut = _make_submodule(
    "shortcut",
    {
        "args": lambda: json.loads(os.environ.get("SHORTCUT_ARGS") or "[]"),
        "input_files": lambda: json.loads(os.environ.get("SHORTCUT_INPUT_FILES") or "[]"),
    },
)
`;

async function ensureDeviceBridgeFiles(sandbox: Sandbox): Promise<void> {
  const pkgDir = posixPath.join(DEVICE_BRIDGE_ROOT, 'device_bridge');
  await sandbox.files.makeDir(pkgDir);
  await sandbox.files.makeDir(DEVICE_BRIDGE_RPC_DIR);
  await sandbox.files.write(
    posixPath.join(pkgDir, '__init__.py'),
    DEVICE_BRIDGE_PYTHON_SOURCE,
  );
}

async function ensureWorkspaceReady(
  sandbox: Sandbox,
  bootstrapPython = false,
): Promise<void> {
  await sandbox.files.makeDir(WORKSPACE_ROOT);
  await ensureDeviceBridgeFiles(sandbox).catch(() => undefined);

  const ensureDotenvCmd = [
    RUNTIME_PATH_PREFIX,
    ENSURE_SHELL_PROFILE_SNIPPET,
    ENSURE_PYTHON_VENV_SNIPPET,
    'if command -v python3 >/dev/null 2>&1 && ! python3 -c "import dotenv" >/dev/null 2>&1; then (if [ -x "$HOME/.venv/bin/python3" ]; then if "$HOME/.venv/bin/python3" -m pip --version >/dev/null 2>&1; then "$HOME/.venv/bin/python3" -m pip install -q python-dotenv; elif command -v uv >/dev/null 2>&1; then uv pip install -q --python "$HOME/.venv/bin/python3" python-dotenv; fi; fi || python3 -m pip install -q --user --break-system-packages python-dotenv || python3 -m pip install -q --user python-dotenv || python3 -m pip install -q --break-system-packages python-dotenv || python3 -m pip install -q python-dotenv || (command -v uv >/dev/null 2>&1 && (uv pip install --system --break-system-packages -q --python "$(command -v python3)" python-dotenv || uv pip install --system -q --python "$(command -v python3)" python-dotenv))) >/dev/null 2>&1 || true; fi',
    'if [ -f /home/user/workspace/package.json ] && command -v npm >/dev/null 2>&1 && [ ! -d /home/user/workspace/node_modules/dotenv ]; then npm install --no-audit --no-fund --silent dotenv >/dev/null 2>&1 || true; fi',
  ].join(' ');

  if (!bootstrapPython) {
    await runSandboxCommand(sandbox, `sh -c ${shellQuote(ensureDotenvCmd)}`, WORKSPACE_ROOT, 25_000).catch(
      () => undefined,
    );
    return;
  }

  const probeCmd = [
    RUNTIME_PATH_PREFIX,
    '[ -x "$HOME/.venv/bin/python3" ]',
    'command -v uv >/dev/null 2>&1',
    'python3 -c "import dotenv" >/dev/null 2>&1',
    'grep -q "WORKSPACE_IDE_PATHS_V3" "$HOME/.bashrc" 2>/dev/null',
    'grep -q "WORKSPACE_IDE_PATHS_V3" "$HOME/.profile" 2>/dev/null',
    'sh -n "$HOME/.profile" >/dev/null 2>&1',
  ].join(' && ');

  const probe = await runSandboxCommand(
    sandbox,
    `sh -c ${shellQuote(probeCmd)}`,
    WORKSPACE_ROOT,
    20_000,
  );
  if (probe.exitCode === 0) return;

  const bootstrapCmd = [
    RUNTIME_PATH_PREFIX,
    ENSURE_SHELL_PROFILE_SNIPPET,
    'SUDO=""; if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi',
    'if ! command -v python3 >/dev/null 2>&1; then if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.python3 nixpkgs.python3Packages.pip >/dev/null 2>&1 || true; elif command -v apt-get >/dev/null 2>&1; then $SUDO apt-get update -qq && $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3 python3-pip python3-venv >/dev/null 2>&1 || true; fi; fi',
    ENSURE_UV_SNIPPET.replace(/;$/, ''),
    ENSURE_PYTHON_VENV_SNIPPET.replace(/;$/, ''),
    'if command -v python3 >/dev/null 2>&1 && ! python3 -c "import dotenv" >/dev/null 2>&1; then (if [ -x "$HOME/.venv/bin/python3" ]; then if command -v uv >/dev/null 2>&1; then uv pip install -q --python "$HOME/.venv/bin/python3" python-dotenv; elif "$HOME/.venv/bin/python3" -m pip --version >/dev/null 2>&1; then "$HOME/.venv/bin/python3" -m pip install -q python-dotenv; fi; fi || python3 -m pip install -q --user --break-system-packages python-dotenv || python3 -m pip install -q --user python-dotenv || python3 -m pip install -q --break-system-packages python-dotenv || (command -v uv >/dev/null 2>&1 && (uv pip install --system --break-system-packages -q --python "$(command -v python3)" python-dotenv || uv pip install --system -q --python "$(command -v python3)" python-dotenv))) >/dev/null 2>&1 || true; fi',
    'if [ -f /home/user/workspace/package.json ] && command -v npm >/dev/null 2>&1 && [ ! -d /home/user/workspace/node_modules/dotenv ]; then npm install --no-audit --no-fund --silent dotenv >/dev/null 2>&1 || true; fi',
  ].join('\n');

  await runSandboxCommand(
    sandbox,
    `sh -c ${shellQuote(bootstrapCmd)}`,
    WORKSPACE_ROOT,
    180_000,
  );
}

function findLatestSessionForApp(
  appId: string,
): { workspaceId: string; entry: PersistedSessionEntry } | null {
  const target = appId.trim();
  if (!target) return null;
  let best: { workspaceId: string; entry: PersistedSessionEntry } | null = null;
  for (const [workspaceId, entry] of persistedIndex.entries()) {
    if (entry.appId !== target || entry.status === 'terminated') continue;
    const score = entry.lastOpenedAt ?? entry.createdAt ?? 0;
    const bestScore = best
      ? (best.entry.lastOpenedAt ?? best.entry.createdAt ?? 0)
      : -1;
    if (!best || score > bestScore) {
      best = { workspaceId, entry };
    }
  }
  return best;
}

function persistSessionRecord(
  session: WorkspaceSession,
  meta?: { appId?: string; label?: string; touchOpenedAt?: boolean },
): void {
  const prev = persistedIndex.get(session.workspaceId);
  persistedIndex.set(session.workspaceId, {
    ...prev,
    sandboxId: session.sandbox.sandboxId,
    templateId: session.templateId,
    createdAt: session.createdAt,
    status: session.status,
    appId: meta?.appId?.trim() || prev?.appId,
    label: meta?.label?.trim() || prev?.label,
    lastOpenedAt: meta?.touchOpenedAt ? Date.now() : (prev?.lastOpenedAt ?? Date.now()),
  });
  savePersistedIndex();
}

async function createOrResumeWorkspaceInner(opts?: {
  workspaceId?: string;
  template?: string;
  appId?: string;
  label?: string;
}): Promise<{
  workspace_id: string;
  sandbox_id: string;
  status: string;
  root_path: string;
  template_id: string;
  restored: boolean;
  default_runtime: string;
  editor_state?: PersistedEditorState;
  packages?: PersistedPackageManifest;
}> {
  const apiKey = requireE2bApiKey();
  const appId = opts?.appId?.trim() || undefined;
  const label = opts?.label?.trim() || undefined;
  let requestedId = opts?.workspaceId?.trim();
  const requestedTemplate = opts?.template?.trim() || DEFAULT_TEMPLATE;

  if (!requestedId && appId) {
    const matched = findLatestSessionForApp(appId);
    if (matched) {
      requestedId = matched.workspaceId;
    }
  }

  if (requestedId) {
    const existing = sessions.get(requestedId);
    if (existing) {
      if (existing.status === 'terminated') {
        throw new HttpStatusError(404, 'Workspace has been terminated.');
      }
      try {
        existing.sandbox = await Sandbox.connect(existing.sandbox.sandboxId, {
          apiKey,
          timeoutMs: DEFAULT_TIMEOUT_MS,
        });
        await configurePausedRetention(existing.sandbox);
        await ensureWorkspaceReady(existing.sandbox);
        existing.status = 'ready';
        existing.lastTimeoutRenewedAt = Date.now();
        persistSessionRecord(existing, { appId, label, touchOpenedAt: true });
        const saved = persistedIndex.get(existing.workspaceId);
        return {
          workspace_id: existing.workspaceId,
          sandbox_id: existing.sandbox.sandboxId,
          status: 'ready',
          root_path: WORKSPACE_ROOT,
          template_id: existing.templateId,
          restored: true,
          default_runtime: 'python',
          editor_state: saved?.editorState,
          packages: saved?.packages,
        };
      } catch (err) {
        const classified = classifySandboxError(err);
        if (isMissingOrInvalidSandboxError(err)) {
          sessions.delete(requestedId);
          const idxEntry = persistedIndex.get(requestedId);
          if (idxEntry) {
            idxEntry.status = 'terminated';
            savePersistedIndex();
          }
          throw new HttpStatusError(404, `Failed to resume workspace: ${classified.message}`);
        }
        throw classified;
      }
    }

    const indexed = persistedIndex.get(requestedId);
    if (indexed?.status === 'terminated') {
      throw new HttpStatusError(404, 'Workspace has been terminated.');
    }
    if (!indexed && looksLikeUuid(requestedId)) {
      throw new HttpStatusError(404, 'Workspace session not found.');
    }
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
      persistSessionRecord(session, { appId, label, touchOpenedAt: true });
      const saved = persistedIndex.get(requestedId);
      return {
        workspace_id: requestedId,
        sandbox_id: sandbox.sandboxId,
        status: 'ready',
        root_path: WORKSPACE_ROOT,
        template_id: session.templateId,
        restored: true,
        default_runtime: 'python',
        editor_state: saved?.editorState,
        packages: saved?.packages,
      };
    } catch (err) {
      const classified = classifySandboxError(err);
      if (isMissingOrInvalidSandboxError(err)) {
        if (indexed) {
          indexed.status = 'terminated';
          savePersistedIndex();
        }
        throw new HttpStatusError(404, `Workspace could not be resumed: ${classified.message}`);
      }
      throw classified;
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
      metadata: appId ? { workspace_id: workspaceId, app_id: appId } : { workspace_id: workspaceId },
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
        metadata: appId ? { workspace_id: workspaceId, app_id: appId } : { workspace_id: workspaceId },
      });
    } else {
      throw classifySandboxError(err, 502);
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
  persistSessionRecord(session, { appId, label, touchOpenedAt: true });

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

async function createOrResumeWorkspace(opts?: {
  workspaceId?: string;
  template?: string;
  appId?: string;
  label?: string;
}) {
  const idKey = opts?.workspaceId?.trim() || '';
  const appKey = opts?.appId?.trim() || '';
  const resolvedFromApp = !idKey && appKey ? findLatestSessionForApp(appKey)?.workspaceId : undefined;
  const effectiveIdKey = idKey || resolvedFromApp || '';

  if (effectiveIdKey) {
    const existingById = inFlightCreateById.get(effectiveIdKey);
    if (existingById) return existingById;
  }
  if (appKey) {
    const existingByApp = inFlightCreateByAppId.get(appKey);
    if (existingByApp) return existingByApp;
  }

  if (!effectiveIdKey && !appKey) {
    return createOrResumeWorkspaceInner(opts);
  }

  let promise: Promise<Awaited<ReturnType<typeof createOrResumeWorkspaceInner>>>;
  promise = createOrResumeWorkspaceInner(opts).finally(() => {
    if (effectiveIdKey && inFlightCreateById.get(effectiveIdKey) === promise) {
      inFlightCreateById.delete(effectiveIdKey);
    }
    if (appKey && inFlightCreateByAppId.get(appKey) === promise) {
      inFlightCreateByAppId.delete(appKey);
    }
  });

  if (effectiveIdKey) {
    inFlightCreateById.set(effectiveIdKey, promise);
  }
  if (appKey) {
    inFlightCreateByAppId.set(appKey, promise);
  }
  return promise;
}

function isWorkspaceSessionActive(
  session: WorkspaceSession | undefined | null,
): session is WorkspaceSession {
  return Boolean(
    session && (session.status === 'ready' || session.status === 'running'),
  );
}

async function getOrAwakeSession(workspaceId: string): Promise<WorkspaceSession> {
  const inflight = inFlightAwakeByWorkspaceId.get(workspaceId);
  if (inflight) return inflight;

  const task = (async (): Promise<WorkspaceSession> => {
    const apiKey = requireE2bApiKey();
    const existing = sessions.get(workspaceId);
    if (existing) {
      if (existing.status === 'terminated') {
        throw new HttpStatusError(404, 'Workspace has been terminated.');
      }
      if (existing.status === 'paused') {
        try {
          existing.sandbox = await Sandbox.connect(existing.sandbox.sandboxId, {
            apiKey,
            timeoutMs: DEFAULT_TIMEOUT_MS,
          });
        } catch (err) {
          const classified = classifySandboxError(err);
          if (isMissingOrInvalidSandboxError(err)) {
            sessions.delete(workspaceId);
            const indexed = persistedIndex.get(workspaceId);
            if (indexed) {
              indexed.status = 'terminated';
              savePersistedIndex();
            }
            throw new HttpStatusError(404, classified.message);
          }
          throw classified;
        }
        await configurePausedRetention(existing.sandbox);
        existing.status = 'ready';
        existing.lastTimeoutRenewedAt = Date.now();
        persistSessionRecord(existing);
      }
      await renewSessionTimeout(existing);
      return existing;
    }

    const indexed = persistedIndex.get(workspaceId);
    if (indexed?.status === 'terminated') {
      throw new HttpStatusError(404, 'Workspace has been terminated.');
    }
    if (!indexed && looksLikeUuid(workspaceId)) {
      throw new HttpStatusError(404, 'Workspace session not found.');
    }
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
    } catch (err) {
      const classified = classifySandboxError(err);
      if (isMissingOrInvalidSandboxError(err)) {
        if (indexed) {
          indexed.status = 'terminated';
          savePersistedIndex();
        }
        throw new HttpStatusError(404, classified.message);
      }
      throw classified;
    }
  })();

  inFlightAwakeByWorkspaceId.set(workspaceId, task);
  try {
    return await task;
  } finally {
    if (inFlightAwakeByWorkspaceId.get(workspaceId) === task) {
      inFlightAwakeByWorkspaceId.delete(workspaceId);
    }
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
    if (isMissingOrInvalidSandboxError(err)) {
      sessions.delete(workspaceId);
      if (indexed) {
        indexed.status = 'terminated';
        savePersistedIndex();
      }
      throw new HttpStatusError(404, 'Workspace sandbox no longer exists.');
    }
    throw classifySandboxError(err, 502);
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

function isNotFoundOrTerminatedSandboxError(err: unknown): boolean {
  if (err instanceof HttpStatusError && err.status === 404) {
    return true;
  }
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    msg.includes('404') ||
    msg.includes('not found') ||
    msg.includes('terminated') ||
    msg.includes('expired') ||
    msg.includes('no longer exists')
  );
}

async function terminateWorkspace(workspaceId: string) {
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

  let session: WorkspaceSession | null = null;
  try {
    session = await getOrAwakeSession(workspaceId);
  } catch (err) {
    if (!isNotFoundOrTerminatedSandboxError(err)) {
      throw err;
    }
  }

  if (session) {
    for (const [ptyId, pty] of session.activePtys.entries()) {
      try {
        await pty.kill();
      } catch {
      }
      session.activePtys.delete(ptyId);
    }
    try {
      await session.sandbox.kill();
    } catch (err) {
      if (!isNotFoundOrTerminatedSandboxError(err)) {
        throw err;
      }
    }
  }

  sessions.delete(workspaceId);
  persistedIndex.delete(workspaceId);
  savePersistedIndex();
  return { status: 'terminated' };
}

function mapEntryInfo(entry: EntryInfo, parentPath: string) {
  const isDirectory = entry.type === FileType.DIR;
  const rawModified = (entry as { modifiedTime?: unknown }).modifiedTime;
  let mtimeMs: number | null = null;
  if (rawModified instanceof Date && Number.isFinite(rawModified.getTime())) {
    mtimeMs = rawModified.getTime();
  } else if (typeof rawModified === 'number' && Number.isFinite(rawModified)) {
    mtimeMs = rawModified;
  } else if (typeof rawModified === 'string') {
    const parsed = Date.parse(rawModified);
    if (Number.isFinite(parsed)) mtimeMs = parsed;
  }
  return {
    name: entry.name,
    path: entry.path || posixPath.join(parentPath, entry.name),
    is_directory: isDirectory,
    size: typeof entry.size === 'number' ? entry.size : null,
    mtime_ms: mtimeMs,
  };
}

const PRUNED_SYNC_DIRS = [
  'node_modules',
  '.git',
  'dist',
  '.next',
  '.nuxt',
  '.zig-cache',
  'zig-out',
  '.venv',
  '__pycache__',
  '.cache',
  'target',
  '.device_bridge',
];

const PRUNED_SYNC_DIR_SET = new Set(PRUNED_SYNC_DIRS);

async function listWorkspaceFiles(
  workspaceId: string,
  targetPath = WORKSPACE_ROOT,
  recursive = false,
) {
  const session = await getOrAwakeSession(workspaceId);
  const resolved = resolveWorkspacePath(targetPath);
  if (recursive) {
    try {
      const pruneExpr = PRUNED_SYNC_DIRS.map((dir) => `-name ${shellQuote(dir)}`).join(' -o ');
      const findCmd = `[ -d ${shellQuote(resolved)} ] && find -L ${shellQuote(resolved)} -mindepth 1 \\( -type d \\( ${pruneExpr} \\) -prune \\) -o \\( -type f -o -type d \\) -printf '%y\\t%s\\t%T@\\t%p\\0' 2>/dev/null`;
      const res = await runSandboxCommand(session.sandbox, `sh -c ${shellQuote(findCmd)}`, resolved, 20_000);
      if (res.exitCode === 0 || res.stdout.length > 0) {
        const records = res.stdout.split('\0');
        const mapped: Array<{
          name: string;
          path: string;
          is_directory: boolean;
          size: number | null;
          mtime_ms: number | null;
        }> = [];
        for (const rec of records) {
          if (!rec) continue;
          const i1 = rec.indexOf('\t');
          const i2 = i1 >= 0 ? rec.indexOf('\t', i1 + 1) : -1;
          const i3 = i2 >= 0 ? rec.indexOf('\t', i2 + 1) : -1;
          if (i1 < 0 || i2 < 0 || i3 < 0) continue;
          const typeChar = rec.slice(0, i1);
          const sizeStr = rec.slice(i1 + 1, i2);
          const mtimeStr = rec.slice(i2 + 1, i3);
          const entryPath = rec.slice(i3 + 1);
          if (!entryPath) continue;
          const parsedMtime = Number(mtimeStr);
          mapped.push({
            name: posixPath.basename(entryPath),
            path: entryPath,
            is_directory: typeChar === 'd',
            size: /^\d+$/.test(sizeStr) ? Number(sizeStr) : null,
            mtime_ms: Number.isFinite(parsedMtime) ? Math.round(parsedMtime * 1000) : null,
          });
        }
        return mapped;
      }
    } catch {
    }
  }
  const depth = recursive ? 12 : 1;
  const entries = await session.sandbox.files.list(resolved, { depth });
  const mapped = entries.map((e) => mapEntryInfo(e, resolved));
  const unresolvedLinks = entries.filter(
    (e) =>
      e.type !== FileType.DIR &&
      typeof (e as { symlinkTarget?: unknown }).symlinkTarget === 'string' &&
      Boolean((e as { symlinkTarget?: string }).symlinkTarget),
  );
  if (unresolvedLinks.length > 0) {
    const dirCheckCmd = unresolvedLinks
      .map((e) => {
        const p = e.path || posixPath.join(resolved, e.name);
        return `if [ -d ${shellQuote(p)} ]; then printf '%s\\0' ${shellQuote(p)}; fi`;
      })
      .join('; ');
    const checkRes = await runSandboxCommand(
      session.sandbox,
      `sh -c ${shellQuote(dirCheckCmd)}`,
      resolved,
      5_000,
    ).catch(() => ({ stdout: '', stderr: '', exitCode: 1 }));
    const linkDirs = new Set(checkRes.stdout.split('\0').filter(Boolean));
    for (const item of mapped) {
      if (linkDirs.has(item.path)) {
        item.is_directory = true;
      }
    }
  }
  return mapped.filter((entry) => {
    if (!recursive) return true;
    const rel = entry.path.startsWith(`${resolved}/`)
      ? entry.path.slice(resolved.length + 1)
      : entry.path;
    const segments = rel.split('/');
    const dirSegments = entry.is_directory ? segments : segments.slice(0, -1);
    return !dirSegments.some((seg) => PRUNED_SYNC_DIR_SET.has(seg));
  });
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
  if (src === dst) {
    return { success: true };
  }
  if (dst.startsWith(`${src}/`)) {
    throw new HttpStatusError(400, 'Cannot move a directory into itself.');
  }
  const dstParent = posixPath.dirname(dst);
  if (dstParent && dstParent !== '/') {
    await session.sandbox.files.makeDir(dstParent);
  }
  const result = await runSandboxCommand(
    session.sandbox,
    `sh -c ${shellQuote(`if [ -e ${shellQuote(dst)} ] || [ -L ${shellQuote(dst)} ]; then echo "Destination already exists." >&2; exit 17; fi; mv -T -- ${shellQuote(src)} ${shellQuote(dst)}`)}`,
  );
  if (result.exitCode !== 0) {
    const status = result.exitCode === 17 ? 409 : 400;
    throw new HttpStatusError(
      status,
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
  const ssRes = await runSandboxCommand(
    session.sandbox,
    "sh -c 'if command -v ss >/dev/null 2>&1; then printf \"__SS__\\n\"; ss -tlnH 2>/dev/null || true; elif command -v netstat >/dev/null 2>&1; then printf \"__NETSTAT__\\n\"; netstat -tln 2>/dev/null || true; fi'",
    WORKSPACE_ROOT,
    10_000,
  );
  const found = new Set<number>();
  const lines = ssRes.stdout.split('\n');
  let mode: 'ss' | 'netstat' = 'ss';
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line === '__SS__') {
      mode = 'ss';
      continue;
    }
    if (line === '__NETSTAT__') {
      mode = 'netstat';
      continue;
    }
    let localEndpoint = '';
    const cols = line.split(/\s+/);
    if (mode === 'ss') {
      if (cols[0] !== 'LISTEN' || cols.length < 5) continue;
      localEndpoint = cols[3] ?? '';
    } else {
      if (!cols.includes('LISTEN') || cols.length < 4) continue;
      localEndpoint = cols[3] ?? '';
    }
    const colonIdx = localEndpoint.lastIndexOf(':');
    if (colonIdx < 0) continue;
    const portStr = localEndpoint.slice(colonIdx + 1);
    if (!/^\d+$/.test(portStr)) continue;
    const port = Number.parseInt(portStr, 10);
    if (port > 0 && port < 65536 && !NON_HTTP_PREVIEW_PORTS.has(port)) {
      found.add(port);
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

  let script = '';
  if (ext === '.zig' || base === 'build.zig') {
    if (base === 'build.zig') {
      const buildDir = posixPath.dirname(target);
      script = `${RUNTIME_PATH_PREFIX}\ncd ${shellQuote(buildDir)} && zig build run`;
    } else {
      script = `${RUNTIME_PATH_PREFIX}\nzig run ${shellQuote(target)}`;
    }
  } else if (ext === '.fut') {
    const backend = backendType === 'c' ? 'c' : 'multicore';
    const tmpBin = `/tmp/.futhark-bin-${crypto.randomUUID()}`;
    script = `${RUNTIME_PATH_PREFIX}\ntrap 'rm -f ${shellQuote(tmpBin)} ${shellQuote(`${tmpBin}.c`)}' EXIT\nfuthark ${backend} ${shellQuote(target)} -o ${shellQuote(tmpBin)} && ${shellQuote(tmpBin)}`;
  } else {
    throw new HttpStatusError(
      400,
      'Unsupported target file extension; expected .zig or .fut.',
    );
  }

  const result = await runSandboxCommand(
    session.sandbox,
    `bash -lc ${shellQuote(script)}`,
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
    'if command -v nix >/dev/null 2>&1; then NP_OUT=$(nix profile list 2>/dev/null | awk \'/Name:/{print "NIXPKG\\t" $2}\' || true); if [ -n "$NP_OUT" ]; then printf "%s\\n" "$NP_OUT"; else nix-env -q 2>/dev/null | awk \'{print "NIXPKG\\t" $1}\' || true; fi; fi',
  ].join('\n');

  const res = await runSandboxCommand(
    session.sandbox,
    `sh -c ${shellQuote(probeScript)}`,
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
    `uv python install ${quotedVer}`,
    `uv python pin ${quotedVer} >/dev/null 2>&1 || true`,
    `PY_BIN="$(uv python find ${quotedVer} 2>/dev/null || true)"; if [ -n "$PY_BIN" ] && [ -x "$PY_BIN" ]; then mkdir -p "$HOME/.local/bin"; ln -sf "$PY_BIN" "$HOME/.local/bin/python3"; ln -sf "$PY_BIN" "$HOME/.local/bin/python"; fi`,
    'python3 --version 2>/dev/null || true',
  ].join('\n');

  const res = await runSandboxCommand(
    session.sandbox,
    `sh -c ${shellQuote(script)}`,
    WORKSPACE_ROOT,
    240_000,
  );

  const after = await listWorkspaceRuntimes(workspaceId);
  const activePy = after.runtimes.find((r) => r.id === 'python')?.version ?? null;
  if (res.exitCode === 0) {
    await recordPackageManifestDelta(workspaceId, {
      pythonVersions: [version],
    });
  }

  return {
    version,
    activeVersion: activePy,
    pythonVersions: after.pythonVersions,
    stdout: stripAnsiText(res.stdout),
    stderr: stripAnsiText(res.stderr),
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
    `nix --extra-experimental-features "nix-command flakes" profile install ${flakeRefs} || nix-env -iA ${legacyRefs}`,
  ].join('\n');

  const res = await runSandboxCommand(
    session.sandbox,
    `sh -c ${shellQuote(script)}`,
    WORKSPACE_ROOT,
    360_000,
  );

  const after = await listWorkspaceRuntimes(workspaceId);
  if (res.exitCode === 0) {
    await recordPackageManifestDelta(workspaceId, { nix: packages });
  }

  return {
    packages,
    nixPackages: after.nixPackages,
    stdout: stripAnsiText(res.stdout),
    stderr: stripAnsiText(res.stderr),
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
  const marker = '__WS_NIX_SEARCH_JSON__';

  const script = [
    RUNTIME_PATH_PREFIX,
    ENSURE_SHELL_PROFILE_SNIPPET,
    ENSURE_NIX_SNIPPET,
    `NIX_SEARCH_RAW=$(nix --extra-experimental-features "nix-command flakes" search nixpkgs ${quotedQuery} --json 2>/tmp/ws-nix-search.err) || true`,
    `printf '%s\\n' '${marker}'`,
    `printf '%s' "$NIX_SEARCH_RAW" | python3 -c "import json, re, sys; raw = re.sub(r'\\x1b\\[[0-9;?]*[ -/]*[@-~]', '', sys.stdin.read()).strip(); i = raw.find('{'); data = json.loads(raw[i:]) if i >= 0 else {}; print(json.dumps(dict(list(data.items())[:25])))"`,
    `if [ -s /tmp/ws-nix-search.err ]; then cat /tmp/ws-nix-search.err >&2; fi; rm -f /tmp/ws-nix-search.err`,
  ].join('\n');

  const res = await runSandboxCommand(
    session.sandbox,
    `sh -c ${shellQuote(script)}`,
    WORKSPACE_ROOT,
    180_000,
  );

  const cleanStdout = stripAnsiText(res.stdout);
  const markerIdx = cleanStdout.indexOf(marker);
  const afterMarker =
    markerIdx >= 0 ? cleanStdout.slice(markerIdx + marker.length).trim() : cleanStdout.trim();
  const braceIdx = afterMarker.indexOf('{');
  const jsonPayload = braceIdx >= 0 ? afterMarker.slice(braceIdx).trim() : '';

  const results: NixSearchResult[] = [];
  if (jsonPayload) {
    try {
      const parsed = JSON.parse(jsonPayload) as Record<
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
    } catch (parseErr) {
      throw new HttpStatusError(
        502,
        parseErr instanceof Error
          ? `Nix keresési kimenet feldolgozása sikertelen: ${parseErr.message}`
          : 'Nix keresési kimenet feldolgozása sikertelen.',
      );
    }
  } else if (res.exitCode !== 0) {
    const cleanErr = stripAnsiText(res.stderr).trim();
    throw new HttpStatusError(
      502,
      cleanErr || 'A Nixpkgs keresés sikertelen.',
    );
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
      'if ! command -v npm >/dev/null 2>&1; then if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.nodejs_22; elif command -v apt-get >/dev/null 2>&1; then $SUDO apt-get update -qq && $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates gnupg && curl -fsSL https://deb.nodesource.com/setup_22.x | $SUDO -E bash - && $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs; fi; fi; ($SUDO npm install -g typescript tsx || npm install -g typescript tsx || (mkdir -p "$HOME/.local" && npm install -g --prefix "$HOME/.local" typescript tsx))',
    go:
      'if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.go; elif command -v apt-get >/dev/null 2>&1; then $SUDO apt-get update -qq && $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq golang-go; else echo "No supported system package manager found" >&2; exit 1; fi',
    rust:
      'if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.rustc nixpkgs.cargo; else curl --proto "=https" --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y; fi',
    zig:
      'if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.zig; else ARCH=$(uname -m); ZVER=0.13.0; if [ "$ARCH" = "aarch64" ] || [ "$ARCH" = "arm64" ]; then ZARCH="aarch64"; else ZARCH="x86_64"; fi; curl -fsSL "https://ziglang.org/download/${ZVER}/zig-linux-${ZARCH}-${ZVER}.tar.xz" -o /tmp/zig.tar.xz && $SUDO rm -rf /usr/local/zig && $SUDO mkdir -p /usr/local/zig && $SUDO tar -xJf /tmp/zig.tar.xz --strip-components=1 -C /usr/local/zig && $SUDO ln -sf /usr/local/zig/zig /usr/local/bin/zig && rm -f /tmp/zig.tar.xz; fi',
    futhark:
      'if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.futhark; else ARCH=$(uname -m); FVER=0.25.27; if [ "$ARCH" = "aarch64" ] || [ "$ARCH" = "arm64" ]; then FARCH="aarch64"; elif [ "$ARCH" = "x86_64" ] || [ "$ARCH" = "amd64" ]; then FARCH="x86_64"; else echo "Unsupported architecture for Futhark binary release: $ARCH" >&2; exit 1; fi; curl -fsSL "https://futhark-lang.org/releases/futhark-${FVER}-linux-${FARCH}.tar.xz" -o /tmp/futhark.tar.xz && $SUDO rm -rf /usr/local/futhark && $SUDO mkdir -p /usr/local/futhark && $SUDO tar -xJf /tmp/futhark.tar.xz --strip-components=1 -C /usr/local/futhark && $SUDO ln -sf /usr/local/futhark/bin/futhark /usr/local/bin/futhark && rm -f /tmp/futhark.tar.xz; fi',
    c:
      'if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.gcc; elif command -v apt-get >/dev/null 2>&1; then $SUDO apt-get update -qq && $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq build-essential; else echo "No supported system package manager found" >&2; exit 1; fi',
  };

  const script = `${RUNTIME_PATH_PREFIX}\n${ENSURE_SHELL_PROFILE_SNIPPET}\n${sudoInit}\n${installSnippets[runtimeId]}`;
  const installRes = await runSandboxCommand(
    session.sandbox,
    `sh -c ${shellQuote(script)}`,
    WORKSPACE_ROOT,
    300_000,
  );

  const after = await listWorkspaceRuntimes(workspaceId);
  const runtime = after.runtimes.find((r) => r.id === runtimeId)!;
  if (installRes.exitCode === 0) {
    await recordPackageManifestDelta(workspaceId, { runtimes: [runtimeId] });
  }

  return {
    runtime,
    stdout: stripAnsiText(installRes.stdout),
    stderr: stripAnsiText(installRes.stderr),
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
  const buildPackageCmd = (pkgList: string[]): string => {
    const quoted = pkgList.map(shellQuote).join(' ');
    if (manager === 'uv' || manager === 'pip') {
      const prepPython = [
        ENSURE_SHELL_PROFILE_SNIPPET,
        'export PIP_NO_INPUT=1 UV_NO_PROGRESS=1',
        'SUDO=""; if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi',
        'if ! command -v python3 >/dev/null 2>&1; then if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.python3 nixpkgs.python3Packages.pip >/dev/null 2>&1 || true; elif command -v apt-get >/dev/null 2>&1; then $SUDO apt-get update -qq && $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3 python3-pip python3-venv >/dev/null 2>&1 || true; fi; fi',
        ENSURE_UV_SNIPPET.replace(/;$/, ''),
        ENSURE_PYTHON_VENV_SNIPPET.replace(/;$/, ''),
      ].join('\n');
      const venvInstall =
        manager === 'uv'
          ? `if [ -x "$HOME/.venv/bin/python3" ]; then if command -v uv >/dev/null 2>&1; then uv pip install --python "$HOME/.venv/bin/python3" ${quoted}; else "$HOME/.venv/bin/python3" -m pip install ${quoted}; fi; exit $?; fi`
          : `if [ -x "$HOME/.venv/bin/python3" ]; then if "$HOME/.venv/bin/python3" -m pip --version >/dev/null 2>&1; then "$HOME/.venv/bin/python3" -m pip install ${quoted} && exit 0; fi; if command -v uv >/dev/null 2>&1; then uv pip install --python "$HOME/.venv/bin/python3" ${quoted}; exit $?; fi; fi`;
      const fallbackInstall =
        'if command -v uv >/dev/null 2>&1; then uv pip install --system --break-system-packages --python "$(command -v python3)" ' +
        quoted +
        ' || uv pip install --system --python "$(command -v python3)" ' +
        quoted +
        ' || (python3 -m pip --version >/dev/null 2>&1 && (python3 -m pip install --user --break-system-packages ' +
        quoted +
        ' || python3 -m pip install --user ' +
        quoted +
        ')); else python3 -m pip install --user --break-system-packages ' +
        quoted +
        ' || python3 -m pip install --user ' +
        quoted +
        ' || python3 -m pip install --break-system-packages ' +
        quoted +
        ' || python3 -m pip install ' +
        quoted +
        '; fi';
      return `${prepPython}\n${venvInstall}\n${fallbackInstall}`;
    }
    if (manager === 'npm') {
      return `SUDO=""; if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi; if ! command -v npm >/dev/null 2>&1; then if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.nodejs >/dev/null 2>&1 || true; elif command -v apt-get >/dev/null 2>&1; then $SUDO apt-get update -qq && $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs npm >/dev/null 2>&1 || true; fi; fi; if [ ! -f package.json ]; then npm init -y >/dev/null 2>&1; fi && npm install --no-audit --no-fund ${quoted}`;
    }
    if (manager === 'cargo') {
      return `if [ -f Cargo.toml ]; then cargo add ${quoted}; else cargo install ${quoted}; fi`;
    }
    return `if [ ! -f go.mod ]; then go mod init workspace; fi && go get ${quoted}`;
  };

  const result = await runSandboxCommand(
    session.sandbox,
    `sh -c ${shellQuote(`${RUNTIME_PATH_PREFIX}\n${buildPackageCmd(packages)}`)}`,
    WORKSPACE_ROOT,
    240_000,
  );

  if (result.exitCode === 0) {
    await recordPackageManifestDelta(workspaceId, {
      [manager]: packages,
    } as Partial<PersistedPackageManifest>);
    return {
      manager,
      packages,
      stdout: stripAnsiText(result.stdout),
      stderr: stripAnsiText(result.stderr),
      exit_code: result.exitCode,
    };
  }

  if (packages.length > 1) {
    const succeeded: string[] = [];
    const stdoutParts: string[] = result.stdout ? [stripAnsiText(result.stdout)] : [];
    const stderrParts: string[] = result.stderr ? [stripAnsiText(result.stderr)] : [];
    for (const pkg of packages) {
      const singleRes = await runSandboxCommand(
        session.sandbox,
        `sh -c ${shellQuote(`${RUNTIME_PATH_PREFIX}\n${buildPackageCmd([pkg])}`)}`,
        WORKSPACE_ROOT,
        120_000,
      );
      if (singleRes.exitCode === 0) {
        succeeded.push(pkg);
      } else if (singleRes.stderr) {
        stderrParts.push(`${pkg}: ${stripAnsiText(singleRes.stderr)}`);
      }
      if (singleRes.stdout) {
        stdoutParts.push(stripAnsiText(singleRes.stdout));
      }
    }
    if (succeeded.length > 0) {
      await recordPackageManifestDelta(workspaceId, {
        [manager]: succeeded,
      } as Partial<PersistedPackageManifest>);
    }
    return {
      manager,
      packages: succeeded,
      stdout: stdoutParts.join('\n'),
      stderr: stderrParts.join('\n'),
      exit_code: succeeded.length === packages.length ? 0 : result.exitCode,
    };
  }

  return {
    manager,
    packages: [],
    stdout: stripAnsiText(result.stdout),
    stderr: stripAnsiText(result.stderr),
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
  const wrappedCommand = `${RUNTIME_PATH_PREFIX}\n${ENSURE_SHELL_PROFILE_SNIPPET}\n[ -f "$HOME/.profile" ] && . "$HOME/.profile" >/dev/null 2>&1 || true\n${RUNTIME_PATH_PREFIX}\nset -a; [ -f .env ] && . ./.env; set +a\n${command}`;
  const result = await runSandboxCommand(
    session.sandbox,
    `bash -c ${shellQuote(wrappedCommand)}`,
    WORKSPACE_ROOT,
    180_000,
  );
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exit_code: result.exitCode,
  };
}

const MAX_PROXY_RESPONSE_BYTES = 20 * 1024 * 1024;

function rewriteProxyJsText(text: string, cleanPrefix: string, escapedPrefixNoSlash: string): string {
  let out = text.replace(
    new RegExp(
      `(\\bfrom\\s*|\\bimport\\s*\\(|\\bimport\\s+)(["\'])\\/(?!\\/)(?!${escapedPrefixNoSlash}(?:\\/|$))`,
      'g',
    ),
    `$1$2${cleanPrefix}/`,
  );
  out = out.replace(
    new RegExp(
      `(\\bfetch\\s*\\(\\s*)(["\'])\\/(?!\\/)(?!${escapedPrefixNoSlash}(?:\\/|$))`,
      'g',
    ),
    `$1$2${cleanPrefix}/`,
  );
  return out;
}

function rewriteProxyHtmlAndCss(
  text: string,
  contentType: string,
  proxyPrefix: string,
): string {
  const prefix = proxyPrefix.replace(/\/+$/, '');
  if (!prefix) return text;
  const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedPrefixNoSlash = escapedPrefix.slice(1);
  if (contentType.includes('text/html')) {
    const attrRegex = new RegExp(
      `\\b(href|src|action|poster)=("|\')\\/(?!\\/)(?!${escapedPrefixNoSlash}(?:\\/|$|"|\'))`,
      'gi',
    );
    let out = text.replace(attrRegex, `$1=$2${prefix}/`);
    out = out.replace(
      /\bsrcset=("|')([^"']+)("|')/gi,
      (_m, q1: string, val: string, q2: string) => {
        const rewritten = val.replace(
          new RegExp(`(^|,\\s*)\\/(?!\\/)(?!${escapedPrefixNoSlash}(?:\\/|$))`, 'g'),
          `$1${prefix}/`,
        );
        return `srcset=${q1}${rewritten}${q2}`;
      },
    );
    out = out.replace(
      new RegExp(
        `url\\((["\']?)\\/(?!\\/)(?!${escapedPrefixNoSlash}(?:\\/|$))`,
        'gi',
      ),
      `url($1${prefix}/`,
    );
    out = out.replace(
      /(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi,
      (_m, openTag: string, body: string, closeTag: string) =>
        `${openTag}${rewriteProxyJsText(body, prefix, escapedPrefixNoSlash)}${closeTag}`,
    );
    return out;
  }
  if (contentType.includes('text/css')) {
    return text.replace(
      new RegExp(
        `url\\((["\']?)\\/(?!\\/)(?!${escapedPrefixNoSlash}(?:\\/|$))`,
        'gi',
      ),
      `url($1${prefix}/`,
    );
  }
  if (contentType.includes('javascript') || contentType.includes('ecmascript')) {
    return rewriteProxyJsText(text, prefix, escapedPrefixNoSlash);
  }
  return text;
}

async function streamPreviewHttpProxy(
  workspaceId: string,
  port: number,
  proxyPrefix: string,
  subPath: string,
  req: Request,
  res: Response,
  options?: { notOpenHtmlPort?: number },
): Promise<void> {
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
  let fetchBody: BodyInit | undefined;
  if (method !== 'GET' && method !== 'HEAD') {
    if (req.body && Buffer.isBuffer(req.body)) {
      fetchBody = new Uint8Array(req.body);
    } else if (typeof req.body === 'string') {
      fetchBody = Buffer.from(req.body, 'utf-8');
    } else if (req.body && typeof req.body === 'object') {
      fetchBody = Buffer.from(JSON.stringify(req.body), 'utf-8');
    } else if (!req.readableEnded) {
      fetchBody = Readable.toWeb(req) as unknown as BodyInit;
    }
  }

  const controller = new AbortController();
  const headerTimer = setTimeout(() => controller.abort(), 30_000);
  const onClientClose = () => {
    if (!res.writableEnded) {
      controller.abort();
    }
  };
  res.on('close', onClientClose);

  let response: globalThis.Response;
  try {
    const fetchOpts: RequestInit & { duplex?: 'half' } = {
      method,
      headers: forwardHeaders,
      body: fetchBody,
      redirect: 'manual',
      signal: controller.signal,
    };
    if (fetchBody && typeof (fetchBody as { getReader?: unknown }).getReader === 'function') {
      fetchOpts.duplex = 'half';
    }
    response = await fetch(targetUrl, fetchOpts);
  } finally {
    clearTimeout(headerTimer);
    res.off('close', onClientClose);
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const isEventStream = contentType.includes('text/event-stream');
  const declaredLengthHeader = response.headers.get('content-length');
  if (declaredLengthHeader && !isEventStream) {
    const declaredLength = Number(declaredLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_PROXY_RESPONSE_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw new HttpStatusError(502, 'Upstream response exceeds 20 MB limit.');
    }
  }

  const cleanPrefix = proxyPrefix.replace(/\/+$/, '');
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
    if (lower === 'location' && cleanPrefix) {
      if (
        val.startsWith('/') &&
        !val.startsWith('//') &&
        !val.startsWith(`${cleanPrefix}/`) &&
        val !== cleanPrefix
      ) {
        respHeaders[key] = `${cleanPrefix}${val}`;
        return;
      }
      try {
        const locUrl = new URL(val);
        if (locUrl.host === host && (locUrl.protocol === 'https:' || locUrl.protocol === 'http:')) {
          respHeaders[key] = `${cleanPrefix}${locUrl.pathname}${locUrl.search}${locUrl.hash}`;
          return;
        }
      } catch {
      }
    }
    respHeaders[key] = val;
  });

  const rewriteProxyCookie = (rawCookie: string): string => {
    if (!cleanPrefix) return rawCookie;
    return rawCookie
      .replace(/;\s*Domain=[^;]*/gi, '')
      .replace(/;\s*Path=\/([^;]*)/gi, (_m, rest: string) => {
        const p = `/${rest}`;
        if (p.startsWith(`${cleanPrefix}/`) || p === cleanPrefix) {
          return `; Path=${p}`;
        }
        return `; Path=${cleanPrefix}${p}`;
      });
  };

  const setCookies =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [];
  if (setCookies.length > 0) {
    respHeaders['set-cookie'] = setCookies.map(rewriteProxyCookie);
  } else {
    const singleCookie = response.headers.get('set-cookie');
    if (singleCookie) {
      respHeaders['set-cookie'] = rewriteProxyCookie(singleCookie);
    }
  }

  const needsTextRewrite =
    method !== 'HEAD' &&
    Boolean(cleanPrefix) &&
    (contentType.includes('text/html') ||
      contentType.includes('text/css') ||
      contentType.includes('javascript') ||
      contentType.includes('ecmascript'));
  const needsPortErrorCheck =
    Boolean(options?.notOpenHtmlPort) &&
    response.status === 502 &&
    String(req.headers.accept || '').includes('text/html');

  if (needsTextRewrite || needsPortErrorCheck) {
    const bodyChunks: Buffer[] = [];
    let totalBytes = 0;
    if (response.body) {
      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            totalBytes += value.byteLength;
            if (totalBytes > MAX_PROXY_RESPONSE_BYTES) {
              await reader.cancel().catch(() => undefined);
              throw new HttpStatusError(502, 'Upstream response exceeds 20 MB limit.');
            }
            bodyChunks.push(Buffer.from(value));
          }
        }
      } finally {
        reader.releaseLock();
      }
    }
    const rawText = Buffer.concat(bodyChunks).toString('utf-8');
    if (needsPortErrorCheck && rawText.includes('port is not open')) {
      const p = options!.notOpenHtmlPort!;
      res
        .status(502)
        .type('html')
        .send(
          `<!doctype html><html lang="hu"><head><meta charset="utf-8"><title>Nincs futó szerver</title><style>body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:#111318;color:#e5e7eb;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px;box-sizing:border-box}.card{max-width:440px;border:1px solid #2b313d;background:#181c24;border-radius:12px;padding:20px}h1{margin:0 0 8px;font-size:15px}p{margin:0;font-size:13px;line-height:1.5;color:#9ca3af}</style></head><body><div class="card"><h1>A(z) ${p}-es porton még nincs nyitott szerver</h1><p>Indítsd el az alkalmazás szerverét ezen a porton (pl. a Futtatás gombbal), vagy válts egy másik portra (pl. 3000, 5173, 8000).</p></div></body></html>`,
        );
      return;
    }
    res.status(response.status);
    for (const [key, val] of Object.entries(respHeaders)) {
      res.setHeader(key, val);
    }
    if (needsTextRewrite) {
      res.send(rewriteProxyHtmlAndCss(rawText, contentType, cleanPrefix));
    } else {
      res.send(Buffer.concat(bodyChunks));
    }
    return;
  }

  res.status(response.status);
  for (const [key, val] of Object.entries(respHeaders)) {
    res.setHeader(key, val);
  }
  if (!response.body || method === 'HEAD') {
    res.end();
    return;
  }

  const reader = response.body.getReader();
  let totalBytes = 0;
  let clientClosed = false;
  const closeHandler = () => {
    clientClosed = true;
    void reader.cancel().catch(() => undefined);
  };
  res.on('close', closeHandler);
  try {
    res.flushHeaders?.();
    while (!clientClosed) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        if (!isEventStream) {
          totalBytes += value.byteLength;
          if (totalBytes > MAX_PROXY_RESPONSE_BYTES) {
            await reader.cancel().catch(() => undefined);
            break;
          }
        }
        if (!res.writableEnded) {
          const canContinue = res.write(Buffer.from(value));
          if (!canContinue && !clientClosed) {
            await new Promise<void>((resolve) => {
              const doneDrain = () => {
                res.off('drain', doneDrain);
                res.off('close', doneDrain);
                resolve();
              };
              res.once('drain', doneDrain);
              res.once('close', doneDrain);
            });
          }
        }
      }
    }
  } finally {
    res.off('close', closeHandler);
    reader.releaseLock();
    if (!res.writableEnded) {
      res.end();
    }
  }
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

  const deviceMatch = pathname.match(/^\/ws\/workspaces\/([^/]+)\/device$/);
  if (deviceMatch?.[1]) {
    const workspaceId = decodeURIComponent(deviceMatch[1]);
    wss.handleUpgrade(request, socket, head, (ws) => {
      void handleDeviceBridgeConnection(ws, workspaceId);
    });
    return true;
  }

  const previewWsMatch = pathname.match(
    /^\/preview-proxy\/([^/]+)\/(\d+)(\/.*)?$/,
  );
  if (previewWsMatch?.[1] && previewWsMatch?.[2]) {
    const workspaceId = decodeURIComponent(previewWsMatch[1]);
    const port = Number.parseInt(previewWsMatch[2], 10);
    if (!Number.isFinite(port) || port < 1 || port > 65535 || NON_HTTP_PREVIEW_PORTS.has(port)) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return true;
    }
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
  if (!candidates.has(base) && !base.startsWith('-')) return false;
  if (args.includes('-i') || args.includes('-l') || args.includes('--login')) return true;
  return !args.some((a) => !a.startsWith('-'));
}

async function handleTerminalConnection(ws: WebSocket, workspaceId: string) {
  let closedEarly = false;
  const earlyMessages: WebSocket.RawData[] = [];
  let onReadyMessage: ((raw: WebSocket.RawData) => void) | null = null;
  let onReadyGone: (() => void) | null = null;

  ws.on('message', (raw) => {
    if (onReadyMessage) {
      onReadyMessage(raw);
    } else if (earlyMessages.length < 64) {
      earlyMessages.push(raw);
    }
  });
  ws.on('close', () => {
    closedEarly = true;
    onReadyGone?.();
  });
  ws.on('error', () => {
    closedEarly = true;
    onReadyGone?.();
  });

  let session: WorkspaceSession;
  try {
    session = await getOrAwakeSession(workspaceId);
  } catch (err) {
    if (ws.readyState === WebSocket.OPEN) {
      if (isMissingOrInvalidSandboxError(err)) {
        ws.send(JSON.stringify({ type: 'session_invalid' }));
        ws.close(4404);
      } else {
        ws.send(
          JSON.stringify({
            type: 'output',
            data: `${err instanceof Error ? err.message : 'Unable to connect workspace'}\r\n`,
          }),
        );
        ws.close(1011);
      }
    }
    return;
  }

  const isWsGone = (): boolean =>
    closedEarly || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING;

  if (isWsGone()) {
    return;
  }

  const MAX_PTY_BUFFER_CHARS = 32_768;
  const encoder = new TextEncoder();

  const appendPtyOutput = (entry: ActivePtyHandle, data: string) => {
    if (!data) return;
    const next = entry.buffer + data;
    entry.buffer =
      next.length > MAX_PTY_BUFFER_CHARS
        ? next.slice(next.length - MAX_PTY_BUFFER_CHARS)
        : next;
    const frame = JSON.stringify({ type: 'output', data });
    for (const listener of entry.listeners) {
      if (listener.readyState === WebSocket.OPEN) {
        try {
          listener.send(frame);
        } catch {
        }
      }
    }
  };

  let pid = 0;
  let activeEntry: ActivePtyHandle | null = null;
  let inputChain: Promise<void> = Promise.resolve();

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

  const attachLifecycleToEntry = (entry: ActivePtyHandle, handle: CommandHandle) => {
    entry.handle = handle;
    void handle.wait().then(
      () => {
        if (session.activePtys.get(String(entry.pid)) === entry) {
          session.activePtys.delete(String(entry.pid));
        }
        for (const listener of entry.listeners) {
          if (listener.readyState === WebSocket.OPEN) {
            try {
              listener.close(1000);
            } catch {
            }
          }
        }
        entry.listeners.clear();
      },
      () => {
        if (session.activePtys.get(String(entry.pid)) === entry) {
          session.activePtys.delete(String(entry.pid));
        }
        for (const listener of entry.listeners) {
          if (listener.readyState === WebSocket.OPEN) {
            try {
              listener.close(1011);
            } catch {
            }
          }
        }
        entry.listeners.clear();
      },
    );
  };

  try {
    const existingPid = await findExistingPtyPid();
    if (existingPid !== null) {
      const existingEntry = session.activePtys.get(String(existingPid)) ?? null;
      if (existingEntry && existingEntry.handle) {
        activeEntry = existingEntry;
        pid = existingPid;
      } else {
        try {
          const decoder = new TextDecoder('utf-8', { fatal: false });
          const createdEntry: ActivePtyHandle = existingEntry
            ? existingEntry
            : {
                pid: existingPid,
                kill: () => session.sandbox.pty.kill(existingPid),
                buffer: '',
                listeners: new Set(),
                handle: null,
              };
          const handle = await session.sandbox.pty.connect(existingPid, {
            timeoutMs: 0,
            onData: (chunk) => {
              const text = decoder.decode(chunk, { stream: true });
              if (text) appendPtyOutput(createdEntry, text);
            },
          });
          session.activePtys.set(String(existingPid), createdEntry);
          attachLifecycleToEntry(createdEntry, handle);
          activeEntry = createdEntry;
          pid = existingPid;
        } catch {
          activeEntry = null;
        }
      }
    }

    if (!activeEntry) {
      const decoder = new TextDecoder('utf-8', { fatal: false });
      const createdEntry: ActivePtyHandle = {
        pid: 0,
        kill: async () => false,
        buffer: '',
        listeners: new Set(),
        handle: null,
      };
      await ensureWorkspaceReady(session.sandbox).catch(() => undefined);
      const envMap = await readSandboxEnvMap(session.sandbox).catch(() => new Map<string, string>());
      const ptyEnvs: Record<string, string> = {
        ...Object.fromEntries(envMap),
        VIRTUAL_ENV: '/home/user/.venv',
        PATH: '/home/user/.venv/bin:/home/user/.local/bin:/home/user/.nix-profile/bin:/nix/var/nix/profiles/default/bin:/home/user/.cargo/bin:/usr/local/go/bin:/usr/local/zig:/usr/local/futhark/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        PYTHONPATH: DEVICE_BRIDGE_ROOT,
        DEVICE_BRIDGE_DIR: DEVICE_BRIDGE_RPC_DIR,
      };
      const created = await session.sandbox.pty.create({
        cols: 80,
        rows: 24,
        cwd: WORKSPACE_ROOT,
        timeoutMs: 0,
        envs: ptyEnvs,
        onData: (chunk) => {
          const text = decoder.decode(chunk, { stream: true });
          if (text) appendPtyOutput(createdEntry, text);
        },
      });
      pid = created.pid;
      createdEntry.pid = pid;
      createdEntry.kill = () => session.sandbox.pty.kill(pid);
      session.activePtys.set(String(pid), createdEntry);
      attachLifecycleToEntry(createdEntry, created);
      activeEntry = createdEntry;
    }

    if (isWsGone()) {
      return;
    }

    activeEntry.listeners.add(ws);
    if (activeEntry.buffer && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'output', data: activeEntry.buffer }));
    }

    const detach = () => {
      activeEntry?.listeners.delete(ws);
    };

    const handleMsg = (raw: WebSocket.RawData) => {
      try {
        const parsed = JSON.parse(String(raw)) as {
          type?: unknown;
          data?: unknown;
          cols?: unknown;
          rows?: unknown;
        };
        if (parsed.type === 'input' && typeof parsed.data === 'string') {
          wakeDeviceBridgePoll(workspaceId);
          const bytes = encoder.encode(parsed.data);
          inputChain = inputChain.then(() =>
            session.sandbox.pty.sendInput(pid, bytes).catch(() => undefined),
          );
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
    };

    onReadyGone = detach;
    onReadyMessage = handleMsg;
    while (earlyMessages.length > 0) {
      const queued = earlyMessages.shift();
      if (queued !== undefined) {
        handleMsg(queued);
      }
    }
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

function sliceUtf16BoundaryTail(text: string, maxChars: number): { sliced: string; trimmedChars: number } {
  if (text.length <= maxChars) {
    return { sliced: text, trimmedChars: 0 };
  }
  let cut = text.length - maxChars;
  if (cut < text.length) {
    const code = text.charCodeAt(cut);
    if (code >= 0xdc00 && code <= 0xdfff) {
      cut += 1;
    }
  }
  return { sliced: text.slice(cut), trimmedChars: cut };
}

function appendRunOutput(
  state: ActiveRunState,
  kind: 'stdout' | 'stderr',
  data: string,
): void {
  if (!data) return;
  const start = state.bufferTotal;
  state.buffer += data;
  state.bufferTotal += data.length;
  state.segments.push({ kind, data, start, end: state.bufferTotal });
  if (state.buffer.length > MAX_RUN_BUFFER_CHARS) {
    const prevBase = state.bufferTotal - state.buffer.length;
    const { sliced, trimmedChars } = sliceUtf16BoundaryTail(
      state.buffer,
      MAX_RUN_BUFFER_CHARS,
    );
    state.buffer = sliced;
    const newBase = prevBase + trimmedChars;
    while (state.segments.length > 0 && state.segments[0]!.end <= newBase) {
      state.segments.shift();
    }
    if (state.segments.length > 0 && state.segments[0]!.start < newBase) {
      const head = state.segments[0]!;
      const cut = newBase - head.start;
      head.data = head.data.slice(cut);
      head.start = newBase;
    }
  }
  broadcastRunEvent(state, { type: kind, data, cursor: state.bufferTotal });
}

function finishRunState(workspaceId: string, state: ActiveRunState, exitCode: number): void {
  if (state.status === 'exited') return;
  state.status = 'exited';
  state.exitCode = exitCode;
  if (state.renewTimer) {
    clearInterval(state.renewTimer);
    state.renewTimer = null;
  }
  broadcastRunEvent(state, { type: 'exit', code: exitCode });
  state.listeners.clear();
  const cleanupTimer = setTimeout(() => {
    if (activeRuns.get(workspaceId) === state) {
      activeRuns.delete(workspaceId);
    }
  }, 60_000);
  cleanupTimer.unref?.();
}

function buildWorkspaceRunPidFile(workspaceId: string): string {
  const safeId = workspaceId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || 'default';
  return `/tmp/.ws_run_${safeId}.pid`;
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
    segments: [],
    listeners: new Set(),
    status: 'running',
    exitCode: null,
    renewTimer: null,
  };
  const pidFile = buildWorkspaceRunPidFile(workspaceId);
  const quotedPidFile = shellQuote(pidFile);
  const wrappedCommand = `${RUNTIME_PATH_PREFIX}
${ENSURE_SHELL_PROFILE_SNIPPET}
[ -f "$HOME/.profile" ] && . "$HOME/.profile" >/dev/null 2>&1 || true
${RUNTIME_PATH_PREFIX}
echo $$ > ${quotedPidFile}
trap 'rm -f ${quotedPidFile}' EXIT
set -a; [ -f .env ] && . ./.env; set +a
${command}`;
  const handle = await session.sandbox.commands.run(
    `setsid bash -c ${shellQuote(wrappedCommand)}`,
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
  wakeDeviceBridgePoll(workspaceId);
  state.renewTimer = setInterval(() => {
    const now = Date.now();
    session.lastTimeoutRenewedAt = now;
    void session.sandbox.setTimeout(DEFAULT_TIMEOUT_MS).catch(() => undefined);
  }, 45_000);
  state.renewTimer.unref?.();
  void handle
    .wait()
    .then((result) => {
      finishRunState(workspaceId, state, result.exitCode ?? 0);
    })
    .catch((err: unknown) => {
      const code = err instanceof CommandExitError ? err.exitCode : 1;
      finishRunState(workspaceId, state, code);
    });
  return state;
}

async function handleRunConnection(ws: WebSocket, workspaceId: string) {
  let closedEarly = false;
  const earlyMessages: WebSocket.RawData[] = [];
  let onReadyMessage: ((raw: WebSocket.RawData) => void) | null = null;
  let onReadyGone: (() => void) | null = null;

  ws.on('message', (raw) => {
    if (onReadyMessage) {
      onReadyMessage(raw);
    } else if (earlyMessages.length < 32) {
      earlyMessages.push(raw);
    }
  });
  ws.on('close', () => {
    closedEarly = true;
    onReadyGone?.();
  });
  ws.on('error', () => {
    closedEarly = true;
    onReadyGone?.();
  });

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

  if (closedEarly || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
    return;
  }

  let attached: ActiveRunState | null = null;

  const attachSocket = (state: ActiveRunState, offset = 0) => {
    attached = state;
    state.listeners.add(ws);
    const base = state.bufferTotal - state.buffer.length;
    const requestedOffset = Number.isFinite(offset)
      ? Math.max(base, Math.trunc(offset))
      : base;
    if (ws.readyState === WebSocket.OPEN) {
      for (const seg of state.segments) {
        if (seg.end <= requestedOffset) continue;
        const sliceStart = Math.max(0, requestedOffset - seg.start);
        const data = sliceStart > 0 ? seg.data.slice(sliceStart) : seg.data;
        if (data) {
          ws.send(
            JSON.stringify({ type: seg.kind, data, cursor: seg.end }),
          );
        }
      }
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

  onReadyGone = detachSocket;

  const handleMsg = (raw: WebSocket.RawData) => {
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
        const pidFile = buildWorkspaceRunPidFile(workspaceId);
        void runSandboxCommand(
          session.sandbox,
          `sh -c 'if [ -s ${shellQuote(pidFile)} ]; then RP=$(cat ${shellQuote(pidFile)} 2>/dev/null || true); case "$RP" in ""|*[!0-9]*) ;; *) PGID=$(ps -o pgid= -p "$RP" 2>/dev/null | tr -d " "); if [ -n "$PGID" ]; then kill -TERM -"$PGID" >/dev/null 2>&1 || true; fi; pkill -TERM -P "$RP" >/dev/null 2>&1 || true; kill -TERM "$RP" >/dev/null 2>&1 || true ;; esac; rm -f ${shellQuote(pidFile)}; fi'`,
          WORKSPACE_ROOT,
          10_000,
        )
          .catch(() => undefined)
          .finally(() => {
            void state.handle.kill().catch(() => undefined);
          });
      }
      return;
    }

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
      if (command.length > 4000) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'stderr', data: 'Command exceeds 4000 characters limit.\n' }));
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
        if (state && state.status === 'running') {
          state.listeners.clear();
          const pidFile = buildWorkspaceRunPidFile(workspaceId);
          await runSandboxCommand(
            session.sandbox,
            `sh -c 'if [ -s ${shellQuote(pidFile)} ]; then RP=$(cat ${shellQuote(pidFile)} 2>/dev/null || true); case "$RP" in ""|*[!0-9]*) ;; *) PGID=$(ps -o pgid= -p "$RP" 2>/dev/null | tr -d " "); if [ -n "$PGID" ]; then kill -TERM -"$PGID" >/dev/null 2>&1 || true; fi; pkill -TERM -P "$RP" >/dev/null 2>&1 || true; kill -TERM "$RP" >/dev/null 2>&1 || true ;; esac; rm -f ${shellQuote(pidFile)}; fi'`,
            WORKSPACE_ROOT,
            10_000,
          ).catch(() => undefined);
          await state.handle.kill().catch(() => undefined);
          if (activeRuns.get(workspaceId) === state) {
            activeRuns.delete(workspaceId);
          }
          state = null;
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
    const prevChain = inFlightRunByWorkspaceId.get(workspaceId) ?? Promise.resolve();
    const nextChain = prevChain.catch(() => undefined).then(processMessage);
    const tracked = nextChain.finally(() => {
      if (inFlightRunByWorkspaceId.get(workspaceId) === tracked) {
        inFlightRunByWorkspaceId.delete(workspaceId);
      }
    });
    inFlightRunByWorkspaceId.set(workspaceId, tracked);
  };

  onReadyMessage = handleMsg;
  while (earlyMessages.length > 0) {
    const queued = earlyMessages.shift();
    if (queued !== undefined) {
      handleMsg(queued);
    }
  }
}

function normalizeWsCloseCode(code?: number): number {
  if (
    typeof code !== 'number' ||
    !Number.isInteger(code) ||
    code < 1000 ||
    code > 4999 ||
    code === 1004 ||
    code === 1005 ||
    code === 1006 ||
    code === 1015
  ) {
    return 1000;
  }
  return code;
}

const MAX_WS_PROXY_PENDING_COUNT = 256;
const MAX_WS_PROXY_PENDING_BYTES = 4 * 1024 * 1024;
const MAX_WS_PROXY_BUFFERED_BYTES = 16 * 1024 * 1024;

async function handlePreviewWsProxy(
  clientWs: WebSocket,
  workspaceId: string,
  port: number,
  targetPath: string,
  incomingHeaders: IncomingMessage['headers'],
) {
  let closedEarly = false;
  const earlyFromClient: { data: WebSocket.RawData; isBinary: boolean; bytes: number }[] = [];
  let earlyBytes = 0;
  let attachClientHandlers: ((data: WebSocket.RawData, isBinary: boolean) => void) | null = null;
  let handleEarlyClose: ((code: number, reason: Buffer) => void) | null = null;

  clientWs.on('message', (data, isBinary) => {
    if (attachClientHandlers) {
      attachClientHandlers(data, isBinary);
      return;
    }
    const byteLen = Buffer.isBuffer(data)
      ? data.length
      : Array.isArray(data)
        ? data.reduce((sum, b) => sum + b.length, 0)
        : data.byteLength;
    if (
      earlyFromClient.length < MAX_WS_PROXY_PENDING_COUNT &&
      earlyBytes + byteLen <= MAX_WS_PROXY_PENDING_BYTES
    ) {
      earlyFromClient.push({ data, isBinary, bytes: byteLen });
      earlyBytes += byteLen;
    }
  });
  clientWs.on('close', (code, reason) => {
    closedEarly = true;
    handleEarlyClose?.(code, reason);
  });
  clientWs.on('error', () => {
    closedEarly = true;
    handleEarlyClose?.(1011, Buffer.from('Client socket error'));
  });

  let session: WorkspaceSession;
  try {
    session = await getOrAwakeSession(workspaceId);
  } catch {
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.close(1008);
    }
    return;
  }

  if (closedEarly || clientWs.readyState === WebSocket.CLOSED || clientWs.readyState === WebSocket.CLOSING) {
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
  if (typeof incomingHeaders.cookie === 'string' && incomingHeaders.cookie) {
    headers.cookie = incomingHeaders.cookie;
  }
  if (typeof incomingHeaders.origin === 'string' && incomingHeaders.origin) {
    headers.origin = incomingHeaders.origin;
  }
  if (session.sandbox.trafficAccessToken) {
    headers['e2b-traffic-access-token'] = session.sandbox.trafficAccessToken;
  }

  const upstreamWs = new WebSocket(upstreamUrl, protocols, { headers });
  const pendingFromClient: { data: WebSocket.RawData; isBinary: boolean }[] = earlyFromClient.map(
    ({ data, isBinary }) => ({ data, isBinary }),
  );
  let pendingBytes = earlyBytes;
  let closing = false;

  const safeClose = (socket: WebSocket, code?: number, reason?: string) => {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      try {
        socket.close(normalizeWsCloseCode(code), reason?.slice(0, 120));
      } catch {
        socket.terminate();
      }
    }
  };

  const closeBoth = (code?: number, reason?: Buffer | string) => {
    if (closing) return;
    closing = true;
    const reasonText = typeof reason === 'string' ? reason : reason ? reason.toString('utf-8') : undefined;
    safeClose(clientWs, code, reasonText);
    safeClose(upstreamWs, code, reasonText);
  };

  handleEarlyClose = (code, reason) => closeBoth(code, reason);

  upstreamWs.on('open', () => {
    while (pendingFromClient.length > 0) {
      const item = pendingFromClient.shift();
      if (item && upstreamWs.readyState === WebSocket.OPEN) {
        upstreamWs.send(item.data, { binary: item.isBinary });
      }
    }
    pendingBytes = 0;
  });

  attachClientHandlers = (data, isBinary) => {
    if (upstreamWs.bufferedAmount > MAX_WS_PROXY_BUFFERED_BYTES) {
      closeBoth(1013, 'Upstream WebSocket backpressure exceeded');
      return;
    }
    const byteLen = Buffer.isBuffer(data)
      ? data.length
      : Array.isArray(data)
        ? data.reduce((sum, b) => sum + b.length, 0)
        : data.byteLength;
    if (upstreamWs.readyState === WebSocket.OPEN) {
      upstreamWs.send(data, { binary: isBinary });
    } else if (upstreamWs.readyState === WebSocket.CONNECTING) {
      if (
        pendingFromClient.length >= MAX_WS_PROXY_PENDING_COUNT ||
        pendingBytes + byteLen > MAX_WS_PROXY_PENDING_BYTES
      ) {
        closeBoth(1013, 'WebSocket queue limit exceeded');
        return;
      }
      pendingFromClient.push({ data, isBinary });
      pendingBytes += byteLen;
    }
  };

  upstreamWs.on('message', (data, isBinary) => {
    if (clientWs.bufferedAmount > MAX_WS_PROXY_BUFFERED_BYTES) {
      closeBoth(1013, 'Client WebSocket backpressure exceeded');
      return;
    }
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(data, { binary: isBinary });
    }
  });

  upstreamWs.on('close', (code, reason) => closeBoth(code, reason));
  upstreamWs.on('error', () => closeBoth(1011, 'Upstream WebSocket error'));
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
      .split('/')[0] ?? '';

  const baseNormalized = cleaned
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');

  let normalized = baseNormalized;
  if (normalized.length > 50) {
    const hashSuffix = crypto
      .createHash('sha1')
      .update(cleaned)
      .digest('hex')
      .slice(0, 8);
    const prefix = baseNormalized.slice(0, 41).replace(/-+$/g, '') || 'app';
    normalized = `${prefix}-${hashSuffix}`;
  }

  if (!SAFE_SLUG_REGEX.test(normalized)) {
    throw new HttpStatusError(
      400,
      'App slug/domain must contain 3-50 lowercase letters, numbers, or hyphens.',
    );
  }
  return normalized;
}

function parseContainerPort(portMapping: string): number {
  const arrowParts = portMapping.split(/->|=>/);
  if (arrowParts.length >= 2) {
    const match = arrowParts[0]!.match(/(\d{1,5})/);
    if (match?.[1]) {
      const parsed = Number.parseInt(match[1], 10);
      if (Number.isFinite(parsed) && parsed > 0 && parsed <= 65535) return parsed;
    }
  }
  const colonParts = portMapping.split(':');
  if (colonParts.length >= 2) {
    const match = colonParts[colonParts.length - 1]!.match(/(\d{1,5})/);
    if (match?.[1]) {
      const parsed = Number.parseInt(match[1], 10);
      if (Number.isFinite(parsed) && parsed > 0 && parsed <= 65535) return parsed;
    }
  }
  const match = portMapping.match(/(\d{1,5})/);
  if (!match?.[1]) return 3000;
  const parsed = Number.parseInt(match[1], 10);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 65535) return 3000;
  return parsed;
}

function parseEnvContent(raw: string): Map<string, string> {
  const envMap = new Map<string, string>();
  let idx = 0;
  const len = raw.length;
  while (idx < len) {
    while (idx < len && (raw[idx] === '\r' || raw[idx] === '\n' || raw[idx] === ' ' || raw[idx] === '\t')) {
      idx += 1;
    }
    if (idx >= len) break;
    if (raw[idx] === '#') {
      while (idx < len && raw[idx] !== '\n') idx += 1;
      continue;
    }
    if (raw.startsWith('export', idx) && (raw[idx + 6] === ' ' || raw[idx + 6] === '\t')) {
      idx += 6;
      while (idx < len && (raw[idx] === ' ' || raw[idx] === '\t')) idx += 1;
    }
    const keyStart = idx;
    while (idx < len && raw[idx] !== '=' && raw[idx] !== '\n' && raw[idx] !== '\r') {
      idx += 1;
    }
    if (idx >= len || raw[idx] !== '=') {
      while (idx < len && raw[idx] !== '\n') idx += 1;
      continue;
    }
    const key = raw.slice(keyStart, idx).trim();
    idx += 1;
    while (idx < len && (raw[idx] === ' ' || raw[idx] === '\t')) idx += 1;
    let val = '';
    const quote = raw[idx];
    if (quote === '"' || quote === "'") {
      idx += 1;
      while (idx < len) {
        const ch = raw[idx]!;
        if (quote === '"' && ch === '\\' && idx + 1 < len) {
          const next = raw[idx + 1]!;
          if (next === 'n') val += '\n';
          else if (next === 'r') val += '\r';
          else if (next === 't') val += '\t';
          else val += next;
          idx += 2;
          continue;
        }
        if (quote === "'" && ch === "'" && raw.startsWith("'\\''", idx)) {
          val += "'";
          idx += 4;
          continue;
        }
        if (ch === quote) {
          idx += 1;
          break;
        }
        val += ch;
        idx += 1;
      }
      while (idx < len && raw[idx] !== '\n') idx += 1;
    } else {
      const valStart = idx;
      while (idx < len && raw[idx] !== '\n' && raw[idx] !== '\r') {
        if (raw[idx] === '#' && idx > valStart && (raw[idx - 1] === ' ' || raw[idx - 1] === '\t')) {
          break;
        }
        idx += 1;
      }
      val = raw.slice(valStart, idx).trim();
      while (idx < len && raw[idx] !== '\n') idx += 1;
    }
    if (key) {
      envMap.set(key, val);
    }
  }
  return envMap;
}

async function readSandboxEnvMap(
  sandbox: WorkspaceSession['sandbox'],
): Promise<Map<string, string>> {
  const envPath = posixPath.join(WORKSPACE_ROOT, '.env');
  const exists = await sandbox.files.exists(envPath);
  if (!exists) return new Map();
  const raw = await sandbox.files.read(envPath, { format: 'text' });
  return parseEnvContent(raw);
}

function formatEnvValue(val: string): string {
  if (!val) return "''";
  if (/[\r\n]/.test(val) || val.includes("'")) {
    const escaped = val
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\$/g, '\\$')
      .replace(/`/g, '\\`')
      .replace(/\r\n?/g, '\n');
    return `"${escaped}"`;
  }
  if (/[\s#"'\\$=]/.test(val)) {
    return `'${val}'`;
  }
  return val;
}

async function upsertSandboxEnvVars(
  sandbox: WorkspaceSession['sandbox'],
  updates: Record<string, string>,
): Promise<void> {
  const existing = await readSandboxEnvMap(sandbox);
  for (const [k, v] of Object.entries(updates)) {
    if (SAFE_ENV_KEY_REGEX.test(k)) {
      existing.set(k, v);
    }
  }
  const serialized = Array.from(existing.entries())
    .map(([k, v]) => `${k}=${formatEnvValue(v)}`)
    .join('\n')
    .concat(existing.size > 0 ? '\n' : '');
  await sandbox.files.write(posixPath.join(WORKSPACE_ROOT, '.env'), serialized);
}

async function stopDeploymentProcessSafe(
  sandbox: WorkspaceSession['sandbox'],
  pid: number,
  expectedHint?: string,
  expectedDeployId?: string,
): Promise<void> {
  const hint = expectedHint ? expectedHint.replace(/[^a-zA-Z0-9._/-]/g, '') : '';
  const deployId = expectedDeployId ? expectedDeployId.replace(/[^a-zA-Z0-9_-]/g, '') : '';
  const script = [
    `if kill -0 ${pid} 2>/dev/null; then`,
    `  MATCH=0`,
    deployId
      ? `  if tr '\\0' '\\n' < /proc/${pid}/environ 2>/dev/null | grep -Fqx ${shellQuote(`WS_DEPLOY_ID=${deployId}`)}; then MATCH=1; fi`
      : '',
    hint
      ? `  FD1=$(readlink -f /proc/${pid}/fd/1 2>/dev/null || true); FD2=$(readlink -f /proc/${pid}/fd/2 2>/dev/null || true); CMD=$(ps -o args= -p ${pid} 2>/dev/null || true); BASE=$(basename ${shellQuote(hint)}); if [ "$FD1" = ${shellQuote(hint)} ] || [ "$FD2" = ${shellQuote(hint)} ] || echo "$CMD" | grep -Fq "$BASE"; then MATCH=1; fi`
      : `  MATCH=1`,
    `  if [ "$MATCH" = "1" ]; then`,
    `    PGID="$(ps -o pgid= -p ${pid} 2>/dev/null | tr -d ' ')"`,
    `    if [ "$PGID" = "${pid}" ]; then kill -TERM -${pid} 2>/dev/null || true; else kill -TERM ${pid} 2>/dev/null || true; fi`,
    `  fi`,
    'fi',
  ]
    .filter(Boolean)
    .join('\n');
  await runSandboxCommand(sandbox, `sh -c ${shellQuote(script)}`, WORKSPACE_ROOT, 10_000).catch(
    () => undefined,
  );
}

async function publishWorkspaceApp(
  workspaceId: string,
  params: {
    domain: string;
    deploymentType?: 'Autoscale' | 'Reserved VM' | 'Static';
    buildCommand?: string;
    runCommand?: string;
    portMapping?: string;
    secrets?: Record<string, string>;
  },
) {
  const session = await getOrAwakeSession(workspaceId);
  const slug = normalizeDeploySlug(params.domain);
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

  const previousLiveForSlugOrPort: WorkspaceDeploymentRecord[] = [];
  for (const prev of deploymentsById.values()) {
    if (
      prev.workspaceId === workspaceId &&
      prev.status === 'Live' &&
      (prev.slug === slug || prev.port === port)
    ) {
      previousLiveForSlugOrPort.push(prev);
    }
  }

  const stoppedOldRecords: WorkspaceDeploymentRecord[] = [];
  for (const prev of previousLiveForSlugOrPort) {
    if (prev.pid) {
      await stopDeploymentProcessSafe(session.sandbox, prev.pid, prev.logPath, prev.id);
      stoppedOldRecords.push(prev);
    }
  }

  const effectiveRun =
    runCommand ||
    `python3 -m http.server ${port} --directory dist 2>/dev/null || python3 -m http.server ${port}`;

  const launchScript = `${RUNTIME_PATH_PREFIX}
set -a; [ -f .env ] && . ./.env; set +a
export PORT=${port}
export WS_DEPLOY_ID=${shellQuote(deployId)}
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
        `sh -c ${shellQuote(
          `if kill -0 ${pid} 2>/dev/null; then FD1=$(readlink -f /proc/${pid}/fd/1 2>/dev/null || true); FD2=$(readlink -f /proc/${pid}/fd/2 2>/dev/null || true); if tr '\\0' '\\n' < /proc/${pid}/environ 2>/dev/null | grep -Fqx ${shellQuote(`WS_DEPLOY_ID=${deployId}`)} || [ "$FD1" = ${shellQuote(logPath)} ] || [ "$FD2" = ${shellQuote(logPath)} ]; then echo ALIVE; else echo DEAD; fi; else echo DEAD; fi`,
        )}`,
        WORKSPACE_ROOT,
        5_000,
      )
    : { stdout: 'DEAD' };
  const isAlive = aliveRes.stdout.includes('ALIVE');

  for (const prev of previousLiveForSlugOrPort) {
    if (isAlive) {
      prev.status = 'Superseded';
    } else if (stoppedOldRecords.includes(prev)) {
      prev.status = 'Stopped';
    }
  }

  const directHost = session.sandbox.getHost(port);
  const directUrl = directHost.startsWith('http')
    ? directHost
    : `https://${directHost}`;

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
    await stopDeploymentProcessSafe(session.sandbox, rec.pid, rec.logPath, rec.id);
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
  const pidStr = rec.pid ? String(rec.pid) : '';
  const checkCmd = [
    `ALIVE=DEAD`,
    pidStr
      ? `if kill -0 ${pidStr} 2>/dev/null; then`
      : 'if false; then',
    `  FD1=$(readlink -f /proc/${pidStr || '0'}/fd/1 2>/dev/null || true)`,
    `  FD2=$(readlink -f /proc/${pidStr || '0'}/fd/2 2>/dev/null || true)`,
    `  if tr '\\0' '\\n' < /proc/${pidStr || '0'}/environ 2>/dev/null | grep -Fqx ${shellQuote(`WS_DEPLOY_ID=${rec.id}`)} || [ "$FD1" = ${shellQuote(rec.logPath)} ] || [ "$FD2" = ${shellQuote(rec.logPath)} ]; then ALIVE=ALIVE; fi`,
    `fi`,
    `echo "__PID_CHECK__:$ALIVE"`,
    `tail -n 120 ${shellQuote(rec.logPath)} 2>/dev/null || true`,
  ].join('\n');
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
  const existingEnv = await readSandboxEnvMap(session.sandbox);
  const existingPassword = existingEnv.get('PGPASSWORD')?.trim() || '';
  const hasExistingPassword = Boolean(existingPassword);
  const effectivePassword = existingPassword || crypto.randomBytes(18).toString('base64url');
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
  if command -v initdb >/dev/null 2>&1 && command -v pg_ctl >/dev/null 2>&1; then
    PG_DATA="$HOME/.postgres-data"
    if [ ! -f "$PG_DATA/PG_VERSION" ]; then
      initdb -D "$PG_DATA" -A trust -U "$(id -un)" >/dev/null
    fi
    pg_ctl -D "$PG_DATA" -o "-h 127.0.0.1 -p 5432 -k /tmp" -l /tmp/workspace-postgres.log start >/dev/null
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
  const escapedPass = effectivePassword.replace(/'/g, "''");
  const initSql = `DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = '${dbUser}') THEN
    CREATE ROLE ${dbUser} WITH LOGIN PASSWORD '${escapedPass}';
  ${hasExistingPassword ? '' : `ELSE\n    ALTER ROLE ${dbUser} WITH PASSWORD '${escapedPass}';`}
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
      `${RUNTIME_PATH_PREFIX} SUDO=""; if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi; PG_OWNER="$(id -un)"; if [ -f "$HOME/.postgres-data/PG_VERSION" ] || ! id -u postgres >/dev/null 2>&1; then psql -h 127.0.0.1 -p 5432 -U "$PG_OWNER" -d postgres -v ON_ERROR_STOP=1 -f ${shellQuote(sqlInitFile)} || psql -h /tmp -p 5432 -U "$PG_OWNER" -d postgres -v ON_ERROR_STOP=1 -f ${shellQuote(sqlInitFile)}; else $SUDO su - postgres -c "psql -v ON_ERROR_STOP=1 -f ${sqlInitFile}" || psql -h 127.0.0.1 -p 5432 -U postgres -d postgres -v ON_ERROR_STOP=1 -f ${shellQuote(sqlInitFile)}; fi; RC=$?; rm -f ${shellQuote(sqlInitFile)}; exit $RC`,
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
      `${RUNTIME_PATH_PREFIX} if [ -x "$HOME/.venv/bin/python3" ] && command -v uv >/dev/null 2>&1; then uv pip install --python "$HOME/.venv/bin/python3" --quiet psycopg2-binary >/dev/null 2>&1 || true; elif [ -x "$HOME/.venv/bin/python3" ] && "$HOME/.venv/bin/python3" -m pip --version >/dev/null 2>&1; then "$HOME/.venv/bin/python3" -m pip install -q psycopg2-binary >/dev/null 2>&1 || true; elif command -v uv >/dev/null 2>&1; then uv pip install --system --break-system-packages --quiet psycopg2-binary >/dev/null 2>&1 || uv pip install --system --quiet psycopg2-binary >/dev/null 2>&1 || true; fi`,
    )}`,
    WORKSPACE_ROOT,
    60_000,
  ).catch(() => undefined);

  const databaseUrl = `postgresql://${dbUser}:${encodeURIComponent(effectivePassword)}@127.0.0.1:5432/${dbName}`;
  const envUpdates: Record<string, string> = {
    DATABASE_URL: databaseUrl,
    PGHOST: '127.0.0.1',
    PGPORT: '5432',
    PGUSER: dbUser,
    PGPASSWORD: effectivePassword,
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
    const exists = await session.sandbox.files.exists(sqlitePath);
    if (!exists) {
      throw new HttpStatusError(404, `SQLite database file not found: ${cleanTarget}`);
    }
    const pyScript = `
import json, sqlite3, sys
from urllib.parse import quote
db_path = sys.argv[1]
conn = sqlite3.connect(f"file:{quote(db_path)}?mode=ro", uri=True)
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
        CASE
          WHEN COALESCE(cl.reltuples, 0) <= 50000 THEN
            COALESCE(
              (xpath('/row/cnt/text()', query_to_xml(format('SELECT count(*) AS cnt FROM %I.%I', c.table_schema, c.table_name), false, true, '')))[1]::text::bigint,
              NULLIF(s.n_live_tup, 0),
              CASE WHEN cl.reltuples >= 0 THEN cl.reltuples::bigint ELSE 0 END,
              0
            )
          ELSE
            COALESCE(NULLIF(s.n_live_tup, 0), CASE WHEN cl.reltuples >= 0 THEN cl.reltuples::bigint ELSE 0 END, 0)
        END::bigint AS "rowCount",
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
      LEFT JOIN pg_namespace n
        ON n.nspname = c.table_schema
      LEFT JOIN pg_class cl
        ON cl.relnamespace = n.oid AND cl.relname = c.table_name AND cl.relkind = 'r'
      WHERE c.table_schema NOT IN ('pg_catalog', 'information_schema')
        AND c.table_schema NOT LIKE 'pg_toast%'
        AND c.table_type = 'BASE TABLE'
      ORDER BY c.table_schema, c.table_name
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
import json, math, sqlite3, sys
db_path, sql_path = sys.argv[1], sys.argv[2]
with open(sql_path, "r", encoding="utf-8") as f:
    sql_text = f.read()
def safe_val(v):
    if isinstance(v, (bytes, bytearray, memoryview)):
        return "0x" + bytes(v).hex()
    if isinstance(v, float) and (math.isnan(v) or math.isinf(v)):
        return str(v)
    return v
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
        last_rows = [{k: safe_val(v) for k, v in zip(last_cols, r)} for r in raw_rows]
    else:
        last_cols = []
        last_rows = []
        if cur.rowcount is not None and cur.rowcount >= 0:
            total_affected += cur.rowcount
conn.commit()
if last_cols:
    print(json.dumps({"columns": last_cols, "rows": last_rows, "rowCount": len(last_rows), "message": f"{len(last_rows)} row(s) returned"}, allow_nan=False))
else:
    print(json.dumps({"columns": [], "rows": [], "rowCount": total_affected, "message": f"Query executed ({total_affected} row(s) affected)"}, allow_nan=False))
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

  const nullSentinel = `__WS_SQL_NULL_${crypto.randomBytes(12).toString('hex')}__`;
  const sqlFile = `/tmp/.ws_pg_q_${crypto.randomUUID()}.sql`;
  const pyFile = `/tmp/.ws_pg_run_${crypto.randomUUID()}.py`;
  await session.sandbox.files.write(sqlFile, trimmedSql);
  await session.sandbox.files.write(
    pyFile,
    `
import csv, datetime, decimal, io, json, math, os, re, subprocess, sys
sql_path = sys.argv[1]
NULL_SENTINEL = ${JSON.stringify(nullSentinel)}

def safe_pg_val(v):
    if v is None:
        return None
    if isinstance(v, (bytes, bytearray, memoryview)):
        return "0x" + bytes(v).hex()
    if isinstance(v, float) and (math.isnan(v) or math.isinf(v)):
        return str(v)
    if isinstance(v, (datetime.datetime, datetime.date, datetime.time)):
        return v.isoformat()
    if isinstance(v, decimal.Decimal):
        return str(v)
    if isinstance(v, (dict, list, bool, int, float, str)):
        return v
    return str(v)

def split_pg_statements(sql_text):
    stmts = []
    buf = []
    i = 0
    n = len(sql_text)
    in_sq = False
    in_dq = False
    in_lc = False
    in_bc = False
    dollar_tag = None
    while i < n:
        ch = sql_text[i]
        nxt = sql_text[i + 1] if i + 1 < n else ""
        if in_lc:
            buf.append(ch)
            if ch == "\\n":
                in_lc = False
            i += 1
            continue
        if in_bc:
            buf.append(ch)
            if ch == "*" and nxt == "/":
                buf.append(nxt)
                in_bc = False
                i += 2
                continue
            i += 1
            continue
        if dollar_tag is not None:
            if sql_text.startswith(dollar_tag, i):
                buf.append(dollar_tag)
                i += len(dollar_tag)
                dollar_tag = None
                continue
            buf.append(ch)
            i += 1
            continue
        if in_sq:
            buf.append(ch)
            if ch == "'" and nxt == "'":
                buf.append(nxt)
                i += 2
                continue
            if ch == "'":
                in_sq = False
            i += 1
            continue
        if in_dq:
            buf.append(ch)
            if ch == '"' and nxt == '"':
                buf.append(nxt)
                i += 2
                continue
            if ch == '"':
                in_dq = False
            i += 1
            continue
        if ch == "-" and nxt == "-":
            in_lc = True
            buf.append(ch)
            i += 1
            continue
        if ch == "/" and nxt == "*":
            in_bc = True
            buf.append(ch)
            i += 1
            continue
        if ch == "'":
            in_sq = True
            buf.append(ch)
            i += 1
            continue
        if ch == '"':
            in_dq = True
            buf.append(ch)
            i += 1
            continue
        if ch == "$":
            m = re.match(r"\\$[A-Za-z_0-9]*\\$", sql_text[i:])
            if m:
                dollar_tag = m.group(0)
                buf.append(dollar_tag)
                i += len(dollar_tag)
                continue
        if ch == ";":
            s = "".join(buf).strip()
            if s:
                stmts.append(s)
            buf = []
            i += 1
            continue
        buf.append(ch)
        i += 1
    tail = "".join(buf).strip()
    if tail:
        stmts.append(tail)
    return stmts

with open(sql_path, "r", encoding="utf-8") as f:
    sql_text = f.read()

try:
    import psycopg2
    conn = psycopg2.connect(os.environ["DATABASE_URL"])
    conn.autocommit = False
    try:
        cur = conn.cursor()
        stmts = split_pg_statements(sql_text)
        last_cols = []
        last_rows = []
        total_affected = 0
        for stmt in stmts:
            cur.execute(stmt)
            if cur.description:
                last_cols = [d[0] for d in cur.description]
                raw_rows = cur.fetchmany(500)
                last_rows = [{k: safe_pg_val(v) for k, v in zip(last_cols, r)} for r in raw_rows]
            else:
                last_cols = []
                last_rows = []
                if cur.rowcount is not None and cur.rowcount >= 0:
                    total_affected += cur.rowcount
        conn.commit()
        if last_cols:
            print(json.dumps({"columns": last_cols, "rows": last_rows, "rowCount": len(last_rows), "message": f"{len(last_rows)} row(s) returned"}, allow_nan=False))
        else:
            print(json.dumps({"columns": [], "rows": [], "rowCount": total_affected, "message": f"Query executed ({total_affected} row(s) affected)"}, allow_nan=False))
    except Exception as exc:
        conn.rollback()
        sys.stderr.write(str(exc))
        sys.exit(1)
    finally:
        conn.close()
    sys.exit(0)
except ImportError:
    pass

proc = subprocess.run(
    ["psql", os.environ["DATABASE_URL"], "-v", "ON_ERROR_STOP=1", f"--pset=null={NULL_SENTINEL}", "--csv", "-f", sql_path],
    capture_output=True, text=True
)
if proc.returncode != 0:
    sys.stderr.write(proc.stderr or proc.stdout)
    sys.exit(proc.returncode)
out = proc.stdout.strip()
if not out:
    print(json.dumps({"columns": [], "rows": [], "rowCount": 0, "message": "Query executed successfully."}))
    sys.exit(0)
cmd_tag_re = re.compile(r"^(CREATE|INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|GRANT|REVOKE|BEGIN|COMMIT|ROLLBACK|ANALYZE|VACUUM|COPY|SET|COMMENT|DO|DISCARD|LOCK|MERGE|REFRESH|REINDEX|SECURITY|UNLISTEN|NOTIFY|LISTEN)\\b")
raw_lines = out.splitlines()
filtered_lines = []
tag_lines = []
for ln in raw_lines:
    stripped = ln.strip()
    if stripped and cmd_tag_re.match(stripped) and "," not in stripped:
        tag_lines.append(stripped)
    elif stripped or filtered_lines:
        filtered_lines.append(ln)
if not filtered_lines:
    print(json.dumps({"columns": [], "rows": [], "rowCount": 0, "message": "; ".join(tag_lines) or "OK"}))
    sys.exit(0)
reader = csv.reader(io.StringIO("\\n".join(filtered_lines)))
all_rows = list(reader)
if not all_rows:
    print(json.dumps({"columns": [], "rows": [], "rowCount": 0, "message": "; ".join(tag_lines) or "OK"}))
    sys.exit(0)
cols = all_rows[0]
data_rows = []
for r in all_rows[1:501]:
    obj = {}
    for idx, c in enumerate(cols):
        val = r[idx] if idx < len(r) else None
        obj[c] = None if val == NULL_SENTINEL else val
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

app.use('/api/ide-state', express.text({ type: 'text/*', limit: '100mb' }));
app.use('/api/ide-state', express.json({ limit: '100mb' }));
app.use('/api', express.json({ limit: '4mb' }));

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

const WORKSPACE_STATE_DIR = '/home/user/.workspace-state';
const WORKSPACE_DEPS_FILE = `${WORKSPACE_STATE_DIR}/deps.json`;

async function writeSandboxDepsFile(
  sandbox: Sandbox,
  manifest: PersistedPackageManifest,
): Promise<void> {
  try {
    await sandbox.files.makeDir(WORKSPACE_STATE_DIR);
    await sandbox.files.write(
      WORKSPACE_DEPS_FILE,
      JSON.stringify(manifest, null, 2),
    );
  } catch {
  }
}

function mergeStringLists(a: string[] = [], b: string[] = []): string[] {
  return Array.from(
    new Set(
      [...a, ...b].map((x) => x.trim()).filter(Boolean),
    ),
  ).slice(0, 500);
}

async function recordPackageManifestDelta(
  workspaceId: string,
  delta: Partial<PersistedPackageManifest>,
): Promise<PersistedPackageManifest> {
  const entry = persistedIndex.get(workspaceId);
  const current = entry?.packages
    ? sanitizePackageManifest(entry.packages) || emptyPackageManifest()
    : emptyPackageManifest();
  const next: PersistedPackageManifest = {
    pip: mergeStringLists(current.pip, delta.pip),
    uv: mergeStringLists(current.uv, delta.uv),
    npm: mergeStringLists(current.npm, delta.npm),
    cargo: mergeStringLists(current.cargo, delta.cargo),
    go: mergeStringLists(current.go, delta.go),
    nix: mergeStringLists(current.nix, delta.nix),
    pythonVersions: mergeStringLists(
      current.pythonVersions,
      delta.pythonVersions,
    ),
    runtimes: mergeStringLists(current.runtimes, delta.runtimes),
    updatedAt: Date.now(),
  };
  if (entry) {
    entry.packages = next;
    savePersistedIndex();
  }
  const session = sessions.get(workspaceId);
  if (session && session.status !== 'terminated') {
    await writeSandboxDepsFile(session.sandbox, next);
  }
  return next;
}

async function snapshotWorkspacePackages(
  workspaceId: string,
): Promise<{ manifest: PersistedPackageManifest; totalCount: number }> {
  const session = await getOrAwakeSession(workspaceId);
  const prev =
    sanitizePackageManifest(persistedIndex.get(workspaceId)?.packages) ||
    emptyPackageManifest();

  const runtimeInfo = await listWorkspaceRuntimes(workspaceId).catch(() => ({
    runtimes: [] as WorkspaceRuntimeEntry[],
    pythonVersions: [] as string[],
    nixPackages: [] as string[],
  }));

  const probeScript = [
    RUNTIME_PATH_PREFIX,
    'echo "===INSTALLED_MARKER==="',
    `cat ${shellQuote(`${WORKSPACE_ROOT}/.workspace-installed-packages`)} 2>/dev/null || true`,
    'echo "===PIP_USER==="',
    'python3 -m pip list --user --format=freeze 2>/dev/null | head -n 200 || true',
    'echo "===PIP_REQ==="',
    `cat ${shellQuote(`${WORKSPACE_ROOT}/requirements.txt`)} 2>/dev/null | head -n 200 || true`,
    'echo "===UV_PIP==="',
    'if [ -n "$VIRTUAL_ENV" ]; then uv pip list --format=freeze 2>/dev/null | head -n 200 || true; fi',
    'echo "===NPM_DEPS==="',
    `node -e "try{const p=require('${WORKSPACE_ROOT}/package.json');console.log(Object.keys({...p.dependencies,...p.devDependencies}).join('\\n'))}catch{}" 2>/dev/null || true`,
    'echo "===NPM_GLOBAL==="',
    `npm ls -g --depth=0 --parseable 2>/dev/null | node -e "const fs=require('fs');const lines=fs.readFileSync(0,'utf8').split(/\\r?\\n/).slice(1).filter(Boolean);for(const p of lines){const m=p.match(/node_modules\\/((?:@[^\\/]+\\/)?[^\\/]+)$/);if(m&&m[1]!=='npm'&&m[1]!=='corepack')console.log(m[1]);}" 2>/dev/null | head -n 100 || true`,
    'echo "===GO_MOD==="',
    `awk '{sub(/\\/\\/.*/,"")} /^require[[:space:]]*\\(/{f=1;next} /^\\)/{f=0;next} f && $1!=""{print $1} /^require[[:space:]]+[^\\(]/{if($2!="") print $2}' ${shellQuote(`${WORKSPACE_ROOT}/go.mod`)} 2>/dev/null | head -n 100 || true`,
    'echo "===CARGO_TOML==="',
    `awk '{sub(/#.*/,"")} /^\\[(dependencies|dev-dependencies|build-dependencies)\\][[:space:]]*$/{f=1;next} /^\\[/{f=0;next} f && /=/{sub(/=.*/,""); gsub(/[[:space:]]+/,""); if($0!="") print $0}' ${shellQuote(`${WORKSPACE_ROOT}/Cargo.toml`)} 2>/dev/null | head -n 100 || true`,
  ].join('\n');

  const probe = await runSandboxCommand(
    session.sandbox,
    `sh -c ${shellQuote(probeScript)}`,
    WORKSPACE_ROOT,
    25_000,
  );

  const sections: Record<string, string[]> = {};
  let currentKey = '';
  for (const rawLine of probe.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('===') && line.endsWith('===')) {
      currentKey = line;
      sections[currentKey] = [];
      continue;
    }
    if (currentKey && line && !line.startsWith('#')) {
      (sections[currentKey] ??= []).push(line);
    }
  }

  const excludedPythonTooling = new Set([
    'pip',
    'setuptools',
    'wheel',
    'distribute',
    'pkg-resources',
  ]);
  const filterPythonFreeze = (lines: string[] | undefined) =>
    (lines || [])
      .map((x) => x.trim())
      .filter((x) => {
        if (!x || x.startsWith('-') || !SAFE_PACKAGE_REGEX.test(x)) return false;
        const base = x.split(/[=@\[~<>!]/)[0]?.toLowerCase().replace(/_/g, '-') ?? '';
        return Boolean(base) && !excludedPythonTooling.has(base);
      });

  const markerPip = (sections['===INSTALLED_MARKER==='] || [])
    .map((x) => x.replace(/^(?:pip|uv|\d+(?:\.\d+)*|unknown):/i, '').trim())
    .filter((x) => x && SAFE_PACKAGE_REGEX.test(x) && !x.startsWith('-'));
  const userPip = filterPythonFreeze(sections['===PIP_USER===']);
  const reqPip = filterPythonFreeze(sections['===PIP_REQ===']);
  const uvPip = filterPythonFreeze(sections['===UV_PIP===']);
  const npmLocal = (sections['===NPM_DEPS==='] || []).filter(
    (x) => x && SAFE_PACKAGE_REGEX.test(x) && !x.startsWith('-'),
  );
  const npmGlobal = (sections['===NPM_GLOBAL==='] || []).filter(
    (x) => x && SAFE_PACKAGE_REGEX.test(x) && !x.startsWith('-'),
  );
  const goDeps = (sections['===GO_MOD==='] || []).filter(
    (x) => x && SAFE_PACKAGE_REGEX.test(x) && !x.startsWith('-'),
  );
  const cargoDeps = (sections['===CARGO_TOML==='] || []).filter(
    (x) => x && SAFE_PACKAGE_REGEX.test(x) && !x.startsWith('-'),
  );

  const installedRuntimes = runtimeInfo.runtimes
    .filter((r) => r.installed)
    .map((r) => r.id);

  const manifest: PersistedPackageManifest = {
    pip: mergeStringLists(prev.pip, [...markerPip, ...userPip, ...reqPip]),
    uv: mergeStringLists(prev.uv, uvPip),
    npm: mergeStringLists(prev.npm, [...npmLocal, ...npmGlobal]),
    cargo: mergeStringLists(prev.cargo, cargoDeps),
    go: mergeStringLists(prev.go, goDeps),
    nix: mergeStringLists(prev.nix, runtimeInfo.nixPackages),
    pythonVersions: mergeStringLists(
      prev.pythonVersions,
      runtimeInfo.pythonVersions,
    ),
    runtimes: mergeStringLists(prev.runtimes, installedRuntimes),
    updatedAt: Date.now(),
  };

  const entry = persistedIndex.get(workspaceId);
  if (entry) {
    entry.packages = manifest;
    savePersistedIndex();
  }
  await writeSandboxDepsFile(session.sandbox, manifest);

  const totalCount =
    manifest.pip.length +
    manifest.uv.length +
    manifest.npm.length +
    manifest.cargo.length +
    manifest.go.length +
    manifest.nix.length +
    manifest.pythonVersions.length;

  return { manifest, totalCount };
}

async function restoreWorkspacePackages(
  workspaceId: string,
  overrideManifest?: PersistedPackageManifest,
): Promise<{
  restored: Record<string, number>;
  errors: string[];
  manifest: PersistedPackageManifest;
}> {
  const session = await getOrAwakeSession(workspaceId);
  let manifest = overrideManifest
    ? sanitizePackageManifest(overrideManifest)
    : sanitizePackageManifest(persistedIndex.get(workspaceId)?.packages);

  if (!manifest) {
    try {
      const content = await session.sandbox.files.read(WORKSPACE_DEPS_FILE);
      manifest = sanitizePackageManifest(JSON.parse(content));
    } catch {
    }
  }

  if (!manifest) {
    const empty = emptyPackageManifest();
    return { restored: {}, errors: [], manifest: empty };
  }

  const restored: Record<string, number> = {};
  const errors: string[] = [];

  for (const rt of manifest.runtimes) {
    if (rt === 'python') continue;
    try {
      const res = await installWorkspaceRuntime(workspaceId, rt);
      if (res.exit_code === 0) restored.runtimes = (restored.runtimes ?? 0) + 1;
      else errors.push(`Runtime ${rt}: ${res.stderr.trim() || 'telepítés sikertelen'}`);
    } catch (e) {
      errors.push(`Runtime ${rt}: ${e instanceof Error ? e.message : 'hiba'}`);
    }
  }

  for (const pyVer of manifest.pythonVersions) {
    if (!SAFE_PYTHON_VER_REGEX.test(pyVer)) continue;
    try {
      const res = await installPythonVersion(workspaceId, pyVer);
      if (res.exit_code === 0) {
        restored.pythonVersions = (restored.pythonVersions ?? 0) + 1;
      }
    } catch (e) {
      errors.push(`Python ${pyVer}: ${e instanceof Error ? e.message : 'hiba'}`);
    }
  }

  if (manifest.nix.length > 0) {
    for (let i = 0; i < manifest.nix.length; i += 25) {
      const batch = manifest.nix.slice(i, i + 25);
      if (batch.length === 0) continue;
      try {
        const res = await installNixPackages(workspaceId, batch);
        if (res.exit_code === 0) {
          restored.nix = (restored.nix ?? 0) + batch.length;
        } else {
          errors.push(`Nix: ${res.stderr.trim().slice(0, 200) || 'telepítés sikertelen'}`);
        }
      } catch (e) {
        errors.push(`Nix: ${e instanceof Error ? e.message : 'hiba'}`);
      }
    }
  }

  const managers: Array<{ id: PackageManagerId; list: string[] }> = [
    { id: 'pip', list: manifest.pip },
    { id: 'uv', list: manifest.uv },
    { id: 'npm', list: manifest.npm },
    { id: 'cargo', list: manifest.cargo },
    { id: 'go', list: manifest.go },
  ];

  for (const m of managers) {
    if (m.list.length === 0) continue;
    for (let i = 0; i < m.list.length; i += 25) {
      const batch = m.list
        .slice(i, i + 25)
        .filter((p) => !p.startsWith('-') && SAFE_PACKAGE_REGEX.test(p));
      if (batch.length === 0) continue;
      try {
        const res = await installWorkspacePackages(workspaceId, m.id, batch);
        if (res.packages.length > 0) {
          restored[m.id] = (restored[m.id] ?? 0) + res.packages.length;
        }
        if (res.exit_code !== 0 || res.packages.length < batch.length) {
          errors.push(
            `${m.id}: ${res.stderr.trim().slice(0, 200) || 'telepítés sikertelen'}`,
          );
        }
      } catch (e) {
        errors.push(`${m.id}: ${e instanceof Error ? e.message : 'hiba'}`);
      }
    }
  }

  return { restored, errors, manifest };
}

function validateGitRepoPath(rawPath: string): string {
  if (!rawPath || !rawPath.trim()) {
    throw new HttpStatusError(400, 'Érvénytelen fájlelérési út.');
  }
  const slashed = rawPath.replace(/\\/g, '/');
  if (slashed.includes('\0') || slashed.startsWith('/')) {
    throw new HttpStatusError(400, 'Érvénytelen fájlelérési út.');
  }
  const normalized = path.posix.normalize(slashed);
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.includes('/../') ||
    normalized.startsWith('/')
  ) {
    throw new HttpStatusError(400, 'A fájlútvonalnak a munkaterületen belül kell maradnia.');
  }
  const abs = path.posix.resolve(WORKSPACE_ROOT, normalized);
  if (!abs.startsWith(`${WORKSPACE_ROOT}/`)) {
    throw new HttpStatusError(400, 'A fájlútvonal kívül esik a munkaterületen.');
  }
  return normalized;
}

const INVALID_GIT_REF_REGEX = new RegExp('[\\x00-\\x20\\x7f~^:?*[\\\\]');
const INVALID_GIT_URL_REGEX = new RegExp('[\\x00-\\x1f\\x7f\\s]');

function validateGitBranchOrRef(raw: string): string {
  const ref = raw.trim();
  if (
    !ref ||
    ref.length > 160 ||
    ref.startsWith('-') ||
    ref.startsWith('/') ||
    ref.endsWith('/') ||
    ref.endsWith('.') ||
    ref.endsWith('.lock') ||
    ref.includes('..') ||
    ref.includes('//') ||
    ref.includes('@{') ||
    INVALID_GIT_REF_REGEX.test(ref)
  ) {
    throw new HttpStatusError(400, `Érvénytelen Git ág vagy hivatkozás: "${raw}".`);
  }
  return ref;
}

function validateGitRemoteName(raw: string): string {
  const name = raw.trim();
  if (!name || name.startsWith('-') || !/^[a-zA-Z0-9._-]{1,64}$/.test(name)) {
    throw new HttpStatusError(400, `Érvénytelen távoli név: "${raw}".`);
  }
  return name;
}

function isBlockedGitHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h === '0.0.0.0' ||
    h === '::1' ||
    h === 'metadata.google.internal'
  ) {
    return true;
  }
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  if (/^(fc|fd|fe80):/i.test(h)) return true;
  return false;
}

function validateGitRemoteUrl(raw: string): string {
  const url = raw.trim();
  if (!url || url.length > 500 || url.startsWith('-') || INVALID_GIT_URL_REGEX.test(url)) {
    throw new HttpStatusError(400, 'Érvénytelen Git távoli URL.');
  }
  const lower = url.toLowerCase();
  if (
    lower.startsWith('file:') ||
    lower.startsWith('ext:') ||
    lower.startsWith('git::') ||
    lower.startsWith('fd:')
  ) {
    throw new HttpStatusError(400, 'Ez a Git URL protokoll nem engedélyezett.');
  }
  if (/^git@[a-zA-Z0-9._-]+:[a-zA-Z0-9._/-]+(\.git)?$/.test(url)) {
    const host = url.slice(4, url.indexOf(':'));
    if (isBlockedGitHost(host)) {
      throw new HttpStatusError(400, 'Belső hálózati cím nem engedélyezett.');
    }
    return url;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new HttpStatusError(
      400,
      'Adj meg érvényes https://, http://, ssh:// vagy git@host:repo.git URL-t.',
    );
  }
  if (
    parsed.protocol !== 'https:' &&
    parsed.protocol !== 'http:' &&
    parsed.protocol !== 'ssh:'
  ) {
    throw new HttpStatusError(400, 'Csak HTTPS, HTTP vagy SSH Git URL engedélyezett.');
  }
  if (!parsed.hostname || isBlockedGitHost(parsed.hostname)) {
    throw new HttpStatusError(400, 'Ez a kiszolgáló cím nem engedélyezett.');
  }
  if (parsed.protocol === 'ssh:') {
    if (parsed.password) {
      throw new HttpStatusError(
        400,
        'Ne írj jelszót az SSH URL-be.',
      );
    }
  } else if (parsed.username || parsed.password) {
    throw new HttpStatusError(
      400,
      'Ne írd a tokent vagy jelszót az URL-be; használd a külön token mezőt.',
    );
  }
  return url;
}

function scrubGitSecrets(text: string, token?: string): string {
  if (!token || !text) return text;
  return text.split(token).join('***');
}

async function ensureGitAvailable(sandbox: Sandbox): Promise<void> {
  const probe = await runSandboxCommand(
    sandbox,
    `sh -c ${shellQuote(`${RUNTIME_PATH_PREFIX} command -v git >/dev/null 2>&1`)}`,
    WORKSPACE_ROOT,
    10_000,
  );
  if (probe.exitCode === 0) return;
  const installRes = await runSandboxCommand(
    sandbox,
    `sh -c ${shellQuote(`${RUNTIME_PATH_PREFIX} SUDO=""; if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then SUDO="sudo"; fi; if command -v nix-env >/dev/null 2>&1; then nix-env -iA nixpkgs.git; elif command -v apt-get >/dev/null 2>&1; then $SUDO apt-get update -qq && $SUDO DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git; else echo "Nem található csomagkezelő a git telepítéséhez" >&2; exit 1; fi`)}`,
    WORKSPACE_ROOT,
    180_000,
  );
  if (installRes.exitCode !== 0) {
    throw new HttpStatusError(
      500,
      installRes.stderr.trim() || 'A git telepítése nem sikerült.',
    );
  }
}

async function runGitCommand(
  sandbox: Sandbox,
  args: string[],
  opts?: {
    cwd?: string;
    timeoutMs?: number;
    token?: string;
    extraEnv?: Record<string, string>;
  },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const cwd = opts?.cwd || WORKSPACE_ROOT;
  const timeoutMs = opts?.timeoutMs ?? 60_000;
  const token = opts?.token?.trim() || undefined;
  const gitCmd = `git ${args.map(shellQuote).join(' ')}`;

  const envExports: string[] = [
    'export GIT_TERMINAL_PROMPT=0',
    'export LC_ALL=C.UTF-8',
  ];
  if (opts?.extraEnv) {
    for (const [k, v] of Object.entries(opts.extraEnv)) {
      if (/^[A-Z_][A-Z0-9_]*$/.test(k)) {
        envExports.push(`export ${k}=${shellQuote(v)}`);
      }
    }
  }

  let askpassPath: string | null = null;
  if (token) {
    askpassPath = `/tmp/.git-askpass-${crypto.randomBytes(12).toString('hex')}`;
    const askpassScript =
      '#!/bin/sh\ncase "$1" in\n  *Username*|*username*) echo "x-access-token" ;;\n  *) printf "%s\\n" "$WORKSPACE_GIT_TOKEN" ;;\nesac\n';
    const setupLines = [
      RUNTIME_PATH_PREFIX,
      ...envExports,
      `trap 'rm -f ${shellQuote(askpassPath)}' EXIT INT TERM`,
      `printf %s ${shellQuote(askpassScript)} > ${shellQuote(askpassPath)}`,
      `chmod 700 ${shellQuote(askpassPath)}`,
      `export GIT_ASKPASS=${shellQuote(askpassPath)}`,
      `export WORKSPACE_GIT_TOKEN=${shellQuote(token)}`,
      gitCmd,
    ];
    const res = await runSandboxCommand(
      sandbox,
      `sh -c ${shellQuote(setupLines.join('\n'))}`,
      cwd,
      timeoutMs,
    );
    return {
      stdout: scrubGitSecrets(res.stdout, token),
      stderr: scrubGitSecrets(res.stderr, token),
      exitCode: res.exitCode,
    };
  }

  const lines = [RUNTIME_PATH_PREFIX, ...envExports, gitCmd];
  return runSandboxCommand(
    sandbox,
    `sh -c ${shellQuote(lines.join('\n'))}`,
    cwd,
    timeoutMs,
  );
}

async function ensureWorkspaceGitignore(sandbox: Sandbox): Promise<void> {
  const required = [
    '.env',
    '.env.local',
    '.workspace-installed-packages',
    '.workspace-state/',
    '.device_bridge/',
    '.shortcut_inputs/',
  ];
  const giPath = `${WORKSPACE_ROOT}/.gitignore`;
  let existing = '';
  try {
    existing = await sandbox.files.read(giPath);
  } catch {
    existing = '';
  }
  const existingLines = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const missing = required.filter((r) => !existingLines.has(r));
  if (missing.length === 0) return;
  const prefix =
    existing.length === 0 ? '' : existing.endsWith('\n') ? '' : '\n';
  await sandbox.files.write(giPath, `${existing}${prefix}${missing.join('\n')}\n`);
}

async function getGitStatus(workspaceId: string) {
  const session = await getOrAwakeSession(workspaceId);
  await ensureGitAvailable(session.sandbox);
  const check = await runGitCommand(session.sandbox, [
    'rev-parse',
    '--is-inside-work-tree',
  ]);
  if (check.exitCode !== 0 || check.stdout.trim() !== 'true') {
    return {
      initialized: false,
      branch: null,
      upstream: null,
      ahead: 0,
      behind: 0,
      userName: '',
      userEmail: '',
      remotes: [] as Array<{ name: string; fetchUrl: string; pushUrl: string }>,
      staged: [] as Array<{ path: string; status: string; oldPath?: string }>,
      unstaged: [] as Array<{ path: string; status: string; oldPath?: string }>,
      untracked: [] as string[],
      conflicted: [] as string[],
      stashCount: 0,
    };
  }

  const [statusRes, remotesRes, nameRes, emailRes, stashRes] =
    await Promise.all([
      runGitCommand(session.sandbox, [
        'status',
        '--porcelain=v2',
        '--branch',
        '-uall',
        '-z',
      ]),
      runGitCommand(session.sandbox, ['remote', '-v']),
      runGitCommand(session.sandbox, ['config', '--get', 'user.name']),
      runGitCommand(session.sandbox, ['config', '--get', 'user.email']),
      runGitCommand(session.sandbox, ['stash', 'list']),
    ]);

  if (statusRes.exitCode !== 0) {
    throw new HttpStatusError(
      400,
      statusRes.stderr.trim() || 'Nem sikerült lekérni a Git állapotot.',
    );
  }

  let branch: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const staged: Array<{ path: string; status: string; oldPath?: string }> = [];
  const unstaged: Array<{ path: string; status: string; oldPath?: string }> = [];
  const untracked: string[] = [];
  const conflicted: string[] = [];

  const tokens = statusRes.stdout.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const line = tokens[i];
    if (!line) continue;
    if (line.startsWith('# branch.head ')) {
      const val = line.slice('# branch.head '.length).trim();
      branch = val === '(detached)' ? 'HEAD (leválasztott)' : val;
    } else if (line.startsWith('# branch.upstream ')) {
      upstream = line.slice('# branch.upstream '.length).trim();
    } else if (line.startsWith('# branch.ab ')) {
      const m = line.match(/\+(\d+)\s+-(\d+)/);
      if (m) {
        ahead = Number(m[1]) || 0;
        behind = Number(m[2]) || 0;
      }
    } else if (line.startsWith('? ')) {
      untracked.push(line.slice(2));
    } else if (line.startsWith('u ')) {
      const parts = line.split(' ');
      if (parts.length >= 11) conflicted.push(parts.slice(10).join(' '));
    } else if (line.startsWith('1 ')) {
      const parts = line.split(' ');
      if (parts.length >= 9) {
        const xy = parts[1] ?? '';
        const filePath = parts.slice(8).join(' ');
        if (xy[0] && xy[0] !== '.') staged.push({ path: filePath, status: xy[0] });
        if (xy[1] && xy[1] !== '.') unstaged.push({ path: filePath, status: xy[1] });
      }
    } else if (line.startsWith('2 ')) {
      const parts = line.split(' ');
      const orig = tokens[i + 1] ?? undefined;
      if (i + 1 < tokens.length) i += 1;
      if (parts.length >= 10) {
        const xy = parts[1] ?? '';
        const filePath = parts.slice(9).join(' ');
        if (xy[0] && xy[0] !== '.') {
          staged.push({ path: filePath, status: xy[0], oldPath: orig });
        }
        if (xy[1] && xy[1] !== '.') {
          unstaged.push({ path: filePath, status: xy[1], oldPath: orig });
        }
      }
    }
  }

  const remoteMap = new Map<
    string,
    { name: string; fetchUrl: string; pushUrl: string }
  >();
  for (const line of remotesRes.stdout.split(/\r?\n/)) {
    const m = line.match(/^(\S+)\s+(\S+)\s+\((fetch|push)\)$/);
    if (!m) continue;
    const name = m[1];
    const url = m[2];
    const kind = m[3];
    if (!name || !url || !kind) continue;
    const rec = remoteMap.get(name) || { name, fetchUrl: '', pushUrl: '' };
    if (kind === 'fetch') rec.fetchUrl = url;
    else rec.pushUrl = url;
    remoteMap.set(name, rec);
  }

  const stashCount = stashRes.stdout
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0).length;

  return {
    initialized: true,
    branch,
    upstream,
    ahead,
    behind,
    userName: nameRes.exitCode === 0 ? nameRes.stdout.trim() : '',
    userEmail: emailRes.exitCode === 0 ? emailRes.stdout.trim() : '',
    remotes: Array.from(remoteMap.values()),
    staged,
    unstaged,
    untracked,
    conflicted,
    stashCount,
  };
}

async function getGitDiff(
  workspaceId: string,
  opts: { path?: string; staged?: boolean; commit?: string },
) {
  const session = await getOrAwakeSession(workspaceId);
  await ensureGitAvailable(session.sandbox);

  if (opts.commit) {
    const commitHash = opts.commit.trim();
    if (!/^[a-fA-F0-9]{4,64}$/.test(commitHash)) {
      throw new HttpStatusError(400, 'Érvénytelen commit azonosító.');
    }
    const args = ['show', '--stat', '--patch', '--color=never', commitHash];
    if (opts.path) {
      args.push('--', validateGitRepoPath(opts.path));
    }
    const res = await runGitCommand(session.sandbox, args);
    if (res.exitCode !== 0) {
      throw new HttpStatusError(400, res.stderr.trim() || 'Nem sikerült lekérni a commit diffet.');
    }
    return { diff: res.stdout.slice(0, 200_000), truncated: res.stdout.length > 200_000 };
  }

  const safePath = opts.path ? validateGitRepoPath(opts.path) : undefined;
  if (safePath && !opts.staged) {
    const ls = await runGitCommand(session.sandbox, [
      'ls-files',
      '--error-unmatch',
      '--',
      safePath,
    ]);
    if (ls.exitCode !== 0) {
      try {
        const content = await session.sandbox.files.read(`${WORKSPACE_ROOT}/${safePath}`);
        const replacementChars = (content.match(/\uFFFD/g) || []).length;
        if (
          content.includes('\0') ||
          (content.length > 0 && replacementChars / content.length > 0.1)
        ) {
          return {
            diff: `Binary file /dev/null and b/${safePath} differ`,
            truncated: false,
          };
        }
        const allLines = content.split(/\r?\n/);
        const lines = allLines.slice(0, 400);
        const untrackedDiff = [
          `--- /dev/null`,
          `+++ b/${safePath}`,
          `@@ -0,0 +1,${lines.length} @@`,
          ...lines.map((l) => `+${l}`),
        ].join('\n');
        return { diff: untrackedDiff, truncated: allLines.length > 400 };
      } catch {
        return { diff: '', truncated: false };
      }
    }
  }

  const args = ['diff', '--color=never'];
  if (opts.staged) args.push('--cached');
  if (safePath) args.push('--', safePath);
  const res = await runGitCommand(session.sandbox, args);
  return { diff: res.stdout.slice(0, 200_000), truncated: res.stdout.length > 200_000 };
}

async function getGitLog(workspaceId: string, limit = 40) {
  const session = await getOrAwakeSession(workspaceId);
  await ensureGitAvailable(session.sandbox);
  const check = await runGitCommand(session.sandbox, [
    'rev-parse',
    '--is-inside-work-tree',
  ]);
  if (check.exitCode !== 0 || check.stdout.trim() !== 'true') {
    return { commits: [] };
  }
  const headCheck = await runGitCommand(session.sandbox, [
    'rev-parse',
    '--verify',
    'HEAD',
  ]);
  if (headCheck.exitCode !== 0) {
    return { commits: [] };
  }
  const capped = Math.max(1, Math.min(200, Math.trunc(limit) || 40));
  const sep = '\x1f';
  const recSep = '\x1e';
  const format = `%H${sep}%h${sep}%an${sep}%ae${sep}%at${sep}%s${sep}%D${recSep}`;
  const res = await runGitCommand(session.sandbox, [
    'log',
    `-n`,
    String(capped),
    `--pretty=format:${format}`,
  ]);
  if (res.exitCode !== 0) {
    throw new HttpStatusError(
      400,
      res.stderr.trim() || 'Nem sikerült lekérni a commit előzményeket.',
    );
  }
  const commits = res.stdout
    .split(recSep)
    .map((r) => r.trim())
    .filter(Boolean)
    .map((entry) => {
      const [hash, shortHash, authorName, authorEmail, ts, subject, refs] =
        entry.split(sep);
      return {
        hash: hash || '',
        shortHash: shortHash || '',
        authorName: authorName || '',
        authorEmail: authorEmail || '',
        timestamp: Number(ts) ? Number(ts) * 1000 : Date.now(),
        subject: subject || '',
        refs: refs
          ? refs
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : [],
      };
    });
  return { commits };
}

async function getGitBranches(workspaceId: string) {
  const session = await getOrAwakeSession(workspaceId);
  await ensureGitAvailable(session.sandbox);
  const check = await runGitCommand(session.sandbox, [
    'rev-parse',
    '--is-inside-work-tree',
  ]);
  if (check.exitCode !== 0 || check.stdout.trim() !== 'true') {
    return { local: [], remote: [] };
  }
  const res = await runGitCommand(session.sandbox, [
    'for-each-ref',
    '--format=%(HEAD)|%(refname:short)|%(refname)|%(upstream:short)',
    'refs/heads',
    'refs/remotes',
  ]);
  if (res.exitCode !== 0) {
    throw new HttpStatusError(
      400,
      res.stderr.trim() || 'Nem sikerült lekérni az ágakat.',
    );
  }
  const local: Array<{ name: string; current: boolean; upstream: string | null }> = [];
  const remote: string[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [head, shortName, fullName, upstream] = line.split('|');
    if (!shortName || !fullName) continue;
    if (fullName.startsWith('refs/heads/')) {
      local.push({
        name: shortName,
        current: head === '*',
        upstream: upstream || null,
      });
    } else if (
      fullName.startsWith('refs/remotes/') &&
      !shortName.endsWith('/HEAD')
    ) {
      remote.push(shortName);
    }
  }
  return { local, remote };
}

const VALID_IDE_APP_FIELDS = new Set<string>([
  'files',
  'secrets',
  'workflows',
  'chats',
  'deployments',
  'tabs',
  'activeTabId',
  'activeFileName',
  'activeChatId',
  'cloudWorkspaceId',
  'previewPort',
  'previewSourceMode',
]);
const deletedIdeAppIds = new Set<string>();
let ideDbInstance: DatabaseSync | null = null;

function getIdeDb(): DatabaseSync {
  if (ideDbInstance) return ideDbInstance;
  const db = new DatabaseSync(IDE_STATE_DB_FILE);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS ide_meta (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ide_apps (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      template TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_opened_at INTEGER NOT NULL,
      file_count INTEGER NOT NULL,
      languages_json TEXT NOT NULL,
      cloud_workspace_id TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS ide_app_kv (
      app_id TEXT NOT NULL,
      field TEXT NOT NULL,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (app_id, field)
    );
  `);
  ideDbInstance = db;
  return db;
}

function withIdeDbTransaction<T>(fn: (db: DatabaseSync) => T): T {
  const db = getIdeDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn(db);
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
    }
    throw err;
  }
}

function parseJsonSafe(raw: string, fallback: unknown = undefined): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return fallback;
  }
}

function normalizeIdeAppFieldName(rawField: string): string | null {
  const trimmed = rawField.trim();
  if (trimmed === 'previewMode') return 'previewSourceMode';
  return VALID_IDE_APP_FIELDS.has(trimmed) ? trimmed : null;
}

function upsertIdeAppRow(
  db: DatabaseSync,
  rawApp: Record<string, unknown>,
  sortOrder?: number,
): void {
  const id = typeof rawApp.id === 'string' ? rawApp.id.trim() : '';
  if (!id || deletedIdeAppIds.has(id)) return;
  const now = Date.now();
  const name = typeof rawApp.name === 'string' && rawApp.name.trim() ? rawApp.name : 'Alkalmazás';
  const description = typeof rawApp.description === 'string' ? rawApp.description : '';
  const template = typeof rawApp.template === 'string' && rawApp.template ? rawApp.template : 'blank';
  const createdAt = typeof rawApp.createdAt === 'number' && Number.isFinite(rawApp.createdAt) ? rawApp.createdAt : now;
  const updatedAt = typeof rawApp.updatedAt === 'number' && Number.isFinite(rawApp.updatedAt) ? rawApp.updatedAt : now;
  const lastOpenedAt =
    typeof rawApp.lastOpenedAt === 'number' && Number.isFinite(rawApp.lastOpenedAt)
      ? rawApp.lastOpenedAt
      : updatedAt;
  const fileCount = typeof rawApp.fileCount === 'number' && Number.isFinite(rawApp.fileCount) ? rawApp.fileCount : 0;
  const languages = Array.isArray(rawApp.languages)
    ? rawApp.languages.filter((x): x is string => typeof x === 'string')
    : [];
  const cloudWorkspaceId =
    typeof rawApp.cloudWorkspaceId === 'string' && rawApp.cloudWorkspaceId.trim()
      ? rawApp.cloudWorkspaceId.trim()
      : null;

  if (typeof sortOrder === 'number') {
    db.prepare(
      `INSERT INTO ide_apps (id, name, description, template, created_at, updated_at, last_opened_at, file_count, languages_json, cloud_workspace_id, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         description = excluded.description,
         template = excluded.template,
         updated_at = excluded.updated_at,
         last_opened_at = excluded.last_opened_at,
         file_count = excluded.file_count,
         languages_json = excluded.languages_json,
         cloud_workspace_id = excluded.cloud_workspace_id,
         sort_order = excluded.sort_order`,
    ).run(
      id,
      name,
      description,
      template,
      createdAt,
      updatedAt,
      lastOpenedAt,
      fileCount,
      JSON.stringify(languages),
      cloudWorkspaceId,
      sortOrder,
    );
  } else {
    db.prepare(
      `INSERT INTO ide_apps (id, name, description, template, created_at, updated_at, last_opened_at, file_count, languages_json, cloud_workspace_id, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         description = excluded.description,
         template = excluded.template,
         updated_at = excluded.updated_at,
         last_opened_at = excluded.last_opened_at,
         file_count = excluded.file_count,
         languages_json = excluded.languages_json,
         cloud_workspace_id = excluded.cloud_workspace_id`,
    ).run(
      id,
      name,
      description,
      template,
      createdAt,
      updatedAt,
      lastOpenedAt,
      fileCount,
      JSON.stringify(languages),
      cloudWorkspaceId,
    );
  }
}

function writeIdeSnapshotFields(
  db: DatabaseSync,
  appId: string,
  fieldsObj: Record<string, unknown>,
  now = Date.now(),
): void {
  const upsertKv = db.prepare(
    `INSERT INTO ide_app_kv (app_id, field, value_json, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(app_id, field) DO UPDATE SET
       value_json = excluded.value_json,
       updated_at = excluded.updated_at`,
  );
  const deleteKv = db.prepare(`DELETE FROM ide_app_kv WHERE app_id = ? AND field = ?`);

  for (const [rawKey, val] of Object.entries(fieldsObj)) {
    const field = normalizeIdeAppFieldName(rawKey);
    if (!field || val === undefined) continue;
    if (field === 'cloudWorkspaceId') {
      const cleanWs = typeof val === 'string' && val.trim() ? val.trim() : null;
      if (cleanWs === null) {
        deleteKv.run(appId, field);
      } else {
        upsertKv.run(appId, field, JSON.stringify(cleanWs), now);
      }
      db.prepare(`UPDATE ide_apps SET cloud_workspace_id = ? WHERE id = ?`).run(cleanWs, appId);
    } else {
      upsertKv.run(appId, field, JSON.stringify(val), now);
    }
  }
}

function readIdeBootstrapPayload() {
  const db = getIdeDb();
  const metaRows = db.prepare(`SELECT key, value_json FROM ide_meta`).all() as Array<{
    key: string;
    value_json: string;
  }>;
  const metaMap: Record<string, unknown> = {};
  for (const row of metaRows) {
    metaMap[row.key] = parseJsonSafe(row.value_json);
  }

  const appRows = db
    .prepare(
      `SELECT id, name, description, template, created_at, updated_at, last_opened_at, file_count, languages_json, cloud_workspace_id
       FROM ide_apps
       ORDER BY sort_order ASC, last_opened_at DESC, created_at DESC`,
    )
    .all() as Array<{
    id: string;
    name: string;
    description: string;
    template: string;
    created_at: number;
    updated_at: number;
    last_opened_at: number;
    file_count: number;
    languages_json: string;
    cloud_workspace_id: string | null;
  }>;

  const apps = appRows.map((r) => {
    const parsedLangs = parseJsonSafe(r.languages_json, []);
    return {
      id: r.id,
      name: r.name,
      description: r.description,
      template: r.template,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      lastOpenedAt: r.last_opened_at,
      fileCount: r.file_count,
      languages: Array.isArray(parsedLangs)
        ? parsedLangs.filter((x): x is string => typeof x === 'string')
        : [],
      cloudWorkspaceId: r.cloud_workspace_id ?? null,
    };
  });

  const kvRows = db.prepare(`SELECT app_id, field, value_json FROM ide_app_kv`).all() as Array<{
    app_id: string;
    field: string;
    value_json: string;
  }>;
  const snapshots: Record<string, Record<string, unknown>> = {};
  for (const row of kvRows) {
    const field = normalizeIdeAppFieldName(row.field);
    if (!field) continue;
    if (!snapshots[row.app_id]) {
      snapshots[row.app_id] = {};
    }
    snapshots[row.app_id]![field] = parseJsonSafe(row.value_json);
  }

  const hydratedApps = apps.map((app) => {
    if (app.cloudWorkspaceId) return app;
    const snapWs = snapshots[app.id]?.cloudWorkspaceId;
    return typeof snapWs === 'string' && snapWs.trim()
      ? { ...app, cloudWorkspaceId: snapWs.trim() }
      : app;
  });

  return {
    empty: hydratedApps.length === 0,
    apps: hydratedApps,
    activeAppId: typeof metaMap.activeAppId === 'string' ? metaMap.activeAppId : null,
    viewMode: metaMap.viewMode === 'ide' ? 'ide' : 'home',
    settings: metaMap.settings ?? null,
    sshKeys: Array.isArray(metaMap.sshKeys) ? metaMap.sshKeys : null,
    snapshots,
  };
}

function parseRequestBodyRecord(req: Request): Record<string, unknown> {
  if (typeof req.body === 'string') {
    const parsed = parseJsonSafe(req.body, null);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  }
  if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
    return req.body as Record<string, unknown>;
  }
  return {};
}

const REDIS_PREFIX = 'workspace_ide:v1';
const REDIS_META_KEY = `${REDIS_PREFIX}:meta`;
const REDIS_APPS_KEY = `${REDIS_PREFIX}:apps`;
const redisKvKey = (appId: string) => `${REDIS_PREFIX}:kv:${appId}`;

let ideRedisClient: Redis | null = null;
let ideRedisMigratedChecked = false;
let ideRedisRetryAfter = 0;
let sqliteAheadOfRedisFlag: boolean | null = null;
const REDIS_FAILURE_COOLDOWN_MS = 60_000;
const SQLITE_AHEAD_META_KEY = '__sqlite_ahead';

function getRedisConnectionUrl(): string {
  return (
    process.env.REDIS_URL?.trim() ||
    process.env.DRAGONFLY_URL?.trim() ||
    ''
  );
}

function markSqliteAheadOfRedis(): void {
  sqliteAheadOfRedisFlag = true;
  try {
    const db = getIdeDb();
    db.prepare(
      `INSERT INTO ide_meta (key, value_json, updated_at)
       VALUES (?, '"1"', ?)
       ON CONFLICT(key) DO UPDATE SET value_json = '"1"', updated_at = excluded.updated_at`,
    ).run(SQLITE_AHEAD_META_KEY, Date.now());
  } catch {
  }
}

function isSqliteAheadOfRedis(): boolean {
  if (sqliteAheadOfRedisFlag !== null) {
    return sqliteAheadOfRedisFlag;
  }
  try {
    if (!fs.existsSync(IDE_STATE_DB_FILE)) {
      sqliteAheadOfRedisFlag = false;
      return false;
    }
    const db = getIdeDb();
    const row = db
      .prepare(`SELECT value_json FROM ide_meta WHERE key = ?`)
      .get(SQLITE_AHEAD_META_KEY) as { value_json?: string } | undefined;
    sqliteAheadOfRedisFlag = Boolean(row);
    return sqliteAheadOfRedisFlag;
  } catch {
    return false;
  }
}

function clearSqliteAheadOfRedis(): void {
  sqliteAheadOfRedisFlag = false;
  try {
    if (!fs.existsSync(IDE_STATE_DB_FILE)) return;
    const db = getIdeDb();
    db.prepare(`DELETE FROM ide_meta WHERE key = ?`).run(SQLITE_AHEAD_META_KEY);
  } catch {
  }
}

function markIdeRedisUnavailable(err: unknown): void {
  const now = Date.now();
  const shouldLog = now >= ideRedisRetryAfter;
  ideRedisRetryAfter = now + REDIS_FAILURE_COOLDOWN_MS;
  ideRedisMigratedChecked = false;
  if (ideRedisClient) {
    try {
      ideRedisClient.disconnect();
    } catch {
    }
    ideRedisClient = null;
  }
  if (shouldLog) {
    console.warn(
      'Redis unavailable, falling back to SQLite:',
      err instanceof Error ? err.message : err,
    );
  }
}

function getIdeRedis(): Redis | null {
  const url = getRedisConnectionUrl();
  if (!url || Date.now() < ideRedisRetryAfter) return null;
  if (!ideRedisClient) {
    const client = new Redis(url, {
      maxRetriesPerRequest: 1,
      connectTimeout: 3500,
      commandTimeout: 4000,
      enableReadyCheck: true,
      retryStrategy: () => null,
    });
    client.on('error', (err) => {
      markIdeRedisUnavailable(err);
    });
    ideRedisClient = client;
  }
  return ideRedisClient;
}

function normalizeAppRecordObject(
  rawApp: Record<string, unknown>,
  sortOrder?: number,
): (Record<string, unknown> & { id: string; sortOrder: number }) | null {
  const id = typeof rawApp.id === 'string' ? rawApp.id.trim() : '';
  if (!id || deletedIdeAppIds.has(id)) return null;
  const now = Date.now();
  const name = typeof rawApp.name === 'string' && rawApp.name.trim() ? rawApp.name : 'Alkalmazás';
  const description = typeof rawApp.description === 'string' ? rawApp.description : '';
  const template = typeof rawApp.template === 'string' && rawApp.template ? rawApp.template : 'blank';
  const createdAt =
    typeof rawApp.createdAt === 'number' && Number.isFinite(rawApp.createdAt)
      ? rawApp.createdAt
      : now;
  const updatedAt =
    typeof rawApp.updatedAt === 'number' && Number.isFinite(rawApp.updatedAt)
      ? rawApp.updatedAt
      : now;
  const lastOpenedAt =
    typeof rawApp.lastOpenedAt === 'number' && Number.isFinite(rawApp.lastOpenedAt)
      ? rawApp.lastOpenedAt
      : updatedAt;
  const fileCount =
    typeof rawApp.fileCount === 'number' && Number.isFinite(rawApp.fileCount)
      ? rawApp.fileCount
      : 0;
  const languages = Array.isArray(rawApp.languages)
    ? rawApp.languages.filter((x): x is string => typeof x === 'string')
    : [];
  const cloudWorkspaceId =
    typeof rawApp.cloudWorkspaceId === 'string' && rawApp.cloudWorkspaceId.trim()
      ? rawApp.cloudWorkspaceId.trim()
      : null;
  const resolvedSort =
    typeof sortOrder === 'number'
      ? sortOrder
      : typeof rawApp.sortOrder === 'number' && Number.isFinite(rawApp.sortOrder)
        ? rawApp.sortOrder
        : 0;

  return {
    id,
    name,
    description,
    template,
    createdAt,
    updatedAt,
    lastOpenedAt,
    fileCount,
    languages,
    cloudWorkspaceId,
    sortOrder: resolvedSort,
  };
}

async function importPayloadIntoRedis(
  redis: Redis,
  payload: {
    apps?: unknown[];
    activeAppId?: unknown;
    viewMode?: unknown;
    settings?: unknown;
    sshKeys?: unknown[] | null;
    snapshots?: Record<string, unknown>;
  },
): Promise<boolean> {
  const existingCount = await redis.hlen(REDIS_APPS_KEY);
  if (existingCount > 0) {
    return false;
  }

  const pipe = redis.pipeline();
  if (typeof payload.activeAppId === 'string' && payload.activeAppId) {
    pipe.hset(REDIS_META_KEY, 'activeAppId', JSON.stringify(payload.activeAppId));
  }
  if (payload.viewMode === 'ide' || payload.viewMode === 'home') {
    pipe.hset(REDIS_META_KEY, 'viewMode', JSON.stringify(payload.viewMode));
  }
  if (payload.settings && typeof payload.settings === 'object') {
    pipe.hset(REDIS_META_KEY, 'settings', JSON.stringify(payload.settings));
  }
  if (Array.isArray(payload.sshKeys)) {
    pipe.hset(REDIS_META_KEY, 'sshKeys', JSON.stringify(payload.sshKeys));
  }

  const incomingApps = Array.isArray(payload.apps) ? payload.apps : [];
  for (let i = 0; i < incomingApps.length; i += 1) {
    const item = incomingApps[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const normalized = normalizeAppRecordObject(item as Record<string, unknown>, i);
    if (!normalized) continue;
    deletedIdeAppIds.delete(normalized.id);
    pipe.hset(REDIS_APPS_KEY, normalized.id, JSON.stringify(normalized));
  }

  const incomingSnapshots =
    payload.snapshots && typeof payload.snapshots === 'object' && !Array.isArray(payload.snapshots)
      ? payload.snapshots
      : {};
  for (const [appId, rawSnap] of Object.entries(incomingSnapshots)) {
    if (!appId || !rawSnap || typeof rawSnap !== 'object' || Array.isArray(rawSnap)) continue;
    deletedIdeAppIds.delete(appId);
    const kvKey = redisKvKey(appId);
    for (const [rawKey, val] of Object.entries(rawSnap as Record<string, unknown>)) {
      const field = normalizeIdeAppFieldName(rawKey);
      if (!field || val === undefined) continue;
      if (field === 'cloudWorkspaceId') {
        const cleanWs = typeof val === 'string' && val.trim() ? val.trim() : null;
        if (cleanWs === null) {
          pipe.hdel(kvKey, field);
        } else {
          pipe.hset(kvKey, field, JSON.stringify(cleanWs));
        }
      } else {
        pipe.hset(kvKey, field, JSON.stringify(val));
      }
    }
  }

  await pipe.exec();
  return true;
}

async function syncSqliteStateToRedis(redis: Redis): Promise<void> {
  const sqliteData = readIdeBootstrapPayload();
  const existingAppIds = await redis.hkeys(REDIS_APPS_KEY);
  const keepIds = new Set(sqliteData.apps.map((a) => a.id));

  const pipe = redis.pipeline();
  if (sqliteData.activeAppId !== null) {
    pipe.hset(REDIS_META_KEY, 'activeAppId', JSON.stringify(sqliteData.activeAppId));
  } else {
    pipe.hdel(REDIS_META_KEY, 'activeAppId');
  }
  pipe.hset(REDIS_META_KEY, 'viewMode', JSON.stringify(sqliteData.viewMode));
  if (sqliteData.settings !== null) {
    pipe.hset(REDIS_META_KEY, 'settings', JSON.stringify(sqliteData.settings));
  }
  if (sqliteData.sshKeys !== null) {
    pipe.hset(REDIS_META_KEY, 'sshKeys', JSON.stringify(sqliteData.sshKeys));
  }

  for (const oldId of existingAppIds) {
    if (!keepIds.has(oldId)) {
      pipe.hdel(REDIS_APPS_KEY, oldId);
      pipe.del(redisKvKey(oldId));
    }
  }

  for (let i = 0; i < sqliteData.apps.length; i += 1) {
    const normalized = normalizeAppRecordObject(
      sqliteData.apps[i] as unknown as Record<string, unknown>,
      i,
    );
    if (normalized) {
      deletedIdeAppIds.delete(normalized.id);
      pipe.hset(REDIS_APPS_KEY, normalized.id, JSON.stringify(normalized));
    }
  }

  for (const app of sqliteData.apps) {
    const kvKey = redisKvKey(app.id);
    pipe.del(kvKey);
  }

  for (const [appId, snap] of Object.entries(sqliteData.snapshots)) {
    const kvKey = redisKvKey(appId);
    if (!keepIds.has(appId)) {
      pipe.del(kvKey);
    }
    for (const [rawKey, val] of Object.entries(snap)) {
      const field = normalizeIdeAppFieldName(rawKey);
      if (!field || val === undefined) continue;
      if (field === 'cloudWorkspaceId') {
        const cleanWs = typeof val === 'string' && val.trim() ? val.trim() : null;
        if (cleanWs === null) {
          pipe.hdel(kvKey, field);
        } else {
          pipe.hset(kvKey, field, JSON.stringify(cleanWs));
        }
      } else {
        pipe.hset(kvKey, field, JSON.stringify(val));
      }
    }
  }

  await pipe.exec();
  clearSqliteAheadOfRedis();
}

async function ensureRedisSeededFromSqlite(redis: Redis): Promise<void> {
  if (isSqliteAheadOfRedis()) {
    await syncSqliteStateToRedis(redis);
    ideRedisMigratedChecked = true;
    return;
  }
  if (ideRedisMigratedChecked) return;
  if (!fs.existsSync(IDE_STATE_DB_FILE)) {
    ideRedisMigratedChecked = true;
    return;
  }
  const existingCount = await redis.hlen(REDIS_APPS_KEY);
  if (existingCount > 0) {
    ideRedisMigratedChecked = true;
    return;
  }
  const sqliteData = readIdeBootstrapPayload();
  if (!sqliteData.empty && sqliteData.apps.length > 0) {
    await importPayloadIntoRedis(redis, sqliteData);
  }
  ideRedisMigratedChecked = true;
}

async function readIdeBootstrapFromRedis(redis: Redis) {
  await ensureRedisSeededFromSqlite(redis);
  const res = await redis.pipeline().hgetall(REDIS_META_KEY).hgetall(REDIS_APPS_KEY).exec();
  const rawMeta = (res?.[0]?.[1] as Record<string, string> | undefined) ?? {};
  const rawApps = (res?.[1]?.[1] as Record<string, string> | undefined) ?? {};

  const metaMap: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawMeta)) {
    metaMap[k] = parseJsonSafe(v);
  }

  const parsedApps: Array<Record<string, unknown> & { id: string; sortOrder: number }> = [];
  for (const rawJson of Object.values(rawApps)) {
    const parsed = parseJsonSafe(rawJson, null);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const normalized = normalizeAppRecordObject(parsed as Record<string, unknown>);
      if (normalized) parsedApps.push(normalized);
    }
  }

  parsedApps.sort((a, b) => {
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
    const aOpen = typeof a.lastOpenedAt === 'number' ? a.lastOpenedAt : 0;
    const bOpen = typeof b.lastOpenedAt === 'number' ? b.lastOpenedAt : 0;
    if (aOpen !== bOpen) return bOpen - aOpen;
    const aCreated = typeof a.createdAt === 'number' ? a.createdAt : 0;
    const bCreated = typeof b.createdAt === 'number' ? b.createdAt : 0;
    return bCreated - aCreated;
  });

  const apps = parsedApps.map((item) => ({
    id: item.id,
    name: item.name,
    description: item.description,
    template: item.template,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    lastOpenedAt: item.lastOpenedAt,
    fileCount: item.fileCount,
    languages: item.languages,
    cloudWorkspaceId: item.cloudWorkspaceId,
  }));

  const snapshots: Record<string, Record<string, unknown>> = {};
  if (apps.length > 0) {
    const kvPipe = redis.pipeline();
    for (const app of apps) {
      kvPipe.hgetall(redisKvKey(app.id));
    }
    const kvResults = await kvPipe.exec();
    apps.forEach((app, idx) => {
      const rowMap = (kvResults?.[idx]?.[1] as Record<string, string> | undefined) ?? {};
      const snap: Record<string, unknown> = {};
      for (const [rawField, rawVal] of Object.entries(rowMap)) {
        const field = normalizeIdeAppFieldName(rawField);
        if (!field) continue;
        snap[field] = parseJsonSafe(rawVal);
      }
      if (Object.keys(snap).length > 0) {
        snapshots[app.id] = snap;
      }
    });
  }

  return {
    empty: apps.length === 0,
    apps,
    activeAppId: typeof metaMap.activeAppId === 'string' ? metaMap.activeAppId : null,
    viewMode: metaMap.viewMode === 'ide' ? 'ide' : 'home',
    settings: metaMap.settings ?? null,
    sshKeys: Array.isArray(metaMap.sshKeys) ? metaMap.sshKeys : null,
    snapshots,
  };
}

async function saveIdeMetaToRedis(redis: Redis, body: Record<string, unknown>): Promise<void> {
  const pipe = redis.pipeline();
  for (const key of ['activeAppId', 'viewMode', 'settings', 'sshKeys']) {
    if (body[key] !== undefined) {
      pipe.hset(REDIS_META_KEY, key, JSON.stringify(body[key]));
    }
  }
  if (Array.isArray(body.apps)) {
    for (let i = 0; i < body.apps.length; i += 1) {
      const item = body.apps[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const normalized = normalizeAppRecordObject(item as Record<string, unknown>, i);
      if (normalized) {
        pipe.hset(REDIS_APPS_KEY, normalized.id, JSON.stringify(normalized));
      }
    }
  }
  await pipe.exec();
}

async function saveIdeSnapshotToRedis(
  redis: Redis,
  appId: string,
  body: Record<string, unknown>,
): Promise<void> {
  const existingAppRaw = await redis.hget(REDIS_APPS_KEY, appId);
  const existingAppObj = existingAppRaw
    ? (parseJsonSafe(existingAppRaw, null) as Record<string, unknown> | null)
    : null;

  const pipe = redis.pipeline();
  let appToSave: (Record<string, unknown> & { id: string; sortOrder: number }) | null = null;

  if (body.app && typeof body.app === 'object' && !Array.isArray(body.app)) {
    appToSave = normalizeAppRecordObject(
      body.app as Record<string, unknown>,
      typeof existingAppObj?.sortOrder === 'number' ? existingAppObj.sortOrder : undefined,
    );
  } else if (existingAppObj) {
    appToSave = normalizeAppRecordObject(existingAppObj);
  }

  if (body.meta && typeof body.meta === 'object' && !Array.isArray(body.meta)) {
    const metaObj = body.meta as Record<string, unknown>;
    for (const key of ['activeAppId', 'viewMode', 'settings', 'sshKeys']) {
      if (metaObj[key] !== undefined) {
        pipe.hset(REDIS_META_KEY, key, JSON.stringify(metaObj[key]));
      }
    }
  }

  const snapshotObj =
    body.snapshot && typeof body.snapshot === 'object' && !Array.isArray(body.snapshot)
      ? (body.snapshot as Record<string, unknown>)
      : body;

  const kvKey = redisKvKey(appId);
  for (const [rawKey, val] of Object.entries(snapshotObj)) {
    const field = normalizeIdeAppFieldName(rawKey);
    if (!field || val === undefined) continue;
    if (field === 'cloudWorkspaceId') {
      const cleanWs = typeof val === 'string' && val.trim() ? val.trim() : null;
      if (cleanWs === null) {
        pipe.hdel(kvKey, field);
      } else {
        pipe.hset(kvKey, field, JSON.stringify(cleanWs));
      }
      if (appToSave) {
        appToSave.cloudWorkspaceId = cleanWs;
      }
    } else {
      pipe.hset(kvKey, field, JSON.stringify(val));
    }
  }

  if (appToSave) {
    pipe.hset(REDIS_APPS_KEY, appToSave.id, JSON.stringify(appToSave));
  }

  await pipe.exec();
}

async function saveIdeFieldToRedis(
  redis: Redis,
  appId: string,
  field: string,
  value: unknown,
): Promise<void> {
  const kvKey = redisKvKey(appId);
  const pipe = redis.pipeline();
  if (field === 'cloudWorkspaceId') {
    const cleanWs = typeof value === 'string' && value.trim() ? value.trim() : null;
    if (cleanWs === null) {
      pipe.hdel(kvKey, field);
    } else {
      pipe.hset(kvKey, field, JSON.stringify(cleanWs));
    }
    const existingAppRaw = await redis.hget(REDIS_APPS_KEY, appId);
    if (existingAppRaw) {
      const parsed = parseJsonSafe(existingAppRaw, null);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        rec.cloudWorkspaceId = cleanWs;
        pipe.hset(REDIS_APPS_KEY, appId, JSON.stringify(rec));
      }
    }
  } else {
    pipe.hset(kvKey, field, JSON.stringify(value));
  }
  await pipe.exec();
}

async function deleteIdeAppFromRedis(
  redis: Redis,
  appId: string,
  nextActiveAppId: string | null,
): Promise<void> {
  const pipe = redis.pipeline();
  pipe.del(redisKvKey(appId));
  pipe.hdel(REDIS_APPS_KEY, appId);
  if (nextActiveAppId) {
    pipe.hset(REDIS_META_KEY, 'activeAppId', JSON.stringify(nextActiveAppId));
  }
  await pipe.exec();
}

function migratePayloadToSqlite(body: Record<string, unknown>): { imported: boolean } {
  return withIdeDbTransaction((db) => {
    const countRow = db.prepare(`SELECT COUNT(*) AS cnt FROM ide_apps`).get() as {
      cnt: number;
    };
    if (countRow.cnt > 0) {
      return { imported: false };
    }

    const now = Date.now();
    const upsertMeta = db.prepare(
      `INSERT INTO ide_meta (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    );

    if (typeof body.activeAppId === 'string' && body.activeAppId) {
      upsertMeta.run('activeAppId', JSON.stringify(body.activeAppId), now);
    }
    if (body.viewMode === 'ide' || body.viewMode === 'home') {
      upsertMeta.run('viewMode', JSON.stringify(body.viewMode), now);
    }
    if (body.settings && typeof body.settings === 'object') {
      upsertMeta.run('settings', JSON.stringify(body.settings), now);
    }
    if (Array.isArray(body.sshKeys)) {
      upsertMeta.run('sshKeys', JSON.stringify(body.sshKeys), now);
    }

    const incomingApps = Array.isArray(body.apps) ? body.apps : [];
    for (let i = 0; i < incomingApps.length; i += 1) {
      const item = incomingApps[i];
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        if (typeof rec.id === 'string' && rec.id) {
          deletedIdeAppIds.delete(rec.id);
          upsertIdeAppRow(db, rec, i);
        }
      }
    }

    const incomingSnapshots =
      body.snapshots && typeof body.snapshots === 'object' && !Array.isArray(body.snapshots)
        ? (body.snapshots as Record<string, unknown>)
        : {};
    for (const [appId, rawSnap] of Object.entries(incomingSnapshots)) {
      if (!appId || !rawSnap || typeof rawSnap !== 'object' || Array.isArray(rawSnap)) continue;
      deletedIdeAppIds.delete(appId);
      writeIdeSnapshotFields(db, appId, rawSnap as Record<string, unknown>, now);
    }
    return { imported: true };
  });
}

function saveIdeMetaToSqlite(body: Record<string, unknown>): void {
  withIdeDbTransaction((db) => {
    const now = Date.now();
    const upsertMeta = db.prepare(
      `INSERT INTO ide_meta (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    );
    for (const key of ['activeAppId', 'viewMode', 'settings', 'sshKeys']) {
      if (body[key] !== undefined) {
        upsertMeta.run(key, JSON.stringify(body[key]), now);
      }
    }
    if (Array.isArray(body.apps)) {
      for (let i = 0; i < body.apps.length; i += 1) {
        const item = body.apps[i];
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          upsertIdeAppRow(db, item as Record<string, unknown>, i);
        }
      }
    }
  });
}

function saveIdeSnapshotToSqlite(appId: string, body: Record<string, unknown>): void {
  withIdeDbTransaction((db) => {
    const now = Date.now();
    if (body.app && typeof body.app === 'object' && !Array.isArray(body.app)) {
      upsertIdeAppRow(db, body.app as Record<string, unknown>);
    }
    if (body.meta && typeof body.meta === 'object' && !Array.isArray(body.meta)) {
      const metaObj = body.meta as Record<string, unknown>;
      const upsertMeta = db.prepare(
        `INSERT INTO ide_meta (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      );
      for (const key of ['activeAppId', 'viewMode', 'settings', 'sshKeys']) {
        if (metaObj[key] !== undefined) {
          upsertMeta.run(key, JSON.stringify(metaObj[key]), now);
        }
      }
    }
    const snapshotObj =
      body.snapshot && typeof body.snapshot === 'object' && !Array.isArray(body.snapshot)
        ? (body.snapshot as Record<string, unknown>)
        : body;
    writeIdeSnapshotFields(db, appId, snapshotObj, now);
  });
}

function saveIdeFieldToSqlite(appId: string, field: string, value: unknown): void {
  withIdeDbTransaction((db) => {
    writeIdeSnapshotFields(db, appId, { [field]: value }, Date.now());
  });
}

function deleteIdeAppFromSqlite(appId: string, nextActiveAppId: string | null): void {
  withIdeDbTransaction((db) => {
    db.prepare(`DELETE FROM ide_app_kv WHERE app_id = ?`).run(appId);
    db.prepare(`DELETE FROM ide_apps WHERE id = ?`).run(appId);
    if (nextActiveAppId) {
      db.prepare(
        `INSERT INTO ide_meta (key, value_json, updated_at)
         VALUES ('activeAppId', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      ).run(JSON.stringify(nextActiveAppId), Date.now());
    }
  });
}

app.get('/api/ide-state/bootstrap', async (_req, res) => {
  try {
    const redis = getIdeRedis();
    if (redis) {
      try {
        res.json(await readIdeBootstrapFromRedis(redis));
        return;
      } catch (redisErr) {
        markIdeRedisUnavailable(redisErr);
      }
    }
    res.json(readIdeBootstrapPayload());
  } catch (err) {
    sendRouteError(res, err, 'Nem sikerült betölteni a munkaterület adatbázist.');
  }
});

app.post('/api/ide-state/migrate', async (req: Request, res: Response) => {
  try {
    const body = parseRequestBodyRecord(req);
    const result = migratePayloadToSqlite(body);
    const redis = getIdeRedis();
    if (redis) {
      try {
        await ensureRedisSeededFromSqlite(redis);
        const imported = await importPayloadIntoRedis(redis, {
          apps: Array.isArray(body.apps) ? body.apps : [],
          activeAppId: body.activeAppId,
          viewMode: body.viewMode,
          settings: body.settings,
          sshKeys: Array.isArray(body.sshKeys) ? body.sshKeys : undefined,
          snapshots:
            body.snapshots && typeof body.snapshots === 'object' && !Array.isArray(body.snapshots)
              ? (body.snapshots as Record<string, unknown>)
              : {},
        });
        res.json({ ok: true, imported, ...(await readIdeBootstrapFromRedis(redis)) });
        return;
      } catch (redisErr) {
        markIdeRedisUnavailable(redisErr);
      }
    }

    res.json({ ok: true, imported: result.imported, ...readIdeBootstrapPayload() });
  } catch (err) {
    sendRouteError(res, err, 'Nem sikerült átmigrálni az adatokat az adatbázisba.');
  }
});

app.put('/api/ide-state/meta', async (req: Request, res: Response) => {
  try {
    const body = parseRequestBodyRecord(req);
    saveIdeMetaToSqlite(body);
    const redis = getIdeRedis();
    if (redis) {
      try {
        if (isSqliteAheadOfRedis()) {
          await syncSqliteStateToRedis(redis);
        } else {
          await saveIdeMetaToRedis(redis, body);
        }
      } catch (redisErr) {
        markSqliteAheadOfRedis();
        markIdeRedisUnavailable(redisErr);
      }
    } else if (getRedisConnectionUrl()) {
      markSqliteAheadOfRedis();
    }
    res.json({ ok: true });
  } catch (err) {
    sendRouteError(res, err, 'Nem sikerült menteni az alkalmazás metaadatait.');
  }
});

const handleSaveIdeSnapshot = async (req: Request, res: Response) => {
  try {
    const appId = String(req.params.appId || '').trim();
    if (!appId) {
      res.status(400).json({ error: 'Hiányzó app azonosító.' });
      return;
    }
    if (deletedIdeAppIds.has(appId)) {
      res.json({ ok: true, ignored: true });
      return;
    }
    const body = parseRequestBodyRecord(req);
    saveIdeSnapshotToSqlite(appId, body);
    const redis = getIdeRedis();
    if (redis) {
      try {
        if (isSqliteAheadOfRedis()) {
          await syncSqliteStateToRedis(redis);
        } else {
          await saveIdeSnapshotToRedis(redis, appId, body);
        }
      } catch (redisErr) {
        markSqliteAheadOfRedis();
        markIdeRedisUnavailable(redisErr);
      }
    } else if (getRedisConnectionUrl()) {
      markSqliteAheadOfRedis();
    }
    res.json({ ok: true });
  } catch (err) {
    sendRouteError(res, err, 'Nem sikerült menteni az app állapotát az adatbázisba.');
  }
};

app.put('/api/ide-state/apps/:appId/snapshot', handleSaveIdeSnapshot);
app.post('/api/ide-state/apps/:appId/beacon', handleSaveIdeSnapshot);

app.put('/api/ide-state/apps/:appId/field/:field', async (req: Request, res: Response) => {
  try {
    const appId = String(req.params.appId || '').trim();
    const field = normalizeIdeAppFieldName(String(req.params.field || ''));
    if (!appId || !field) {
      res.status(400).json({ error: 'Érvénytelen app vagy mező azonosító.' });
      return;
    }
    if (deletedIdeAppIds.has(appId)) {
      res.json({ ok: true, ignored: true });
      return;
    }
    const body = parseRequestBodyRecord(req);
    saveIdeFieldToSqlite(appId, field, body.value);
    const redis = getIdeRedis();
    if (redis) {
      try {
        if (isSqliteAheadOfRedis()) {
          await syncSqliteStateToRedis(redis);
        } else {
          await saveIdeFieldToRedis(redis, appId, field, body.value);
        }
      } catch (redisErr) {
        markSqliteAheadOfRedis();
        markIdeRedisUnavailable(redisErr);
      }
    } else if (getRedisConnectionUrl()) {
      markSqliteAheadOfRedis();
    }
    res.json({ ok: true });
  } catch (err) {
    sendRouteError(res, err, 'Nem sikerült menteni a munkaterület mezőjét az adatbázisba.');
  }
});

app.delete('/api/ide-state/apps/:appId', async (req: Request, res: Response) => {
  try {
    const appId = String(req.params.appId || '').trim();
    if (!appId) {
      res.status(400).json({ error: 'Hiányzó app azonosító.' });
      return;
    }
    deletedIdeAppIds.add(appId);
    const nextActiveAppId =
      typeof req.query.nextActiveAppId === 'string' && req.query.nextActiveAppId.trim()
        ? req.query.nextActiveAppId.trim()
        : null;
    deleteIdeAppFromSqlite(appId, nextActiveAppId);
    const redis = getIdeRedis();
    if (redis) {
      try {
        if (isSqliteAheadOfRedis()) {
          await syncSqliteStateToRedis(redis);
        } else {
          await deleteIdeAppFromRedis(redis, appId, nextActiveAppId);
        }
      } catch (redisErr) {
        markSqliteAheadOfRedis();
        markIdeRedisUnavailable(redisErr);
      }
    } else if (getRedisConnectionUrl()) {
      markSqliteAheadOfRedis();
    }
    res.json({ ok: true });
  } catch (err) {
    sendRouteError(res, err, 'Nem sikerült törölni az appot az adatbázisból.');
  }
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, store: getIdeRedis() ? 'redis' : 'sqlite' });
});

app.get('/api/workspaces/config', (_req, res) => {
  res.json(getWorkspaceConfigInfo());
});

app.get('/api/workspaces/sessions', (_req, res) => {
  const list = Array.from(persistedIndex.entries()).map(([workspaceId, entry]) => ({
    workspace_id: workspaceId,
    sandbox_id: entry.sandboxId,
    template_id: entry.templateId,
    status: entry.status,
    app_id: entry.appId ?? null,
    label: entry.label ?? null,
    created_at: entry.createdAt,
    last_opened_at: entry.lastOpenedAt ?? entry.createdAt,
    has_editor_state: Boolean(entry.editorState),
    package_counts: entry.packages
      ? {
          pip: entry.packages.pip.length,
          uv: entry.packages.uv.length,
          npm: entry.packages.npm.length,
          cargo: entry.packages.cargo.length,
          go: entry.packages.go.length,
          nix: entry.packages.nix.length,
          pythonVersions: entry.packages.pythonVersions.length,
          runtimes: entry.packages.runtimes.length,
          updatedAt: entry.packages.updatedAt,
        }
      : null,
  }));
  list.sort((a, b) => b.last_opened_at - a.last_opened_at);
  res.json({ sessions: list });
});

app.get('/api/workspaces/by-app/:appId', (req: Request, res: Response) => {
  const appId = String(req.params.appId || '').trim();
  const matched = findLatestSessionForApp(appId);
  if (!matched) {
    res.json({ found: false, session: null });
    return;
  }
  res.json({
    found: true,
    session: {
      workspace_id: matched.workspaceId,
      sandbox_id: matched.entry.sandboxId,
      template_id: matched.entry.templateId,
      status: matched.entry.status,
      app_id: matched.entry.appId ?? null,
      label: matched.entry.label ?? null,
      created_at: matched.entry.createdAt,
      last_opened_at: matched.entry.lastOpenedAt ?? matched.entry.createdAt,
      editor_state: matched.entry.editorState ?? null,
      packages: matched.entry.packages ?? null,
    },
  });
});

app.post('/api/workspaces', async (req: Request, res: Response) => {
  try {
    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as {
            workspace_id?: unknown;
            template?: unknown;
            app_id?: unknown;
            label?: unknown;
          })
        : {};
    const result = await createOrResumeWorkspace({
      workspaceId:
        typeof body.workspace_id === 'string' ? body.workspace_id : undefined,
      template: typeof body.template === 'string' ? body.template : undefined,
      appId: typeof body.app_id === 'string' ? body.app_id : undefined,
      label: typeof body.label === 'string' ? body.label : undefined,
    });
    res.json(result);
  } catch (err) {
    sendRouteError(res, err, 'Failed to initialize workspace.');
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
      sendRouteError(res, err, 'Failed to execute command.');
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

    const encodedPrefix = `/apps/${encodeURIComponent(slug)}`;
    const qIdx = req.originalUrl.indexOf('?');
    const reqPathname = qIdx >= 0 ? req.originalUrl.slice(0, qIdx) : req.originalUrl;
    const reqQuery = qIdx >= 0 ? req.originalUrl.slice(qIdx) : '';
    if (reqPathname.toLowerCase() === encodedPrefix.toLowerCase()) {
      res.redirect(301, `${encodedPrefix}/${reqQuery}`);
      return;
    }

    let rawPath = '/';
    if (req.originalUrl.toLowerCase().startsWith(encodedPrefix.toLowerCase())) {
      rawPath = req.originalUrl.slice(encodedPrefix.length) || '/';
    }

    await streamPreviewHttpProxy(
      rec.workspaceId,
      rec.port,
      encodedPrefix,
      rawPath,
      req,
      res,
    );
  } catch (err) {
    if (!res.headersSent) {
      const msg = err instanceof Error ? err.message : 'Published app upstream error';
      res.status(502).send(msg);
    }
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

app.get(
  '/api/workspaces/:workspaceId/state',
  (req: Request, res: Response) => {
    const workspaceId = String(req.params.workspaceId || '');
    const entry = persistedIndex.get(workspaceId);
    if (!entry) {
      res.status(404).json({ error: 'Workspace session not found.' });
      return;
    }
    res.json({
      workspace_id: workspaceId,
      app_id: entry.appId ?? null,
      label: entry.label ?? null,
      last_opened_at: entry.lastOpenedAt ?? entry.createdAt,
      editor_state: entry.editorState ?? null,
      packages: entry.packages ?? null,
    });
  },
);

app.post(
  '/api/workspaces/:workspaceId/state',
  (req: Request, res: Response) => {
    const workspaceId = String(req.params.workspaceId || '');
    const entry = persistedIndex.get(workspaceId);
    if (!entry) {
      res.status(404).json({ error: 'Workspace session not found.' });
      return;
    }
    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : {};
    if (typeof body.app_id === 'string' && body.app_id.trim()) {
      entry.appId = body.app_id.trim().slice(0, 120);
    }
    if (typeof body.label === 'string' && body.label.trim()) {
      entry.label = body.label.trim().slice(0, 160);
    }
    if (body.editor_state !== undefined) {
      const sanitized = sanitizeEditorState(body.editor_state);
      if (sanitized) entry.editorState = sanitized;
    }
    entry.lastOpenedAt = Date.now();
    savePersistedIndex();
    res.json({ ok: true, editor_state: entry.editorState ?? null });
  },
);

app.get(
  '/api/workspaces/:workspaceId/packages/snapshot',
  (req: Request, res: Response) => {
    const workspaceId = String(req.params.workspaceId || '');
    const entry = persistedIndex.get(workspaceId);
    if (!entry) {
      res.status(404).json({ error: 'Workspace session not found.' });
      return;
    }
    const manifest =
      sanitizePackageManifest(entry.packages) || emptyPackageManifest();
    const totalCount =
      manifest.pip.length +
      manifest.uv.length +
      manifest.npm.length +
      manifest.cargo.length +
      manifest.go.length +
      manifest.nix.length +
      manifest.pythonVersions.length;
    res.json({ manifest, totalCount });
  },
);

app.post(
  '/api/workspaces/:workspaceId/packages/snapshot',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      res.json(await snapshotWorkspacePackages(workspaceId));
    } catch (err) {
      sendRouteError(res, err, 'Nem sikerült elmenteni a csomaglistát.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/packages/restore',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as { manifest?: unknown })
          : {};
      const override = body.manifest
        ? sanitizePackageManifest(body.manifest)
        : undefined;
      res.json(await restoreWorkspacePackages(workspaceId, override));
    } catch (err) {
      sendRouteError(res, err, 'Nem sikerült visszaállítani a csomagokat.');
    }
  },
);

app.get(
  '/api/workspaces/:workspaceId/git/status',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      res.json(await getGitStatus(workspaceId));
    } catch (err) {
      sendRouteError(res, err, 'Nem sikerült lekérni a Git állapotot.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/git/init',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const session = await getOrAwakeSession(workspaceId);
      await ensureGitAvailable(session.sandbox);
      const body =
        req.body && typeof req.body === 'object'
          ? (req.body as { defaultBranch?: unknown })
          : {};
      const branch =
        typeof body.defaultBranch === 'string' && body.defaultBranch.trim()
          ? validateGitBranchOrRef(body.defaultBranch)
          : 'main';
      await ensureWorkspaceGitignore(session.sandbox);
      let initRes = await runGitCommand(session.sandbox, ['init', '-b', branch]);
      if (initRes.exitCode !== 0) {
        initRes = await runGitCommand(session.sandbox, ['init']);
        if (initRes.exitCode === 0) {
          await runGitCommand(session.sandbox, ['checkout', '-B', branch]);
        }
      }
      if (initRes.exitCode !== 0) {
        throw new HttpStatusError(
          500,
          initRes.stderr.trim() || 'A git init sikertelen.',
        );
      }
      res.json({ ok: true, status: await getGitStatus(workspaceId) });
    } catch (err) {
      sendRouteError(res, err, 'A Git repository inicializálása sikertelen.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/git/clone',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const session = await getOrAwakeSession(workspaceId);
      await ensureGitAvailable(session.sandbox);
      const body =
        req.body && typeof req.body === 'object'
          ? (req.body as {
              url?: unknown;
              branch?: unknown;
              token?: unknown;
            })
          : {};
      const url = validateGitRemoteUrl(typeof body.url === 'string' ? body.url : '');
      const branch =
        typeof body.branch === 'string' && body.branch.trim()
          ? validateGitBranchOrRef(body.branch)
          : undefined;
      const token =
        typeof body.token === 'string' && body.token.trim()
          ? body.token.trim()
          : undefined;

      const cloneSuffix = crypto.randomBytes(8).toString('hex');
      const tmpDir = `/tmp/.git-clone-${cloneSuffix}`;
      const backupWs = `/tmp/.ws-backup-${cloneSuffix}`;
      const args = ['clone', '--depth', '50'];
      if (branch) args.push('--branch', branch);
      args.push('--', url, tmpDir);

      try {
        const cloneRes = await runGitCommand(session.sandbox, args, {
          cwd: '/tmp',
          timeoutMs: 180_000,
          token,
        });
        if (cloneRes.exitCode !== 0) {
          throw new HttpStatusError(
            400,
            cloneRes.stderr.trim() || 'A klónozás sikertelen.',
          );
        }
        const copyScript = [
          'set -e',
          `rm -rf ${shellQuote(backupWs)}`,
          `mkdir -p ${shellQuote(backupWs)}`,
          `find ${shellQuote(WORKSPACE_ROOT)} -mindepth 1 -maxdepth 1 ! -name '.device_bridge' ! -name '.shortcut_inputs' ! -name '.env' ! -name '.env.local' -exec mv -t ${shellQuote(backupWs)} -- {} +`,
          `if [ -e ${shellQuote(`${WORKSPACE_ROOT}/.env`)} ]; then rm -f ${shellQuote(`${tmpDir}/.env`)}; fi`,
          `if [ -e ${shellQuote(`${WORKSPACE_ROOT}/.env.local`)} ]; then rm -f ${shellQuote(`${tmpDir}/.env.local`)}; fi`,
          `if [ -e ${shellQuote(`${WORKSPACE_ROOT}/.device_bridge`)} ]; then rm -rf ${shellQuote(`${tmpDir}/.device_bridge`)}; fi`,
          `if [ -e ${shellQuote(`${WORKSPACE_ROOT}/.shortcut_inputs`)} ]; then rm -rf ${shellQuote(`${tmpDir}/.shortcut_inputs`)}; fi`,
          `if ! cp -a ${shellQuote(tmpDir)}/. ${shellQuote(WORKSPACE_ROOT)}/; then`,
          `  find ${shellQuote(WORKSPACE_ROOT)} -mindepth 1 -maxdepth 1 ! -name '.device_bridge' ! -name '.shortcut_inputs' ! -name '.env' ! -name '.env.local' -exec rm -rf -- {} +`,
          `  if [ -d ${shellQuote(backupWs)} ]; then cp -a ${shellQuote(backupWs)}/. ${shellQuote(WORKSPACE_ROOT)}/ || true; fi`,
          '  exit 1',
          'fi',
          `rm -rf ${shellQuote(backupWs)}`,
        ].join('\n');
        const syncRes = await runSandboxCommand(
          session.sandbox,
          `sh -c ${shellQuote(copyScript)}`,
          '/tmp',
          60_000,
        );
        if (syncRes.exitCode !== 0) {
          throw new HttpStatusError(
            500,
            syncRes.stderr.trim() || 'Nem sikerült bemásolni a klónozott fájlokat.',
          );
        }
        await ensureWorkspaceGitignore(session.sandbox);
      } finally {
        await runSandboxCommand(
          session.sandbox,
          `rm -rf ${shellQuote(tmpDir)} ${shellQuote(backupWs)}`,
          '/tmp',
          15_000,
        ).catch(() => undefined);
      }

      res.json({ ok: true, status: await getGitStatus(workspaceId) });
    } catch (err) {
      sendRouteError(res, err, 'A repository klónozása sikertelen.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/git/config',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const session = await getOrAwakeSession(workspaceId);
      await ensureGitAvailable(session.sandbox);
      const body =
        req.body && typeof req.body === 'object'
          ? (req.body as { userName?: unknown; userEmail?: unknown })
          : {};
      if (typeof body.userName === 'string') {
        const trimmedName = body.userName.trim();
        if (trimmedName) {
          await runGitCommand(session.sandbox, [
            'config',
            'user.name',
            trimmedName.slice(0, 120),
          ]);
        } else {
          await runGitCommand(session.sandbox, ['config', '--unset', 'user.name']);
        }
      }
      if (typeof body.userEmail === 'string') {
        const trimmedEmail = body.userEmail.trim();
        if (trimmedEmail) {
          await runGitCommand(session.sandbox, [
            'config',
            'user.email',
            trimmedEmail.slice(0, 160),
          ]);
        } else {
          await runGitCommand(session.sandbox, ['config', '--unset', 'user.email']);
        }
      }
      res.json({ ok: true, status: await getGitStatus(workspaceId) });
    } catch (err) {
      sendRouteError(res, err, 'Nem sikerült menteni a Git beállításokat.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/git/stage',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const session = await getOrAwakeSession(workspaceId);
      await ensureGitAvailable(session.sandbox);
      const body =
        req.body && typeof req.body === 'object'
          ? (req.body as { paths?: unknown; all?: unknown })
          : {};
      let args: string[];
      if (body.all === true) {
        args = ['add', '-A'];
      } else if (Array.isArray(body.paths)) {
        if (body.paths.length === 0) {
          res.json({ ok: true, status: await getGitStatus(workspaceId) });
          return;
        }
        const safePaths = body.paths
          .filter((p): p is string => typeof p === 'string')
          .slice(0, 200)
          .map(validateGitRepoPath);
        if (safePaths.length === 0) {
          res.json({ ok: true, status: await getGitStatus(workspaceId) });
          return;
        }
        args = ['add', '--', ...safePaths];
      } else {
        res.status(400).json({ error: 'Adj meg fájlokat vagy válaszd az összeset.' });
        return;
      }
      const r = await runGitCommand(session.sandbox, args);
      if (r.exitCode !== 0) {
        throw new HttpStatusError(400, r.stderr.trim() || 'A stage művelet sikertelen.');
      }
      res.json({ ok: true, status: await getGitStatus(workspaceId) });
    } catch (err) {
      sendRouteError(res, err, 'Nem sikerült előkészíteni a változásokat.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/git/unstage',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const session = await getOrAwakeSession(workspaceId);
      await ensureGitAvailable(session.sandbox);
      const body =
        req.body && typeof req.body === 'object'
          ? (req.body as { paths?: unknown; all?: unknown })
          : {};
      const hasHead =
        (await runGitCommand(session.sandbox, ['rev-parse', '--verify', 'HEAD']))
          .exitCode === 0;
      let args: string[];
      if (body.all === true) {
        args = hasHead ? ['reset', 'HEAD'] : ['rm', '--cached', '-r', '--ignore-unmatch', '.'];
      } else if (Array.isArray(body.paths)) {
        if (body.paths.length === 0) {
          res.json({ ok: true, status: await getGitStatus(workspaceId) });
          return;
        }
        const safePaths = body.paths
          .filter((p): p is string => typeof p === 'string')
          .slice(0, 200)
          .map(validateGitRepoPath);
        if (safePaths.length === 0) {
          res.json({ ok: true, status: await getGitStatus(workspaceId) });
          return;
        }
        args = hasHead
          ? ['reset', 'HEAD', '--', ...safePaths]
          : ['rm', '--cached', '--ignore-unmatch', '--', ...safePaths];
      } else {
        res.status(400).json({ error: 'Adj meg fájlokat vagy válaszd az összeset.' });
        return;
      }
      const r = await runGitCommand(session.sandbox, args);
      if (r.exitCode !== 0) {
        throw new HttpStatusError(400, r.stderr.trim() || 'Az unstage művelet sikertelen.');
      }
      res.json({ ok: true, status: await getGitStatus(workspaceId) });
    } catch (err) {
      sendRouteError(res, err, 'Nem sikerült kivenni a fájlokat a stage-ből.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/git/discard',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const session = await getOrAwakeSession(workspaceId);
      await ensureGitAvailable(session.sandbox);
      const body =
        req.body && typeof req.body === 'object'
          ? (req.body as { paths?: unknown; untracked?: unknown })
          : {};
      if (!Array.isArray(body.paths) || body.paths.length === 0) {
        res.status(400).json({ error: 'paths tömb kötelező.' });
        return;
      }
      const safePaths = body.paths
        .filter((p): p is string => typeof p === 'string')
        .slice(0, 100)
        .map(validateGitRepoPath);
      const r = body.untracked
        ? await runGitCommand(session.sandbox, ['clean', '-fd', '--', ...safePaths])
        : await runGitCommand(session.sandbox, ['checkout', '--', ...safePaths]);
      if (r.exitCode !== 0) {
        throw new HttpStatusError(400, r.stderr.trim() || 'A visszaállítás sikertelen.');
      }
      res.json({ ok: true, status: await getGitStatus(workspaceId) });
    } catch (err) {
      sendRouteError(res, err, 'Nem sikerült elvetni a változtatásokat.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/git/commit',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const session = await getOrAwakeSession(workspaceId);
      await ensureGitAvailable(session.sandbox);
      const body =
        req.body && typeof req.body === 'object'
          ? (req.body as { message?: unknown; amend?: unknown })
          : {};
      const message = typeof body.message === 'string' ? body.message.trim() : '';
      if (!message || message.length > 4000) {
        res.status(400).json({ error: 'Adj meg egy commit üzenetet.' });
        return;
      }
      const nameCheck = await runGitCommand(session.sandbox, ['config', '--get', 'user.name']);
      if (nameCheck.exitCode !== 0 || !nameCheck.stdout.trim()) {
        await runGitCommand(session.sandbox, ['config', 'user.name', 'Workspace User']);
      }
      const emailCheck = await runGitCommand(session.sandbox, ['config', '--get', 'user.email']);
      if (emailCheck.exitCode !== 0 || !emailCheck.stdout.trim()) {
        await runGitCommand(session.sandbox, ['config', 'user.email', 'user@workspace.local']);
      }
      const args = ['commit'];
      if (body.amend === true) args.push('--amend');
      args.push('-m', message);
      const r = await runGitCommand(session.sandbox, args);
      if (r.exitCode !== 0) {
        throw new HttpStatusError(
          400,
          r.stderr.trim() || r.stdout.trim() || 'A commit sikertelen.',
        );
      }
      res.json({
        ok: true,
        output: r.stdout.trim(),
        status: await getGitStatus(workspaceId),
      });
    } catch (err) {
      sendRouteError(res, err, 'A commit művelet sikertelen.');
    }
  },
);

app.get(
  '/api/workspaces/:workspaceId/git/diff',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const filePath = typeof req.query.path === 'string' ? req.query.path : undefined;
      const staged = req.query.staged === 'true' || req.query.staged === '1';
      const commit = typeof req.query.commit === 'string' ? req.query.commit : undefined;
      res.json(await getGitDiff(workspaceId, { path: filePath, staged, commit }));
    } catch (err) {
      sendRouteError(res, err, 'Nem sikerült lekérni a diffet.');
    }
  },
);

app.get(
  '/api/workspaces/:workspaceId/git/log',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const limit = Number.parseInt(String(req.query.limit ?? '40'), 10);
      res.json(await getGitLog(workspaceId, limit));
    } catch (err) {
      sendRouteError(res, err, 'Nem sikerült lekérni a commit előzményeket.');
    }
  },
);

app.get(
  '/api/workspaces/:workspaceId/git/branches',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      res.json(await getGitBranches(workspaceId));
    } catch (err) {
      sendRouteError(res, err, 'Nem sikerült lekérni az ágakat.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/git/branches',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const session = await getOrAwakeSession(workspaceId);
      await ensureGitAvailable(session.sandbox);
      const body =
        req.body && typeof req.body === 'object'
          ? (req.body as { name?: unknown; checkout?: unknown })
          : {};
      const name = validateGitBranchOrRef(
        typeof body.name === 'string' ? body.name : '',
      );
      const args =
        body.checkout === false ? ['branch', '--', name] : ['checkout', '-b', name];
      const r = await runGitCommand(session.sandbox, args);
      if (r.exitCode !== 0) {
        throw new HttpStatusError(400, r.stderr.trim() || 'Az ág létrehozása sikertelen.');
      }
      res.json({
        ok: true,
        status: await getGitStatus(workspaceId),
        branches: await getGitBranches(workspaceId),
      });
    } catch (err) {
      sendRouteError(res, err, 'Nem sikerült létrehozni az ágat.');
    }
  },
);

app.delete(
  '/api/workspaces/:workspaceId/git/branches',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const session = await getOrAwakeSession(workspaceId);
      await ensureGitAvailable(session.sandbox);
      const name = validateGitBranchOrRef(
        typeof req.query.name === 'string' ? req.query.name : '',
      );
      const force = req.query.force === 'true' || req.query.force === '1';
      const r = await runGitCommand(session.sandbox, [
        'branch',
        force ? '-D' : '-d',
        '--',
        name,
      ]);
      if (r.exitCode !== 0) {
        throw new HttpStatusError(400, r.stderr.trim() || 'Az ág törlése sikertelen.');
      }
      res.json({
        ok: true,
        status: await getGitStatus(workspaceId),
        branches: await getGitBranches(workspaceId),
      });
    } catch (err) {
      sendRouteError(res, err, 'Nem sikerült törölni az ágat.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/git/checkout',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const session = await getOrAwakeSession(workspaceId);
      await ensureGitAvailable(session.sandbox);
      const body =
        req.body && typeof req.body === 'object'
          ? (req.body as { target?: unknown })
          : {};
      const target = validateGitBranchOrRef(
        typeof body.target === 'string' ? body.target : '',
      );
      const r = await runGitCommand(session.sandbox, ['checkout', target]);
      if (r.exitCode !== 0) {
        throw new HttpStatusError(400, r.stderr.trim() || 'Az ágváltás sikertelen.');
      }
      res.json({
        ok: true,
        status: await getGitStatus(workspaceId),
        branches: await getGitBranches(workspaceId),
      });
    } catch (err) {
      sendRouteError(res, err, 'Nem sikerült ágat váltani.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/git/merge',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const session = await getOrAwakeSession(workspaceId);
      await ensureGitAvailable(session.sandbox);
      const body =
        req.body && typeof req.body === 'object'
          ? (req.body as { branch?: unknown })
          : {};
      const branch = validateGitBranchOrRef(
        typeof body.branch === 'string' ? body.branch : '',
      );
      const r = await runGitCommand(session.sandbox, ['merge', '--no-edit', '--', branch]);
      if (r.exitCode !== 0) {
        throw new HttpStatusError(
          400,
          r.stderr.trim() || r.stdout.trim() || 'Az összevonás sikertelen (lehetséges ütközés).',
        );
      }
      res.json({
        ok: true,
        output: r.stdout.trim(),
        status: await getGitStatus(workspaceId),
      });
    } catch (err) {
      sendRouteError(res, err, 'Nem sikerült összevonni az ágat.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/git/remote',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const session = await getOrAwakeSession(workspaceId);
      await ensureGitAvailable(session.sandbox);
      const body =
        req.body && typeof req.body === 'object'
          ? (req.body as { action?: unknown; name?: unknown; url?: unknown })
          : {};
      const action = body.action;
      const name = validateGitRemoteName(
        typeof body.name === 'string' ? body.name : 'origin',
      );
      if (action === 'remove') {
        const r = await runGitCommand(session.sandbox, ['remote', 'remove', name]);
        if (r.exitCode !== 0) {
          throw new HttpStatusError(400, r.stderr.trim() || 'A remote törlése sikertelen.');
        }
      } else if (action === 'add' || action === 'set-url') {
        const url = validateGitRemoteUrl(typeof body.url === 'string' ? body.url : '');
        const r = await runGitCommand(session.sandbox, [
          'remote',
          action,
          name,
          url,
        ]);
        if (r.exitCode !== 0) {
          throw new HttpStatusError(
            400,
            r.stderr.trim() || 'A remote mentése sikertelen.',
          );
        }
      } else {
        res.status(400).json({ error: 'Érvénytelen remote művelet.' });
        return;
      }
      res.json({ ok: true, status: await getGitStatus(workspaceId) });
    } catch (err) {
      sendRouteError(res, err, 'Nem sikerült módosítani a távoli tárolót.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/git/fetch',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const session = await getOrAwakeSession(workspaceId);
      await ensureGitAvailable(session.sandbox);
      const body =
        req.body && typeof req.body === 'object'
          ? (req.body as { prune?: unknown; token?: unknown })
          : {};
      const token =
        typeof body.token === 'string' && body.token.trim()
          ? body.token.trim()
          : undefined;
      const args = ['fetch', '--all'];
      if (body.prune) args.push('--prune');
      const r = await runGitCommand(session.sandbox, args, {
        token,
        timeoutMs: 120_000,
      });
      if (r.exitCode !== 0) {
        throw new HttpStatusError(400, r.stderr.trim() || 'A fetch sikertelen.');
      }
      res.json({
        ok: true,
        output: (r.stdout + '\n' + r.stderr).trim(),
        status: await getGitStatus(workspaceId),
        branches: await getGitBranches(workspaceId),
      });
    } catch (err) {
      sendRouteError(res, err, 'Nem sikerült lekérni a távoli változásokat.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/git/pull',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const session = await getOrAwakeSession(workspaceId);
      await ensureGitAvailable(session.sandbox);
      const body =
        req.body && typeof req.body === 'object'
          ? (req.body as { remote?: unknown; branch?: unknown; token?: unknown })
          : {};
      const args = ['pull'];
      if (typeof body.remote === 'string' && body.remote.trim()) {
        args.push(validateGitRemoteName(body.remote));
        if (typeof body.branch === 'string' && body.branch.trim()) {
          args.push(validateGitBranchOrRef(body.branch));
        }
      }
      const token =
        typeof body.token === 'string' && body.token.trim()
          ? body.token.trim()
          : undefined;
      const r = await runGitCommand(session.sandbox, args, {
        token,
        timeoutMs: 120_000,
      });
      if (r.exitCode !== 0) {
        throw new HttpStatusError(
          400,
          r.stderr.trim() || r.stdout.trim() || 'A pull sikertelen.',
        );
      }
      res.json({
        ok: true,
        output: (r.stdout + '\n' + r.stderr).trim(),
        status: await getGitStatus(workspaceId),
      });
    } catch (err) {
      sendRouteError(res, err, 'Nem sikerült lehúzni a változásokat.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/git/push',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const session = await getOrAwakeSession(workspaceId);
      await ensureGitAvailable(session.sandbox);
      const body =
        req.body && typeof req.body === 'object'
          ? (req.body as {
              remote?: unknown;
              branch?: unknown;
              setUpstream?: unknown;
              token?: unknown;
            })
          : {};
      const args = ['push'];
      if (body.setUpstream) args.push('-u');
      if (typeof body.remote === 'string' && body.remote.trim()) {
        args.push(validateGitRemoteName(body.remote));
        if (typeof body.branch === 'string' && body.branch.trim()) {
          args.push(validateGitBranchOrRef(body.branch));
        }
      }
      const token =
        typeof body.token === 'string' && body.token.trim()
          ? body.token.trim()
          : undefined;
      const r = await runGitCommand(session.sandbox, args, {
        token,
        timeoutMs: 120_000,
      });
      if (r.exitCode !== 0) {
        throw new HttpStatusError(
          400,
          r.stderr.trim() || r.stdout.trim() || 'A push sikertelen.',
        );
      }
      res.json({
        ok: true,
        output: (r.stdout + '\n' + r.stderr).trim(),
        status: await getGitStatus(workspaceId),
      });
    } catch (err) {
      sendRouteError(res, err, 'Nem sikerült feltölteni a commitokat.');
    }
  },
);

app.get(
  '/api/workspaces/:workspaceId/git/stash',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const session = await getOrAwakeSession(workspaceId);
      await ensureGitAvailable(session.sandbox);
      const check = await runGitCommand(session.sandbox, [
        'rev-parse',
        '--is-inside-work-tree',
      ]);
      if (check.exitCode !== 0 || check.stdout.trim() !== 'true') {
        res.json({ stashes: [] });
        return;
      }
      const r = await runGitCommand(session.sandbox, ['stash', 'list']);
      if (r.exitCode !== 0) {
        throw new HttpStatusError(
          400,
          r.stderr.trim() || 'Nem sikerült lekérni a stash listát.',
        );
      }
      const stashes = r.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((line, index) => {
          const m = line.match(/^(stash@\{\d+\}):\s*(.*)$/);
          return {
            index,
            ref: m ? m[1] : `stash@{${index}}`,
            message: m ? m[2] : line,
          };
        });
      res.json({ stashes });
    } catch (err) {
      sendRouteError(res, err, 'Nem sikerült lekérni a stash listát.');
    }
  },
);

app.post(
  '/api/workspaces/:workspaceId/git/stash',
  async (req: Request, res: Response) => {
    try {
      const workspaceId = String(req.params.workspaceId || '');
      const session = await getOrAwakeSession(workspaceId);
      await ensureGitAvailable(session.sandbox);
      const body =
        req.body && typeof req.body === 'object'
          ? (req.body as { action?: unknown; message?: unknown; index?: unknown })
          : {};
      const action = body.action;
      const idx =
        typeof body.index === 'number' && Number.isInteger(body.index) && body.index >= 0
          ? body.index
          : 0;
      const ref = `stash@{${idx}}`;
      let args: string[];
      if (action === 'push') {
        args = ['stash', 'push', '-u'];
        if (typeof body.message === 'string' && body.message.trim()) {
          args.push('-m', body.message.trim().slice(0, 200));
        }
      } else if (action === 'pop') {
        args = ['stash', 'pop', ref];
      } else if (action === 'apply') {
        args = ['stash', 'apply', ref];
      } else if (action === 'drop') {
        args = ['stash', 'drop', ref];
      } else {
        res.status(400).json({ error: 'Érvénytelen stash művelet.' });
        return;
      }
      const r = await runGitCommand(session.sandbox, args);
      if (r.exitCode !== 0) {
        throw new HttpStatusError(400, r.stderr.trim() || 'A stash művelet sikertelen.');
      }
      res.json({
        ok: true,
        output: r.stdout.trim(),
        status: await getGitStatus(workspaceId),
      });
    } catch (err) {
      sendRouteError(res, err, 'Nem sikerült végrehajtani a stash műveletet.');
    }
  },
);

app.all(
  /^\/preview-proxy\/([^/]+)\/(\d+)(\/.*)?$/,
  async (req: Request, res: Response) => {
    try {
      let workspaceId = String(req.params[0] || '');
      try {
        workspaceId = decodeURIComponent(workspaceId);
      } catch {
      }
      const port = Number.parseInt(String(req.params[1] || '3000'), 10);
      if (!Number.isFinite(port) || port <= 0 || port > 65535) {
        res.status(400).send('Invalid preview port.');
        return;
      }
      if (NON_HTTP_PREVIEW_PORTS.has(port)) {
        const msg = `A(z) ${port}-es port nem webes előnézeti port (pl. SSH vagy adatbázis). Válassz egy HTTP szerver portot (pl. 3000, 5173 vagy 8000).`;
        const accept = String(req.headers.accept || '');
        if (accept.includes('text/html')) {
          res
            .status(400)
            .type('html')
            .send(
              `<!doctype html><html lang="hu"><head><meta charset="utf-8"><title>Nem támogatott előnézeti port</title><style>body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:#111318;color:#e5e7eb;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px;box-sizing:border-box}.card{max-width:440px;border:1px solid #2b313d;background:#181c24;border-radius:12px;padding:20px}h1{margin:0 0 8px;font-size:15px}p{margin:0;font-size:13px;line-height:1.5;color:#9ca3af}</style></head><body><div class="card"><h1>A(z) ${port}-es port nem használható előnézethez</h1><p>${msg}</p></div></body></html>`,
            );
          return;
        }
        res.status(400).json({ error: msg, port });
        return;
      }
      const prefix = `/preview-proxy/${encodeURIComponent(workspaceId)}/${port}`;
      const rawPath = req.originalUrl.startsWith(prefix)
        ? req.originalUrl.slice(prefix.length) || '/'
        : '/';
      await streamPreviewHttpProxy(
        workspaceId,
        port,
        prefix,
        rawPath,
        req,
        res,
        { notOpenHtmlPort: port },
      );
    } catch (err) {
      if (!res.headersSent) {
        const msg = err instanceof Error ? err.message : 'Preview proxy error';
        res.status(502).send(msg);
      }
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
        offset: {
          type: Type.NUMBER,
          description: 'Optional character offset to start reading from (default 0).',
        },
        limit: {
          type: Type.NUMBER,
          description: 'Optional maximum characters to return (default 40000, max 80000).',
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

async function captureWorkspaceFileFingerprints(
  workspaceId: string,
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  try {
    const session = await getOrAwakeSession(workspaceId);
    const pruneExpr = [...PRUNED_SYNC_DIRS, 'venv', 'build', '.shortcut_inputs']
      .map((dir) => `-name ${shellQuote(dir)}`)
      .join(' -o ');
    const findCmd = `find ${shellQuote(WORKSPACE_ROOT)} \\( ${pruneExpr} \\) -prune -o -type f -printf '%T@\\t%s\\t%P\\0' 2>/dev/null || true`;
    const res = await runSandboxCommand(
      session.sandbox,
      `sh -c ${shellQuote(findCmd)}`,
      WORKSPACE_ROOT,
      10_000,
    );
    if (res.exitCode !== 0 || !res.stdout) return map;
    for (const rec of res.stdout.split('\0')) {
      if (!rec) continue;
      const firstTab = rec.indexOf('\t');
      const secondTab = firstTab >= 0 ? rec.indexOf('\t', firstTab + 1) : -1;
      if (firstTab < 0 || secondTab < 0) continue;
      const mtime = rec.slice(0, firstTab);
      const size = rec.slice(firstTab + 1, secondTab);
      const rel = rec.slice(secondTab + 1);
      if (rel && !isBlockedAgentPath(rel)) {
        map.set(rel, `${mtime}:${size}`);
      }
    }
  } catch {
  }
  return map;
}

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
      const totalChars = data.content.length;
      const rawOffset =
        typeof args.offset === 'number' && Number.isFinite(args.offset)
          ? Math.max(0, Math.min(totalChars, Math.trunc(args.offset)))
          : 0;
      const rawLimit =
        typeof args.limit === 'number' && Number.isFinite(args.limit)
          ? Math.max(1, Math.min(80_000, Math.trunc(args.limit)))
          : 40_000;
      const slice = data.content.slice(rawOffset, rawOffset + rawLimit);
      const truncated = rawOffset + slice.length < totalChars;
      return {
        output: {
          path: data.path,
          content: slice,
          offset: rawOffset,
          limit: rawLimit,
          totalChars,
          truncated,
        },
        summary: `Read ${filePath}`,
        ok: true,
      };
    }
    if (name === 'write_file') {
      const filePath = typeof args.path === 'string' ? args.path.trim() : '';
      if (typeof args.content !== 'string') {
        return {
          output: { error: 'content must be a string.' },
          summary: `Invalid content for ${filePath}`,
          ok: false,
        };
      }
      const content = args.content;
      if (!filePath || isBlockedAgentPath(filePath)) {
        return {
          output: { error: 'Cannot write to protected path.' },
          summary: `Blocked write: ${filePath}`,
          ok: false,
        };
      }
      const res = await writeWorkspaceFile(workspaceId, filePath, content);
      const normalizedRel = posixPath
        .normalize(filePath.replace(/\\/g, '/').replace(/^\/home\/user\/workspace\/?/, ''))
        .replace(/^\.\//, '')
        .replace(/^\/+/, '');
      if (normalizedRel && normalizedRel !== '.') {
        modifiedFiles.add(normalizedRel);
      }
      return {
        output: {
          ok: true,
          path: res.path,
          bytes: Buffer.byteLength(content, 'utf8'),
        },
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
      const before = await captureWorkspaceFileFingerprints(workspaceId);
      const res = await runWorkspaceCommand(workspaceId, command);
      const after = await captureWorkspaceFileFingerprints(workspaceId);
      for (const [rel, fp] of after.entries()) {
        if (before.get(rel) !== fp) {
          modifiedFiles.add(rel);
        }
      }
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
        const trimmedItemText = item.text.trim();
        if (!trimmedItemText) continue;
        const prevItem = history[history.length - 1];
        if (prevItem && prevItem.role === item.role) {
          if (prevItem.text.trim() !== trimmedItemText) {
            prevItem.text = `${prevItem.text}\n${item.text}`;
          }
        } else {
          history.push({ role: item.role, text: item.text });
        }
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

    const abortController = new AbortController();
    const handleClientAbort = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.on('close', handleClientAbort);

    const runAgentLoop = async (modelName: string) => {
      const contents: Content[] = [{ role: 'user', parts: [{ text: fullPrompt }] }];
      const modifiedFiles = new Set<string>();
      const toolActions: { name: string; summary: string; ok: boolean }[] = [];
      const maxSteps = hasSandboxTools ? 8 : 1;

      const wrapStepError = (err: unknown): never => {
        if (err && typeof err === 'object') {
          (err as { hadSideEffects?: boolean }).hadSideEffects =
            modifiedFiles.size > 0 || toolActions.length > 0;
        }
        throw err;
      };

      for (let step = 0; step < maxSteps; step += 1) {
        if (abortController.signal.aborted) {
          throw new HttpStatusError(499, 'Request cancelled by client.');
        }
        let response;
        try {
          response = await ai.models.generateContent({
            model: modelName,
            contents,
            config: {
              abortSignal: abortController.signal,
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
        } catch (err) {
          wrapStepError(err);
        }

        const calls = response!.functionCalls;
        if (!calls || calls.length === 0 || !hasSandboxTools) {
          return {
            response: response!,
            modifiedFiles: Array.from(modifiedFiles),
            toolActions,
          };
        }

        const modelContent = response!.candidates?.[0]?.content;
        if (modelContent) {
          contents.push(modelContent);
        }

        const responseParts = [];
        for (let callIndex = 0; callIndex < calls.length; callIndex += 1) {
          if (abortController.signal.aborted) {
            throw new HttpStatusError(499, 'Request cancelled by client.');
          }
          const call = calls[callIndex]!;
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
          const callId = call.id || `${toolName}_${step}_${callIndex}`;
          responseParts.push(
            createPartFromFunctionResponse(
              callId,
              toolName,
              outcome.output,
            ),
          );
        }
        contents.push({ role: 'user', parts: responseParts });
      }

      if (abortController.signal.aborted) {
        throw new HttpStatusError(499, 'Request cancelled by client.');
      }
      let finalResponse;
      try {
        finalResponse = await ai.models.generateContent({
          model: modelName,
          contents,
          config: {
            abortSignal: abortController.signal,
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
      } catch (err) {
        wrapStepError(err);
      }
      return {
        response: finalResponse!,
        modifiedFiles: Array.from(modifiedFiles),
        toolActions,
      };
    };

    let modelUsed = 'gemini-4-hydrogen';
    let loopResult;
    try {
      try {
        loopResult = await runAgentLoop('gemini-4-hydrogen');
      } catch (primaryErr: unknown) {
        const hadSideEffects = Boolean(
          primaryErr &&
            typeof primaryErr === 'object' &&
            (primaryErr as { hadSideEffects?: unknown }).hadSideEffects,
        );
        if (
          abortController.signal.aborted ||
          hadSideEffects ||
          !isTransientAgentError(primaryErr)
        ) {
          throw primaryErr;
        }
        modelUsed = 'gemini-3.5-flash-lite';
        loopResult = await runAgentLoop('gemini-3.5-flash-lite');
      }
    } finally {
      res.off('close', handleClientAbort);
    }

    if (res.writableEnded || abortController.signal.aborted) {
      return;
    }

    let text = (loopResult.response.text ?? '').trim();
    if (!text) {
      if (
        loopResult.toolActions.some((action) => action.ok) ||
        loopResult.modifiedFiles.length > 0
      ) {
        const actionSummary = loopResult.toolActions
          .map((action) => `- ${action.summary}`)
          .join('\n');
        const filesNote =
          loopResult.modifiedFiles.length > 0
            ? `\nMódosított fájlok: ${loopResult.modifiedFiles.join(', ')}`
            : '';
        text = `Elvégeztem a kért műveleteket:\n${actionSummary}${filesNote}`;
      } else {
        const finishReason = loopResult.response.candidates?.[0]?.finishReason;
        res.status(502).json({
          error: finishReason
            ? `Agent returned an empty response (${finishReason}). Try rephrasing your request.`
            : 'Agent returned an empty response. Please try again.',
        });
        return;
      }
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

interface DeviceBridgeHub {
  clients: Set<WebSocket>;
  activeClient: WebSocket | null;
  pollTimer: ReturnType<typeof setTimeout> | null;
  polling: boolean;
  lastActivityAt: number;
  inFlightIds: Set<string>;
  pendingRequests: Map<string, { ws: WebSocket; timer: ReturnType<typeof setTimeout> }>;
}

const deviceBridgeHubs = new Map<string, DeviceBridgeHub>();

function getOrCreateDeviceBridgeHub(workspaceId: string): DeviceBridgeHub {
  let hub = deviceBridgeHubs.get(workspaceId);
  if (!hub) {
    hub = {
      clients: new Set(),
      activeClient: null,
      pollTimer: null,
      polling: false,
      lastActivityAt: Date.now(),
      inFlightIds: new Set(),
      pendingRequests: new Map(),
    };
    deviceBridgeHubs.set(workspaceId, hub);
  }
  return hub;
}

function hasActiveWorkloadForWorkspace(workspaceId: string): boolean {
  const run = activeRuns.get(workspaceId);
  if (run && run.status === 'running') return true;
  for (const job of shortcutJobs.values()) {
    if (job.workspaceId === workspaceId && job.status === 'running') {
      return true;
    }
  }
  const session = sessions.get(workspaceId);
  if (session && session.activePtys.size > 0) return true;
  return false;
}

function scheduleNextDeviceBridgePoll(workspaceId: string, hub: DeviceBridgeHub, immediate = false): void {
  if (hub.clients.size === 0) return;
  if (hub.pollTimer) {
    clearTimeout(hub.pollTimer);
    hub.pollTimer = null;
  }
  const recentlyActive = Date.now() - hub.lastActivityAt < 10_000;
  const delayMs = immediate
    ? 50
    : recentlyActive || hasActiveWorkloadForWorkspace(workspaceId)
      ? 250
      : 2_000;
  hub.pollTimer = setTimeout(() => {
    hub.pollTimer = null;
    void pollDeviceBridgeRequests(workspaceId, hub);
  }, delayMs);
  hub.pollTimer.unref?.();
}

function wakeDeviceBridgePoll(workspaceId: string): void {
  const hub = deviceBridgeHubs.get(workspaceId);
  if (!hub || hub.clients.size === 0) return;
  hub.lastActivityAt = Date.now();
  if (!hub.polling) {
    scheduleNextDeviceBridgePoll(workspaceId, hub, true);
  }
}

async function withRpcTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} időtúllépés (${timeoutMs} ms).`)),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function computeDeviceRpcTimeoutMs(args: Record<string, unknown> | undefined): number {
  if (!args) return 125_000;
  const rawMs =
    typeof args.timeout_ms === 'number' && Number.isFinite(args.timeout_ms)
      ? args.timeout_ms
      : typeof args.duration_ms === 'number' && Number.isFinite(args.duration_ms)
        ? args.duration_ms
        : typeof args.max_duration_ms === 'number' && Number.isFinite(args.max_duration_ms)
          ? args.max_duration_ms
          : typeof args.seconds === 'number' && Number.isFinite(args.seconds)
            ? args.seconds * 1000
            : typeof args.duration === 'number' && Number.isFinite(args.duration)
              ? args.duration * 1000
              : 0;
  if (rawMs <= 0) return 125_000;
  return Math.min(600_000, Math.max(125_000, Math.trunc(rawMs) + 15_000));
}

async function writeDeviceRpcResponse(
  workspaceId: string,
  reqId: string,
  payload: { ok: boolean; result?: unknown; error?: string },
): Promise<void> {
  const session = sessions.get(workspaceId);
  if (!isWorkspaceSessionActive(session)) return;
  const resPath = posixPath.join(DEVICE_BRIDGE_RPC_DIR, `${reqId}.res.json`);
  const tmpPath = posixPath.join(DEVICE_BRIDGE_RPC_DIR, `${reqId}.res.tmp`);
  try {
    await session.sandbox.files.makeDir(DEVICE_BRIDGE_RPC_DIR);
    await session.sandbox.files.write(tmpPath, JSON.stringify(payload));
    const filesApi = session.sandbox.files as {
      rename?: (from: string, to: string) => Promise<unknown>;
    };
    if (typeof filesApi.rename === 'function') {
      await filesApi.rename(tmpPath, resPath);
    } else {
      await runSandboxCommand(
        session.sandbox,
        `mv -f ${shellQuote(tmpPath)} ${shellQuote(resPath)}`,
        WORKSPACE_ROOT,
        5_000,
      );
    }
  } catch {
  }
}

async function pollDeviceBridgeRequests(
  workspaceId: string,
  hub: DeviceBridgeHub,
): Promise<void> {
  if (hub.polling || hub.clients.size === 0) return;
  const session = sessions.get(workspaceId);
  if (!isWorkspaceSessionActive(session)) {
    scheduleNextDeviceBridgePoll(workspaceId, hub);
    return;
  }

  hub.polling = true;
  try {
    let entries: EntryInfo[] = [];
    try {
      entries = await withRpcTimeout(
        session.sandbox.files.list(DEVICE_BRIDGE_RPC_DIR, { depth: 1 }),
        10_000,
        'Device Bridge files.list',
      );
    } catch {
      return;
    }

    const reqEntries = entries.filter(
      (e) => e.type !== FileType.DIR && e.name.endsWith('.req.json'),
    );
    if (reqEntries.length === 0) return;

    hub.lastActivityAt = Date.now();
    const openClients = Array.from(hub.clients).filter(
      (c) => c.readyState === WebSocket.OPEN,
    );
    if (openClients.length === 0) return;
    const targetWs =
      hub.activeClient && hub.activeClient.readyState === WebSocket.OPEN
        ? hub.activeClient
        : openClients[openClients.length - 1]!;

    for (const entry of reqEntries) {
      const reqId = entry.name.slice(0, -'.req.json'.length);
      if (!/^[a-zA-Z0-9_-]{8,80}$/.test(reqId)) continue;
      if (hub.inFlightIds.has(reqId)) continue;
      hub.inFlightIds.add(reqId);

      const reqPath = posixPath.join(DEVICE_BRIDGE_RPC_DIR, entry.name);
      try {
        const rawText = await withRpcTimeout(
          session.sandbox.files.read(reqPath, { format: 'text' }),
          10_000,
          'Device Bridge files.read',
        );
        await session.sandbox.files.remove(reqPath).catch(() => undefined);
        const parsed = JSON.parse(rawText) as {
          module?: string;
          method?: string;
          args?: Record<string, unknown>;
        };
        const cleanArgs = parsed.args && typeof parsed.args === 'object' ? parsed.args : {};
        const rpcTimeoutMs = computeDeviceRpcTimeoutMs(cleanArgs);
        const timer = setTimeout(() => {
          hub.pendingRequests.delete(reqId);
          hub.inFlightIds.delete(reqId);
          void writeDeviceRpcResponse(workspaceId, reqId, {
            ok: false,
            error: 'A kliens eszköz nem válaszolt időben.',
          });
        }, rpcTimeoutMs);
        timer.unref?.();
        hub.pendingRequests.set(reqId, { ws: targetWs, timer });
        targetWs.send(
          JSON.stringify({
            type: 'rpc_request',
            requestId: reqId,
            module: String(parsed.module || ''),
            method: String(parsed.method || ''),
            args: cleanArgs,
          }),
        );
      } catch (err) {
        const pending = hub.pendingRequests.get(reqId);
        if (pending) {
          clearTimeout(pending.timer);
          hub.pendingRequests.delete(reqId);
        }
        hub.inFlightIds.delete(reqId);
        await writeDeviceRpcResponse(workspaceId, reqId, {
          ok: false,
          error: err instanceof Error ? err.message : 'Érvénytelen eszköz-híd kérés.',
        });
      }
    }
  } finally {
    hub.polling = false;
    scheduleNextDeviceBridgePoll(workspaceId, hub);
  }
}

async function handleDeviceBridgeConnection(ws: WebSocket, workspaceId: string) {
  let closedEarly = false;
  ws.on('close', () => {
    closedEarly = true;
  });
  ws.on('error', () => {
    closedEarly = true;
  });

  try {
    const session = await getOrAwakeSession(workspaceId);
    await ensureDeviceBridgeFiles(session.sandbox);
  } catch {
    if (ws.readyState === WebSocket.OPEN) {
      ws.close(1008);
    }
    return;
  }

  if (
    closedEarly ||
    ws.readyState === WebSocket.CLOSED ||
    ws.readyState === WebSocket.CLOSING
  ) {
    return;
  }

  const hub = getOrCreateDeviceBridgeHub(workspaceId);
  hub.clients.add(ws);
  hub.activeClient = ws;
  hub.lastActivityAt = Date.now();
  scheduleNextDeviceBridgePoll(workspaceId, hub, true);

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(String(raw)) as {
        type?: unknown;
        requestId?: unknown;
        ok?: unknown;
        result?: unknown;
        error?: unknown;
      };
      if (msg.type === 'ping' || msg.type === 'focus') {
        hub.activeClient = ws;
        if (msg.type === 'ping' && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'pong' }));
        }
        return;
      }
      if (msg.type === 'rpc_response' && typeof msg.requestId === 'string') {
        hub.lastActivityAt = Date.now();
        const reqId = msg.requestId;
        const pending = hub.pendingRequests.get(reqId);
        if (pending) {
          clearTimeout(pending.timer);
          hub.pendingRequests.delete(reqId);
        }
        hub.inFlightIds.delete(reqId);
        void writeDeviceRpcResponse(workspaceId, reqId, {
          ok: Boolean(msg.ok),
          result: msg.result,
          error: typeof msg.error === 'string' ? msg.error : undefined,
        });
      }
    } catch {
    }
  });

  const cleanupSocket = () => {
    hub.clients.delete(ws);
    if (hub.activeClient === ws) {
      const remaining = Array.from(hub.clients).filter(
        (c) => c.readyState === WebSocket.OPEN,
      );
      hub.activeClient = remaining.length > 0 ? remaining[remaining.length - 1]! : null;
    }
    for (const [reqId, pending] of Array.from(hub.pendingRequests.entries())) {
      if (pending.ws === ws) {
        clearTimeout(pending.timer);
        hub.pendingRequests.delete(reqId);
        hub.inFlightIds.delete(reqId);
        void writeDeviceRpcResponse(workspaceId, reqId, {
          ok: false,
          error: 'A kliens eszköz bontotta a kapcsolatot.',
        });
      }
    }
    if (hub.clients.size === 0) {
      if (hub.pollTimer) {
        clearTimeout(hub.pollTimer);
        hub.pollTimer = null;
      }
      if (hub.pendingRequests.size === 0) {
        deviceBridgeHubs.delete(workspaceId);
      }
    }
  };

  ws.on('close', cleanupSocket);
  ws.on('error', cleanupSocket);
}

interface ShortcutInputFile {
  name: string;
  content: string;
  encoding?: 'utf8' | 'base64';
}

interface ShortcutJobRecord {
  id: string;
  workspaceId: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  script: string | null;
  hasInlineCode: boolean;
  args: string[];
  inputFiles: string[];
  createdAt: number;
  finishedAt: number | null;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  background: boolean;
  pidFile?: string;
  tempCodePath?: string | null;
  tempStdinPath?: string | null;
  inputsJobDir?: string;
  handle?: CommandHandle;
  renewTimer?: ReturnType<typeof setInterval> | null;
}

const shortcutJobs = new Map<string, ShortcutJobRecord>();
const MAX_SHORTCUT_OUTPUT_CHARS = 128 * 1024;

function pruneOldShortcutJobs(): void {
  if (shortcutJobs.size <= 100) return;
  const entries = Array.from(shortcutJobs.values()).sort((a, b) => a.createdAt - b.createdAt);
  for (const job of entries) {
    if (shortcutJobs.size <= 100) break;
    if (job.status !== 'running') {
      shortcutJobs.delete(job.id);
    }
  }
}

function serializeShortcutJob(job: ShortcutJobRecord) {
  return {
    jobId: job.id,
    workspaceId: job.workspaceId,
    status: job.status,
    script: job.script,
    hasInlineCode: job.hasInlineCode,
    args: job.args,
    inputFiles: job.inputFiles,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt,
    exitCode: job.exitCode,
    stdout: job.stdout,
    stderr: job.stderr,
    output: job.stdout.trimEnd(),
    background: job.background,
    statusUrl: `/api/workspaces/${encodeURIComponent(job.workspaceId)}/shortcuts/jobs/${encodeURIComponent(job.id)}`,
  };
}

function normalizeShortcutArgs(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .slice(0, 100)
      .map((item) => (typeof item === 'string' ? item : String(item ?? '')))
      .map((item) => item.slice(0, 8192));
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (Array.isArray(parsed)) {
          return parsed.slice(0, 100).map((item) => String(item ?? '').slice(0, 8192));
        }
      } catch {
      }
    }
    return [trimmed.slice(0, 8192)];
  }
  return [];
}

function normalizeShortcutInputFiles(raw: unknown): ShortcutInputFile[] {
  if (!Array.isArray(raw)) return [];
  const list: ShortcutInputFile[] = [];
  for (const item of raw.slice(0, 20)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.name !== 'string' || typeof obj.content !== 'string') continue;
    const baseName = posixPath.basename(obj.name.trim()).replace(/[^a-zA-Z0-9._-]/g, '_');
    if (!baseName || baseName === '.' || baseName === '..') continue;
    list.push({
      name: baseName.slice(0, 120),
      content: obj.content,
      encoding: obj.encoding === 'base64' ? 'base64' : 'utf8',
    });
  }
  return list;
}

async function resolveDefaultShortcutWorkspaceId(
  explicitWorkspaceId?: string,
  appId?: string,
): Promise<string> {
  if (explicitWorkspaceId && explicitWorkspaceId.trim()) {
    return explicitWorkspaceId.trim();
  }
  const candidates: string[] = [];
  if (appId && appId.trim()) {
    const matched = findLatestSessionForApp(appId.trim());
    if (matched) candidates.push(matched.workspaceId);
  }
  const sortedEntries = Array.from(persistedIndex.entries())
    .filter(([, entry]) => entry.status !== 'terminated')
    .sort(
      (a, b) =>
        (b[1].lastOpenedAt ?? b[1].createdAt ?? 0) -
        (a[1].lastOpenedAt ?? a[1].createdAt ?? 0),
    );
  for (const [id] of sortedEntries) {
    if (!candidates.includes(id)) {
      candidates.push(id);
    }
  }
  for (const candidateId of candidates) {
    try {
      await getOrAwakeSession(candidateId);
      return candidateId;
    } catch {
    }
  }
  throw new HttpStatusError(404, 'Nincs elérhető aktív munkaterület.');
}

async function runWorkspaceShortcut(
  workspaceId: string,
  params: {
    script?: string;
    code?: string;
    args?: string[];
    stdin?: string;
    files?: ShortcutInputFile[];
    background?: boolean;
    timeoutMs?: number;
  },
) {
  const session = await getOrAwakeSession(workspaceId);
  await ensureDeviceBridgeFiles(session.sandbox);

  const scriptRaw = typeof params.script === 'string' ? params.script.trim() : '';
  const codeRaw = typeof params.code === 'string' ? params.code : '';
  if (!scriptRaw && !codeRaw.trim()) {
    throw new HttpStatusError(400, 'Add meg a futtatandó script útvonalát vagy a Python kódot.');
  }
  if (codeRaw.length > 200_000) {
    throw new HttpStatusError(400, 'A Python kód mérete legfeljebb 200 KB lehet.');
  }

  let resolvedScriptPath: string | null = null;
  if (scriptRaw) {
    resolvedScriptPath = resolveWorkspacePath(scriptRaw);
    const exists = await session.sandbox.files.exists(resolvedScriptPath);
    if (!exists) {
      throw new HttpStatusError(404, `A szkript nem található: ${scriptRaw}`);
    }
  }

  const jobId = crypto.randomUUID();
  const stagedFiles: string[] = [];
  const inputsJobDir = posixPath.join(WORKSPACE_ROOT, '.shortcut_inputs', jobId);
  if (params.files && params.files.length > 0) {
    await session.sandbox.files.makeDir(inputsJobDir);
    for (const file of params.files) {
      const targetPath = posixPath.join(inputsJobDir, file.name);
      if (file.encoding === 'base64') {
        const buf = Buffer.from(file.content, 'base64');
        await session.sandbox.files.write(
          targetPath,
          buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
        );
      } else {
        await session.sandbox.files.write(targetPath, file.content);
      }
      stagedFiles.push(`.shortcut_inputs/${jobId}/${file.name}`);
    }
  }

  const tempCodePath = resolvedScriptPath ? null : `/tmp/.shortcut_code_${jobId}.py`;
  const tempStdinPath = typeof params.stdin === 'string' && params.stdin.length > 0
    ? `/tmp/.shortcut_stdin_${jobId}.txt`
    : null;

  if (tempCodePath) {
    await session.sandbox.files.write(tempCodePath, codeRaw);
  }
  if (tempStdinPath && typeof params.stdin === 'string') {
    await session.sandbox.files.write(tempStdinPath, params.stdin);
  }

  const args = params.args ?? [];
  const targetScript = resolvedScriptPath ?? tempCodePath!;
  const argString = args.map((a) => shellQuote(a)).join(' ');
  const pidFile = `/tmp/.ws_shortcut_${jobId}.pid`;
  const cleanupFiles = [tempCodePath, tempStdinPath, pidFile].filter(Boolean).map((p) => shellQuote(p!)).join(' ');

  const bashScript = [
    RUNTIME_PATH_PREFIX,
    `echo $$ > ${shellQuote(pidFile)}`,
    'set -a; [ -f .env ] && . ./.env; set +a',
    `export SHORTCUT_ARGS=${shellQuote(JSON.stringify(args))}`,
    `export SHORTCUT_INPUT_FILES=${shellQuote(JSON.stringify(stagedFiles))}`,
    cleanupFiles ? `trap 'rm -f ${cleanupFiles}' EXIT` : '',
    tempStdinPath
      ? `python3 ${shellQuote(targetScript)}${argString ? ` ${argString}` : ''} < ${shellQuote(tempStdinPath)}`
      : `python3 ${shellQuote(targetScript)}${argString ? ` ${argString}` : ''}`,
  ]
    .filter(Boolean)
    .join('\n');

  const job: ShortcutJobRecord = {
    id: jobId,
    workspaceId,
    status: 'running',
    script: scriptRaw || null,
    hasInlineCode: Boolean(!scriptRaw && codeRaw),
    args,
    inputFiles: stagedFiles,
    createdAt: Date.now(),
    finishedAt: null,
    exitCode: null,
    stdout: '',
    stderr: '',
    background: Boolean(params.background),
    pidFile,
    tempCodePath,
    tempStdinPath,
    inputsJobDir: stagedFiles.length > 0 ? inputsJobDir : undefined,
    renewTimer: null,
  };
  shortcutJobs.set(jobId, job);
  pruneOldShortcutJobs();
  wakeDeviceBridgePoll(workspaceId);

  const appendOutput = (target: 'stdout' | 'stderr', chunk: string) => {
    const next = job[target] + chunk;
    job[target] =
      next.length > MAX_SHORTCUT_OUTPUT_CHARS
        ? next.slice(next.length - MAX_SHORTCUT_OUTPUT_CHARS)
        : next;
  };

  const handle = await session.sandbox.commands.run(
    `setsid bash -lc ${shellQuote(bashScript)}`,
    {
      cwd: WORKSPACE_ROOT,
      timeoutMs: 0,
      background: true,
      onStdout: (data) => appendOutput('stdout', data),
      onStderr: (data) => appendOutput('stderr', data),
    },
  );
  job.handle = handle;
  job.renewTimer = setInterval(() => {
    session.lastTimeoutRenewedAt = Date.now();
    void session.sandbox.setTimeout(DEFAULT_TIMEOUT_MS).catch(() => undefined);
  }, 45_000);
  job.renewTimer.unref?.();

  const completionPromise = handle
    .wait()
    .then((result) => {
      const code = result.exitCode ?? 0;
      if (job.status === 'running') {
        job.status = code === 0 ? 'completed' : 'failed';
      }
      job.exitCode = code;
      job.finishedAt = Date.now();
    })
    .catch((err: unknown) => {
      const code = err instanceof CommandExitError ? err.exitCode : 1;
      if (job.status === 'running') {
        job.status = 'failed';
      }
      job.exitCode = code;
      job.finishedAt = Date.now();
    })
    .finally(() => {
      if (job.renewTimer) {
        clearInterval(job.renewTimer);
        job.renewTimer = null;
      }
      const cleanupCmd = [
        cleanupFiles ? `rm -f ${cleanupFiles}` : '',
        stagedFiles.length > 0 ? `rm -rf ${shellQuote(inputsJobDir)}` : '',
      ]
        .filter(Boolean)
        .join('; ');
      if (cleanupCmd) {
        void runSandboxCommand(
          session.sandbox,
          `sh -c ${shellQuote(cleanupCmd)}`,
          WORKSPACE_ROOT,
          10_000,
        ).catch(() => undefined);
      }
    });

  if (job.background) {
    void completionPromise;
    return { statusCode: 202, payload: serializeShortcutJob(job) };
  }

  const waitMs =
    typeof params.timeoutMs === 'number' && Number.isFinite(params.timeoutMs)
      ? Math.min(Math.max(Math.trunc(params.timeoutMs), 1000), 120_000)
      : 60_000;

  let timedOut = false;
  let waitTimer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      completionPromise,
      new Promise<void>((resolve) => {
        waitTimer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, waitMs);
        waitTimer.unref?.();
      }),
    ]);
  } finally {
    if (waitTimer) {
      clearTimeout(waitTimer);
      waitTimer = null;
    }
  }

  if (timedOut && job.status === 'running') {
    job.background = true;
    return {
      statusCode: 202,
      payload: {
        ...serializeShortcutJob(job),
        timedOutWaiting: true,
      },
    };
  }

  return { statusCode: 200, payload: serializeShortcutJob(job) };
}

function parseShortcutRequestParams(req: Request) {
  const isPost = req.method === 'POST';
  const body =
    isPost && req.body && typeof req.body === 'object' && !Array.isArray(req.body)
      ? (req.body as Record<string, unknown>)
      : {};
  const q = req.query;
  const script =
    typeof body.script === 'string'
      ? body.script
      : typeof q.script === 'string'
        ? q.script
        : undefined;
  const code =
    typeof body.code === 'string'
      ? body.code
      : typeof q.code === 'string'
        ? q.code
        : undefined;
  const rawArgs = body.args !== undefined ? body.args : q.args;
  const stdin =
    typeof body.stdin === 'string'
      ? body.stdin
      : typeof q.stdin === 'string'
        ? q.stdin
        : undefined;
  const background =
    body.background === true ||
    q.background === 'true' ||
    q.background === '1';
  const rawTimeout = body.timeoutMs ?? q.timeoutMs;
  const timeoutMs =
    typeof rawTimeout === 'number'
      ? rawTimeout
      : typeof rawTimeout === 'string' && /^\d+$/.test(rawTimeout)
        ? Number.parseInt(rawTimeout, 10)
        : undefined;
  const workspaceId =
    typeof body.workspaceId === 'string'
      ? body.workspaceId
      : typeof q.workspaceId === 'string'
        ? q.workspaceId
        : undefined;
  const appId =
    typeof body.appId === 'string'
      ? body.appId
      : typeof q.appId === 'string'
        ? q.appId
        : undefined;
  return {
    script,
    code,
    args: normalizeShortcutArgs(rawArgs),
    stdin,
    files: normalizeShortcutInputFiles(body.files),
    background,
    timeoutMs,
    workspaceId,
    appId,
  };
}

app.all('/api/shortcuts/run', async (req: Request, res: Response) => {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed.' });
    return;
  }
  try {
    const parsed = parseShortcutRequestParams(req);
    const workspaceId = await resolveDefaultShortcutWorkspaceId(parsed.workspaceId, parsed.appId);
    const result = await runWorkspaceShortcut(workspaceId, parsed);
    res.status(result.statusCode).json(result.payload);
  } catch (err) {
    sendRouteError(res, err, 'A Shortcut szkript futtatása sikertelen.');
  }
});

app.all('/api/workspaces/:workspaceId/shortcuts/run', async (req: Request, res: Response) => {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed.' });
    return;
  }
  try {
    const workspaceId = String(req.params.workspaceId || '');
    const parsed = parseShortcutRequestParams(req);
    const result = await runWorkspaceShortcut(workspaceId, parsed);
    res.status(result.statusCode).json(result.payload);
  } catch (err) {
    sendRouteError(res, err, 'A Shortcut szkript futtatása sikertelen.');
  }
});

app.get('/api/workspaces/:workspaceId/shortcuts/jobs', (req: Request, res: Response) => {
  const workspaceId = String(req.params.workspaceId || '');
  const jobs = Array.from(shortcutJobs.values())
    .filter((job) => job.workspaceId === workspaceId)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 30)
    .map(serializeShortcutJob);
  res.json({ jobs });
});

app.get('/api/workspaces/:workspaceId/shortcuts/jobs/:jobId', (req: Request, res: Response) => {
  const workspaceId = String(req.params.workspaceId || '');
  const jobId = String(req.params.jobId || '');
  const job = shortcutJobs.get(jobId);
  if (!job || job.workspaceId !== workspaceId) {
    res.status(404).json({ error: 'Shortcut feladat nem található.' });
    return;
  }
  res.json(serializeShortcutJob(job));
});

app.post('/api/workspaces/:workspaceId/shortcuts/jobs/:jobId/cancel', async (req: Request, res: Response) => {
  const workspaceId = String(req.params.workspaceId || '');
  const jobId = String(req.params.jobId || '');
  const job = shortcutJobs.get(jobId);
  if (!job || job.workspaceId !== workspaceId) {
    res.status(404).json({ error: 'Shortcut feladat nem található.' });
    return;
  }
  if (job.status === 'running') {
    job.status = 'cancelled';
    job.finishedAt = Date.now();
    if (job.renewTimer) {
      clearInterval(job.renewTimer);
      job.renewTimer = null;
    }
    const session = sessions.get(workspaceId);
    if (isWorkspaceSessionActive(session)) {
      const cleanupFiles = [job.tempCodePath, job.tempStdinPath, job.pidFile]
        .filter((p): p is string => Boolean(p))
        .map((p) => shellQuote(p))
        .join(' ');
      const killCmd = [
        job.pidFile
          ? `if [ -s ${shellQuote(job.pidFile)} ]; then RP=$(cat ${shellQuote(job.pidFile)} 2>/dev/null || true); case "$RP" in ""|*[!0-9]*) ;; *) PGID=$(ps -o pgid= -p "$RP" 2>/dev/null | tr -d " "); if [ -n "$PGID" ]; then kill -TERM -"$PGID" >/dev/null 2>&1 || true; sleep 0.2; kill -KILL -"$PGID" >/dev/null 2>&1 || true; fi; kill -TERM "$RP" >/dev/null 2>&1 || true ;; esac; fi`
          : '',
        cleanupFiles ? `rm -f ${cleanupFiles}` : '',
        job.inputsJobDir ? `rm -rf ${shellQuote(job.inputsJobDir)}` : '',
      ]
        .filter(Boolean)
        .join('; ');
      if (killCmd) {
        await runSandboxCommand(
          session.sandbox,
          `sh -c ${shellQuote(killCmd)}`,
          WORKSPACE_ROOT,
          10_000,
        ).catch(() => undefined);
      }
    }
    if (job.handle) {
      await job.handle.kill().catch(() => undefined);
    }
  }
  res.json(serializeShortcutJob(job));
});

app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  const errObj =
    typeof err === 'object' && err !== null
      ? (err as { type?: string; status?: number; limit?: number; message?: string })
      : {};
  if (errObj.type === 'entity.too.large') {
    const limitMb =
      typeof errObj.limit === 'number' && errObj.limit > 0
        ? Math.round((errObj.limit / (1024 * 1024)) * 10) / 10
        : 4;
    res.status(413).json({ error: `Workspace payload exceeds the ${limitMb} MB request limit.` });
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
      (slug) => {
        const rec = getPublishedAppBySlug(slug);
        if (!rec) return null;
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
    app.get('*', (req, res) => {
      if (req.path === '/api' || req.path.startsWith('/api/')) {
        res.status(404).json({ error: 'API endpoint not found.' });
        return;
      }
      const indexHtml = path.join(distDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  let shuttingDown = false;
  const handleShutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await Promise.all([
        sessionWriteChain.catch(() => undefined),
        deploymentWriteChain.catch(() => undefined),
      ]);
      await Promise.all([flushPersistedIndexNow(), flushDeploymentsIndexNow()]);
      if (ideDbInstance) {
        ideDbInstance.close();
        ideDbInstance = null;
      }
      if (ideRedisClient) {
        await ideRedisClient.quit().catch(() => undefined);
        ideRedisClient = null;
      }
    } catch {
    }
    for (const client of wss.clients) {
      try {
        client.close(1001, `Server shutting down (${signal})`);
      } catch {
      }
    }
    wss.close(() => undefined);
    httpServer.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };

  process.once('SIGTERM', () => void handleShutdown('SIGTERM'));
  process.once('SIGINT', () => void handleShutdown('SIGINT'));

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Workspace IDE server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start Workspace IDE server:', err);
  process.exit(1);
});
