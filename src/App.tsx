import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { FileTypeGlyph } from './components/FileIcons';
import { FileTree } from './components/FileTree';
import { DeviceBridgeOverlay } from './components/DeviceBridgeOverlay';
import { AgentIcon, ICONS, SvgIcon } from './components/Icons';
import {
  AppSwitcher,
  ChatsDrawer,
  CommandPalette,
  FloatingPipPreview,
  FullscreenMenuDrawer,
  QuickActionDrawer,
  type PaletteItem,
} from './components/Overlays';
import { AgentPane } from './components/panes/AgentPane';
import { CodeEditorPane } from './components/panes/CodeEditorPane';
import { DatabasePane } from './components/panes/DatabasePane';
import { GitPane } from './components/panes/GitPane';
import {
  DeveloperPane,
  PreviewPane,
  PublishingPane,
  ReadmePane,
  SecretsPane,
  ShellPane,
  UserSettingsPane,
  WorkflowsPane,
} from './components/panes/WorkspacePanes';
import { HomePage } from './components/HomePage';
import {
  APP_TEMPLATES,
  DEFAULT_FILES,
  DEFAULT_SECRETS,
  DEFAULT_WORKFLOWS,
  PANE_DESCRIPTIONS,
  PANE_TITLES,
  buildFilesForTemplate,
  extractLanguagesFromFiles,
  inferAppMetaFromFiles,
} from './lib/workspaceData';
import {
  executeDeviceRpc,
  type DeviceOverlayTask,
  type DeviceRpcRequest,
} from './lib/deviceBridgeClient';
import {
  addFolderBookmark,
  ensureDirectoryPermission,
  exportTextFileToDevice,
  listFolderBookmarks,
  readExternalBookmarkFileText,
  removeFolderBookmark,
  writeExternalBookmarkFileText,
  type ExternalBookmarkFileItem,
  type ExternalFolderBookmark,
} from './lib/externalFiles';
import {
  buildWorkspaceWsUrl,
  compileRemoteTarget,
  createOrConnectWorkspace,
  createPackageSnapshot,
  deleteRemoteFile,
  fetchDeploymentLogsRemote,
  fetchOpenWorkspacePorts,
  fetchWorkspaceConfig,
  fetchWorkspaceStatus,
  fetchWorkspaceDeployments,
  fetchWorkspacePreview,
  fetchWorkspaceRuntimes,
  installNixPackagesRemote,
  installPythonVersionRemote,
  installWorkspacePackages,
  installWorkspaceRuntime,
  listRemoteFiles,
  pauseWorkspaceSession,
  publishWorkspaceDeployment,
  readRemoteFile,
  restorePackageSnapshot,
  runWorkspaceCommandRemote,
  runWorkspaceShortcutRemote,
  saveWorkspaceEditorState,
  searchNixPackagesRemote,
  stopWorkspaceDeploymentRemote,
  terminateWorkspaceSession,
  writeRemoteFile,
  type PackageManagerId,
  type WorkspaceRuntimeEntry,
} from './lib/workspaceApi';
import {
  deleteIdeAppRemote,
  fetchIdeBootstrap,
  migrateIdeStateToDb,
  saveIdeAppFieldRemote,
  saveIdeMetaRemote,
  saveIdeSnapshotRemote,
  sendIdeSnapshotBeacon,
  type IdeBootstrapResponse,
} from './lib/ideStorageApi';
import {
  MAX_AGENT_FILES,
  computePreviewAssetSignature,
  detectProjectRunCommand,
  executeShellCommand,
  getFileCategory,
  getLanguageForFile,
  getOwnFile,
  hasOwnFile,
  isLikelyWebProject,
  parseAgentFileEdits,
  parseDotenvEntries,
  prioritizeWorkspaceFilesForAgent,
  validateNewFileName,
} from './lib/workspaceLogic';
import {
  autoInstallWorkspaceImports,
  scanWorkspaceDependencies,
} from './lib/autoInstall';
import type {
  AgentActionItem,
  AgentFileEdit,
  AgentMessage,
  AppTemplateId,
  ChatSession,
  DeploymentRecord,
  OpenTab,
  PersistedEditorState,
  PersistedPackageManifest,
  PaneType,
  QuickActionId,
  SecretEntry,
  SshKeyRecord,
  UserSettingsState,
  WorkflowItem,
  WorkspaceAppRecord,
  WorkspaceFile,
} from './types/workspace';

const LEGACY_APP_ID = 'app-current';
const APP_REGISTRY_KEY = 'workspace_ide_apps_v1';
const ACTIVE_APP_ID_KEY = 'workspace_ide_active_app_v1';
const VIEW_MODE_KEY = 'workspace_ide_view_v1';

const STORAGE_KEYS = {
  files: 'workspace_ide_files_v2',
  secrets: 'workspace_ide_secrets_v2',
  settings: 'workspace_ide_settings_v1',
  workflows: 'workspace_ide_workflows_v2',
  chats: 'workspace_ide_chats_v1',
  deployments: 'workspace_ide_deployments_v1',
  sshKeys: 'workspace_ide_ssh_keys_v1',
  tabs: 'workspace_ide_tabs_v2',
  activeTabId: 'workspace_ide_active_tab_v2',
  activeFileName: 'workspace_ide_active_file_v1',
  activeChatId: 'workspace_ide_active_chat_v1',
  cloudWorkspaceId: 'workspace_ide_cloud_workspace_id_v1',
  previewPort: 'workspace_ide_preview_port_v1',
  previewMode: 'workspace_ide_preview_mode_v1',
};

const NON_HTTP_PREVIEW_PORTS = new Set<number>([
  22, 25, 53, 111, 137, 138, 139, 445, 587, 993, 995, 3306, 5432, 6379, 27017,
  49982, 49983,
]);

type AppScopedField =
  | 'files'
  | 'secrets'
  | 'workflows'
  | 'chats'
  | 'deployments'
  | 'tabs'
  | 'activeTabId'
  | 'activeFileName'
  | 'activeChatId'
  | 'cloudWorkspaceId'
  | 'previewPort'
  | 'previewMode';

const APP_SCOPED_FIELDS: AppScopedField[] = [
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
  'previewMode',
];

function getAppStorageKey(appId: string, field: AppScopedField): string {
  if (appId === LEGACY_APP_ID) {
    return STORAGE_KEYS[field];
  }
  return `workspace_ide_app_${appId}_${field}`;
}

const REMOTE_WORKSPACE_ROOT = '/home/user/workspace';
const DEFAULT_MAIN_PY = `def main() -> None:\n    print("A munkaterület Python futtatókörnyezete kész.")\n\n\nif __name__ == "__main__":\n    main()\n`;
const IGNORED_SYNC_DIRS = new Set([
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
]);
const BINARY_SYNC_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.wasm',
  '.exe',
  '.o',
  '.a',
  '.so',
  '.dylib',
  '.zip',
  '.tar',
  '.gz',
  '.pdf',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.mp3',
  '.mp4',
  '.mov',
  '.db',
  '.db-wal',
  '.db-shm',
  '.db-journal',
  '.sqlite',
  '.sqlite-wal',
  '.sqlite-shm',
  '.sqlite-journal',
  '.sqlite3',
  '.sqlite3-wal',
  '.sqlite3-shm',
  '.sqlite3-journal',
]);

const VALID_AGENT_ACTION_KINDS = new Set<AgentActionItem['kind']>([
  'installRuntime',
  'installPythonVersion',
  'installNix',
  'installPackages',
  'runCommand',
]);
const VALID_PACKAGE_MANAGERS = new Set<NonNullable<AgentActionItem['manager']>>([
  'pip',
  'uv',
  'npm',
  'cargo',
  'go',
  'nix',
]);
const VALID_TEMPLATES = new Set<AppTemplateId>(APP_TEMPLATES.map((t) => t.id));
const VALID_PANES = new Set<PaneType>([
  'agent',
  'publishing',
  'preview',
  'secrets',
  'database',
  'shell',
  'userSettings',
  'workflows',
  'readme',
  'codeEditor',
  'developer',
  'git',
]);

const DEFAULT_SETTINGS: UserSettingsState = {
  agentPosition: 'leftSidebar',
  agentAudio: true,
  agentPush: false,
  autoPreview: true,
  forwardPorts: 'automatic',
  fontSize: 14,
  indentSize: 2,
  wordWrap: false,
  theme: 'Dark',
};

const DEFAULT_TABS: OpenTab[] = [
  { id: 'tab-agent', pane: 'agent', title: 'Ügynök', timestamp: 1 },
  { id: 'tab-preview', pane: 'preview', title: 'Előnézet', timestamp: 2 },
];

const MAX_SHELL_LINES = 200;
const MAX_PARTIAL_BUFFER_CHARS = 16 * 1024;
const MAX_WORKFLOW_OUTPUT_CHARS = 8000;
const MAX_AGENT_ACTION_OUTPUT_CHARS = 6000;
const WS_HEARTBEAT_INTERVAL_MS = 15_000;
const WS_PONG_TIMEOUT_MS = 45_000;
const KEEPALIVE_INTERVAL_MS = 45_000;

let idSequence = 0;

function generateUniqueId(prefix: string): string {
  idSequence += 1;
  const now = Date.now();
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${now}-${idSequence}-${Math.random().toString(36).slice(2, 10)}`;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isValidPortNumber(v: unknown): v is number {
  return (
    typeof v === 'number' &&
    Number.isInteger(v) &&
    v >= 1 &&
    v <= 65535 &&
    !NON_HTTP_PREVIEW_PORTS.has(v)
  );
}

function parseStrictPortString(raw: string | null): number | null {
  if (!raw) return null;
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  return isValidPortNumber(parsed) ? parsed : null;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function hashText(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${input.length}:${(hash >>> 0).toString(36)}`;
}

function escapePosixSingleQuote(input: string): string {
  return `'${input.replace(/'/g, `'\\''`)}'`;
}

function encodeUtf8Base64(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function buildSafeRemoteStopCommand(workspaceId: string, command: string): string {
  const safeId = workspaceId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || 'default';
  const pidFile = `/tmp/.ws_run_${safeId}.pid`;
  const quotedPidFile = escapePosixSingleQuote(pidFile);
  const cmdB64 = escapePosixSingleQuote(encodeUtf8Base64(command));
  return [
    `NEED=$(printf '%s' ${cmdB64} | base64 -d 2>/dev/null || true)`,
    `PIDF=${quotedPidFile}`,
    `RP=""`,
    `if [ -s "$PIDF" ]; then RP=$(cat "$PIDF" 2>/dev/null || true); fi`,
    `TARGETS=$(ps -eo pid=,ppid=,pgid=,args= 2>/dev/null | awk -v self="$$" -v needle="$NEED" -v rpid="$RP" '{pid=$1+0; ppid[pid]=$2+0; pg[pid]=$3+0; sub(/^[[:space:]]*[0-9]+[[:space:]]+[0-9]+[[:space:]]+[0-9]+[[:space:]]+/, ""); cmd[pid]=$0; pids[++n]=pid} END {cur=self+0; guard=0; while (cur>1 && guard<64) {excl[cur]=1; if (cur in ppid) cur=ppid[cur]; else break; guard++}; excl[1]=1; selfpg=pg[self+0]; rppg=(rpid+0 in pg ? pg[rpid+0] : 0); for (i=1;i<=n;i++) {p=pids[i]; if (p in excl) continue; if (selfpg>0 && pg[p]==selfpg) continue; hit=0; if (rpid+0>0 && (p==rpid+0 || ppid[p]==rpid+0 || (rppg>0 && pg[p]==rppg))) hit=1; if (!hit && needle!="" && index(cmd[p], needle)>0) hit=1; if (hit) print p}}')`,
    `if [ -n "$TARGETS" ]; then kill -TERM $TARGETS >/dev/null 2>&1 || true; fi`,
    `rm -f "$PIDF" >/dev/null 2>&1 || true`,
  ].join('; ');
}

function toRemoteWorkspacePath(fileName: string): string {
  if (fileName === REMOTE_WORKSPACE_ROOT || fileName.startsWith(`${REMOTE_WORKSPACE_ROOT}/`)) {
    return fileName;
  }
  return `${REMOTE_WORKSPACE_ROOT}/${fileName.replace(/^\/+/, '')}`;
}

function fromRemoteWorkspacePath(remotePath: string): string {
  if (remotePath === REMOTE_WORKSPACE_ROOT) {
    return '';
  }
  if (remotePath.startsWith(`${REMOTE_WORKSPACE_ROOT}/`)) {
    return remotePath.slice(REMOTE_WORKSPACE_ROOT.length + 1);
  }
  return remotePath.replace(/^\/+/, '');
}

function shouldSkipRemoteSync(
  remotePath: string,
  size: number | null,
  isDirectory = false,
): boolean {
  if (!isDirectory && size !== null && size > 512 * 1024) return true;
  const rel = fromRemoteWorkspacePath(remotePath);
  if (!rel) return true;
  const segments = rel.split('/');
  const dirSegments = isDirectory ? segments : segments.slice(0, Math.max(0, segments.length - 1));
  if (dirSegments.some((seg) => IGNORED_SYNC_DIRS.has(seg))) return true;
  if (!isDirectory) {
    const baseName = segments[segments.length - 1] ?? '';
    const dotIdx = baseName.lastIndexOf('.');
    if (dotIdx > 0 && BINARY_SYNC_EXTS.has(baseName.slice(dotIdx).toLowerCase())) {
      return true;
    }
  }
  return false;
}

function encodeDotenvValue(value: string): string {
  if (!value.includes("'") && !value.includes('\n') && !value.includes('\r')) {
    return `'${value}'`;
  }
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
  return `"${escaped}"`;
}

function formatSecretsEnv(secretsList: SecretEntry[]): string {
  return secretsList
    .map((entry) => `${entry.key}=${encodeDotenvValue(entry.value)}`)
    .join('\n')
    .concat(secretsList.length > 0 ? '\n' : '');
}

function mergeEnvFileContent(
  existingContent: string | null,
  secretsList: SecretEntry[],
  removedKeys: Set<string>,
): string {
  if (!existingContent) {
    return formatSecretsEnv(secretsList);
  }
  const managedByKey = new Map<string, SecretEntry>();
  for (const s of secretsList) {
    managedByKey.set(s.key, s);
  }
  const seenKeys = new Set<string>();
  const outputLines: string[] = [];
  const rawLines = existingContent.split(/\r?\n/);
  for (const line of rawLines) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (!match || !match[1]) {
      outputLines.push(line);
      continue;
    }
    const key = match[1];
    if (removedKeys.has(key)) {
      continue;
    }
    const managed = managedByKey.get(key);
    if (managed) {
      if (!seenKeys.has(key)) {
        outputLines.push(`${key}=${encodeDotenvValue(managed.value)}`);
        seenKeys.add(key);
      }
      continue;
    }
    outputLines.push(line);
  }
  for (const entry of secretsList) {
    if (!seenKeys.has(entry.key) && !removedKeys.has(entry.key)) {
      outputLines.push(`${entry.key}=${encodeDotenvValue(entry.value)}`);
      seenKeys.add(entry.key);
    }
  }
  while (outputLines.length > 0 && outputLines[outputLines.length - 1] === '') {
    outputLines.pop();
  }
  return outputLines.length > 0 ? `${outputLines.join('\n')}\n` : '';
}

function getBasenameAndDir(fileName: string): { dir: string; base: string } {
  const idx = fileName.lastIndexOf('/');
  if (idx === -1) return { dir: '', base: fileName };
  return { dir: fileName.slice(0, idx + 1), base: fileName.slice(idx + 1) };
}

function normalizeRemoteErrorIsNotFound(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  return (
    msg.includes('404') ||
    msg.includes('400') ||
    msg.includes('not found') ||
    msg.includes('no such file') ||
    msg.includes('enoent') ||
    msg.includes('nem található') ||
    msg.includes('expired') ||
    msg.includes('terminated') ||
    msg.includes('no longer exists') ||
    msg.includes('does not exist') ||
    msg.includes('invalid sandbox') ||
    msg.includes('invalid id') ||
    msg.includes('bad request')
  );
}

function isDependencyRelevantFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  const base = lower.split('/').pop() ?? lower;
  return (
    lower.endsWith('.py') ||
    lower.endsWith('.js') ||
    lower.endsWith('.mjs') ||
    lower.endsWith('.cjs') ||
    lower.endsWith('.ts') ||
    lower.endsWith('.tsx') ||
    lower.endsWith('.jsx') ||
    base === 'requirements.txt' ||
    base === 'pyproject.toml' ||
    base === 'package.json'
  );
}

function computeDependencyFilesHash(files: Record<string, WorkspaceFile>): string {
  const entries: string[] = [];
  for (const name of Object.keys(files).sort()) {
    if (!isDependencyRelevantFile(name)) continue;
    const f = files[name];
    if (!f) continue;
    entries.push(`${name}:${hashText(f.content)}`);
  }
  return entries.join('|');
}

function normalizeFilesMap(
  raw: unknown,
  fallback: Record<string, WorkspaceFile>,
): Record<string, WorkspaceFile> {
  if (!isPlainRecord(raw)) return fallback;
  const clean: Record<string, WorkspaceFile> = {};
  for (const entryKey of Object.keys(raw)) {
    if (entryKey === '__proto__' || entryKey === 'constructor' || entryKey === 'prototype') {
      continue;
    }
    const item = raw[entryKey];
    if (!isPlainRecord(item)) continue;
    if (
      typeof item.name === 'string' &&
      item.name === entryKey &&
      typeof item.content === 'string' &&
      typeof item.language === 'string'
    ) {
      clean[entryKey] = {
        name: entryKey,
        content: item.content,
        language: item.language,
        category:
          item.category === 'packager' || item.category === 'root'
            ? item.category
            : getFileCategory(entryKey),
        modifiedAt: isFiniteNumber(item.modifiedAt) ? item.modifiedAt : Date.now(),
      };
    }
  }
  return clean;
}

function normalizeArrayValue<T>(
  raw: unknown,
  fallback: T[],
  guard: (item: unknown) => item is T,
): T[] {
  if (!Array.isArray(raw)) return fallback;
  return raw.filter(guard);
}

function normalizeSettingsValue(raw: unknown, fallback: UserSettingsState): UserSettingsState {
  if (!isPlainRecord(raw)) return fallback;
  const fontSize: UserSettingsState['fontSize'] =
    raw.fontSize === 12 ||
    raw.fontSize === 13 ||
    raw.fontSize === 14 ||
    raw.fontSize === 16
      ? raw.fontSize
      : fallback.fontSize;
  const forwardPorts: UserSettingsState['forwardPorts'] =
    raw.forwardPorts === 'automatic' ||
    raw.forwardPorts === 'manual' ||
    raw.forwardPorts === 'off' ||
    raw.forwardPorts === 'disabled'
      ? raw.forwardPorts
      : fallback.forwardPorts;
  const indentSize: UserSettingsState['indentSize'] =
    raw.indentSize === 2 || raw.indentSize === 4 ? raw.indentSize : fallback.indentSize;
  return {
    agentPosition:
      raw.agentPosition === 'rightSidebar' || raw.agentPosition === 'leftSidebar'
        ? raw.agentPosition
        : fallback.agentPosition,
    agentAudio: typeof raw.agentAudio === 'boolean' ? raw.agentAudio : fallback.agentAudio,
    agentPush: typeof raw.agentPush === 'boolean' ? raw.agentPush : fallback.agentPush,
    autoPreview: typeof raw.autoPreview === 'boolean' ? raw.autoPreview : fallback.autoPreview,
    forwardPorts,
    fontSize,
    indentSize,
    wordWrap: typeof raw.wordWrap === 'boolean' ? raw.wordWrap : fallback.wordWrap,
    theme: raw.theme === 'Dark' || raw.theme === 'Light' ? raw.theme : fallback.theme,
  };
}

function normalizeTabsValue(
  raw: unknown,
  files: Record<string, WorkspaceFile>,
  fallback: OpenTab[],
): OpenTab[] {
  if (!Array.isArray(raw)) return fallback;
  const valid: OpenTab[] = [];
  const seenIds = new Set<string>();
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    if (typeof item.id !== 'string' || !item.id || seenIds.has(item.id)) continue;
    if (typeof item.title !== 'string') continue;
    if (typeof item.pane !== 'string' || !VALID_PANES.has(item.pane as PaneType)) continue;
    const pane = item.pane as PaneType;
    const fileName = typeof item.fileName === 'string' ? item.fileName : undefined;
    if (pane === 'codeEditor' && (!fileName || !hasOwnFile(files, fileName))) {
      continue;
    }
    seenIds.add(item.id);
    valid.push({
      id: item.id,
      pane,
      title: item.title,
      fileName,
      timestamp: isFiniteNumber(item.timestamp) ? item.timestamp : Date.now(),
    });
  }
  return valid.length > 0 ? valid : fallback;
}

function readLegacyLocalJson(key: string): unknown {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return undefined;
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

function hasLegacyLocalStorageData(): boolean {
  try {
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith('workspace_ide_')) {
        return true;
      }
    }
  } catch {
  }
  return false;
}

function clearLegacyLocalStorageData(): void {
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith('workspace_ide_')) {
        toRemove.push(k);
      }
    }
    for (const k of toRemove) {
      window.localStorage.removeItem(k);
    }
  } catch {
  }
}

function isAgentFileEdit(v: unknown): v is AgentFileEdit {
  return (
    isPlainRecord(v) &&
    typeof v.fileName === 'string' &&
    typeof v.content === 'string' &&
    (v.applied === undefined || typeof v.applied === 'boolean') &&
    (v.partial === undefined || typeof v.partial === 'boolean') &&
    (v.previousContent === undefined ||
      v.previousContent === null ||
      typeof v.previousContent === 'string') &&
    (v.baseContent === undefined ||
      v.baseContent === null ||
      typeof v.baseContent === 'string')
  );
}

function isAgentActionItem(v: unknown): v is AgentActionItem {
  if (!isPlainRecord(v)) return false;
  if (typeof v.id !== 'string' || !v.id) return false;
  if (
    typeof v.kind !== 'string' ||
    !VALID_AGENT_ACTION_KINDS.has(v.kind as AgentActionItem['kind'])
  ) {
    return false;
  }
  if (typeof v.label !== 'string') return false;
  if (v.runtime !== undefined && typeof v.runtime !== 'string') return false;
  if (v.pythonVersion !== undefined && typeof v.pythonVersion !== 'string') return false;
  if (
    v.manager !== undefined &&
    (typeof v.manager !== 'string' ||
      !VALID_PACKAGE_MANAGERS.has(v.manager as NonNullable<AgentActionItem['manager']>))
  ) {
    return false;
  }
  if (
    v.packages !== undefined &&
    (!Array.isArray(v.packages) || !v.packages.every((p) => typeof p === 'string'))
  ) {
    return false;
  }
  if (v.command !== undefined && typeof v.command !== 'string') return false;
  if (
    v.status !== undefined &&
    v.status !== 'idle' &&
    v.status !== 'running' &&
    v.status !== 'success' &&
    v.status !== 'error'
  ) {
    return false;
  }
  if (v.output !== undefined && typeof v.output !== 'string') return false;
  return true;
}

function isAgentMessage(v: unknown): v is AgentMessage {
  if (!isPlainRecord(v)) return false;
  if (typeof v.id !== 'string' || !v.id) return false;
  if (v.role !== 'user' && v.role !== 'assistant' && v.role !== 'error') return false;
  if (typeof v.text !== 'string') return false;
  if (!isFiniteNumber(v.timestamp)) return false;
  if (v.fileEdits !== undefined && (!Array.isArray(v.fileEdits) || !v.fileEdits.every(isAgentFileEdit))) {
    return false;
  }
  if (v.actions !== undefined && (!Array.isArray(v.actions) || !v.actions.every(isAgentActionItem))) {
    return false;
  }
  return true;
}

function isSecretEntry(v: unknown): v is SecretEntry {
  return (
    isPlainRecord(v) &&
    typeof v.id === 'string' &&
    typeof v.key === 'string' &&
    typeof v.value === 'string' &&
    typeof v.isConfig === 'boolean' &&
    (v.updatedAt === undefined || isFiniteNumber(v.updatedAt))
  );
}

function isWorkflowItem(v: unknown): v is WorkflowItem {
  return (
    isPlainRecord(v) &&
    typeof v.id === 'string' &&
    typeof v.name === 'string' &&
    typeof v.command === 'string' &&
    typeof v.description === 'string'
  );
}

function isChatSession(v: unknown): v is ChatSession {
  return (
    isPlainRecord(v) &&
    typeof v.id === 'string' &&
    v.id.length > 0 &&
    typeof v.title === 'string' &&
    Array.isArray(v.messages) &&
    v.messages.every(isAgentMessage) &&
    (v.createdAt === undefined || isFiniteNumber(v.createdAt)) &&
    (v.updatedAt === undefined || isFiniteNumber(v.updatedAt))
  );
}

function isDeploymentRecord(v: unknown): v is DeploymentRecord {
  return (
    isPlainRecord(v) &&
    typeof v.id === 'string' &&
    typeof v.url === 'string' &&
    isFiniteNumber(v.publishedAt)
  );
}

function isSshKeyRecord(v: unknown): v is SshKeyRecord {
  return (
    isPlainRecord(v) &&
    typeof v.id === 'string' &&
    typeof v.label === 'string' &&
    typeof v.publicKey === 'string' &&
    typeof v.privateKeyPem === 'string'
  );
}

function isWorkspaceAppRecord(v: unknown): v is WorkspaceAppRecord {
  return (
    isPlainRecord(v) &&
    typeof v.id === 'string' &&
    v.id.length > 0 &&
    typeof v.name === 'string' &&
    typeof v.template === 'string' &&
    VALID_TEMPLATES.has(v.template as AppTemplateId) &&
    isFiniteNumber(v.createdAt) &&
    isFiniteNumber(v.updatedAt)
  );
}

function normalizeAppsList(rawApps: unknown[]): WorkspaceAppRecord[] {
  const seen = new Set<string>();
  const clean: WorkspaceAppRecord[] = [];
  for (const item of rawApps) {
    if (!isWorkspaceAppRecord(item) || seen.has(item.id)) continue;
    seen.add(item.id);
    clean.push({
      ...item,
      description: typeof item.description === 'string' ? item.description : '',
      lastOpenedAt: isFiniteNumber(item.lastOpenedAt) ? item.lastOpenedAt : item.updatedAt,
      fileCount: isFiniteNumber(item.fileCount) ? item.fileCount : 0,
      languages: Array.isArray(item.languages)
        ? item.languages.filter((l): l is string => typeof l === 'string')
        : [],
      cloudWorkspaceId:
        typeof item.cloudWorkspaceId === 'string' && item.cloudWorkspaceId
          ? item.cloudWorkspaceId
          : null,
    });
  }
  return clean;
}

interface AppSnapshotData {
  files: Record<string, WorkspaceFile>;
  secrets: SecretEntry[];
  workflows: WorkflowItem[];
  chats: ChatSession[];
  deployments: DeploymentRecord[];
  tabs: OpenTab[];
  activeTabId: string;
  activeFileName: string;
  activeChatId: string;
  cloudWorkspaceId: string | null;
  previewPort: number;
  previewSourceMode: 'live' | 'static';
}

function resolveInitialActiveFile(
  files: Record<string, WorkspaceFile>,
  tabs: OpenTab[],
  activeTabId: string,
  preferredFileName?: string | null,
): string {
  if (preferredFileName && hasOwnFile(files, preferredFileName)) {
    return preferredFileName;
  }
  const activeTab = tabs.find((t) => t.id === activeTabId);
  if (activeTab?.pane === 'codeEditor' && activeTab.fileName && hasOwnFile(files, activeTab.fileName)) {
    return activeTab.fileName;
  }
  if (hasOwnFile(files, 'index.html')) return 'index.html';
  if (hasOwnFile(files, 'main.py')) return 'main.py';
  return Object.keys(files)[0] ?? '';
}

function buildNormalizedSnapshot(
  rawSnap: Record<string, unknown> | undefined,
  appId: string,
  appRecord?: WorkspaceAppRecord | null,
): AppSnapshotData {
  const isLegacy = appId === LEGACY_APP_ID;
  const fallbackFiles = isLegacy
    ? DEFAULT_FILES
    : appRecord
      ? buildFilesForTemplate(appRecord.template, appRecord.name)
      : {};
  const fallbackSecrets = isLegacy ? DEFAULT_SECRETS : [];
  const fallbackWorkflows = isLegacy ? DEFAULT_WORKFLOWS : [];

  const files = normalizeFilesMap(rawSnap?.files, fallbackFiles);
  const secrets = normalizeArrayValue(rawSnap?.secrets, fallbackSecrets, isSecretEntry);
  const workflows = normalizeArrayValue(rawSnap?.workflows, fallbackWorkflows, isWorkflowItem);
  const storedChats = normalizeArrayValue(rawSnap?.chats, [], isChatSession);
  const chats = storedChats.length > 0 ? storedChats : [createInitialChat()];
  const deployments = normalizeArrayValue(rawSnap?.deployments, [], isDeploymentRecord);
  const storedTabs = normalizeTabsValue(rawSnap?.tabs, files, DEFAULT_TABS);
  const agentTab = storedTabs.find((t) => t.pane === 'agent') ?? {
    id: 'tab-agent',
    pane: 'agent' as const,
    title: 'Ügynök',
    timestamp: Date.now(),
  };
  const tabs = storedTabs.some((t) => t.pane === 'agent') ? storedTabs : [agentTab, ...storedTabs];
  const activeTabId = agentTab.id;
  const storedActiveFile =
    typeof rawSnap?.activeFileName === 'string' && rawSnap.activeFileName.length > 0
      ? rawSnap.activeFileName
      : null;
  const activeFileName = resolveInitialActiveFile(files, tabs, activeTabId, storedActiveFile);
  const activeChatId =
    typeof rawSnap?.activeChatId === 'string' && chats.some((c) => c.id === rawSnap.activeChatId)
      ? rawSnap.activeChatId
      : (chats[0]?.id ?? '');
  const cloudWorkspaceId =
    typeof rawSnap?.cloudWorkspaceId === 'string' && rawSnap.cloudWorkspaceId.length > 0
      ? rawSnap.cloudWorkspaceId
      : (appRecord?.cloudWorkspaceId ?? null);
  const rawPort = rawSnap?.previewPort;
  const parsedPort =
    typeof rawPort === 'number' && isValidPortNumber(rawPort)
      ? rawPort
      : typeof rawPort === 'string'
        ? parseStrictPortString(rawPort)
        : null;
  const previewPort = parsedPort ?? 3000;
  const previewSourceMode: 'live' | 'static' =
    rawSnap?.previewSourceMode === 'static' || rawSnap?.previewMode === 'static'
      ? 'static'
      : 'live';

  return {
    files,
    secrets,
    workflows,
    chats,
    deployments,
    tabs,
    activeTabId,
    activeFileName,
    activeChatId,
    cloudWorkspaceId,
    previewPort,
    previewSourceMode,
  };
}

function buildStarterWorkspaceData(): {
  app: WorkspaceAppRecord;
  snapshot: AppSnapshotData;
} {
  const now = Date.now();
  const meta = inferAppMetaFromFiles(DEFAULT_FILES);
  const app: WorkspaceAppRecord = {
    id: LEGACY_APP_ID,
    name: meta.name,
    description: meta.description,
    template: meta.template,
    createdAt: now,
    updatedAt: now,
    lastOpenedAt: now,
    fileCount: Object.keys(DEFAULT_FILES).length,
    languages: extractLanguagesFromFiles(DEFAULT_FILES),
    cloudWorkspaceId: null,
  };
  const snapshot = buildNormalizedSnapshot(undefined, LEGACY_APP_ID, app);
  return { app, snapshot };
}

function extractLegacyLocalStorageBundle(): {
  apps: WorkspaceAppRecord[];
  activeAppId?: string;
  viewMode: 'home' | 'ide';
  settings: UserSettingsState;
  sshKeys: SshKeyRecord[];
  snapshots: Record<string, AppSnapshotData>;
} {
  const rawApps = readLegacyLocalJson(APP_REGISTRY_KEY);
  let apps = Array.isArray(rawApps) ? normalizeAppsList(rawApps) : [];
  if (apps.length === 0) {
    const legacyFiles = normalizeFilesMap(readLegacyLocalJson(STORAGE_KEYS.files), DEFAULT_FILES);
    const meta = inferAppMetaFromFiles(legacyFiles);
    let legacyCloudId: string | null = null;
    try {
      legacyCloudId = window.localStorage.getItem(STORAGE_KEYS.cloudWorkspaceId) || null;
    } catch {
      legacyCloudId = null;
    }
    const now = Date.now();
    apps = [
      {
        id: LEGACY_APP_ID,
        name: meta.name,
        description: meta.description,
        template: meta.template,
        createdAt: now,
        updatedAt: now,
        lastOpenedAt: now,
        fileCount: Object.keys(legacyFiles).length,
        languages: extractLanguagesFromFiles(legacyFiles),
        cloudWorkspaceId: legacyCloudId,
      },
    ];
  }

  let savedActiveId: string | undefined;
  try {
    const rawActive = window.localStorage.getItem(ACTIVE_APP_ID_KEY);
    if (rawActive && apps.some((a) => a.id === rawActive)) {
      savedActiveId = rawActive;
    }
  } catch {
  }

  let viewMode: 'home' | 'ide' = 'home';
  try {
    if (window.localStorage.getItem(VIEW_MODE_KEY) === 'ide') {
      viewMode = 'ide';
    }
  } catch {
  }

  const settings = normalizeSettingsValue(
    readLegacyLocalJson(STORAGE_KEYS.settings),
    DEFAULT_SETTINGS,
  );
  const sshKeys = normalizeArrayValue(
    readLegacyLocalJson(STORAGE_KEYS.sshKeys),
    [],
    isSshKeyRecord,
  );

  const snapshots: Record<string, AppSnapshotData> = {};
  for (const app of apps) {
    let rawWs: unknown;
    let rawPort: unknown;
    let rawMode: unknown;
    try {
      rawWs = window.localStorage.getItem(getAppStorageKey(app.id, 'cloudWorkspaceId'));
      rawPort = window.localStorage.getItem(getAppStorageKey(app.id, 'previewPort'));
      rawMode = window.localStorage.getItem(getAppStorageKey(app.id, 'previewMode'));
    } catch {
    }
    snapshots[app.id] = buildNormalizedSnapshot(
      {
        files: readLegacyLocalJson(getAppStorageKey(app.id, 'files')),
        secrets: readLegacyLocalJson(getAppStorageKey(app.id, 'secrets')),
        workflows: readLegacyLocalJson(getAppStorageKey(app.id, 'workflows')),
        chats: readLegacyLocalJson(getAppStorageKey(app.id, 'chats')),
        deployments: readLegacyLocalJson(getAppStorageKey(app.id, 'deployments')),
        tabs: readLegacyLocalJson(getAppStorageKey(app.id, 'tabs')),
        activeTabId: readLegacyLocalJson(getAppStorageKey(app.id, 'activeTabId')),
        activeFileName: readLegacyLocalJson(getAppStorageKey(app.id, 'activeFileName')),
        activeChatId: readLegacyLocalJson(getAppStorageKey(app.id, 'activeChatId')),
        cloudWorkspaceId: rawWs,
        previewPort: rawPort,
        previewSourceMode: rawMode,
      },
      app.id,
      app,
    );
  }

  return {
    apps,
    activeAppId: savedActiveId ?? apps[0]?.id,
    viewMode,
    settings,
    sshKeys,
    snapshots,
  };
}

const deletedAppStorageIds = new Set<string>();
const debouncedPersistCancellers = new Set<(appId: string) => void>();

function unblockAppStorage(appId: string): void {
  deletedAppStorageIds.delete(appId);
}

function cancelAndBlockAppStorage(appId: string): void {
  deletedAppStorageIds.add(appId);
  for (const cancel of Array.from(debouncedPersistCancellers)) {
    try {
      cancel(appId);
    } catch {
    }
  }
}

const debouncedPersistFlushers = new Set<() => void>();
let debouncedListenersAttached = false;

function runDebouncedPersistFlushers() {
  for (const fn of Array.from(debouncedPersistFlushers)) {
    try {
      fn();
    } catch {
    }
  }
}

function handleDebouncedVisibilityChange() {
  if (document.visibilityState === 'hidden') {
    runDebouncedPersistFlushers();
  }
}

function registerDebouncedPersistFlusher(fn: () => void): () => void {
  debouncedPersistFlushers.add(fn);
  if (!debouncedListenersAttached && typeof window !== 'undefined') {
    window.addEventListener('pagehide', runDebouncedPersistFlushers);
    window.addEventListener('beforeunload', runDebouncedPersistFlushers);
    document.addEventListener('visibilitychange', handleDebouncedVisibilityChange);
    debouncedListenersAttached = true;
  }
  return () => {
    debouncedPersistFlushers.delete(fn);
    if (debouncedListenersAttached && debouncedPersistFlushers.size === 0 && typeof window !== 'undefined') {
      window.removeEventListener('pagehide', runDebouncedPersistFlushers);
      window.removeEventListener('beforeunload', runDebouncedPersistFlushers);
      document.removeEventListener('visibilitychange', handleDebouncedVisibilityChange);
      debouncedListenersAttached = false;
    }
  };
}

function useDebouncedDbPersist<T>(
  appIdScope: string | null,
  fieldKey: string,
  value: T,
  commitValue: (targetValue: T) => Promise<void>,
  onError: (msg: string) => void,
  delayMs = 350,
  enabled = true,
) {
  const compositeKey = appIdScope ? `${appIdScope}::${fieldKey}` : `meta::${fieldKey}`;
  const hydratedBaselineRef = useRef(false);
  const lastSavedKeyRef = useRef(compositeKey);
  const lastValueRef = useRef(value);
  const commitFnRef = useRef(commitValue);
  const errorCallbackRef = useRef(onError);
  const pendingRef = useRef<{
    appIdScope: string | null;
    key: string;
    value: T;
    commit: (val: T) => Promise<void>;
    timer: number;
    idleId: number | null;
  } | null>(null);

  useLayoutEffect(() => {
    commitFnRef.current = commitValue;
    errorCallbackRef.current = onError;
  });

  const cancelPending = useCallback(() => {
    const pending = pendingRef.current;
    if (!pending) return;
    pendingRef.current = null;
    window.clearTimeout(pending.timer);
    if (pending.idleId !== null && typeof window.cancelIdleCallback === 'function') {
      window.cancelIdleCallback(pending.idleId);
    }
  }, []);

  const executeCommit = useCallback(
    (
      scopeAppId: string | null,
      val: T,
      fn: (v: T) => Promise<void>,
    ) => {
      if (scopeAppId && deletedAppStorageIds.has(scopeAppId)) {
        return;
      }
      void fn(val).catch(() => {
        errorCallbackRef.current('Nem sikerült menteni a módosításokat az adatbázisba.');
      });
    },
    [],
  );

  const flushPending = useCallback(() => {
    const pending = pendingRef.current;
    if (!pending) return;
    cancelPending();
    executeCommit(pending.appIdScope, pending.value, pending.commit);
  }, [cancelPending, executeCommit]);

  useEffect(() => {
    const cancelForApp = (targetAppId: string) => {
      const pending = pendingRef.current;
      if (pending && pending.appIdScope === targetAppId) {
        cancelPending();
      }
    };
    debouncedPersistCancellers.add(cancelForApp);
    return () => {
      debouncedPersistCancellers.delete(cancelForApp);
    };
  }, [cancelPending]);

  useEffect(() => {
    if (!enabled) {
      hydratedBaselineRef.current = false;
      return;
    }
    if (!hydratedBaselineRef.current) {
      hydratedBaselineRef.current = true;
      lastSavedKeyRef.current = compositeKey;
      lastValueRef.current = value;
      return;
    }
    if (lastSavedKeyRef.current !== compositeKey) {
      flushPending();
      lastSavedKeyRef.current = compositeKey;
      lastValueRef.current = value;
      return;
    }
    if (Object.is(lastValueRef.current, value)) {
      return;
    }
    lastValueRef.current = value;

    cancelPending();
    if (appIdScope && deletedAppStorageIds.has(appIdScope)) {
      return;
    }

    const scheduledKey = compositeKey;
    const scheduledAppId = appIdScope;
    const scheduledValue = value;
    const scheduledCommit = commitFnRef.current;
    const timer = window.setTimeout(() => {
      const active = pendingRef.current;
      if (!active || active.timer !== timer) return;
      if (typeof window.requestIdleCallback === 'function') {
        const idleId = window.requestIdleCallback(
          () => {
            if (pendingRef.current?.timer !== timer) return;
            pendingRef.current = null;
            executeCommit(scheduledAppId, scheduledValue, scheduledCommit);
          },
          { timeout: 1000 },
        );
        active.idleId = idleId;
      } else {
        pendingRef.current = null;
        executeCommit(scheduledAppId, scheduledValue, scheduledCommit);
      }
    }, delayMs);

    pendingRef.current = {
      appIdScope: scheduledAppId,
      key: scheduledKey,
      value: scheduledValue,
      commit: scheduledCommit,
      timer,
      idleId: null,
    };
  }, [
    appIdScope,
    compositeKey,
    value,
    delayMs,
    enabled,
    cancelPending,
    executeCommit,
    flushPending,
  ]);

  useEffect(() => {
    const unregister = registerDebouncedPersistFlusher(flushPending);
    return () => {
      unregister();
      flushPending();
    };
  }, [flushPending]);
}

function playNotificationChime() {
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    let closed = false;
    const closeCtx = () => {
      if (closed) return;
      closed = true;
      void ctx.close().catch(() => undefined);
    };
    const triggerTone = () => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(660, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.12);
      gain.gain.setValueAtTime(0.05, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.18);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.onended = closeCtx;
      osc.start();
      osc.stop(ctx.currentTime + 0.19);
      window.setTimeout(closeCtx, 400);
    };
    if (ctx.state === 'suspended') {
      void ctx
        .resume()
        .then(triggerTone)
        .catch(closeCtx);
    } else {
      triggerTone();
    }
  } catch {
  }
}

function createInitialChat(): ChatSession {
  const ts = Date.now();
  return {
    id: generateUniqueId('chat'),
    title: 'Új ügynök-munkamenet',
    messages: [],
    createdAt: ts,
    updatedAt: ts,
  };
}

function buildToolNavItems(agentPosition: 'leftSidebar' | 'rightSidebar'): {
  pane: PaneType;
  label: string;
  icon: string;
}[] {
  const base: { pane: PaneType; label: string; icon: string }[] = [
    { pane: 'preview', label: 'Előnézet', icon: ICONS.monitor },
    { pane: 'shell', label: 'Terminál', icon: ICONS.shell },
    { pane: 'git', label: 'Git', icon: ICONS.git },
    { pane: 'database', label: 'Adatbázis', icon: ICONS.database },
    { pane: 'secrets', label: 'Titkok', icon: ICONS.lock },
    { pane: 'workflows', label: 'Munkafolyamatok', icon: ICONS.bolt },
    { pane: 'publishing', label: 'Publikálás', icon: ICONS.publish },
    { pane: 'developer', label: 'Fejlesztő', icon: ICONS.cube },
    { pane: 'readme', label: 'README', icon: ICONS.readme },
    { pane: 'userSettings', label: 'Beállítások', icon: ICONS.gear },
  ];
  const agentItem = { pane: 'agent' as PaneType, label: 'Ügynök', icon: ICONS.aiSparkle };
  return agentPosition === 'rightSidebar' ? [...base, agentItem] : [agentItem, ...base];
}

function useIsDesktop(): boolean {
  const [isDesktop, setIsDesktop] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1024 : true,
  );

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)');
    const sync = () => setIsDesktop(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  return isDesktop;
}

interface PendingRemoteWrite {
  workspaceId: string;
  fileName: string;
  content: string;
  timer: number;
  generation: number;
  retryCount: number;
}

interface RunSessionState {
  workspaceId: string;
  appId: string;
  command: string;
  socket: WebSocket | null;
  retryTimer: number | null;
  openedStableTimer: number | null;
  pongTimeoutTimer: number | null;
  retries: number;
  exited: boolean;
  stopping: boolean;
  stdoutBuffer: string;
  stderrBuffer: string;
  urlScanBuffer: string;
  receivedChars: number;
  opened: boolean;
  commandSent: boolean;
  lastServerActivityAt: number;
  activePidToken: string;
  detectedPorts: Set<number>;
}

interface AutoInstallState {
  workspaceId: string | null;
  signature: string;
  attemptedSignature: string;
  busy: boolean;
  queued: boolean;
  inFlight: Promise<void> | null;
}

function extractPortMatchesFromText(text: string): number[] {
  const found: number[] = [];
  const regex = /https?:\/\/(?:\[::1\]|localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{1,5})(?![0-9])/gi;
  let match = regex.exec(text);
  while (match !== null) {
    const portStr = match[1];
    if (portStr) {
      const parsed = Number.parseInt(portStr, 10);
      if (isValidPortNumber(parsed) && !found.includes(parsed)) {
        found.push(parsed);
      }
    }
    match = regex.exec(text);
  }
  return found;
}

function persistChatMessageForInactiveApp(
  originAppId: string,
  targetChatId: string,
  updater: (chat: ChatSession) => ChatSession,
  knownApps: WorkspaceAppRecord[],
  snapshotCache: Record<string, AppSnapshotData>,
  onError: (msg: string) => void,
): boolean {
  if (!knownApps.some((a) => a.id === originAppId) || deletedAppStorageIds.has(originAppId)) {
    return false;
  }
  const snap = snapshotCache[originAppId];
  if (!snap) return false;
  let changed = false;
  const updatedChats = snap.chats.map((c) => {
    if (c.id !== targetChatId) return c;
    changed = true;
    return updater(c);
  });
  if (!changed) return false;
  snap.chats = updatedChats;
  void saveIdeAppFieldRemote(originAppId, 'chats', updatedChats).catch(() => {
    onError('Nem sikerült elmenteni a háttérben érkezett ügynök-választ az adatbázisba.');
  });
  return true;
}

function updateWorkflowForInactiveApp(
  originAppId: string,
  workflowId: string,
  updater: (wf: WorkflowItem) => WorkflowItem,
  knownApps: WorkspaceAppRecord[],
  snapshotCache: Record<string, AppSnapshotData>,
  onError: (msg: string) => void,
): void {
  if (!knownApps.some((a) => a.id === originAppId) || deletedAppStorageIds.has(originAppId)) {
    return;
  }
  const snap = snapshotCache[originAppId];
  if (!snap) return;
  const updated = snap.workflows.map((w) => (w.id === workflowId ? updater(w) : w));
  snap.workflows = updated;
  void saveIdeAppFieldRemote(originAppId, 'workflows', updated).catch(() => {
    onError('Nem sikerült menteni a munkafolyamat eredményét az adatbázisba.');
  });
}

function buildStableEditorViewKey(): {
  cursorByFile: Record<string, { start: number; end: number }>;
  scrollByFile: Record<string, number>;
} {
  return { cursorByFile: {}, scrollByFile: {} };
}

function normalizeRemoteTabs(
  st: PersistedEditorState,
  files: Record<string, WorkspaceFile>,
): { tabs: OpenTab[]; activeTabId: string | null } {
  if (!Array.isArray(st.tabs) || st.tabs.length === 0) {
    return { tabs: [], activeTabId: null };
  }
  const seen = new Set<string>();
  const restoredTabs: OpenTab[] = [];
  for (const t of st.tabs) {
    if (!t || typeof t.id !== 'string' || !t.id || seen.has(t.id)) continue;
    if (typeof t.type !== 'string' || !VALID_PANES.has(t.type as PaneType)) continue;
    const pane = t.type as PaneType;
    const fileName = typeof t.fileName === 'string' && t.fileName ? t.fileName : undefined;
    if (pane === 'codeEditor' && (!fileName || !hasOwnFile(files, fileName))) continue;
    seen.add(t.id);
    restoredTabs.push({
      id: t.id,
      pane,
      title:
        typeof t.title === 'string' && t.title
          ? t.title
          : fileName || PANE_TITLES[pane],
      fileName,
      timestamp: Date.now(),
    });
  }
  if (restoredTabs.length === 0) {
    return { tabs: [], activeTabId: null };
  }
  const nextActive =
    typeof st.activeTabId === 'string' && restoredTabs.some((t) => t.id === st.activeTabId)
      ? st.activeTabId
      : restoredTabs[0]!.id;
  return { tabs: restoredTabs, activeTabId: nextActive };
}

function applyEditedFileToMap(
  chats: ChatSession[],
  messageId: string,
  editIndex: number,
  updater: (edit: AgentFileEdit) => AgentFileEdit,
): ChatSession[] {
  let anyChatChanged = false;
  const nextChats = chats.map((chat) => {
    let chatChanged = false;
    const nextMessages = chat.messages.map((msg) => {
      if (msg.id !== messageId || !msg.fileEdits || !msg.fileEdits[editIndex]) {
        return msg;
      }
      chatChanged = true;
      const nextEdits = msg.fileEdits.map((fe, idx) =>
        idx === editIndex ? updater(fe) : fe,
      );
      return { ...msg, fileEdits: nextEdits };
    });
    if (!chatChanged) return chat;
    anyChatChanged = true;
    return { ...chat, messages: nextMessages };
  });
  return anyChatChanged ? nextChats : chats;
}

function applyActionUpdateToChats(
  chats: ChatSession[],
  messageId: string,
  actionIndex: number,
  status: 'running' | 'success' | 'error',
  output?: string,
): ChatSession[] {
  let anyChatChanged = false;
  const nextChats = chats.map((chat) => {
    let chatChanged = false;
    const nextMessages = chat.messages.map((msg) => {
      if (msg.id !== messageId || !msg.actions || !msg.actions[actionIndex]) {
        return msg;
      }
      chatChanged = true;
      const nextActions = msg.actions.map((act, idx) =>
        idx === actionIndex ? { ...act, status, output } : act,
      );
      return { ...msg, actions: nextActions };
    });
    if (!chatChanged) return chat;
    anyChatChanged = true;
    return { ...chat, messages: nextMessages };
  });
  return anyChatChanged ? nextChats : chats;
}

export default function App() {
  const isDesktop = useIsDesktop();
  const [storageWarning, setStorageWarning] = useState<string>('');
  const handleStorageError = useCallback((msg: string) => setStorageWarning(msg), []);

  const [initialStarter] = useState(() => buildStarterWorkspaceData());
  const [isDbHydrated, setIsDbHydrated] = useState<boolean>(false);
  const dbHydratedRef = useRef<boolean>(false);
  const appSnapshotsCacheRef = useRef<Record<string, AppSnapshotData>>({
    [initialStarter.app.id]: initialStarter.snapshot,
  });

  const [apps, setApps] = useState<WorkspaceAppRecord[]>(() => [initialStarter.app]);
  const [activeAppId, setActiveAppId] = useState<string>(() => initialStarter.app.id);
  const [viewMode, setViewMode] = useState<'home' | 'ide'>('home');

  const [files, setFiles] = useState<Record<string, WorkspaceFile>>(
    () => initialStarter.snapshot.files,
  );
  const [secrets, setSecrets] = useState<SecretEntry[]>(() => initialStarter.snapshot.secrets);
  const [settings, setSettings] = useState<UserSettingsState>(DEFAULT_SETTINGS);
  const [workflows, setWorkflows] = useState<WorkflowItem[]>(
    () => initialStarter.snapshot.workflows,
  );
  const [chats, setChats] = useState<ChatSession[]>(() => initialStarter.snapshot.chats);
  const [deployments, setDeployments] = useState<DeploymentRecord[]>(
    () => initialStarter.snapshot.deployments,
  );
  const [sshKeys, setSshKeys] = useState<SshKeyRecord[]>([]);

  const [tabs, setTabs] = useState<OpenTab[]>(() => initialStarter.snapshot.tabs);
  const [activeTabId, setActiveTabId] = useState<string>(() => initialStarter.snapshot.activeTabId);
  const [activeFileName, setActiveFileName] = useState<string>(
    () => initialStarter.snapshot.activeFileName,
  );
  const [revealNonce, setRevealNonce] = useState<number>(0);
  const tabButtonRefs = useRef<Record<string, HTMLDivElement>>({});

  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [previewRevision, setPreviewRevision] = useState<number>(1);
  const [committedPreviewFiles, setCommittedPreviewFiles] = useState<Record<string, WorkspaceFile>>(
    () => initialStarter.snapshot.files,
  );
  const [pipActive, setPipActive] = useState<boolean>(false);
  const [shellLines, setShellLines] = useState<string[]>([
    'Munkaterület terminál készen áll. Írd be a „help” parancsot az elérhető parancsokhoz.',
  ]);

  const [e2bConfigured, setE2bConfigured] = useState<boolean | null>(null);
  const [workspaceId, setWorkspaceId] = useState<string | null>(
    () => initialStarter.snapshot.cloudWorkspaceId,
  );
  const [sandboxId, setSandboxId] = useState<string | null>(null);
  const [sandboxStatus, setSandboxStatus] = useState<
    'idle' | 'checking' | 'unconfigured' | 'connecting' | 'ready' | 'error'
  >('checking');
  const [isRunningScript, setIsRunningScript] = useState<boolean>(false);
  const [autoInstallBanner, setAutoInstallBanner] = useState<{
    status: 'idle' | 'installing' | 'done' | 'error';
    message: string;
  }>({ status: 'idle', message: '' });
  const [shellTabRequest, setShellTabRequest] = useState<{
    tab: 'terminal' | 'console';
    nonce: number;
  }>({ tab: 'terminal', nonce: 0 });
  const [workspaceError, setWorkspaceError] = useState<string>('');
  const [savedPackageManifest, setSavedPackageManifest] =
    useState<PersistedPackageManifest | null>(null);
  const [editorViewStateVersion, setEditorViewStateVersion] = useState<number>(0);
  const [previewPort, setPreviewPort] = useState<number>(() => initialStarter.snapshot.previewPort);
  const [previewSourceMode, setPreviewSourceMode] = useState<'live' | 'static'>(
    () => initialStarter.snapshot.previewSourceMode,
  );
  const [livePreviewInfo, setLivePreviewInfo] = useState<{
    url: string;
    proxyUrl: string;
  } | null>(null);
  const [openPorts, setOpenPorts] = useState<number[]>([]);
  const [ptyReconnectNonce, setPtyReconnectNonce] = useState<number>(0);
  const [runtimes, setRuntimes] = useState<WorkspaceRuntimeEntry[]>([]);
  const [runtimesLoading, setRuntimesLoading] = useState<boolean>(false);
  const [uvInstalled, setUvInstalled] = useState<boolean>(false);
  const [nixInstalled, setNixInstalled] = useState<boolean>(false);
  const [pythonVersions, setPythonVersions] = useState<string[]>([]);
  const [nixPackages, setNixPackages] = useState<string[]>([]);

  const [activeChatId, setActiveChatId] = useState<string>(
    () => initialStarter.snapshot.activeChatId || initialStarter.snapshot.chats[0]?.id || '',
  );
  const [agentMode, setAgentMode] = useState<'Build' | 'Plan'>('Build');
  const [fastMode, setFastMode] = useState<boolean>(false);
  const [sendingChatIds, setSendingChatIds] = useState<Record<string, boolean>>({});

  const [showFileDrawer, setShowFileDrawer] = useState<boolean>(false);
  const [showMenuDrawer, setShowMenuDrawer] = useState<boolean>(false);
  const [isSyncingFiles, setIsSyncingFiles] = useState<boolean>(false);
  const [showCommandPalette, setShowCommandPalette] = useState<boolean>(false);
  const [showAppSwitcher, setShowAppSwitcher] = useState<boolean>(false);
  const [showChatsDrawer, setShowChatsDrawer] = useState<boolean>(false);
  const [quickActionDrawer, setQuickActionDrawer] = useState<QuickActionId | null>(null);
  const swipeTouchStartRef = useRef<{ x: number; y: number; ignored: boolean } | null>(null);
  const [deviceOverlayQueue, setDeviceOverlayQueue] = useState<DeviceOverlayTask[]>([]);
  const [folderBookmarks, setFolderBookmarks] = useState<ExternalFolderBookmark[]>([]);
  const [externalLinkedFiles, setExternalLinkedFiles] = useState<
    Record<string, { bookmarkId: string; bookmarkName: string; relPath: string }>
  >({});
  const [shortcutRefreshNonce, setShortcutRefreshNonce] = useState<number>(0);

  const mountedRef = useRef<boolean>(true);
  const isDesktopRef = useRef<boolean>(isDesktop);
  const userNavigatedTabRef = useRef<boolean>(false);
  const deviceOverlayQueueRef = useRef<DeviceOverlayTask[]>(deviceOverlayQueue);
  const folderBookmarksRef = useRef<ExternalFolderBookmark[]>(folderBookmarks);
  const externalLinkedFilesRef = useRef(externalLinkedFiles);
  const externalSyncTimersRef = useRef<Map<string, number>>(new Map());
  const urlShortcutTriggeredRef = useRef<boolean>(false);
  const autoInstallRef = useRef<AutoInstallState>({
    workspaceId: null,
    signature: '',
    attemptedSignature: '',
    busy: false,
    queued: false,
    inFlight: null,
  });
  const autoInstallClearTimerRef = useRef<number | null>(null);
  const connectWorkspaceRef = useRef<
    ((targetId?: string, forceNew?: boolean, silent?: boolean) => Promise<boolean>) | null
  >(null);
  const runSocketRef = useRef<WebSocket | null>(null);
  const runSessionRef = useRef<RunSessionState | null>(null);
  const runStartingRef = useRef<boolean>(false);
  const runRetryTimerRef = useRef<number | null>(null);
  const editorViewStateRef = useRef(buildStableEditorViewKey());
  const pendingWritesRef = useRef<Map<string, PendingRemoteWrite>>(new Map());
  const inFlightWritesRef = useRef<Map<string, Promise<void>>>(new Map());
  const fileWriteQueueRef = useRef<Map<string, Promise<unknown>>>(new Map());
  const fileWriteGenRef = useRef<Map<string, number>>(new Map());
  const envWriteQueueRef = useRef<Promise<void>>(Promise.resolve());
  const editorStateQueueRef = useRef<Promise<void>>(Promise.resolve());
  const syncGenRef = useRef<number>(0);
  const remoteFileMetaRef = useRef<Map<string, { size: number; mtimeMs: number }>>(new Map());
  const lastAutoFileSyncRef = useRef<number>(0);
  const connectGenRef = useRef<number>(0);
  const previewGenRef = useRef<number>(0);
  const portScanGenRef = useRef<number>(0);
  const portScanInFlightRef = useRef<boolean>(false);
  const runtimeGenRef = useRef<number>(0);
  const runtimeActiveCountRef = useRef<number>(0);
  const deploymentsGenRef = useRef<number>(0);
  const userPausedRef = useRef<Set<string>>(new Set());
  const configRetryTimerRef = useRef<number | null>(null);
  const sendingKeysRef = useRef<Set<string>>(new Set());
  const abortControllersRef = useRef<Record<string, AbortController>>({});
  const runningWorkflowKeysRef = useRef<Set<string>>(new Set());
  const runningAgentActionKeysRef = useRef<Set<string>>(new Set());
  const deletingAppIdsRef = useRef<Set<string>>(new Set());
  const applyingEditKeysRef = useRef<Set<string>>(new Set());
  const switchWorkspaceAppStateRef = useRef<
    ((targetId: string, openIntoIde: boolean) => void) | null
  >(null);
  const fileEditBaseMapRef = useRef<Map<string, string | null>>(new Map());
  const genericEditorTargetRef = useRef<Map<string, string>>(new Map());
  const lastPreviewSignatureRef = useRef<string | null>(null);
  const prevFilesContentHashRef = useRef<string>('');
  const prevFilesAppIdRef = useRef<string>(activeAppId);
  const lastAutoInstallContentHashRef = useRef<string>('');
  const cachedPythonScanRef = useRef<{
    contentHash: string;
    packages: string[];
    directories: string[];
    signature: string;
  }>({ contentHash: '', packages: [], directories: [], signature: '' });

  const appsRef = useRef<WorkspaceAppRecord[]>(apps);
  const activeAppIdRef = useRef(activeAppId);
  const viewModeRef = useRef(viewMode);
  const filesRef = useRef(files);
  const secretsRef = useRef(secrets);
  const settingsRef = useRef(settings);
  const workspaceIdRef = useRef(workspaceId);
  const e2bConfiguredRef = useRef(e2bConfigured);
  const sandboxStatusRef = useRef(sandboxStatus);
  const previewPortRef = useRef(previewPort);
  const previewSourceModeRef = useRef(previewSourceMode);
  const tabsRef = useRef(tabs);
  const activeTabIdRef = useRef(activeTabId);
  const activeFileNameRef = useRef(activeFileName);
  const activeChatIdRef = useRef(activeChatId);
  const isRunningRef = useRef(isRunning);

  useLayoutEffect(() => {
    isDesktopRef.current = isDesktop;
    deviceOverlayQueueRef.current = deviceOverlayQueue;
    folderBookmarksRef.current = folderBookmarks;
    externalLinkedFilesRef.current = externalLinkedFiles;
    appsRef.current = apps;
    activeAppIdRef.current = activeAppId;
    viewModeRef.current = viewMode;
    filesRef.current = files;
    secretsRef.current = secrets;
    settingsRef.current = settings;
    workspaceIdRef.current = workspaceId;
    e2bConfiguredRef.current = e2bConfigured;
    sandboxStatusRef.current = sandboxStatus;
    previewPortRef.current = previewPort;
    previewSourceModeRef.current = previewSourceMode;
    tabsRef.current = tabs;
    activeTabIdRef.current = activeTabId;
    activeFileNameRef.current = activeFileName;
    activeChatIdRef.current = activeChatId;
    isRunningRef.current = isRunning;
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (configRetryTimerRef.current !== null) {
        window.clearTimeout(configRetryTimerRef.current);
        configRetryTimerRef.current = null;
      }
      if (runRetryTimerRef.current !== null) {
        window.clearTimeout(runRetryTimerRef.current);
        runRetryTimerRef.current = null;
      }
      if (autoInstallClearTimerRef.current !== null) {
        window.clearTimeout(autoInstallClearTimerRef.current);
        autoInstallClearTimerRef.current = null;
      }
      for (const timer of externalSyncTimersRef.current.values()) {
        window.clearTimeout(timer);
      }
      externalSyncTimersRef.current.clear();
      for (const controller of Object.values(abortControllersRef.current)) {
        controller.abort('cancelled');
      }
      abortControllersRef.current = {};
    };
  }, []);

  useEffect(() => {
    void listFolderBookmarks().then((items) => {
      if (mountedRef.current) {
        setFolderBookmarks(items);
      }
    });
  }, []);

  const clearDeviceOverlayQueue = useCallback((reason: string) => {
    const pending = deviceOverlayQueueRef.current;
    if (pending.length === 0) return;
    deviceOverlayQueueRef.current = [];
    setDeviceOverlayQueue([]);
    for (const task of pending) {
      try {
        task.reject(new Error(reason));
      } catch {
      }
    }
  }, []);

  useEffect(() => {
    if (viewMode !== 'ide' || !workspaceId || sandboxStatus !== 'ready') {
      return;
    }
    const targetWsId = workspaceId;
    let cancelled = false;
    let ws: WebSocket | null = null;
    let pingTimer: number | null = null;
    let reconnectTimer: number | null = null;

    const openOverlayForRpc = (
      task: Omit<DeviceOverlayTask, 'resolve' | 'reject'>,
    ): Promise<unknown> => {
      return new Promise((resolve, reject) => {
        let settled = false;
        const queuedTask: DeviceOverlayTask = {
          ...task,
          resolve: (val) => {
            if (settled) return;
            settled = true;
            setDeviceOverlayQueue((prev) => prev.filter((item) => item.requestId !== task.requestId));
            resolve(val);
          },
          reject: (err) => {
            if (settled) return;
            settled = true;
            setDeviceOverlayQueue((prev) => prev.filter((item) => item.requestId !== task.requestId));
            reject(err);
          },
        };
        setDeviceOverlayQueue((prev) => [...prev, queuedTask]);
      });
    };

    let reconnectAttempts = 0;
    const maxDeviceReconnects = 6;

    const connectDeviceWs = () => {
      if (cancelled) return;
      const socket = new WebSocket(buildWorkspaceWsUrl(targetWsId, 'device'));
      ws = socket;

      socket.onopen = () => {
        reconnectAttempts = 0;
        if (pingTimer !== null) window.clearInterval(pingTimer);
        pingTimer = window.setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: 'ping' }));
          }
        }, 20_000);
      };

      socket.onmessage = (event) => {
        try {
          const parsed: unknown = JSON.parse(String(event.data));
          if (!isPlainRecord(parsed)) return;
          if (
            parsed.type !== 'rpc_request' ||
            typeof parsed.requestId !== 'string' ||
            !parsed.requestId
          ) {
            return;
          }
          const rpcReq: DeviceRpcRequest = {
            requestId: parsed.requestId,
            module: typeof parsed.module === 'string' ? parsed.module : String(parsed.module ?? ''),
            method: typeof parsed.method === 'string' ? parsed.method : String(parsed.method ?? ''),
            args: isPlainRecord(parsed.args) ? parsed.args : {},
          };
          void executeDeviceRpc(rpcReq, openOverlayForRpc)
            .then((result) => {
              if (socket.readyState === WebSocket.OPEN) {
                socket.send(
                  JSON.stringify({
                    type: 'rpc_response',
                    requestId: rpcReq.requestId,
                    ok: true,
                    result,
                  }),
                );
              }
            })
            .catch((err) => {
              if (socket.readyState === WebSocket.OPEN) {
                socket.send(
                  JSON.stringify({
                    type: 'rpc_response',
                    requestId: rpcReq.requestId,
                    ok: false,
                    error: err instanceof Error ? err.message : 'Eszköz-híd hiba.',
                  }),
                );
              }
            });
        } catch {
        }
      };

      socket.onclose = () => {
        if (pingTimer !== null) {
          window.clearInterval(pingTimer);
          pingTimer = null;
        }
        if (
          !cancelled &&
          viewModeRef.current === 'ide' &&
          workspaceIdRef.current === targetWsId &&
          sandboxStatusRef.current === 'ready' &&
          !userPausedRef.current.has(targetWsId) &&
          reconnectAttempts < maxDeviceReconnects
        ) {
          reconnectAttempts += 1;
          const delayMs = Math.min(30_000, 1500 * Math.pow(2, reconnectAttempts - 1));
          reconnectTimer = window.setTimeout(connectDeviceWs, delayMs);
        }
      };
    };

    connectDeviceWs();

    return () => {
      cancelled = true;
      clearDeviceOverlayQueue('Az eszköz-híd kapcsolat megszakadt.');
      if (pingTimer !== null) window.clearInterval(pingTimer);
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (ws) {
        try {
          ws.close();
        } catch {
        }
      }
    };
  }, [clearDeviceOverlayQueue, sandboxStatus, viewMode, workspaceId]);

  useEffect(() => {
    let cancelled = false;
    let retryTimer: number | null = null;

    const applyHydratedBootstrap = async (boot: IdeBootstrapResponse) => {
      if (cancelled || !mountedRef.current) return;
      let normalizedApps = normalizeAppsList(boot.apps);
      let rawSnapshots = boot.snapshots ?? {};
      let activeId =
        boot.activeAppId && normalizedApps.some((a) => a.id === boot.activeAppId)
          ? boot.activeAppId
          : (normalizedApps[0]?.id ?? '');
      let nextViewMode: 'home' | 'ide' = boot.viewMode === 'ide' ? 'ide' : 'home';
      let nextSettings = normalizeSettingsValue(boot.settings, DEFAULT_SETTINGS);
      let nextSshKeys = normalizeArrayValue(boot.sshKeys, [], isSshKeyRecord);

      if (normalizedApps.length === 0) {
        const starter = buildStarterWorkspaceData();
        normalizedApps = [starter.app];
        activeId = starter.app.id;
        nextViewMode = 'home';
        rawSnapshots = {
          [starter.app.id]: starter.snapshot as unknown as Record<string, unknown>,
        };
        void saveIdeSnapshotRemote(starter.app.id, {
          app: starter.app,
          meta: {
            activeAppId: starter.app.id,
            viewMode: 'home',
            settings: nextSettings,
            sshKeys: nextSshKeys,
          },
          snapshot: starter.snapshot as unknown as Record<string, unknown>,
        }).catch(() => undefined);
      }

      const nextSnapshotsCache: Record<string, AppSnapshotData> = {};
      for (const appRec of normalizedApps) {
        unblockAppStorage(appRec.id);
        nextSnapshotsCache[appRec.id] = buildNormalizedSnapshot(
          rawSnapshots[appRec.id],
          appRec.id,
          appRec,
        );
      }

      const activeSnap =
        nextSnapshotsCache[activeId] ??
        buildNormalizedSnapshot(undefined, activeId, normalizedApps[0] ?? null);
      nextSnapshotsCache[activeId] = activeSnap;
      appSnapshotsCacheRef.current = nextSnapshotsCache;

      const nextChatId = activeSnap.activeChatId || activeSnap.chats[0]?.id || '';
      appsRef.current = normalizedApps;
      activeAppIdRef.current = activeId;
      viewModeRef.current = nextViewMode;
      filesRef.current = activeSnap.files;
      secretsRef.current = activeSnap.secrets;
      settingsRef.current = nextSettings;
      workspaceIdRef.current = activeSnap.cloudWorkspaceId;
      tabsRef.current = activeSnap.tabs;
      activeTabIdRef.current = activeSnap.activeTabId;
      activeFileNameRef.current = activeSnap.activeFileName;
      activeChatIdRef.current = nextChatId;
      previewPortRef.current = activeSnap.previewPort;
      previewSourceModeRef.current = activeSnap.previewSourceMode;
      prevFilesAppIdRef.current = activeId;
      prevFilesContentHashRef.current = Object.keys(activeSnap.files)
        .sort()
        .map((n) => `${n}:${hashText(activeSnap.files[n]?.content ?? '')}`)
        .join('|');

      setApps(normalizedApps);
      setActiveAppId(activeId);
      setViewMode(nextViewMode);
      setSettings(nextSettings);
      setSshKeys(nextSshKeys);
      setFiles(activeSnap.files);
      setCommittedPreviewFiles(activeSnap.files);
      setSecrets(activeSnap.secrets);
      setWorkflows(activeSnap.workflows);
      setChats(activeSnap.chats);
      setDeployments(activeSnap.deployments);
      setTabs(activeSnap.tabs);
      setActiveTabId(activeSnap.activeTabId);
      setActiveFileName(activeSnap.activeFileName);
      setActiveChatId(nextChatId);
      setWorkspaceId(activeSnap.cloudWorkspaceId);
      setPreviewPort(activeSnap.previewPort);
      setPreviewSourceMode(activeSnap.previewSourceMode);

      dbHydratedRef.current = true;
      setIsDbHydrated(true);
    };

    const loadFromDb = async (attempt = 0) => {
      try {
        let boot = await fetchIdeBootstrap();
        if (cancelled || !mountedRef.current) return;
        const hasLegacy = hasLegacyLocalStorageData();
        if (hasLegacy && boot.empty) {
          const legacyBundle = extractLegacyLocalStorageBundle();
          boot = await migrateIdeStateToDb(legacyBundle);
        }
        clearLegacyLocalStorageData();
        await applyHydratedBootstrap(boot);
      } catch {
        if (cancelled || !mountedRef.current) return;
        if (attempt < 5) {
          retryTimer = window.setTimeout(() => {
            void loadFromDb(attempt + 1);
          }, 800 * (attempt + 1));
          return;
        }
        handleStorageError('Nem sikerült csatlakozni az adatbázishoz; ideiglenes helyi állapot aktív.');
        dbHydratedRef.current = true;
        setIsDbHydrated(true);
      }
    };

    void loadFromDb();

    return () => {
      cancelled = true;
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
      }
    };
  }, [handleStorageError]);

  useDebouncedDbPersist(
    null,
    'apps',
    apps,
    useCallback((val: WorkspaceAppRecord[]) => saveIdeMetaRemote({ apps: val }), []),
    handleStorageError,
    350,
    isDbHydrated,
  );
  useDebouncedDbPersist(
    activeAppId,
    'files',
    files,
    useCallback(
      (val: Record<string, WorkspaceFile>) => saveIdeAppFieldRemote(activeAppId, 'files', val),
      [activeAppId],
    ),
    handleStorageError,
    500,
    isDbHydrated,
  );
  useDebouncedDbPersist(
    activeAppId,
    'secrets',
    secrets,
    useCallback(
      (val: SecretEntry[]) => saveIdeAppFieldRemote(activeAppId, 'secrets', val),
      [activeAppId],
    ),
    handleStorageError,
    350,
    isDbHydrated,
  );
  useDebouncedDbPersist(
    null,
    'settings',
    settings,
    useCallback((val: UserSettingsState) => saveIdeMetaRemote({ settings: val }), []),
    handleStorageError,
    350,
    isDbHydrated,
  );
  useDebouncedDbPersist(
    activeAppId,
    'workflows',
    workflows,
    useCallback(
      (val: WorkflowItem[]) => saveIdeAppFieldRemote(activeAppId, 'workflows', val),
      [activeAppId],
    ),
    handleStorageError,
    350,
    isDbHydrated,
  );
  useDebouncedDbPersist(
    activeAppId,
    'chats',
    chats,
    useCallback(
      (val: ChatSession[]) => saveIdeAppFieldRemote(activeAppId, 'chats', val),
      [activeAppId],
    ),
    handleStorageError,
    500,
    isDbHydrated,
  );
  useDebouncedDbPersist(
    activeAppId,
    'deployments',
    deployments,
    useCallback(
      (val: DeploymentRecord[]) => saveIdeAppFieldRemote(activeAppId, 'deployments', val),
      [activeAppId],
    ),
    handleStorageError,
    350,
    isDbHydrated,
  );
  useDebouncedDbPersist(
    null,
    'sshKeys',
    sshKeys,
    useCallback((val: SshKeyRecord[]) => saveIdeMetaRemote({ sshKeys: val }), []),
    handleStorageError,
    350,
    isDbHydrated,
  );
  useDebouncedDbPersist(
    activeAppId,
    'tabs',
    tabs,
    useCallback((val: OpenTab[]) => saveIdeAppFieldRemote(activeAppId, 'tabs', val), [activeAppId]),
    handleStorageError,
    350,
    isDbHydrated,
  );
  useDebouncedDbPersist(
    activeAppId,
    'activeTabId',
    activeTabId,
    useCallback(
      (val: string) => saveIdeAppFieldRemote(activeAppId, 'activeTabId', val),
      [activeAppId],
    ),
    handleStorageError,
    350,
    isDbHydrated,
  );
  useDebouncedDbPersist(
    activeAppId,
    'activeFileName',
    activeFileName,
    useCallback(
      (val: string) => saveIdeAppFieldRemote(activeAppId, 'activeFileName', val),
      [activeAppId],
    ),
    handleStorageError,
    350,
    isDbHydrated,
  );
  useDebouncedDbPersist(
    activeAppId,
    'activeChatId',
    activeChatId,
    useCallback(
      (val: string) => saveIdeAppFieldRemote(activeAppId, 'activeChatId', val),
      [activeAppId],
    ),
    handleStorageError,
    350,
    isDbHydrated,
  );

  const immediateMetaSavedRef = useRef<{ activeAppId?: string; viewMode?: string }>({});
  const immediateFieldSavedRef = useRef<Map<string, unknown>>(new Map());

  useEffect(() => {
    if (!isDbHydrated) {
      immediateMetaSavedRef.current.activeAppId = undefined;
      return;
    }
    if (immediateMetaSavedRef.current.activeAppId === undefined) {
      immediateMetaSavedRef.current.activeAppId = activeAppId;
      return;
    }
    if (immediateMetaSavedRef.current.activeAppId === activeAppId) return;
    immediateMetaSavedRef.current.activeAppId = activeAppId;
    void saveIdeMetaRemote({ activeAppId }).catch(() => {
      handleStorageError('Nem sikerült menteni az aktív alkalmazás azonosítóját az adatbázisba.');
    });
  }, [activeAppId, handleStorageError, isDbHydrated]);

  useEffect(() => {
    if (!isDbHydrated) {
      immediateMetaSavedRef.current.viewMode = undefined;
      return;
    }
    if (immediateMetaSavedRef.current.viewMode === undefined) {
      immediateMetaSavedRef.current.viewMode = viewMode;
      return;
    }
    if (immediateMetaSavedRef.current.viewMode === viewMode) return;
    immediateMetaSavedRef.current.viewMode = viewMode;
    void saveIdeMetaRemote({ viewMode }).catch(() => {
      handleStorageError('Nem sikerült menteni a nézetmódot az adatbázisba.');
    });
  }, [viewMode, handleStorageError, isDbHydrated]);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', settings.theme === 'Dark');
  }, [settings.theme]);

  useEffect(() => {
    if (!isDbHydrated || deletedAppStorageIds.has(activeAppId)) return;
    const key = `${activeAppId}::previewPort`;
    if (!immediateFieldSavedRef.current.has(key)) {
      immediateFieldSavedRef.current.set(key, previewPort);
      return;
    }
    if (immediateFieldSavedRef.current.get(key) === previewPort) return;
    immediateFieldSavedRef.current.set(key, previewPort);
    void saveIdeAppFieldRemote(activeAppId, 'previewPort', previewPort).catch(() => {
      handleStorageError('Nem sikerült menteni az előnézeti portot az adatbázisba.');
    });
  }, [activeAppId, previewPort, handleStorageError, isDbHydrated]);

  useEffect(() => {
    if (!isDbHydrated || deletedAppStorageIds.has(activeAppId)) return;
    const key = `${activeAppId}::previewSourceMode`;
    if (!immediateFieldSavedRef.current.has(key)) {
      immediateFieldSavedRef.current.set(key, previewSourceMode);
      return;
    }
    if (immediateFieldSavedRef.current.get(key) === previewSourceMode) return;
    immediateFieldSavedRef.current.set(key, previewSourceMode);
    void saveIdeAppFieldRemote(activeAppId, 'previewSourceMode', previewSourceMode).catch(() => {
      handleStorageError('Nem sikerült menteni az előnézeti módot az adatbázisba.');
    });
  }, [activeAppId, previewSourceMode, handleStorageError, isDbHydrated]);

  const filesMetaHash = useMemo(() => {
    const names = Object.keys(files).sort();
    return names
      .map((n) => `${n}:${hashText(files[n]?.content ?? '')}`)
      .join('|');
  }, [files]);

  useEffect(() => {
    const fileCount = Object.keys(files).length;
    const languages = extractLanguagesFromFiles(files);
    const appSwitched = prevFilesAppIdRef.current !== activeAppId;
    const contentChanged = !appSwitched && prevFilesContentHashRef.current !== '' && prevFilesContentHashRef.current !== filesMetaHash;
    prevFilesAppIdRef.current = activeAppId;
    prevFilesContentHashRef.current = filesMetaHash;

    setApps((prev) => {
      let changed = false;
      const next = prev.map((app) => {
        if (app.id !== activeAppId) return app;
        const langsSame =
          app.languages.length === languages.length &&
          app.languages.every((l, idx) => l === languages[idx]);
        if (
          app.fileCount === fileCount &&
          langsSame &&
          (app.cloudWorkspaceId ?? null) === (workspaceId ?? null) &&
          !contentChanged
        ) {
          return app;
        }
        changed = true;
        return {
          ...app,
          fileCount,
          languages,
          cloudWorkspaceId: workspaceId,
          updatedAt: Date.now(),
        };
      });
      return changed ? next : prev;
    });
  }, [activeAppId, files, filesMetaHash, workspaceId]);

  const clearAutoInstallBannerTimer = useCallback(() => {
    if (autoInstallClearTimerRef.current !== null) {
      window.clearTimeout(autoInstallClearTimerRef.current);
      autoInstallClearTimerRef.current = null;
    }
  }, []);

  const showAutoInstallBanner = useCallback(
    (status: 'idle' | 'installing' | 'done' | 'error', message: string, autoClearMs = 0) => {
      clearAutoInstallBannerTimer();
      setAutoInstallBanner({ status, message });
      if (autoClearMs > 0) {
        const timerId = window.setTimeout(() => {
          if (autoInstallClearTimerRef.current !== timerId) return;
          autoInstallClearTimerRef.current = null;
          setAutoInstallBanner({ status: 'idle', message: '' });
        }, autoClearMs);
        autoInstallClearTimerRef.current = timerId;
      }
    },
    [clearAutoInstallBannerTimer],
  );

  const enqueueFileOperation = useCallback(
    <T,>(wsId: string, fileName: string, operation: () => Promise<T>): Promise<T> => {
      const queueKey = `${wsId}::${fileName}`;
      const prev = fileWriteQueueRef.current.get(queueKey) ?? Promise.resolve();
      const nextPromise = prev
        .catch(() => undefined)
        .then(operation);
      const tracked = nextPromise.then(
        () => undefined,
        () => undefined,
      );
      inFlightWritesRef.current.set(queueKey, tracked);
      fileWriteQueueRef.current.set(queueKey, tracked);
      void tracked.finally(() => {
        if (inFlightWritesRef.current.get(queueKey) === tracked) {
          inFlightWritesRef.current.delete(queueKey);
        }
        if (fileWriteQueueRef.current.get(queueKey) === tracked) {
          fileWriteQueueRef.current.delete(queueKey);
        }
      });
      return nextPromise;
    },
    [],
  );

  const bumpFileGeneration = useCallback((wsId: string, fileName: string): number => {
    const key = `${wsId}::${fileName}`;
    const next = (fileWriteGenRef.current.get(key) ?? 0) + 1;
    fileWriteGenRef.current.set(key, next);
    remoteFileMetaRef.current.delete(key);
    return next;
  }, []);

  const cancelPendingWriteForFile = useCallback(
    (wsId: string | null, fileName: string) => {
      if (wsId) {
        const queueKey = `${wsId}::${fileName}`;
        const pending = pendingWritesRef.current.get(queueKey);
        if (pending) {
          window.clearTimeout(pending.timer);
          pendingWritesRef.current.delete(queueKey);
        }
        return;
      }
      for (const [queueKey, pending] of Array.from(pendingWritesRef.current.entries())) {
        if (pending.fileName === fileName) {
          window.clearTimeout(pending.timer);
          pendingWritesRef.current.delete(queueKey);
        }
      }
    },
    [],
  );

  const scheduleRemoteWriteAttempt = useCallback(
    (
      wsId: string,
      fileName: string,
      content: string,
      delayMs: number,
      generation: number,
      retryCount: number,
    ) => {
      const queueKey = `${wsId}::${fileName}`;
      const existing = pendingWritesRef.current.get(queueKey);
      if (existing) {
        window.clearTimeout(existing.timer);
      }
      const timer = window.setTimeout(() => {
        const currentPending = pendingWritesRef.current.get(queueKey);
        if (!currentPending || currentPending.timer !== timer) return;
        pendingWritesRef.current.delete(queueKey);
        void enqueueFileOperation(wsId, fileName, async () => {
          if ((fileWriteGenRef.current.get(queueKey) ?? 0) !== generation) return;
          try {
            await writeRemoteFile(wsId, toRemoteWorkspacePath(fileName), content);
          } catch (err) {
            if ((fileWriteGenRef.current.get(queueKey) ?? 0) === generation && mountedRef.current) {
              if (retryCount < 3 && !pendingWritesRef.current.has(queueKey)) {
                const nextRetry = retryCount + 1;
                scheduleRemoteWriteAttempt(
                  wsId,
                  fileName,
                  content,
                  nextRetry * 2000,
                  generation,
                  nextRetry,
                );
              }
              if (workspaceIdRef.current === wsId) {
                const detail = err instanceof Error ? err.message : 'Ismeretlen hiba.';
                setWorkspaceError(`Nem sikerült menteni a távoli fájlt (${fileName}): ${detail}`);
              }
            }
          }
        });
      }, delayMs);
      pendingWritesRef.current.set(queueKey, {
        workspaceId: wsId,
        fileName,
        content,
        timer,
        generation,
        retryCount,
      });
    },
    [enqueueFileOperation],
  );

  const scheduleQueuedRemoteWrite = useCallback(
    (wsId: string, fileName: string, content: string, delayMs = 350) => {
      const generation = bumpFileGeneration(wsId, fileName);
      scheduleRemoteWriteAttempt(wsId, fileName, content, delayMs, generation, 0);
    },
    [bumpFileGeneration, scheduleRemoteWriteAttempt],
  );

  const flushPendingRemoteWrites = useCallback(
    async (
      keepalive = false,
      targetWorkspaceId?: string,
    ): Promise<{ ok: boolean; failedFiles: string[] }> => {
      const failedFiles: string[] = [];
      const matchingEntries: PendingRemoteWrite[] = [];
      for (const [queueKey, pending] of Array.from(pendingWritesRef.current.entries())) {
        if (targetWorkspaceId && pending.workspaceId !== targetWorkspaceId) {
          continue;
        }
        window.clearTimeout(pending.timer);
        pendingWritesRef.current.delete(queueKey);
        matchingEntries.push(pending);
      }

      const jobs: Promise<void>[] = [];
      for (const pending of matchingEntries) {
        const queueKey = `${pending.workspaceId}::${pending.fileName}`;
        if (!pending.workspaceId) {
          pendingWritesRef.current.set(queueKey, pending);
          failedFiles.push(pending.fileName);
          continue;
        }
        const job = enqueueFileOperation(pending.workspaceId, pending.fileName, async () => {
          if ((fileWriteGenRef.current.get(queueKey) ?? 0) !== pending.generation) return;
          try {
            await writeRemoteFile(
              pending.workspaceId,
              toRemoteWorkspacePath(pending.fileName),
              pending.content,
              keepalive,
            );
          } catch {
            if ((fileWriteGenRef.current.get(queueKey) ?? 0) === pending.generation) {
              if (!pendingWritesRef.current.has(queueKey)) {
                pendingWritesRef.current.set(queueKey, pending);
              }
              failedFiles.push(pending.fileName);
            }
          }
        });
        jobs.push(job);
      }

      for (const [queueKey, inFlight] of Array.from(inFlightWritesRef.current.entries())) {
        if (targetWorkspaceId && !queueKey.startsWith(`${targetWorkspaceId}::`)) {
          continue;
        }
        jobs.push(inFlight);
      }

      if (jobs.length > 0) {
        await Promise.allSettled(jobs);
      }
      return { ok: failedFiles.length === 0, failedFiles };
    },
    [enqueueFileOperation],
  );

  useEffect(() => {
    const onUnload = () => {
      void flushPendingRemoteWrites(true);
    };
    window.addEventListener('pagehide', onUnload);
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.removeEventListener('pagehide', onUnload);
      window.removeEventListener('beforeunload', onUnload);
      void flushPendingRemoteWrites(true);
    };
  }, [flushPendingRemoteWrites]);

  const stopRunSessionLocally = useCallback(
    (session: RunSessionState | null, markStopping = true) => {
      if (!session) return;
      if (markStopping) {
        session.stopping = true;
      }
      if (session.retryTimer !== null) {
        window.clearTimeout(session.retryTimer);
        session.retryTimer = null;
      }
      if (session.openedStableTimer !== null) {
        window.clearTimeout(session.openedStableTimer);
        session.openedStableTimer = null;
      }
      if (session.pongTimeoutTimer !== null) {
        window.clearTimeout(session.pongTimeoutTimer);
        session.pongTimeoutTimer = null;
      }
      const sock = session.socket;
      session.socket = null;
      if (sock) {
        sock.onopen = null;
        sock.onmessage = null;
        sock.onclose = null;
        sock.onerror = null;
        try {
          if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
            sock.close();
          }
        } catch {
        }
      }
      if (runSocketRef.current === sock) {
        runSocketRef.current = null;
      }
      if (runSessionRef.current === session) {
        runSessionRef.current = null;
      }
    },
    [],
  );

  const enqueueEditorStateSave = useCallback(
    (
      targetWsId: string,
      targetAppId: string,
      label: string | undefined,
      editorState: PersistedEditorState,
      keepalive = false,
    ): Promise<boolean> => {
      const task = editorStateQueueRef.current
        .catch(() => undefined)
        .then(async () => {
          try {
            await saveWorkspaceEditorState(
              targetWsId,
              {
                app_id: targetAppId,
                label,
                editor_state: editorState,
              },
              keepalive ? { keepalive: true } : undefined,
            );
            return true;
          } catch (err) {
            if (mountedRef.current && workspaceIdRef.current === targetWsId) {
              const msg =
                err instanceof Error ? err.message : 'Nem sikerült menteni a szerkesztő állapotát.';
              setWorkspaceError(msg);
            }
            return false;
          }
        });
      editorStateQueueRef.current = task.then(() => undefined);
      return task;
    },
    [],
  );

  const closeTabsBatch = useCallback(
    (tabIds: string[], allowCloseLast = false, knownFiles?: Record<string, WorkspaceFile>) => {
      if (tabIds.length === 0) return;
      const toRemove = new Set(tabIds);
      const prev = tabsRef.current;
      const remaining = prev.filter((t) => !toRemove.has(t.id));
      if (remaining.length === 0 && !allowCloseLast) {
        return;
      }
      const finalTabs: OpenTab[] =
        remaining.length > 0
          ? remaining
          : [{ id: 'tab-agent', pane: 'agent', title: 'Ügynök', timestamp: Date.now() }];

      tabsRef.current = finalTabs;
      setTabs(finalTabs);

      const curActiveId = activeTabIdRef.current;
      const availableFiles = knownFiles ?? filesRef.current;
      if (!toRemove.has(curActiveId) && finalTabs.some((t) => t.id === curActiveId)) {
        if (knownFiles && !hasOwnFile(availableFiles, activeFileNameRef.current)) {
          const activeExistingTab = finalTabs.find((t) => t.id === curActiveId);
          const nextFile =
            activeExistingTab?.fileName && hasOwnFile(availableFiles, activeExistingTab.fileName)
              ? activeExistingTab.fileName
              : resolveInitialActiveFile(availableFiles, finalTabs, curActiveId);
          activeFileNameRef.current = nextFile;
          setActiveFileName(nextFile);
        }
        return;
      }

      const removedIdx = prev.findIndex((t) => t.id === curActiveId);
      const nextIdx = removedIdx === -1 ? 0 : Math.min(removedIdx, finalTabs.length - 1);
      const nextTab = finalTabs[nextIdx] ?? finalTabs[0];
      const nextTabId = nextTab?.id ?? '';
      activeTabIdRef.current = nextTabId;
      setActiveTabId(nextTabId);

      if (nextTab?.fileName && hasOwnFile(availableFiles, nextTab.fileName)) {
        activeFileNameRef.current = nextTab.fileName;
        setActiveFileName(nextTab.fileName);
      } else if (!hasOwnFile(availableFiles, activeFileNameRef.current)) {
        const fallbackFile = resolveInitialActiveFile(availableFiles, finalTabs, nextTabId);
        activeFileNameRef.current = fallbackFile;
        setActiveFileName(fallbackFile);
      }
    },
    [],
  );

  const closeTab = useCallback(
    (tabId: string, allowCloseLast = false) => {
      closeTabsBatch([tabId], allowCloseLast);
    },
    [closeTabsBatch],
  );

  const syncRemoteWorkspaceFiles = useCallback(
    async (
      wsId: string,
      options?: { skipFlush?: boolean; allowSeedLocal?: boolean },
    ): Promise<Record<string, WorkspaceFile> | null> => {
      const originAppId = activeAppIdRef.current;
      const syncGen = ++syncGenRef.current;
      setIsSyncingFiles(true);

      try {
        if (!options?.skipFlush) {
          await flushPendingRemoteWrites(false, wsId);
        }
        if (
          !mountedRef.current ||
          syncGenRef.current !== syncGen ||
          activeAppIdRef.current !== originAppId ||
          workspaceIdRef.current !== wsId
        ) {
          return null;
        }

        const preSyncGens = new Map<string, number>();
        for (const [k, v] of fileWriteGenRef.current.entries()) {
          if (k.startsWith(`${wsId}::`)) {
            preSyncGens.set(k, v);
          }
        }

        const entries = await listRemoteFiles(wsId, REMOTE_WORKSPACE_ROOT, true);
        if (
          !mountedRef.current ||
          syncGenRef.current !== syncGen ||
          activeAppIdRef.current !== originAppId ||
          workspaceIdRef.current !== wsId
        ) {
          return null;
        }

        const uploadSeedFiles = async (localEntries: WorkspaceFile[]) => {
          if (localEntries.length === 0) return;
          const batchSize = 8;
          const uploadErrors: string[] = [];
          for (let i = 0; i < localEntries.length; i += batchSize) {
            if (
              !mountedRef.current ||
              syncGenRef.current !== syncGen ||
              activeAppIdRef.current !== originAppId ||
              workspaceIdRef.current !== wsId
            ) {
              return;
            }
            const batch = localEntries.slice(i, i + batchSize);
            const results = await Promise.allSettled(
              batch.map((f) =>
                writeRemoteFile(wsId, toRemoteWorkspacePath(f.name), f.content),
              ),
            );
            results.forEach((res, idx) => {
              const fileEntry = batch[idx];
              if (res.status === 'rejected') {
                uploadErrors.push(fileEntry?.name ?? 'fájl');
              } else if (fileEntry) {
                remoteFileMetaRef.current.delete(`${wsId}::${fileEntry.name}`);
              }
            });
          }
          if (uploadErrors.length > 0 && workspaceIdRef.current === wsId && mountedRef.current) {
            setWorkspaceError(
              `Nem sikerült feltölteni a következő helyi fájlokat: ${uploadErrors.slice(0, 5).join(', ')}`,
            );
          }
        };

        const nonDirEntries = entries.filter((e) => !e.is_directory);
        if (options?.allowSeedLocal && nonDirEntries.length === 0) {
          await uploadSeedFiles(Object.values(filesRef.current));
          return filesRef.current;
        }

        const candidates = nonDirEntries.filter(
          (e) => !shouldSkipRemoteSync(e.path, e.size, false),
        );
        const excludedNames = new Set<string>();
        for (const e of nonDirEntries) {
          if (shouldSkipRemoteSync(e.path, e.size, false)) {
            const rel = fromRemoteWorkspacePath(e.path);
            if (rel) excludedNames.add(rel);
          }
        }

        if (options?.allowSeedLocal && candidates.length === 0) {
          await uploadSeedFiles(Object.values(filesRef.current));
          return filesRef.current;
        }

        const previousFiles = filesRef.current;
        const synced: Record<string, WorkspaceFile> = {};
        const toRead: typeof candidates = [];
        const nextMetaEntries: Array<[string, { size: number; mtimeMs: number }]> = [];
        const seenMetaKeys = new Set<string>();

        for (const entry of candidates) {
          const relName = fromRemoteWorkspacePath(entry.path);
          if (!relName) continue;
          const metaKey = `${wsId}::${relName}`;
          seenMetaKeys.add(metaKey);
          const cachedMeta = remoteFileMetaRef.current.get(metaKey);
          const existingLocal = getOwnFile(previousFiles, relName);
          if (
            cachedMeta &&
            existingLocal &&
            typeof entry.size === 'number' &&
            typeof entry.mtime_ms === 'number' &&
            cachedMeta.size === entry.size &&
            cachedMeta.mtimeMs === entry.mtime_ms
          ) {
            synced[relName] = existingLocal;
          } else {
            toRead.push(entry);
          }
        }

        const failedNames = new Set<string>();
        const batchSize = 5;

        for (let i = 0; i < toRead.length; i += batchSize) {
          if (
            !mountedRef.current ||
            syncGenRef.current !== syncGen ||
            activeAppIdRef.current !== originAppId ||
            workspaceIdRef.current !== wsId
          ) {
            return null;
          }
          const batch = toRead.slice(i, i + batchSize);
          const results = await Promise.allSettled(
            batch.map(async (entry) => {
              const data = await readRemoteFile(wsId, entry.path);
              const relName = fromRemoteWorkspacePath(data.path);
              const prevFile = getOwnFile(previousFiles, relName);
              const sameContent = prevFile && prevFile.content === data.content;
              return {
                file: {
                  name: relName,
                  content: data.content,
                  language: getLanguageForFile(relName),
                  category: getFileCategory(relName),
                  modifiedAt: sameContent ? prevFile.modifiedAt : Date.now(),
                } satisfies WorkspaceFile,
                size: entry.size,
                mtimeMs: entry.mtime_ms ?? null,
              };
            }),
          );
          if (
            !mountedRef.current ||
            syncGenRef.current !== syncGen ||
            activeAppIdRef.current !== originAppId ||
            workspaceIdRef.current !== wsId
          ) {
            return null;
          }
          results.forEach((item, idx) => {
            const entry = batch[idx];
            const fallbackRel = entry ? fromRemoteWorkspacePath(entry.path) : '';
            if (item.status === 'fulfilled' && item.value.file.name) {
              const relName = item.value.file.name;
              synced[relName] = item.value.file;
              if (
                typeof item.value.size === 'number' &&
                typeof item.value.mtimeMs === 'number'
              ) {
                nextMetaEntries.push([
                  `${wsId}::${relName}`,
                  { size: item.value.size, mtimeMs: item.value.mtimeMs },
                ]);
              }
            } else if (fallbackRel) {
              failedNames.add(fallbackRel);
            }
          });
        }

        if (Object.keys(synced).length === 0 && failedNames.size > 0) {
          throw new Error('Nem sikerült beolvasni a távoli munkaterület fájljait.');
        }

        const latestFiles = filesRef.current;
        const merged: Record<string, WorkspaceFile> = { ...synced };
        for (const excluded of excludedNames) {
          const prev = getOwnFile(latestFiles, excluded);
          if (prev && !hasOwnFile(merged, excluded)) {
            merged[excluded] = prev;
          }
        }
        for (const failed of failedNames) {
          const prev = getOwnFile(latestFiles, failed);
          if (prev && !hasOwnFile(merged, failed)) {
            merged[failed] = prev;
          }
        }

        const seedFilesToUpload: WorkspaceFile[] = [];
        for (const [name, latestFile] of Object.entries(latestFiles)) {
          const queueKey = `${wsId}::${name}`;
          const prevGen = preSyncGens.get(queueKey) ?? 0;
          const curGen = fileWriteGenRef.current.get(queueKey) ?? 0;
          const pending = pendingWritesRef.current.get(queueKey);
          const hasLocalInFlight =
            curGen !== prevGen ||
            Boolean(pending && pending.workspaceId === wsId) ||
            inFlightWritesRef.current.has(queueKey);
          if (hasLocalInFlight) {
            merged[name] = latestFile;
          } else if (options?.allowSeedLocal) {
            const remoteMatch = getOwnFile(merged, name);
            if (!remoteMatch || remoteMatch.content !== latestFile.content) {
              merged[name] = latestFile;
              seedFilesToUpload.push(latestFile);
            }
          }
        }

        if (seedFilesToUpload.length > 0) {
          await uploadSeedFiles(seedFilesToUpload);
          if (
            !mountedRef.current ||
            syncGenRef.current !== syncGen ||
            activeAppIdRef.current !== originAppId ||
            workspaceIdRef.current !== wsId
          ) {
            return null;
          }
        }

        if (
          !mountedRef.current ||
          syncGenRef.current !== syncGen ||
          activeAppIdRef.current !== originAppId ||
          workspaceIdRef.current !== wsId
        ) {
          return null;
        }

        for (const key of Array.from(remoteFileMetaRef.current.keys())) {
          if (key.startsWith(`${wsId}::`) && !seenMetaKeys.has(key)) {
            remoteFileMetaRef.current.delete(key);
          }
        }
        for (const [k, v] of nextMetaEntries) {
          remoteFileMetaRef.current.set(k, v);
        }

        const latestKeys = Object.keys(latestFiles);
        const mergedKeys = Object.keys(merged);
        let changed = latestKeys.length !== mergedKeys.length;
        if (!changed) {
          for (const key of mergedKeys) {
            const prevF = getOwnFile(latestFiles, key);
            const nextF = getOwnFile(merged, key);
            if (!prevF || !nextF || prevF.content !== nextF.content) {
              changed = true;
              break;
            }
          }
        }

        if (changed) {
          setFiles(merged);
          setCommittedPreviewFiles((prev) => {
            if (!isRunningRef.current) return merged;
            return prev;
          });
          const remoteEnvFile = getOwnFile(merged, '.env');
          if (remoteEnvFile) {
            const parsedEntries = parseDotenvEntries(remoteEnvFile.content);
            if (parsedEntries.length > 0) {
              setSecrets((prevSecrets) => {
                const byKey = new Map(prevSecrets.map((s) => [s.key, s]));
                let dirty = false;
                const now = Date.now();
                const added: SecretEntry[] = [];
                for (const { key, value } of parsedEntries) {
                  const existing = byKey.get(key);
                  if (!existing) {
                    const entry: SecretEntry = {
                      id: generateUniqueId('var'),
                      key,
                      value,
                      isConfig:
                        key === 'PGHOST' ||
                        key === 'PGPORT' ||
                        key === 'PGUSER' ||
                        key === 'PGDATABASE',
                      updatedAt: now,
                    };
                    added.push(entry);
                    byKey.set(key, entry);
                    dirty = true;
                  } else if (existing.value !== value) {
                    byKey.set(key, { ...existing, value, updatedAt: now });
                    dirty = true;
                  }
                }
                if (!dirty) return prevSecrets;
                return [...added.reverse(), ...prevSecrets.map((s) => byKey.get(s.key) ?? s)];
              });
            }
          }
          const deletedTabIds = tabsRef.current
            .filter((t) => t.pane === 'codeEditor' && (!t.fileName || !hasOwnFile(merged, t.fileName)))
            .map((t) => t.id);
          if (deletedTabIds.length > 0) {
            closeTabsBatch(deletedTabIds, true, merged);
          } else if (!hasOwnFile(merged, activeFileNameRef.current)) {
            const nextActive = resolveInitialActiveFile(merged, tabsRef.current, activeTabIdRef.current);
            activeFileNameRef.current = nextActive;
            setActiveFileName(nextActive);
          }
        }
        if (failedNames.size > 0) {
          setWorkspaceError(
            `Néhány fájl olvasása sikertelen (${Array.from(failedNames).slice(0, 4).join(', ')}). A helyi példány megmaradt.`,
          );
        }
        return changed ? merged : latestFiles;
      } finally {
        if (mountedRef.current && syncGenRef.current === syncGen) {
          setIsSyncingFiles(false);
        }
      }
    },
    [closeTabsBatch, flushPendingRemoteWrites],
  );

  const triggerWorkspaceFileSync = useCallback(
    (force = false) => {
      const targetWs = workspaceIdRef.current;
      if (!targetWs || sandboxStatusRef.current !== 'ready') return;
      const now = Date.now();
      if (!force && now - lastAutoFileSyncRef.current < 1000) return;
      lastAutoFileSyncRef.current = now;
      void syncRemoteWorkspaceFiles(targetWs, { skipFlush: true }).catch((err: unknown) => {
        if (force && mountedRef.current && workspaceIdRef.current === targetWs) {
          setWorkspaceError(
            err instanceof Error
              ? err.message
              : 'Nem sikerült frissíteni a munkaterület fájljait.',
          );
        }
      });
    },
    [syncRemoteWorkspaceFiles],
  );

  const lastRefreshedPreviewKeyRef = useRef<string>('');

  const refreshPreviewInfo = useCallback(async (wsId: string, port: number) => {
    const reqGen = ++previewGenRef.current;
    const previewKey = `${wsId}:${port}`;
    try {
      const info = await fetchWorkspacePreview(wsId, port);
      if (
        !mountedRef.current ||
        previewGenRef.current !== reqGen ||
        workspaceIdRef.current !== wsId ||
        previewPortRef.current !== port
      ) {
        return;
      }
      lastRefreshedPreviewKeyRef.current = previewKey;
      setLivePreviewInfo({
        url: info.url,
        proxyUrl: info.proxy_url ?? `/preview-proxy/${encodeURIComponent(wsId)}/${port}/`,
      });
    } catch {
      if (
        mountedRef.current &&
        previewGenRef.current === reqGen &&
        workspaceIdRef.current === wsId
      ) {
        if (lastRefreshedPreviewKeyRef.current === previewKey) {
          lastRefreshedPreviewKeyRef.current = '';
        }
        setLivePreviewInfo(null);
      }
    }
  }, []);

  const scanWorkspacePorts = useCallback(async (wsId: string) => {
    const reqGen = ++portScanGenRef.current;
    portScanInFlightRef.current = true;
    try {
      const res = await fetchOpenWorkspacePorts(wsId);
      if (
        !mountedRef.current ||
        portScanGenRef.current !== reqGen ||
        workspaceIdRef.current !== wsId
      ) {
        return;
      }
      const webPorts = Array.isArray(res.ports)
        ? res.ports.filter((p) => isValidPortNumber(p))
        : [];
      setOpenPorts(webPorts);
      const currentPort = previewPortRef.current;
      const forwardMode = settingsRef.current.forwardPorts;
      if (
        forwardMode === 'automatic' &&
        webPorts.length > 0 &&
        (!webPorts.includes(currentPort) || !isValidPortNumber(currentPort))
      ) {
        const preferred =
          webPorts.find(
            (p) => p === 5173 || p === 3000 || p === 8000 || p === 8080 || p === 4173 || p === 5000,
          ) ?? webPorts[0]!;
        setPreviewPort(preferred);
      } else if (!isValidPortNumber(currentPort)) {
        setPreviewPort(3000);
      }
    } catch {
      if (
        mountedRef.current &&
        portScanGenRef.current === reqGen &&
        workspaceIdRef.current === wsId
      ) {
        setOpenPorts([]);
      }
    } finally {
      if (portScanGenRef.current === reqGen) {
        portScanInFlightRef.current = false;
      }
    }
  }, []);

  const refreshRuntimes = useCallback(async (wsId: string) => {
    const reqGen = ++runtimeGenRef.current;
    runtimeActiveCountRef.current += 1;
    setRuntimesLoading(true);
    try {
      const res = await fetchWorkspaceRuntimes(wsId);
      if (
        !mountedRef.current ||
        runtimeGenRef.current !== reqGen ||
        workspaceIdRef.current !== wsId
      ) {
        return;
      }
      setRuntimes(res.runtimes);
      setUvInstalled(Boolean(res.uvInstalled));
      setNixInstalled(Boolean(res.nixInstalled));
      setPythonVersions(Array.isArray(res.pythonVersions) ? res.pythonVersions : []);
      setNixPackages(Array.isArray(res.nixPackages) ? res.nixPackages : []);
    } catch (err) {
      if (
        mountedRef.current &&
        runtimeGenRef.current === reqGen &&
        workspaceIdRef.current === wsId
      ) {
        setRuntimes([]);
        setUvInstalled(false);
        setNixInstalled(false);
        setPythonVersions([]);
        setNixPackages([]);
        setWorkspaceError(
          err instanceof Error
            ? err.message
            : 'Nem sikerült lekérdezni a futtatókörnyezeteket.',
        );
      }
    } finally {
      runtimeActiveCountRef.current = Math.max(0, runtimeActiveCountRef.current - 1);
      if (mountedRef.current && runtimeActiveCountRef.current === 0) {
        setRuntimesLoading(false);
      }
    }
  }, []);

  const ensureDefaultMainPy = useCallback(
    async (
      wsId: string,
      knownFiles: Record<string, WorkspaceFile>,
    ): Promise<{ ok: boolean; files: Record<string, WorkspaceFile> }> => {
      if (hasOwnFile(knownFiles, 'main.py')) {
        return { ok: true, files: knownFiles };
      }
      let existingContent: string | null = null;
      let existsRemotely = false;
      try {
        const res = await readRemoteFile(wsId, `${REMOTE_WORKSPACE_ROOT}/main.py`);
        existingContent = res.content;
        existsRemotely = true;
      } catch (err) {
        if (!normalizeRemoteErrorIsNotFound(err)) {
          return { ok: false, files: knownFiles };
        }
        existingContent = null;
        existsRemotely = false;
      }
      const needsWrite = !existsRemotely || (existingContent !== null && existingContent.trim().length === 0);
      const content =
        existingContent && existingContent.trim().length > 0
          ? existingContent
          : DEFAULT_MAIN_PY;

      if (needsWrite) {
        try {
          await writeRemoteFile(wsId, `${REMOTE_WORKSPACE_ROOT}/main.py`, content);
        } catch (err) {
          if (mountedRef.current && workspaceIdRef.current === wsId) {
            setWorkspaceError(
              err instanceof Error
                ? err.message
                : 'Nem sikerült létrehozni az alapértelmezett main.py fájlt.',
            );
          }
          return { ok: false, files: knownFiles };
        }
      }

      const mainFile: WorkspaceFile = {
        name: 'main.py',
        content,
        language: getLanguageForFile('main.py'),
        category: getFileCategory('main.py'),
        modifiedAt: Date.now(),
      };
      const merged = hasOwnFile(knownFiles, 'main.py')
        ? knownFiles
        : { ...knownFiles, 'main.py': mainFile };
      if (mountedRef.current && workspaceIdRef.current === wsId) {
        setFiles((prev) => (hasOwnFile(prev, 'main.py') ? prev : { ...prev, 'main.py': mainFile }));
        setActiveFileName((prevName) =>
          prevName && hasOwnFile(merged, prevName) ? prevName : 'main.py',
        );
      }
      return { ok: true, files: merged };
    },
    [],
  );

  const applySecretsToLocalEnvFile = useCallback(
    (nextSecrets: SecretEntry[], removedKeys: Set<string>) => {
      setFiles((prev) => {
        const existing = getOwnFile(prev, '.env')?.content ?? null;
        const nextContent = mergeEnvFileContent(existing, nextSecrets, removedKeys);
        if (!existing && !nextContent) return prev;
        if (existing === nextContent) return prev;
        return {
          ...prev,
          '.env': {
            name: '.env',
            content: nextContent,
            language: getLanguageForFile('.env'),
            category: getFileCategory('.env'),
            modifiedAt: Date.now(),
          },
        };
      });
    },
    [],
  );

  const enqueueEnvSync = useCallback(
    (
      wsId: string,
      nextSecrets: SecretEntry[],
      removedKeys: Set<string>,
      updateLocalFile: boolean,
    ): Promise<boolean> => {
      const task = envWriteQueueRef.current
        .catch(() => undefined)
        .then(() =>
          enqueueFileOperation(wsId, '.env', async () => {
            cancelPendingWriteForFile(wsId, '.env');
            const envGen = bumpFileGeneration(wsId, '.env');
            let existingEnv: string | null = null;
            try {
              const readRes = await readRemoteFile(wsId, `${REMOTE_WORKSPACE_ROOT}/.env`);
              existingEnv = readRes.content;
            } catch (err) {
              if (!normalizeRemoteErrorIsNotFound(err)) {
                const localEnv = getOwnFile(filesRef.current, '.env');
                if (!localEnv) {
                  throw err;
                }
                existingEnv = localEnv.content;
              }
            }
            const queueKey = `${wsId}::.env`;
            if ((fileWriteGenRef.current.get(queueKey) ?? 0) !== envGen) {
              return false;
            }
            const mergedEnv = mergeEnvFileContent(existingEnv, nextSecrets, removedKeys);
            await writeRemoteFile(wsId, `${REMOTE_WORKSPACE_ROOT}/.env`, mergedEnv);
            if (updateLocalFile && mountedRef.current && workspaceIdRef.current === wsId) {
              setFiles((prev) => {
                const existing = getOwnFile(prev, '.env');
                if (!existing && !mergedEnv) return prev;
                if (existing?.content === mergedEnv) return prev;
                return {
                  ...prev,
                  '.env': {
                    name: '.env',
                    content: mergedEnv,
                    language: getLanguageForFile('.env'),
                    category: getFileCategory('.env'),
                    modifiedAt: Date.now(),
                  },
                };
              });
            }
            return true;
          }),
        )
        .catch((err: unknown) => {
          if (mountedRef.current && workspaceIdRef.current === wsId) {
            const msg =
              err instanceof Error
                ? err.message
                : 'Nem sikerült szinkronizálni a .env környezeti fájlt.';
            setWorkspaceError(msg);
          }
          return false;
        });
      envWriteQueueRef.current = task.then(() => undefined);
      return task;
    },
    [bumpFileGeneration, cancelPendingWriteForFile, enqueueFileOperation],
  );

  const connectWorkspace = useCallback(
    async (
      targetId?: string,
      forceNew = false,
      silent = false,
    ): Promise<boolean> => {
      const connGen = ++connectGenRef.current;
      const originAppId = activeAppIdRef.current;
      const appRecord = appsRef.current.find((a) => a.id === originAppId);
      const appLabel = appRecord?.name;
      const maxLocalModifiedAt = Math.max(
        0,
        ...Object.values(filesRef.current).map((f) =>
          isFiniteNumber(f.modifiedAt) ? f.modifiedAt : 0,
        ),
        ...tabsRef.current.map((t) => (isFiniteNumber(t.timestamp) ? t.timestamp : 0)),
      );

      if (!silent) {
        setSandboxStatus('connecting');
        setWorkspaceError('');
      }
      try {
        let session: Awaited<ReturnType<typeof createOrConnectWorkspace>>;
        try {
          session = await createOrConnectWorkspace(
            forceNew
              ? { app_id: originAppId, label: appLabel }
              : targetId
                ? { workspace_id: targetId, app_id: originAppId, label: appLabel }
                : { app_id: originAppId, label: appLabel },
          );
        } catch (firstErr) {
          if (targetId && !forceNew && normalizeRemoteErrorIsNotFound(firstErr)) {
            if (
              !mountedRef.current ||
              connectGenRef.current !== connGen ||
              activeAppIdRef.current !== originAppId
            ) {
              return false;
            }
            workspaceIdRef.current = null;
            setWorkspaceId(null);
            if (appSnapshotsCacheRef.current[originAppId]) {
              appSnapshotsCacheRef.current[originAppId]!.cloudWorkspaceId = null;
            }
            void saveIdeAppFieldRemote(originAppId, 'cloudWorkspaceId', null).catch(() => undefined);
            setApps((prev) =>
              prev.map((a) => (a.id === originAppId ? { ...a, cloudWorkspaceId: null } : a)),
            );
            session = await createOrConnectWorkspace({ app_id: originAppId, label: appLabel });
          } else {
            throw firstErr;
          }
        }
        if (!mountedRef.current || connectGenRef.current !== connGen || activeAppIdRef.current !== originAppId) {
          return false;
        }

        const wsId = session.workspace_id;
        remoteFileMetaRef.current.clear();
        userPausedRef.current.delete(wsId);
        workspaceIdRef.current = wsId;
        setWorkspaceId(wsId);
        setSandboxId(session.sandbox_id ?? null);
        setPtyReconnectNonce((n) => n + 1);
        setSavedPackageManifest(session.packages ?? null);
        if (appSnapshotsCacheRef.current[originAppId]) {
          appSnapshotsCacheRef.current[originAppId]!.cloudWorkspaceId = wsId;
        }
        void saveIdeAppFieldRemote(originAppId, 'cloudWorkspaceId', wsId).catch(() => {
          handleStorageError('Nem sikerült menteni a munkaterület azonosítóját az adatbázisba.');
        });
        setApps((prev) =>
          prev.map((a) =>
            a.id === originAppId
              ? { ...a, cloudWorkspaceId: wsId, updatedAt: Date.now() }
              : a,
          ),
        );

        const syncedFiles = await syncRemoteWorkspaceFiles(wsId, {
          skipFlush: true,
          allowSeedLocal: !session.restored,
        });
        if (!mountedRef.current || connectGenRef.current !== connGen || activeAppIdRef.current !== originAppId) {
          return false;
        }
        let effectiveFiles = syncedFiles ?? filesRef.current;

        if (Object.keys(effectiveFiles).length === 0) {
          const ensured = await ensureDefaultMainPy(wsId, effectiveFiles);
          if (!mountedRef.current || connectGenRef.current !== connGen || activeAppIdRef.current !== originAppId) {
            return false;
          }
          effectiveFiles = ensured.files;
        }

        if (session.restored && session.editor_state) {
          const st = session.editor_state;
          const remoteUpdatedAt = isFiniteNumber(st.updatedAt) ? st.updatedAt : 0;
          const shouldRestoreRemoteState =
            tabsRef.current.length === 0 || remoteUpdatedAt >= maxLocalModifiedAt;
          if (shouldRestoreRemoteState) {
            editorViewStateRef.current = {
              cursorByFile: st.cursorByFile ? { ...st.cursorByFile } : {},
              scrollByFile: st.scrollByFile ? { ...st.scrollByFile } : {},
            };
            const normalized = normalizeRemoteTabs(st, effectiveFiles);
            if (normalized.tabs.length > 0) {
              const ensuredAgent = normalized.tabs.find((t) => t.pane === 'agent') ?? {
                id: 'tab-agent',
                pane: 'agent' as const,
                title: 'Ügynök',
                timestamp: Date.now(),
              };
              const restoredTabs = normalized.tabs.some((t) => t.pane === 'agent')
                ? normalized.tabs
                : [ensuredAgent, ...normalized.tabs];
              setTabs(restoredTabs);
              if (!userNavigatedTabRef.current) {
                activeTabIdRef.current = ensuredAgent.id;
                setActiveTabId(ensuredAgent.id);
              }
            }
            if (st.activeFileName && hasOwnFile(effectiveFiles, st.activeFileName)) {
              setActiveFileName(st.activeFileName);
            } else if (normalized.activeTabId) {
              const nextTab = normalized.tabs.find((t) => t.id === normalized.activeTabId);
              if (nextTab?.fileName && hasOwnFile(effectiveFiles, nextTab.fileName)) {
                setActiveFileName(nextTab.fileName);
              }
            }
            if (isValidPortNumber(st.previewPort)) {
              setPreviewPort(st.previewPort);
              previewPortRef.current = st.previewPort;
            }
            if (st.previewSourceMode === 'live' || st.previewSourceMode === 'static') {
              setPreviewSourceMode(st.previewSourceMode);
              previewSourceModeRef.current = st.previewSourceMode;
            }
          }
        } else {
          editorViewStateRef.current = buildStableEditorViewKey();
        }

        if (secretsRef.current.length > 0) {
          await enqueueEnvSync(wsId, secretsRef.current, new Set(), true);
        }

        const depGen = ++deploymentsGenRef.current;
        const initResults = await Promise.allSettled([
          refreshPreviewInfo(wsId, previewPortRef.current),
          scanWorkspacePorts(wsId),
          refreshRuntimes(wsId),
          fetchWorkspaceDeployments(wsId),
        ]);
        if (!mountedRef.current || connectGenRef.current !== connGen || activeAppIdRef.current !== originAppId) {
          return false;
        }
        const depResult = initResults[3];
        if (deploymentsGenRef.current === depGen && depResult && depResult.status === 'fulfilled') {
          setDeployments(depResult.value.deployments);
        }

        setSandboxStatus('ready');
        return true;
      } catch (err) {
        if (!mountedRef.current || connectGenRef.current !== connGen || activeAppIdRef.current !== originAppId) {
          return false;
        }
        if (!silent) {
          const msg =
            err instanceof Error ? err.message : 'Nem sikerült csatlakozni a munkaterülethez.';
          setWorkspaceError(msg);
          setSandboxStatus('error');
        }
        return false;
      }
    },
    [
      enqueueEnvSync,
      ensureDefaultMainPy,
      handleStorageError,
      refreshPreviewInfo,
      refreshRuntimes,
      scanWorkspacePorts,
      syncRemoteWorkspaceFiles,
    ],
  );

  useLayoutEffect(() => {
    connectWorkspaceRef.current = connectWorkspace;
  });

  const buildPersistedEditorState = useCallback((): PersistedEditorState => {
    return {
      tabs: tabsRef.current.map((t) => ({
        id: t.id,
        type: t.pane,
        fileName: t.fileName,
        title: t.title,
      })),
      activeTabId: activeTabIdRef.current,
      activeFileName: activeFileNameRef.current,
      previewPort: previewPortRef.current,
      previewSourceMode: previewSourceModeRef.current,
      cursorByFile: { ...editorViewStateRef.current.cursorByFile },
      scrollByFile: { ...editorViewStateRef.current.scrollByFile },
      updatedAt: Date.now(),
    };
  }, []);

  useEffect(() => {
    if (!workspaceId || sandboxStatus !== 'ready') return;
    const scheduledWsId = workspaceId;
    const scheduledAppId = activeAppId;
    const scheduledLabel = appsRef.current.find((a) => a.id === scheduledAppId)?.name;
    const scheduledState = buildPersistedEditorState();
    const timer = window.setTimeout(() => {
      void enqueueEditorStateSave(scheduledWsId, scheduledAppId, scheduledLabel, scheduledState);
    }, 900);
    return () => window.clearTimeout(timer);
  }, [
    workspaceId,
    activeAppId,
    sandboxStatus,
    tabs,
    activeTabId,
    activeFileName,
    previewPort,
    previewSourceMode,
    editorViewStateVersion,
    buildPersistedEditorState,
    enqueueEditorStateSave,
  ]);

  useEffect(() => {
    const flushState = () => {
      const wsId = workspaceIdRef.current;
      if (!wsId || sandboxStatusRef.current !== 'ready') return;
      const currentApp = activeAppIdRef.current;
      const appLabel = appsRef.current.find((a) => a.id === currentApp)?.name;
      void enqueueEditorStateSave(wsId, currentApp, appLabel, buildPersistedEditorState(), true);
    };
    window.addEventListener('pagehide', flushState);
    return () => window.removeEventListener('pagehide', flushState);
  }, [buildPersistedEditorState, enqueueEditorStateSave]);

  const resetAutoInstallState = useCallback(() => {
    clearAutoInstallBannerTimer();
    autoInstallRef.current = {
      workspaceId: null,
      signature: '',
      attemptedSignature: '',
      busy: false,
      queued: false,
      inFlight: null,
    };
    setAutoInstallBanner({ status: 'idle', message: '' });
  }, [clearAutoInstallBannerTimer]);

  const handleTerminateWorkspace = useCallback(async () => {
    const targetWsId = workspaceId;
    const originAppId = activeAppIdRef.current;
    if (!targetWsId) return;
    setWorkspaceError('');
    try {
      await terminateWorkspaceSession(targetWsId);
      for (const [queueKey, pending] of Array.from(pendingWritesRef.current.entries())) {
        if (pending.workspaceId === targetWsId) {
          window.clearTimeout(pending.timer);
          pendingWritesRef.current.delete(queueKey);
        }
      }
      userPausedRef.current.delete(targetWsId);
      if (appSnapshotsCacheRef.current[originAppId]) {
        appSnapshotsCacheRef.current[originAppId]!.cloudWorkspaceId = null;
      }
      void saveIdeAppFieldRemote(originAppId, 'cloudWorkspaceId', null).catch(() => {
        handleStorageError('Nem sikerült törölni a munkaterület azonosítóját az adatbázisból.');
      });
      setApps((prev) =>
        prev.map((a) => (a.id === originAppId ? { ...a, cloudWorkspaceId: null } : a)),
      );
      if (activeAppIdRef.current === originAppId && workspaceIdRef.current === targetWsId) {
        stopRunSessionLocally(runSessionRef.current, true);
        setIsRunningScript(false);
        setIsRunning(false);
        setPipActive(false);
        resetAutoInstallState();
        setDeployments([]);
        setSavedPackageManifest(null);
        setWorkspaceId(null);
        workspaceIdRef.current = null;
        remoteFileMetaRef.current.clear();
        lastRefreshedPreviewKeyRef.current = '';
        genericEditorTargetRef.current.clear();
        setSandboxId(null);
        setLivePreviewInfo(null);
        setOpenPorts([]);
        setRuntimes([]);
        setUvInstalled(false);
        setNixInstalled(false);
        setPythonVersions([]);
        setNixPackages([]);
        setSandboxStatus(e2bConfiguredRef.current ? 'idle' : 'unconfigured');
      }
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : 'Nem sikerült leállítani a környezetet.');
    }
  }, [handleStorageError, resetAutoInstallState, stopRunSessionLocally, workspaceId]);

  const handleRefreshRuntimes = useCallback(() => {
    if (workspaceId) {
      void refreshRuntimes(workspaceId);
    }
  }, [refreshRuntimes, workspaceId]);

  const handleInstallRuntime = useCallback(
    async (runtimeId: string) => {
      if (!workspaceId) {
        throw new Error('A munkaterület még nem áll készen.');
      }
      const res = await installWorkspaceRuntime(workspaceId, runtimeId);
      await refreshRuntimes(workspaceId);
      return res;
    },
    [refreshRuntimes, workspaceId],
  );

  const handleInstallPackages = useCallback(
    async (manager: PackageManagerId, packages: string[]) => {
      if (!workspaceId) {
        throw new Error('A munkaterület még nem áll készen.');
      }
      const flushRes = await flushPendingRemoteWrites(false, workspaceId);
      if (!flushRes.ok) {
        throw new Error(
          `Nem sikerült szinkronizálni a fájlokat telepítés előtt: ${flushRes.failedFiles.join(', ')}`,
        );
      }
      const res = await installWorkspacePackages(workspaceId, manager, packages);
      await syncRemoteWorkspaceFiles(workspaceId).catch(() => undefined);
      await refreshRuntimes(workspaceId);
      return res;
    },
    [flushPendingRemoteWrites, refreshRuntimes, syncRemoteWorkspaceFiles, workspaceId],
  );

  const handleInstallPythonVersion = useCallback(
    async (version: string) => {
      if (!workspaceId) {
        throw new Error('A munkaterület még nem áll készen.');
      }
      const res = await installPythonVersionRemote(workspaceId, version);
      await refreshRuntimes(workspaceId);
      return res;
    },
    [refreshRuntimes, workspaceId],
  );

  const handleInstallNixPackages = useCallback(
    async (packages: string[]) => {
      if (!workspaceId) {
        throw new Error('A munkaterület még nem áll készen.');
      }
      const res = await installNixPackagesRemote(workspaceId, packages);
      await refreshRuntimes(workspaceId);
      return res;
    },
    [refreshRuntimes, workspaceId],
  );

  const handleSearchNixPackages = useCallback(
    async (query: string) => {
      if (!workspaceId) {
        throw new Error('A munkaterület még nem áll készen.');
      }
      return searchNixPackagesRemote(workspaceId, query);
    },
    [workspaceId],
  );

  useEffect(() => {
    if (!isDbHydrated) return;
    let cancelled = false;
    let attempt = 0;

    const initCloudWorkspace = async () => {
      try {
        const cfg = await fetchWorkspaceConfig();
        if (cancelled || !mountedRef.current) return;
        setE2bConfigured(cfg.configured);
        if (!cfg.configured) {
          setSandboxStatus('unconfigured');
          return;
        }
        if (viewModeRef.current !== 'ide') {
          setSandboxStatus('checking');
          return;
        }
        const savedId = workspaceIdRef.current || undefined;
        await connectWorkspaceRef.current?.(savedId, false, true);
      } catch {
        if (cancelled || !mountedRef.current) return;
        if (attempt < 3) {
          attempt += 1;
          const retryDelay = attempt * 4000;
          configRetryTimerRef.current = window.setTimeout(() => {
            configRetryTimerRef.current = null;
            if (!cancelled && mountedRef.current) {
              void initCloudWorkspace();
            }
          }, retryDelay);
        }
      }
    };
    void initCloudWorkspace();
    return () => {
      cancelled = true;
      if (configRetryTimerRef.current !== null) {
        window.clearTimeout(configRetryTimerRef.current);
        configRetryTimerRef.current = null;
      }
    };
  }, [isDbHydrated]);

  useEffect(() => {
    if (!workspaceId || sandboxStatus !== 'ready') {
      lastRefreshedPreviewKeyRef.current = '';
      return;
    }
    const key = `${workspaceId}:${previewPort}`;
    if (lastRefreshedPreviewKeyRef.current === key) return;
    lastRefreshedPreviewKeyRef.current = key;
    void refreshPreviewInfo(workspaceId, previewPort);
  }, [workspaceId, sandboxStatus, previewPort, refreshPreviewInfo]);

  useEffect(() => {
    if (!showFileDrawer || !workspaceId || sandboxStatus !== 'ready') return;
    triggerWorkspaceFileSync(false);
  }, [showFileDrawer, workspaceId, sandboxStatus, triggerWorkspaceFileSync]);

  useEffect(() => {
    if (
      viewMode !== 'ide' ||
      !workspaceId ||
      sandboxStatus === 'unconfigured' ||
      sandboxStatus === 'error' ||
      sandboxStatus === 'connecting' ||
      sandboxStatus === 'idle'
    ) {
      return;
    }
    const targetWsId = workspaceId;
    let lastPing = 0;
    let inFlight = false;
    let failureCount = 0;

    const keepAlive = (force = false) => {
      if (document.visibilityState === 'hidden') return;
      if (viewModeRef.current !== 'ide') return;
      if (sandboxStatusRef.current === 'connecting') return;
      if (userPausedRef.current.has(targetWsId)) return;
      if (inFlight) return;
      if (workspaceIdRef.current !== targetWsId) return;
      const now = Date.now();
      if (!force && now - lastPing < 10_000) return;
      lastPing = now;
      inFlight = true;
      void fetchWorkspaceStatus(targetWsId)
        .then((res) => {
          failureCount = 0;
          if (!mountedRef.current || workspaceIdRef.current !== targetWsId) return;
          if (userPausedRef.current.has(targetWsId)) return;
          const normalized = String(res.status || '').toLowerCase();
          if (
            normalized === 'paused' ||
            normalized === 'starting' ||
            normalized === 'stopped' ||
            normalized === 'killed' ||
            normalized === 'error' ||
            normalized === 'not_found'
          ) {
            if (sandboxStatusRef.current !== 'connecting') {
              void connectWorkspaceRef.current?.(targetWsId, false, true);
            }
          }
        })
        .catch(() => {
          failureCount += 1;
          if (
            mountedRef.current &&
            workspaceIdRef.current === targetWsId &&
            failureCount >= 2 &&
            sandboxStatusRef.current !== 'connecting'
          ) {
            failureCount = 0;
            void connectWorkspaceRef.current?.(targetWsId, false, true);
          }
        })
        .finally(() => {
          inFlight = false;
        });
    };

    const intervalId = window.setInterval(() => keepAlive(false), KEEPALIVE_INTERVAL_MS);
    const onEvent = () => keepAlive(false);
    document.addEventListener('visibilitychange', onEvent);
    window.addEventListener('pageshow', onEvent);
    window.addEventListener('online', onEvent);
    window.addEventListener('focus', onEvent);
    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', onEvent);
      window.removeEventListener('pageshow', onEvent);
      window.removeEventListener('online', onEvent);
      window.removeEventListener('focus', onEvent);
    };
  }, [sandboxStatus, viewMode, workspaceId]);

  const previewAssetSignature = useMemo(
    () => computePreviewAssetSignature(files),
    [files],
  );

  useEffect(() => {
    if (lastPreviewSignatureRef.current === null) {
      lastPreviewSignatureRef.current = previewAssetSignature;
      return;
    }
    if (!settings.autoPreview || !isRunning) return;
    if (previewAssetSignature === lastPreviewSignatureRef.current) return;

    const timer = window.setTimeout(() => {
      const latestWsId = workspaceIdRef.current;
      const runRefresh = async () => {
        if (latestWsId && previewSourceModeRef.current === 'live') {
          await flushPendingRemoteWrites(false, latestWsId);
        }
        if (!mountedRef.current) return;
        lastPreviewSignatureRef.current = previewAssetSignature;
        setCommittedPreviewFiles(filesRef.current);
        setPreviewRevision((r) => r + 1);
      };
      void runRefresh();
    }, 350);

    return () => window.clearTimeout(timer);
  }, [flushPendingRemoteWrites, isRunning, previewAssetSignature, settings.autoPreview]);

  useEffect(() => {
    if (!isDesktop || viewMode !== 'ide') return;
    tabButtonRefs.current[activeTabId]?.scrollIntoView({
      behavior: 'smooth',
      block: 'nearest',
      inline: 'nearest',
    });
  }, [activeTabId, isDesktop, viewMode]);

  useEffect(() => {
    const onMsg = (event: MessageEvent) => {
      const data = event.data as { source?: string; level?: string; text?: string } | null;
      if (data && data.source === 'workspace-preview' && typeof data.text === 'string') {
        const prefix =
          data.level === 'error'
            ? '[előnézet hiba]'
            : data.level === 'warn'
              ? '[előnézet figy.]'
              : '[előnézet]';
        setShellLines((prev) => [...prev, `${prefix} ${data.text}`].slice(-MAX_SHELL_LINES));
      }
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setShowCommandPalette((v) => !v);
      } else if (e.key === 'Escape' && showFileDrawer) {
        e.preventDefault();
        setShowFileDrawer(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showFileDrawer]);

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? tabs[0],
    [tabs, activeTabId],
  );

  const visibleDesktopMainPane = activeTab?.pane;

  useEffect(() => {
    if (!workspaceId || sandboxStatus !== 'ready') return;
    if (visibleDesktopMainPane === 'codeEditor' || visibleDesktopMainPane === 'git') {
      triggerWorkspaceFileSync(false);
    }
  }, [visibleDesktopMainPane, workspaceId, sandboxStatus, triggerWorkspaceFileSync]);

  useEffect(() => {
    if (
      viewMode !== 'ide' ||
      !workspaceId ||
      sandboxStatus !== 'ready' ||
      (!isRunning && !isRunningScript && visibleDesktopMainPane !== 'preview' && !pipActive)
    ) {
      return;
    }
    const timer = window.setInterval(() => {
      if (!portScanInFlightRef.current) {
        void scanWorkspacePorts(workspaceId);
      }
    }, 5000);
    return () => window.clearInterval(timer);
  }, [visibleDesktopMainPane, isRunning, isRunningScript, pipActive, sandboxStatus, scanWorkspacePorts, viewMode, workspaceId]);

  const dependencyFilesHash = useMemo(() => computeDependencyFilesHash(files), [files]);

  const dependencyImportsInfo = useMemo(() => {
    if (!dependencyFilesHash) {
      return {
        contentHash: '',
        packages: [] as string[],
        directories: [] as string[],
        signature: '',
      };
    }
    const scan = scanWorkspaceDependencies(files);
    const sortedPkgs = [...scan.packages].sort((a, b) => a.localeCompare(b));
    const sortedDirs = [...scan.directories].sort((a, b) => a.localeCompare(b));
    const signature =
      sortedPkgs.length > 0 || sortedDirs.length > 0
        ? `${sortedPkgs.join(',')}||${sortedDirs.join(',')}`
        : '';
    return {
      contentHash: dependencyFilesHash,
      packages: sortedPkgs,
      directories: sortedDirs,
      signature,
    };
  }, [files, dependencyFilesHash]);

  useEffect(() => {
    cachedPythonScanRef.current = dependencyImportsInfo;
  }, [dependencyImportsInfo]);

  const runBackgroundAutoInstall = useCallback(
    async (wsId: string, forceRetry = false): Promise<void> => {
      const originAppId = activeAppIdRef.current;
      const state = autoInstallRef.current;
      if (state.workspaceId !== wsId) {
        state.workspaceId = wsId;
        state.signature = '';
        state.attemptedSignature = '';
      }

      const computeCurrentScan = () => {
        const currentFiles = filesRef.current;
        const hash = computeDependencyFilesHash(currentFiles);
        if (!hash) {
          return { currentFiles, hash: '', packages: [] as string[], signature: '' };
        }
        if (cachedPythonScanRef.current.contentHash === hash) {
          return {
            currentFiles,
            hash,
            packages: cachedPythonScanRef.current.packages,
            signature: cachedPythonScanRef.current.signature,
          };
        }
        const scan = scanWorkspaceDependencies(currentFiles);
        const sortedPkgs = [...scan.packages].sort((a, b) => a.localeCompare(b));
        const sortedDirs = [...scan.directories].sort((a, b) => a.localeCompare(b));
        const signature =
          sortedPkgs.length > 0 || sortedDirs.length > 0
            ? `${sortedPkgs.join(',')}||${sortedDirs.join(',')}`
            : '';
        cachedPythonScanRef.current = {
          contentHash: hash,
          packages: sortedPkgs,
          directories: sortedDirs,
          signature,
        };
        return { currentFiles, hash, packages: sortedPkgs, signature };
      };

      while (state.busy) {
        state.queued = true;
        if (forceRetry && state.inFlight) {
          await state.inFlight;
          if (!mountedRef.current || activeAppIdRef.current !== originAppId || workspaceIdRef.current !== wsId) {
            return;
          }
        } else {
          return;
        }
      }

      const scanInfo = computeCurrentScan();
      if (!scanInfo.signature) return;
      if (!forceRetry && state.signature === scanInfo.signature) return;
      if (
        !forceRetry &&
        state.attemptedSignature === scanInfo.signature &&
        lastAutoInstallContentHashRef.current === scanInfo.hash
      ) {
        return;
      }

      state.busy = true;
      state.attemptedSignature = scanInfo.signature;
      lastAutoInstallContentHashRef.current = scanInfo.hash;

      const previewLabel = scanInfo.packages.slice(0, 5).join(', ');
      const extraCount = scanInfo.packages.length > 5 ? ` +${scanInfo.packages.length - 5}` : '';
      if (scanInfo.packages.length > 0 && activeAppIdRef.current === originAppId) {
        showAutoInstallBanner(
          'installing',
          `Csomagok ellenőrzése / telepítése: ${previewLabel}${extraCount}`,
        );
      }

      const task = (async () => {
        try {
          const res = await autoInstallWorkspaceImports(wsId, scanInfo.currentFiles);
          if (!mountedRef.current) return;
          const stillActive =
            activeAppIdRef.current === originAppId && workspaceIdRef.current === wsId;

          let snapshotFailed = false;
          if (res.installedPackages.length > 0) {
            try {
              const snap = await createPackageSnapshot(wsId);
              if (stillActive && mountedRef.current) {
                setSavedPackageManifest(snap.manifest);
              }
            } catch {
              snapshotFailed = true;
            }
          }

          if (!stillActive) return;

          if (res.installedPackages.length > 0) {
            const installedList = res.installedPackages.join(', ');
            setShellLines((prev) =>
              [
                ...prev,
                `Telepített csomagok: ${installedList}`,
                ...(snapshotFailed
                  ? ['Figyelmeztetés: a csomaglista pillanatképe nem mentődött el.']
                  : []),
              ].slice(-MAX_SHELL_LINES),
            );
          }

          if (res.failedPackages.length > 0) {
            const failedList = res.failedPackages.join(', ');
            setShellLines((prev) =>
              [...prev, `Sikertelen csomagtelepítés: ${failedList}`].slice(-MAX_SHELL_LINES),
            );
            showAutoInstallBanner(
              'error',
              `Nem sikerült telepíteni: ${failedList}`,
              6000,
            );
          } else if (res.installedPackages.length > 0) {
            const installedList = res.installedPackages.join(', ');
            if (autoInstallRef.current === state) {
              state.signature = scanInfo.signature;
            }
            showAutoInstallBanner(
              snapshotFailed ? 'error' : 'done',
              snapshotFailed
                ? `Telepítve (${installedList}), de a csomaglista mentése sikertelen.`
                : `Telepítve: ${installedList}`,
              snapshotFailed ? 6000 : 4000,
            );
          } else {
            if (autoInstallRef.current === state) {
              state.signature = scanInfo.signature;
            }
            showAutoInstallBanner('idle', '');
          }
        } catch {
          if (
            mountedRef.current &&
            activeAppIdRef.current === originAppId &&
            workspaceIdRef.current === wsId
          ) {
            showAutoInstallBanner('idle', '');
          }
        } finally {
          if (autoInstallRef.current === state) {
            state.busy = false;
            state.inFlight = null;
            if (state.queued) {
              state.queued = false;
              const currentWs = workspaceIdRef.current;
              if (mountedRef.current && currentWs && activeAppIdRef.current === originAppId) {
                void runBackgroundAutoInstall(currentWs, false);
              }
            }
          }
        }
      })();
      state.inFlight = task;
      await task;
    },
    [showAutoInstallBanner],
  );

  useEffect(() => {
    if (!workspaceId || sandboxStatus !== 'ready') return;
    if (!dependencyImportsInfo.signature) return;
    const state = autoInstallRef.current;
    if (
      state.workspaceId === workspaceId &&
      state.signature === dependencyImportsInfo.signature
    ) {
      return;
    }
    if (
      state.workspaceId === workspaceId &&
      state.attemptedSignature === dependencyImportsInfo.signature &&
      lastAutoInstallContentHashRef.current === dependencyImportsInfo.contentHash
    ) {
      return;
    }

    const timer = window.setTimeout(() => {
      if (mountedRef.current && workspaceIdRef.current === workspaceId) {
        void runBackgroundAutoInstall(workspaceId, false);
      }
    }, 900);
    return () => window.clearTimeout(timer);
  }, [
    workspaceId,
    sandboxStatus,
    dependencyImportsInfo.contentHash,
    dependencyImportsInfo.signature,
    runBackgroundAutoInstall,
  ]);

  useEffect(() => {
    if (chats.length === 0) {
      const initial = createInitialChat();
      setChats([initial]);
      setActiveChatId(initial.id);
    } else if (!chats.some((c) => c.id === activeChatId)) {
      setActiveChatId(chats[0]!.id);
    }
  }, [activeChatId, chats]);

  const activeChat = useMemo(
    () => chats.find((c) => c.id === activeChatId) ?? chats[0] ?? null,
    [chats, activeChatId],
  );

  const openFileNames = useMemo(
    () =>
      tabs
        .filter((t): t is OpenTab & { fileName: string } => t.pane === 'codeEditor' && Boolean(t.fileName))
        .map((t) => t.fileName),
    [tabs],
  );

  const shortcutHint = useMemo(() => {
    if (typeof navigator === 'undefined') return 'Ctrl K';
    const platform = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`;
    return /mac|iphone|ipad|ipod/i.test(platform) ? '⌘K' : 'Ctrl K';
  }, []);

  const openPane = useCallback(
    (pane: PaneType, fileName?: string, allowPendingFile = false) => {
      if (pane === 'codeEditor') {
        if (!fileName || (!allowPendingFile && !hasOwnFile(filesRef.current, fileName))) {
          return;
        }
      }
      const id = pane === 'codeEditor' && fileName ? `tab-file-${fileName}` : `tab-${pane}`;
      const title = pane === 'codeEditor' && fileName ? fileName : PANE_TITLES[pane];
      if (pane === 'codeEditor' && fileName) {
        activeFileNameRef.current = fileName;
        setActiveFileName(fileName);
      }
      const prevTabs = tabsRef.current;
      const nextTabs = prevTabs.some((t) => t.id === id)
        ? prevTabs
        : [...prevTabs, { id, pane, title, fileName, timestamp: Date.now() }];
      if (nextTabs !== prevTabs) {
        tabsRef.current = nextTabs;
        setTabs(nextTabs);
      }
      userNavigatedTabRef.current = true;
      activeTabIdRef.current = id;
      setActiveTabId(id);
    },
    [],
  );

  const pendingUrlShortcutRef = useRef<{
    targetAppId: string;
    shortcutAction: string;
    openTarget: string;
    script: string;
    code: string;
    args: string[];
    background: boolean;
  } | null>(null);

  useEffect(() => {
    if (urlShortcutTriggeredRef.current) return;
    const params = new URLSearchParams(window.location.search);
    const shortcutAction = (params.get('shortcut') ?? '').trim().toLowerCase();
    const openTarget = (params.get('open') ?? '').trim().toLowerCase();
    if (!shortcutAction && openTarget !== 'shortcuts' && openTarget !== 'workflows') {
      return;
    }
    const requestedWorkspaceId = (params.get('workspaceId') ?? '').trim();
    const matchedApp = requestedWorkspaceId
      ? appsRef.current.find(
          (a) => a.cloudWorkspaceId === requestedWorkspaceId || a.id === requestedWorkspaceId,
        ) ?? null
      : null;
    const targetAppId = matchedApp ? matchedApp.id : activeAppIdRef.current;
    const script = (params.get('script') ?? '').trim();
    const code = params.get('code') ?? '';
    const argsRaw = params.get('args');
    let parsedArgs: string[] = [];
    if (argsRaw) {
      try {
        const j: unknown = JSON.parse(argsRaw);
        if (Array.isArray(j)) parsedArgs = j.map((x: unknown) => String(x));
        else parsedArgs = [argsRaw];
      } catch {
        parsedArgs = argsRaw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
      }
    }
    const background = params.get('background') === '1' || params.get('background') === 'true';
    pendingUrlShortcutRef.current = {
      targetAppId,
      shortcutAction,
      openTarget,
      script,
      code,
      args: parsedArgs,
      background,
    };
    if (matchedApp && matchedApp.id !== activeAppIdRef.current) {
      switchWorkspaceAppStateRef.current?.(matchedApp.id, true);
    } else {
      setViewMode('ide');
    }
    openPane('workflows');
    const cleanedUrl = `${window.location.pathname}${window.location.hash}`;
    window.history.replaceState(null, '', cleanedUrl || '/');
  }, [openPane]);

  useEffect(() => {
    const pending = pendingUrlShortcutRef.current;
    if (!pending || urlShortcutTriggeredRef.current) return;
    if (activeAppId !== pending.targetAppId) return;
    if (!workspaceId || sandboxStatus !== 'ready') return;
    const originAppId = pending.targetAppId;
    const originWsId = workspaceId;
    urlShortcutTriggeredRef.current = true;
    pendingUrlShortcutRef.current = null;
    if (pending.shortcutAction === 'run' && (pending.script || pending.code)) {
      void runWorkspaceShortcutRemote(originWsId, {
        script: pending.script || undefined,
        code: pending.code || undefined,
        args: pending.args,
        background: pending.background,
      })
        .then((job) => {
          if (
            !mountedRef.current ||
            activeAppIdRef.current !== originAppId ||
            workspaceIdRef.current !== originWsId
          ) {
            return;
          }
          setShortcutRefreshNonce((n) => n + 1);
          const outText = (job.output || job.stdout || job.stderr || '').trim();
          setShellLines((prev) =>
            [
              ...prev,
              `Shortcuts futtatás (${pending.script || 'inline Python'}): státusz=${job.status}`,
              ...(outText ? outText.split('\n').slice(0, 20) : []),
            ].slice(-MAX_SHELL_LINES),
          );
        })
        .catch((err) => {
          if (
            !mountedRef.current ||
            activeAppIdRef.current !== originAppId ||
            workspaceIdRef.current !== originWsId
          ) {
            return;
          }
          setWorkspaceError(
            err instanceof Error ? err.message : 'Shortcuts szkript indítása sikertelen.',
          );
        });
    }
  }, [activeAppId, sandboxStatus, workspaceId]);

  const openFile = useCallback(
    (fileName: string, allowPendingFile = false) => {
      if (!allowPendingFile && !hasOwnFile(filesRef.current, fileName)) return;
      openPane('codeEditor', fileName, allowPendingFile);
      setShowFileDrawer(false);
    },
    [openPane],
  );

  const openShellTab = useCallback(
    (tab: 'terminal' | 'console') => {
      setShellTabRequest((prev) => ({ tab, nonce: prev.nonce + 1 }));
      openPane('shell');
    },
    [openPane],
  );

  const appendRunOutput = useCallback(
    (session: RunSessionState, stream: 'stdout' | 'stderr', chunk: string): void => {
      if (runSessionRef.current !== session) return;
      const prevBuffer = stream === 'stdout' ? session.stdoutBuffer : session.stderrBuffer;
      const combined = prevBuffer + chunk;
      const parts = combined.split(/\r?\n/);
      let remainder = parts.pop() ?? '';
      const flushedLines: string[] = [...parts];
      if (remainder.length > MAX_PARTIAL_BUFFER_CHARS) {
        flushedLines.push(remainder.slice(0, MAX_PARTIAL_BUFFER_CHARS));
        remainder = remainder.slice(MAX_PARTIAL_BUFFER_CHARS);
      }
      if (stream === 'stdout') {
        session.stdoutBuffer = remainder;
      } else {
        session.stderrBuffer = remainder;
      }
      if (flushedLines.length > 0) {
        setShellLines((prev) => [...prev, ...flushedLines].slice(-MAX_SHELL_LINES));
      } else if (remainder.length > 0) {
        setShellLines((prev) => {
          const next = [...prev];
          const label = `[${stream}] ${remainder.slice(-240)}`;
          if (next.length > 0 && next[next.length - 1]?.startsWith(`[${stream}] `)) {
            next[next.length - 1] = label;
          } else {
            next.push(label);
          }
          return next.slice(-MAX_SHELL_LINES);
        });
      }
    },
    [],
  );

  const flushRunBuffers = useCallback((session: RunSessionState): void => {
    const tail: string[] = [];
    if (session.stdoutBuffer.length > 0) {
      tail.push(session.stdoutBuffer);
      session.stdoutBuffer = '';
    }
    if (session.stderrBuffer.length > 0) {
      tail.push(session.stderrBuffer);
      session.stderrBuffer = '';
    }
    if (tail.length > 0) {
      setShellLines((prev) => [...prev, ...tail].slice(-MAX_SHELL_LINES));
    }
  }, []);

  const openRunSocket = useCallback(
    (wsId: string): void => {
      const session = runSessionRef.current;
      if (!session || session.workspaceId !== wsId || session.stopping || session.exited) {
        return;
      }
      if (session.retryTimer !== null) {
        window.clearTimeout(session.retryTimer);
        session.retryTimer = null;
      }
      if (session.openedStableTimer !== null) {
        window.clearTimeout(session.openedStableTimer);
        session.openedStableTimer = null;
      }
      if (session.pongTimeoutTimer !== null) {
        window.clearTimeout(session.pongTimeoutTimer);
        session.pongTimeoutTimer = null;
      }
      const previous = session.socket;
      if (previous) {
        previous.onopen = null;
        previous.onmessage = null;
        previous.onclose = null;
        previous.onerror = null;
        try {
          if (
            previous.readyState === WebSocket.OPEN ||
            previous.readyState === WebSocket.CONNECTING
          ) {
            previous.close();
          }
        } catch {
        }
      }

      let ws: WebSocket;
      try {
        ws = new WebSocket(buildWorkspaceWsUrl(wsId, 'run'));
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Nem sikerült megnyitni a futtatási csatornát.';
        session.exited = true;
        flushRunBuffers(session);
        stopRunSessionLocally(session, false);
        setIsRunningScript(false);
        setIsRunning(false);
        setWorkspaceError(msg);
        setShellLines((prev) => [...prev, msg].slice(-MAX_SHELL_LINES));
        return;
      }

      session.socket = ws;
      runSocketRef.current = ws;

      const schedulePongWatchdog = () => {
        if (session.pongTimeoutTimer !== null) {
          window.clearTimeout(session.pongTimeoutTimer);
        }
        session.pongTimeoutTimer = window.setTimeout(() => {
          if (runSessionRef.current !== session || session.stopping || session.exited) return;
          if (Date.now() - session.lastServerActivityAt >= WS_PONG_TIMEOUT_MS) {
            try {
              ws.close();
            } catch {
            }
          }
        }, WS_PONG_TIMEOUT_MS + 1000);
      };

      ws.onopen = () => {
        if (runSessionRef.current !== session || session.stopping || session.exited) {
          try {
            ws.close();
          } catch {
          }
          return;
        }
        session.lastServerActivityAt = Date.now();
        schedulePongWatchdog();
        session.openedStableTimer = window.setTimeout(() => {
          if (runSessionRef.current === session && !session.exited && !session.stopping) {
            session.retries = 0;
          }
        }, 3000);

        try {
          if (!session.opened || !session.commandSent) {
            ws.send(JSON.stringify({ command: session.command, offset: 0 }));
            session.opened = true;
            session.commandSent = true;
            return;
          }
          ws.send(JSON.stringify({ type: 'attach', offset: session.receivedChars }));
        } catch {
          session.commandSent = false;
          try {
            ws.close();
          } catch {
          }
        }
      };

      ws.onmessage = (event) => {
        if (runSessionRef.current !== session) return;
        session.lastServerActivityAt = Date.now();
        schedulePongWatchdog();
        let msg: {
          type?: string;
          data?: string;
          code?: number;
          cursor?: number;
        };
        try {
          const parsed: unknown = JSON.parse(String(event.data));
          if (!isPlainRecord(parsed)) {
            setShellLines((prev) =>
              [...prev, '[hiba] Érvénytelen üzenet érkezett a futtatótól.'].slice(-MAX_SHELL_LINES),
            );
            return;
          }
          msg = parsed as typeof msg;
        } catch {
          setShellLines((prev) =>
            [...prev, '[hiba] Nem sikerült feldolgozni a futtató üzenetét.'].slice(-MAX_SHELL_LINES),
          );
          return;
        }

        if (msg.type === 'pong') {
          session.retries = 0;
          return;
        }

        if (
          (msg.type === 'stdout' || msg.type === 'stderr') &&
          typeof msg.data === 'string'
        ) {
          session.retries = 0;
          appendRunOutput(session, msg.type, msg.data);

          const combinedUrlText = session.urlScanBuffer + msg.data;
          session.urlScanBuffer = combinedUrlText.slice(-96);
          const detectedMatches = extractPortMatchesFromText(combinedUrlText);
          const newPorts = detectedMatches.filter((p) => !session.detectedPorts.has(p));
          if (newPorts.length > 0) {
            for (const p of newPorts) {
              session.detectedPorts.add(p);
            }
            if (settingsRef.current.forwardPorts === 'automatic') {
              setPreviewPort(newPorts[0]!);
            }
            void scanWorkspacePorts(wsId);
          }
        }

        if (
          typeof msg.cursor === 'number' &&
          Number.isSafeInteger(msg.cursor) &&
          msg.cursor >= 0
        ) {
          session.receivedChars = msg.cursor;
        } else if (
          (msg.type === 'stdout' || msg.type === 'stderr') &&
          typeof msg.data === 'string'
        ) {
          session.receivedChars += msg.data.length;
        }

        if (msg.type === 'exit') {
          session.exited = true;
          flushRunBuffers(session);
          const codeText =
            typeof msg.code === 'number' && Number.isFinite(msg.code)
              ? `${msg.code} kód`
              : 'ismeretlen kód';
          if (!session.stopping) {
            setShellLines((prev) =>
              [...prev, `A folyamat kilépett (${codeText})`].slice(-MAX_SHELL_LINES),
            );
          }
          const executedCommand = session.command;
          const originAppId = session.appId;
          const exitCode = typeof msg.code === 'number' ? msg.code : null;
          stopRunSessionLocally(session, false);
          if (activeAppIdRef.current === originAppId) {
            setIsRunningScript(false);
            if (previewSourceModeRef.current === 'live') {
              setIsRunning(false);
            }
            void syncRemoteWorkspaceFiles(wsId).catch(() => undefined);
            void scanWorkspacePorts(wsId);
            if (
              !session.stopping &&
              exitCode === 0 &&
              isLikelyWebProject(filesRef.current, executedCommand)
            ) {
              const currentTab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
              if (currentTab?.pane === 'shell' || currentTab?.pane === 'preview') {
                openPane('preview');
              }
              void refreshPreviewInfo(wsId, previewPortRef.current);
            }
          }
        }
      };

      ws.onerror = () => {
        if (runSessionRef.current !== session) return;
      };

      ws.onclose = () => {
        if (session.openedStableTimer !== null) {
          window.clearTimeout(session.openedStableTimer);
          session.openedStableTimer = null;
        }
        if (session.pongTimeoutTimer !== null) {
          window.clearTimeout(session.pongTimeoutTimer);
          session.pongTimeoutTimer = null;
        }
        if (runSocketRef.current === ws) runSocketRef.current = null;
        if (runSessionRef.current !== session) return;
        if (session.exited || session.stopping) return;
        session.socket = null;
        if (session.retries >= 12) {
          session.exited = true;
          flushRunBuffers(session);
          stopRunSessionLocally(session, false);
          setIsRunningScript(false);
          if (previewSourceModeRef.current === 'live') {
            setIsRunning(false);
          }
          setShellLines((prev) =>
            [...prev, 'Megszakadt a kapcsolat a munkaterület futtatásával.'].slice(-MAX_SHELL_LINES),
          );
          return;
        }
        session.retries += 1;
        session.retryTimer = window.setTimeout(() => {
          if (runSessionRef.current !== session || session.stopping || session.exited) return;
          session.retryTimer = null;
          openRunSocket(wsId);
        }, 1500);
      };
    },
    [
      appendRunOutput,
      flushRunBuffers,
      openPane,
      refreshPreviewInfo,
      scanWorkspacePorts,
      stopRunSessionLocally,
      syncRemoteWorkspaceFiles,
    ],
  );

  const applyLocalShellExecution = useCallback(
    (
      rawCmd: string,
      res: ReturnType<typeof executeShellCommand>,
      appendEmptyOutput = true,
    ) => {
      if (res.clear) {
        setShellLines(['Munkaterület terminál törölve.']);
        return;
      }
      const mutations = res.fileMutations ?? (res.fileMutation ? [res.fileMutation] : []);
      let nextFiles = filesRef.current;
      const deletedSet = new Set<string>();
      const touchedNames = new Set<string>();

      if (mutations.length > 0) {
        nextFiles = { ...filesRef.current };
        const now = Date.now();
        for (const mut of mutations) {
          if (mut.type === 'write') {
            nextFiles[mut.fileName] = {
              name: mut.fileName,
              content: mut.content ?? '',
              language: getLanguageForFile(mut.fileName),
              category: getFileCategory(mut.fileName),
              modifiedAt: now,
            };
            deletedSet.delete(mut.fileName);
            touchedNames.add(mut.fileName);
          } else if (mut.type === 'append') {
            const existing = getOwnFile(nextFiles, mut.fileName);
            nextFiles[mut.fileName] = {
              name: mut.fileName,
              content: (existing?.content ?? '') + (mut.content ?? ''),
              language: existing?.language ?? getLanguageForFile(mut.fileName),
              category: existing?.category ?? getFileCategory(mut.fileName),
              modifiedAt: now,
            };
            deletedSet.delete(mut.fileName);
            touchedNames.add(mut.fileName);
          } else if (mut.type === 'touch') {
            const existing = getOwnFile(nextFiles, mut.fileName);
            nextFiles[mut.fileName] = existing
              ? { ...existing, modifiedAt: now }
              : {
                  name: mut.fileName,
                  content: '',
                  language: getLanguageForFile(mut.fileName),
                  category: getFileCategory(mut.fileName),
                  modifiedAt: now,
                };
            deletedSet.delete(mut.fileName);
            touchedNames.add(mut.fileName);
          } else if (mut.type === 'delete') {
            if (hasOwnFile(nextFiles, mut.fileName)) {
              delete nextFiles[mut.fileName];
              deletedSet.add(mut.fileName);
              touchedNames.add(mut.fileName);
            }
          }
        }
        setFiles(nextFiles);

        const activeWsId = workspaceIdRef.current;
        const originAppId = activeAppIdRef.current;
        if (activeWsId) {
          const mutGens = new Map<string, number>();
          for (const name of touchedNames) {
            cancelPendingWriteForFile(activeWsId, name);
            mutGens.set(name, bumpFileGeneration(activeWsId, name));
          }
          void (async () => {
            for (const mut of mutations) {
              const queueKey = `${activeWsId}::${mut.fileName}`;
              const expectedGen = mutGens.get(mut.fileName);
              try {
                if (mut.type === 'delete') {
                  await enqueueFileOperation(activeWsId, mut.fileName, async () => {
                    if (
                      expectedGen !== undefined &&
                      (fileWriteGenRef.current.get(queueKey) ?? 0) !== expectedGen
                    ) {
                      return;
                    }
                    await deleteRemoteFile(activeWsId, toRemoteWorkspacePath(mut.fileName));
                  });
                } else {
                  const updated = getOwnFile(nextFiles, mut.fileName);
                  if (updated) {
                    await enqueueFileOperation(activeWsId, mut.fileName, async () => {
                      if (
                        expectedGen !== undefined &&
                        (fileWriteGenRef.current.get(queueKey) ?? 0) !== expectedGen
                      ) {
                        return;
                      }
                      await writeRemoteFile(
                        activeWsId,
                        toRemoteWorkspacePath(mut.fileName),
                        updated.content,
                      );
                    });
                  }
                }
              } catch (err) {
                if (
                  mountedRef.current &&
                  activeAppIdRef.current === originAppId &&
                  workspaceIdRef.current === activeWsId
                ) {
                  setWorkspaceError(
                    err instanceof Error
                      ? err.message
                      : `A parancs fájl-szinkronizálása sikertelen: ${mut.fileName}`,
                  );
                }
              }
            }
          })();
        }

        if (deletedSet.size > 0) {
          const tabsToClose = tabsRef.current
            .filter(
              (t) => t.pane === 'codeEditor' && t.fileName && deletedSet.has(t.fileName),
            )
            .map((t) => t.id);
          for (const delName of deletedSet) {
            delete editorViewStateRef.current.cursorByFile[delName];
            delete editorViewStateRef.current.scrollByFile[delName];
          }
          if (tabsToClose.length > 0) {
            closeTabsBatch(tabsToClose, true, nextFiles);
          } else if (deletedSet.has(activeFileNameRef.current)) {
            const nextActive = Object.keys(nextFiles)[0] ?? '';
            activeFileNameRef.current = nextActive;
            setActiveFileName(nextActive);
          }
        }
      }

      if (res.runPreview) {
        setCommittedPreviewFiles(nextFiles);
        setIsRunning(true);
        setPreviewRevision((r) => r + 1);
      }

      if (appendEmptyOutput || res.output.length > 0) {
        setShellLines((prev) =>
          [...prev, `$ ${rawCmd}`, ...res.output].slice(-MAX_SHELL_LINES),
        );
      }
    },
    [bumpFileGeneration, cancelPendingWriteForFile, closeTabsBatch, enqueueFileOperation],
  );

  const handleRunShellCommand = useCallback(
    (rawCmd: string) => {
      const res = executeShellCommand(rawCmd, { files: filesRef.current, secrets: secretsRef.current });
      applyLocalShellExecution(rawCmd, res, true);
    },
    [applyLocalShellExecution],
  );

  const handleStartRun = useCallback(async (): Promise<void> => {
    if (runStartingRef.current) return;
    runStartingRef.current = true;
    try {
      const originAppId = activeAppIdRef.current;
      let activeWsId = workspaceIdRef.current;

      if (!activeWsId) {
        const localFiles = filesRef.current;
        const localRunCommand = detectProjectRunCommand(localFiles);
        if (isLikelyWebProject(localFiles, localRunCommand)) {
          setIsRunning(true);
          setCommittedPreviewFiles(localFiles);
          setPreviewRevision((r) => r + 1);
          openPane('preview');
        } else {
          openShellTab('console');
          setShellLines((prev) =>
            [
              ...prev,
              `$ ${localRunCommand}`,
              'Helyi módban ez a parancs nem futtatható közvetlenül.',
            ].slice(-MAX_SHELL_LINES),
          );
        }
        return;
      }

      setWorkspaceError('');
      if (sandboxStatusRef.current !== 'ready') {
        const ok = (await connectWorkspaceRef.current?.(activeWsId, false, true)) ?? false;
        if (!ok) {
          if (runRetryTimerRef.current !== null) {
            window.clearTimeout(runRetryTimerRef.current);
          }
          runRetryTimerRef.current = window.setTimeout(() => {
            runRetryTimerRef.current = null;
            if (mountedRef.current && activeAppIdRef.current === originAppId) {
              void connectWorkspaceRef.current?.(workspaceIdRef.current ?? undefined, false, true);
            }
          }, 4000);
          return;
        }
        activeWsId = workspaceIdRef.current;
        if (!activeWsId || activeAppIdRef.current !== originAppId) return;
      }

      const flushRes = await flushPendingRemoteWrites(false, activeWsId);
      if (!flushRes.ok) {
        setWorkspaceError(
          `Figyelmeztetés: néhány helyi módosítás nem mentődött el futtatás előtt (${flushRes.failedFiles.join(', ')}).`,
        );
      }

      const synced = await syncRemoteWorkspaceFiles(activeWsId, { skipFlush: true }).catch(
        () => null,
      );
      if (activeAppIdRef.current !== originAppId || workspaceIdRef.current !== activeWsId) return;

      let currentFiles = synced ?? filesRef.current;
      if (Object.keys(currentFiles).length === 0) {
        const ensured = await ensureDefaultMainPy(activeWsId, currentFiles);
        if (!ensured.ok) {
          setWorkspaceError('Nem sikerült létrehozni az indítófájlt (main.py).');
          return;
        }
        currentFiles = ensured.files;
      }

      const hasInstallableFiles = Object.keys(currentFiles).some((name) =>
        isDependencyRelevantFile(name),
      );
      if (hasInstallableFiles) {
        await runBackgroundAutoInstall(activeWsId, true);
        if (activeAppIdRef.current !== originAppId || workspaceIdRef.current !== activeWsId) return;
      }

      const runCommand = detectProjectRunCommand(currentFiles);
      const isWeb = isLikelyWebProject(currentFiles, runCommand);

      const existing = runSessionRef.current;
      if (existing) {
        if (
          existing.workspaceId === activeWsId &&
          !existing.exited &&
          !existing.stopping &&
          existing.opened &&
          existing.command === runCommand
        ) {
          if (
            !existing.socket ||
            (existing.socket.readyState !== WebSocket.OPEN &&
              existing.socket.readyState !== WebSocket.CONNECTING)
          ) {
            openRunSocket(activeWsId);
          }
          setIsRunningScript(true);
          if (isWeb) {
            setIsRunning(true);
            setCommittedPreviewFiles(currentFiles);
            setPreviewRevision((r) => r + 1);
            openPane('preview');
          } else {
            openShellTab('console');
          }
          return;
        }
        const prevWsId = existing.workspaceId;
        const prevCmd = existing.command;
        const prevSocket = existing.socket;
        if (prevSocket && prevSocket.readyState === WebSocket.OPEN) {
          try {
            prevSocket.send(JSON.stringify({ type: 'cancel' }));
          } catch {
          }
        }
        stopRunSessionLocally(existing, true);
        if (prevWsId && prevCmd && existing.opened && !existing.exited) {
          await runWorkspaceCommandRemote(prevWsId, buildSafeRemoteStopCommand(prevWsId, prevCmd)).catch(
            () => undefined,
          );
          if (activeAppIdRef.current !== originAppId || workspaceIdRef.current !== activeWsId) return;
        }
      }

      const newSession: RunSessionState = {
        workspaceId: activeWsId,
        appId: originAppId,
        command: runCommand,
        socket: null,
        retryTimer: null,
        openedStableTimer: null,
        pongTimeoutTimer: null,
        retries: 0,
        exited: false,
        stopping: false,
        stdoutBuffer: '',
        stderrBuffer: '',
        urlScanBuffer: '',
        receivedChars: 0,
        opened: false,
        commandSent: false,
        lastServerActivityAt: Date.now(),
        activePidToken: generateUniqueId('run'),
        detectedPorts: new Set<number>(),
      };
      runSessionRef.current = newSession;
      setIsRunningScript(true);
      setShellLines((prev) => [...prev, `$ ${runCommand}`].slice(-MAX_SHELL_LINES));
      openRunSocket(activeWsId);
      void scanWorkspacePorts(activeWsId);
      if (isWeb) {
        setIsRunning(true);
        setCommittedPreviewFiles(currentFiles);
        setPreviewRevision((r) => r + 1);
        void refreshPreviewInfo(activeWsId, previewPortRef.current);
        openPane('preview');
      } else {
        openShellTab('console');
      }
    } finally {
      runStartingRef.current = false;
    }
  }, [
    ensureDefaultMainPy,
    flushPendingRemoteWrites,
    openPane,
    openRunSocket,
    openShellTab,
    refreshPreviewInfo,
    runBackgroundAutoInstall,
    scanWorkspacePorts,
    stopRunSessionLocally,
    syncRemoteWorkspaceFiles,
  ]);

  const handleStopRun = useCallback(async (): Promise<void> => {
    const session = runSessionRef.current;
    if (!session) {
      setIsRunning(false);
      setIsRunningScript(false);
      return;
    }
    session.stopping = true;
    if (session.retryTimer !== null) {
      window.clearTimeout(session.retryTimer);
      session.retryTimer = null;
    }
    const ws = session.socket;
    if (ws) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'cancel' }));
        } catch {
        }
      } else if (ws.readyState === WebSocket.CONNECTING) {
        try {
          ws.close();
        } catch {
        }
      }
    }

    let stopFailed = false;
    const activeWsId = session.workspaceId;
    if (activeWsId && session.command && !session.exited) {
      const stopCmd = buildSafeRemoteStopCommand(activeWsId, session.command);
      try {
        const res = await runWorkspaceCommandRemote(activeWsId, stopCmd);
        if (res.exit_code !== 0) {
          stopFailed = true;
        }
      } catch {
        stopFailed = true;
      }
    }

    const isStillCurrent = runSessionRef.current === session;
    if (isStillCurrent) {
      session.exited = true;
      stopRunSessionLocally(session, false);
      setIsRunningScript(false);
      setIsRunning(false);
      setShellLines((prev) =>
        [
          ...prev,
          stopFailed
            ? 'Nem sikerült megerősíteni a folyamat távoli leállítását.'
            : 'Munkaterület szkript leállítva.',
        ].slice(-MAX_SHELL_LINES),
      );
    }
  }, [stopRunSessionLocally]);

  const handleToggleRun = useCallback((): void => {
    if (isRunningScript || isRunning) {
      void handleStopRun();
    } else {
      void handleStartRun();
    }
  }, [handleStartRun, handleStopRun, isRunning, isRunningScript]);

  useEffect(() => {
    if (!isRunningScript) return;
    const timer = window.setInterval(() => {
      const session = runSessionRef.current;
      const ws = runSocketRef.current;
      if (!session || session.stopping || session.exited) return;
      if (ws && ws.readyState === WebSocket.OPEN) {
        if (Date.now() - session.lastServerActivityAt >= WS_PONG_TIMEOUT_MS) {
          try {
            ws.close();
          } catch {
          }
          return;
        }
        try {
          ws.send(JSON.stringify({ type: 'ping' }));
        } catch {
        }
      }
    }, WS_HEARTBEAT_INTERVAL_MS);
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      const session = runSessionRef.current;
      if (!session || session.exited || session.stopping) return;
      if (userPausedRef.current.has(session.workspaceId)) return;
      if (
        session.socket &&
        (session.socket.readyState === WebSocket.OPEN ||
          session.socket.readyState === WebSocket.CONNECTING)
      ) {
        return;
      }
      openRunSocket(session.workspaceId);
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', onVisible);
    window.addEventListener('online', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', onVisible);
      window.removeEventListener('online', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [isRunningScript, openRunSocket]);

  useEffect(() => {
    return () => {
      stopRunSessionLocally(runSessionRef.current, true);
    };
  }, [stopRunSessionLocally]);

  const handleFileContentChange = useCallback(
    (fileName: string, content: string) => {
      if (!hasOwnFile(filesRef.current, fileName)) {
        return;
      }
      setFiles((prev) => {
        const existing = getOwnFile(prev, fileName);
        if (!existing) return prev;
        return {
          ...prev,
          [fileName]: { ...existing, content, modifiedAt: Date.now() },
        };
      });

      if (fileName === '.env') {
        const parsedEnv = parseDotenvEntries(content);
        setSecrets((prevSecrets) => {
          const byKey = new Map(prevSecrets.map((s) => [s.key, s]));
          const now = Date.now();
          let dirty = false;
          const added: SecretEntry[] = [];
          for (const { key, value } of parsedEnv) {
            const existing = byKey.get(key);
            if (!existing) {
              const entry: SecretEntry = {
                id: generateUniqueId('var'),
                key,
                value,
                isConfig:
                  key === 'PGHOST' ||
                  key === 'PGPORT' ||
                  key === 'PGUSER' ||
                  key === 'PGDATABASE',
                updatedAt: now,
              };
              added.push(entry);
              byKey.set(key, entry);
              dirty = true;
            } else if (existing.value !== value) {
              byKey.set(key, { ...existing, value, updatedAt: now });
              dirty = true;
            }
          }
          if (!dirty) return prevSecrets;
          return [...added.reverse(), ...prevSecrets.map((s) => byKey.get(s.key) ?? s)];
        });
      }

      const activeWsId = workspaceIdRef.current;
      if (activeWsId) {
        scheduleQueuedRemoteWrite(activeWsId, fileName, content, 350);
      }

      const extLink = externalLinkedFilesRef.current[fileName];
      if (extLink) {
        const prevTimer = externalSyncTimersRef.current.get(fileName);
        if (prevTimer !== undefined) {
          window.clearTimeout(prevTimer);
        }
        const timer = window.setTimeout(() => {
          externalSyncTimersRef.current.delete(fileName);
          const bookmark = folderBookmarksRef.current.find((b) => b.id === extLink.bookmarkId);
          if (!bookmark) return;
          const permApi = bookmark.handle as FileSystemDirectoryHandle & {
            queryPermission?: (opts: { mode?: 'read' | 'readwrite' }) => Promise<'granted' | 'denied' | 'prompt'>;
          };
          void (async () => {
            try {
              if (typeof permApi.queryPermission === 'function') {
                const state = await permApi.queryPermission({ mode: 'readwrite' });
                if (state !== 'granted') return;
              }
              await writeExternalBookmarkFileText(bookmark.handle, extLink.relPath, content);
            } catch {
            }
          })();
        }, 700);
        externalSyncTimersRef.current.set(fileName, timer);
      }
    },
    [scheduleQueuedRemoteWrite],
  );

  const handleCreateFile = useCallback(
    (rawName: string): { ok: boolean; error?: string } => {
      const validation = validateNewFileName(rawName, filesRef.current);
      if (!validation.ok) {
        return validation;
      }
      const cleaned = validation.fileName;
      const originAppId = activeAppIdRef.current;
      const newFile: WorkspaceFile = {
        name: cleaned,
        content: '',
        language: getLanguageForFile(cleaned),
        category: getFileCategory(cleaned),
        modifiedAt: Date.now(),
      };
      const nextFilesSnapshot = { ...filesRef.current, [cleaned]: newFile };
      filesRef.current = nextFilesSnapshot;
      setFiles((prev) => ({ ...prev, [cleaned]: newFile }));
      const activeWsId = workspaceIdRef.current;
      if (activeWsId) {
        cancelPendingWriteForFile(activeWsId, cleaned);
        const gen = bumpFileGeneration(activeWsId, cleaned);
        void enqueueFileOperation(activeWsId, cleaned, async () => {
          const queueKey = `${activeWsId}::${cleaned}`;
          if ((fileWriteGenRef.current.get(queueKey) ?? 0) !== gen) return;
          try {
            await writeRemoteFile(activeWsId, toRemoteWorkspacePath(cleaned), '');
          } catch (err) {
            if (
              mountedRef.current &&
              activeAppIdRef.current === originAppId &&
              workspaceIdRef.current === activeWsId &&
              (fileWriteGenRef.current.get(queueKey) ?? 0) === gen
            ) {
              const rolledBack = { ...filesRef.current };
              delete rolledBack[cleaned];
              setFiles((prev) => {
                if (!hasOwnFile(prev, cleaned)) return prev;
                const copy = { ...prev };
                delete copy[cleaned];
                return copy;
              });
              closeTabsBatch([`tab-file-${cleaned}`], true, rolledBack);
              setWorkspaceError(
                err instanceof Error
                  ? err.message
                  : `Nem sikerült létrehozni a távoli fájlt: ${cleaned}`,
              );
            }
          }
        });
      }
      openPane('codeEditor', cleaned, true);
      setShowFileDrawer(false);
      return { ok: true };
    },
    [bumpFileGeneration, cancelPendingWriteForFile, closeTabsBatch, enqueueFileOperation, openPane],
  );

  const handleDuplicateFile = useCallback(
    (fileName: string) => {
      const originAppId = activeAppIdRef.current;
      const src = getOwnFile(filesRef.current, fileName);
      if (!src) return;
      const { dir, base } = getBasenameAndDir(fileName);
      const dotIdx = base.lastIndexOf('.');
      const makeCandidate = (suffix: string) =>
        dotIdx > 0
          ? `${dir}${base.slice(0, dotIdx)}${suffix}${base.slice(dotIdx)}`
          : `${dir}${base}${suffix}`;

      const createWithList = async () => {
        const existingNames = new Set(Object.keys(filesRef.current));
        const activeWsId = workspaceIdRef.current;
        if (activeWsId) {
          try {
            const remoteEntries = await listRemoteFiles(activeWsId, REMOTE_WORKSPACE_ROOT, true);
            for (const entry of remoteEntries) {
              const rel = fromRemoteWorkspacePath(entry.path);
              if (rel) existingNames.add(rel);
            }
          } catch {
          }
        }
        if (!mountedRef.current || activeAppIdRef.current !== originAppId) return;
        for (const k of Object.keys(filesRef.current)) {
          existingNames.add(k);
        }
        let copyName = makeCandidate('.copy');
        let n = 2;
        while (existingNames.has(copyName)) {
          copyName = makeCandidate(`.copy${n}`);
          n += 1;
        }
        const newFile: WorkspaceFile = {
          ...src,
          name: copyName,
          category: getFileCategory(copyName),
          modifiedAt: Date.now(),
        };
        if (activeWsId) {
          cancelPendingWriteForFile(activeWsId, copyName);
          const gen = bumpFileGeneration(activeWsId, copyName);
          try {
            await enqueueFileOperation(activeWsId, copyName, async () => {
              const queueKey = `${activeWsId}::${copyName}`;
              if ((fileWriteGenRef.current.get(queueKey) ?? 0) !== gen) return;
              await writeRemoteFile(activeWsId, toRemoteWorkspacePath(copyName), src.content);
            });
          } catch (err) {
            if (
              mountedRef.current &&
              activeAppIdRef.current === originAppId &&
              workspaceIdRef.current === activeWsId
            ) {
              setWorkspaceError(
                err instanceof Error
                  ? err.message
                  : `Nem sikerült lemásolni a fájlt távolra: ${copyName}`,
              );
            }
            return;
          }
        }
        if (!mountedRef.current || activeAppIdRef.current !== originAppId) return;
        setFiles((prev) => ({ ...prev, [copyName]: newFile }));
        openPane('codeEditor', copyName, true);
      };
      void createWithList();
    },
    [bumpFileGeneration, cancelPendingWriteForFile, enqueueFileOperation, openPane],
  );

  const handleDeleteFile = useCallback(
    (fileName: string) => {
      const targetWsId = workspaceIdRef.current;
      const originAppId = activeAppIdRef.current;
      const backupFile = getOwnFile(filesRef.current, fileName);
      if (!backupFile) return;

      cancelPendingWriteForFile(targetWsId, fileName);
      if (targetWsId) {
        bumpFileGeneration(targetWsId, fileName);
      }

      const executeDelete = async () => {
        if (targetWsId) {
          try {
            await enqueueFileOperation(targetWsId, fileName, () =>
              deleteRemoteFile(targetWsId, toRemoteWorkspacePath(fileName)),
            );
          } catch (err) {
            if (
              mountedRef.current &&
              activeAppIdRef.current === originAppId &&
              workspaceIdRef.current === targetWsId
            ) {
              setWorkspaceError(
                err instanceof Error
                  ? err.message
                  : `Nem sikerült törölni a távoli fájlt: ${fileName}`,
              );
            }
            return;
          }
        }

        if (!mountedRef.current || activeAppIdRef.current !== originAppId) return;

        delete editorViewStateRef.current.cursorByFile[fileName];
        delete editorViewStateRef.current.scrollByFile[fileName];
        const nextFiles = { ...filesRef.current };
        delete nextFiles[fileName];
        filesRef.current = nextFiles;
        setFiles((prev) => {
          if (!hasOwnFile(prev, fileName)) return prev;
          const next = { ...prev };
          delete next[fileName];
          return next;
        });

        const matchingTabIds = tabsRef.current
          .filter((t) => t.pane === 'codeEditor' && t.fileName === fileName)
          .map((t) => t.id);
        if (matchingTabIds.length > 0) {
          closeTabsBatch(matchingTabIds, true, nextFiles);
        } else if (activeFileNameRef.current === fileName) {
          const nextActive = resolveInitialActiveFile(nextFiles, tabsRef.current, activeTabIdRef.current);
          activeFileNameRef.current = nextActive;
          setActiveFileName(nextActive);
        }
      };

      void executeDelete();
    },
    [bumpFileGeneration, cancelPendingWriteForFile, closeTabsBatch, enqueueFileOperation],
  );

  const handleSaveSecret = useCallback(
    (key: string, value: string, isConfig: boolean) => {
      const now = Date.now();
      const prevSecrets = secretsRef.current;
      const existing = prevSecrets.find((s) => s.key === key);
      const next = existing
        ? prevSecrets.map((s) =>
            s.id === existing.id ? { ...s, value, isConfig, updatedAt: now } : s,
          )
        : [
            {
              id: generateUniqueId('var'),
              key,
              value,
              isConfig,
              updatedAt: now,
            },
            ...prevSecrets,
          ];
      setSecrets(next);
      applySecretsToLocalEnvFile(next, new Set());
      const activeWsId = workspaceIdRef.current;
      if (activeWsId) {
        void enqueueEnvSync(activeWsId, next, new Set(), true);
      }
    },
    [applySecretsToLocalEnvFile, enqueueEnvSync],
  );

  const handleSaveSecretsBulk = useCallback(
    (entries: Array<{ key: string; value: string }>, isConfig: boolean) => {
      if (entries.length === 0) return;
      const now = Date.now();
      const prevSecrets = secretsRef.current;
      const byKey = new Map<string, SecretEntry>();
      for (const s of prevSecrets) {
        byKey.set(s.key, s);
      }
      const added: SecretEntry[] = [];
      for (const { key, value } of entries) {
        const existing = byKey.get(key);
        if (existing) {
          byKey.set(key, { ...existing, value, isConfig, updatedAt: now });
        } else {
          const created: SecretEntry = {
            id: generateUniqueId('var'),
            key,
            value,
            isConfig,
            updatedAt: now,
          };
          added.push(created);
          byKey.set(key, created);
        }
      }
      const updatedExisting = prevSecrets.map((s) => byKey.get(s.key) ?? s);
      const next = [...added.reverse(), ...updatedExisting];
      setSecrets(next);
      applySecretsToLocalEnvFile(next, new Set());
      const activeWsId = workspaceIdRef.current;
      if (activeWsId) {
        void enqueueEnvSync(activeWsId, next, new Set(), true);
      }
    },
    [applySecretsToLocalEnvFile, enqueueEnvSync],
  );

  const handleDeleteSecret = useCallback(
    (id: string) => {
      const prevSecrets = secretsRef.current;
      const victim = prevSecrets.find((s) => s.id === id);
      if (!victim) return;
      const next = prevSecrets.filter((s) => s.id !== id);
      setSecrets(next);
      applySecretsToLocalEnvFile(next, new Set([victim.key]));
      const activeWsId = workspaceIdRef.current;
      if (activeWsId) {
        void enqueueEnvSync(activeWsId, next, new Set([victim.key]), true);
      }
    },
    [applySecretsToLocalEnvFile, enqueueEnvSync],
  );

  const handleSyncEnvSecrets = useCallback(
    (vars: Record<string, string>) => {
      const prevSecrets = secretsRef.current;
      const byKey = new Map<string, SecretEntry>();
      for (const s of prevSecrets) {
        byKey.set(s.key, s);
      }
      const now = Date.now();
      const added: SecretEntry[] = [];
      for (const [key, value] of Object.entries(vars)) {
        const existing = byKey.get(key);
        if (existing) {
          byKey.set(key, { ...existing, value, updatedAt: now });
        } else {
          const entry: SecretEntry = {
            id: generateUniqueId('var'),
            key,
            value,
            isConfig:
              key === 'PGHOST' ||
              key === 'PGPORT' ||
              key === 'PGUSER' ||
              key === 'PGDATABASE',
            updatedAt: now,
          };
          added.push(entry);
          byKey.set(key, entry);
        }
      }
      const updatedExisting = prevSecrets.map((s) => byKey.get(s.key) ?? s);
      const next = [...added.reverse(), ...updatedExisting];
      setSecrets(next);
      applySecretsToLocalEnvFile(next, new Set());
      const activeWsId = workspaceIdRef.current;
      if (activeWsId) {
        void enqueueEnvSync(activeWsId, next, new Set(), true);
      }
    },
    [applySecretsToLocalEnvFile, enqueueEnvSync],
  );

  const handleCreateWorkflow = useCallback(
    (name: string, command: string, description: string) => {
      setWorkflows((prev) => [
        {
          id: generateUniqueId('wf'),
          name,
          command,
          description,
          lastStatus: 'idle',
        },
        ...prev,
      ]);
    },
    [],
  );

  const handleRunWorkflow = useCallback(
    (id: string) => {
      const target = workflows.find((w) => w.id === id);
      if (!target) return;
      const originAppId = activeAppIdRef.current;
      const runKey = `${originAppId}::${id}`;
      if (runningWorkflowKeysRef.current.has(runKey)) return;

      const activeWsId = workspaceIdRef.current;
      if (activeWsId) {
        runningWorkflowKeysRef.current.add(runKey);
        setWorkflows((prev) =>
          prev.map((w) =>
            w.id === id
              ? {
                  ...w,
                  lastRunAt: Date.now(),
                  lastStatus: 'running',
                  lastOutput: 'Futtatás...',
                }
              : w,
          ),
        );

        void flushPendingRemoteWrites(false, activeWsId)
          .then(() => runWorkspaceCommandRemote(activeWsId, target.command))
          .then((res) => {
            const parts = [res.stdout, res.stderr].filter((s) => s.length > 0);
            const combined = parts.join('\n').slice(-MAX_WORKFLOW_OUTPUT_CHARS);
            const updater = (w: WorkflowItem): WorkflowItem => ({
              ...w,
              lastRunAt: Date.now(),
              lastStatus: res.exit_code === 0 ? 'success' : 'error',
              lastOutput: combined || `Kilépési kód: ${res.exit_code}`,
            });
            if (mountedRef.current && activeAppIdRef.current === originAppId) {
              setWorkflows((prev) => prev.map((w) => (w.id === id ? updater(w) : w)));
              void syncRemoteWorkspaceFiles(activeWsId).catch(() => undefined);
              void scanWorkspacePorts(activeWsId);
            } else {
              updateWorkflowForInactiveApp(
                originAppId,
                id,
                updater,
                appsRef.current,
                appSnapshotsCacheRef.current,
                handleStorageError,
              );
            }
          })
          .catch((err: unknown) => {
            const updater = (w: WorkflowItem): WorkflowItem => ({
              ...w,
              lastRunAt: Date.now(),
              lastStatus: 'error',
              lastOutput:
                err instanceof Error ? err.message : 'A parancs végrehajtása sikertelen.',
            });
            if (mountedRef.current && activeAppIdRef.current === originAppId) {
              setWorkflows((prev) => prev.map((w) => (w.id === id ? updater(w) : w)));
            } else {
              updateWorkflowForInactiveApp(
                originAppId,
                id,
                updater,
                appsRef.current,
                appSnapshotsCacheRef.current,
                handleStorageError,
              );
            }
          })
          .finally(() => {
            runningWorkflowKeysRef.current.delete(runKey);
          });
        return;
      }

      const res = executeShellCommand(target.command, {
        files: filesRef.current,
        secrets: secretsRef.current,
      });
      applyLocalShellExecution(target.command, res, false);
      const outputText = (res.output.join('\n') || 'Kész.').slice(-MAX_WORKFLOW_OUTPUT_CHARS);

      setWorkflows((prev) =>
        prev.map((w) =>
          w.id === id
            ? {
                ...w,
                lastRunAt: Date.now(),
                lastStatus: res.isError ? 'error' : 'success',
                lastOutput: outputText,
              }
            : w,
        ),
      );
    },
    [
      applyLocalShellExecution,
      flushPendingRemoteWrites,
      handleStorageError,
      scanWorkspacePorts,
      syncRemoteWorkspaceFiles,
      workflows,
    ],
  );

  const handleNewChat = useCallback(() => {
    const fresh = createInitialChat();
    setChats((prev) => [fresh, ...prev]);
    setActiveChatId(fresh.id);
    openPane('agent');
  }, [openPane]);

  const handleDeleteChat = useCallback(
    (id: string) => {
      if (chats.length <= 1) return;
      const sendKey = `${activeAppIdRef.current}::${id}`;
      abortControllersRef.current[sendKey]?.abort('cancelled');
      delete abortControllersRef.current[sendKey];
      sendingKeysRef.current.delete(sendKey);
      const next = chats.filter((c) => c.id !== id);
      if (next.length === 0) return;
      setChats(next);
      if (activeChatId === id && next[0]) {
        setActiveChatId(next[0].id);
      }
    },
    [activeChatId, chats],
  );

  const handleCancelAgentMessage = useCallback((chatId: string) => {
    const sendKey = `${activeAppIdRef.current}::${chatId}`;
    const controller = abortControllersRef.current[sendKey];
    if (controller) {
      controller.abort('cancelled');
    }
  }, []);

  const handleSendAgentMessage = useCallback(
    async (prompt: string): Promise<boolean> => {
      if (!activeChat) return false;
      const originAppId = activeAppIdRef.current;
      const originWsId = workspaceIdRef.current;
      const targetChatId = activeChat.id;
      const sendKey = `${originAppId}::${targetChatId}`;
      if (sendingKeysRef.current.has(sendKey)) return false;

      sendingKeysRef.current.add(sendKey);
      const priorHistory = activeChat.messages
        .filter((m) => m && m.role !== 'error')
        .slice(-10)
        .map((m) => {
          const summaryParts: string[] = [];
          if (m.fileEdits && m.fileEdits.length > 0) {
            const editDesc = m.fileEdits
              .map((fe) => `${fe.fileName} (${fe.applied ? 'alkalmazva' : 'alkalmazatlan'})`)
              .join(', ');
            summaryParts.push(`[Fájlmódosítások: ${editDesc}]`);
          }
          if (m.actions && m.actions.length > 0) {
            const actionDesc = m.actions
              .map((act) => `${act.label}: ${act.status ?? 'pending'}`)
              .join(', ');
            summaryParts.push(`[Műveletek: ${actionDesc}]`);
          }
          const combinedText =
            summaryParts.length > 0
              ? `${m.text}\n${summaryParts.join('\n')}`.trim()
              : m.text;
          return { role: m.role, text: combinedText };
        });

      const originFilesSnapshot = { ...filesRef.current };
      const originActiveFile = activeFileNameRef.current;
      const originOpenFiles = tabsRef.current
        .filter((t): t is OpenTab & { fileName: string } => t.pane === 'codeEditor' && Boolean(t.fileName))
        .map((t) => t.fileName);

      const userMsg: AgentMessage = {
        id: generateUniqueId('msg'),
        role: 'user',
        text: prompt,
        timestamp: Date.now(),
      };

      const truncatedTitle = Array.from(prompt).slice(0, 36).join('');

      setChats((prev) =>
        prev.map((c) =>
          c.id === targetChatId
            ? {
                ...c,
                title: c.messages.length === 0 ? truncatedTitle : c.title,
                messages: [...c.messages, userMsg],
                updatedAt: Date.now(),
              }
            : c,
        ),
      );
      setSendingChatIds((prev) => ({ ...prev, [sendKey]: true }));

      const controller = new AbortController();
      abortControllersRef.current[sendKey] = controller;
      const timeoutId = window.setTimeout(() => controller.abort('timeout'), 180_000);

      try {
        if (originWsId) {
          const flushPromise = flushPendingRemoteWrites(false, originWsId);
          await new Promise<void>((resolve, reject) => {
            if (controller.signal.aborted) {
              reject(new DOMException('Aborted', 'AbortError'));
              return;
            }
            const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
            controller.signal.addEventListener('abort', onAbort, { once: true });
            void flushPromise.finally(() => {
              controller.signal.removeEventListener('abort', onAbort);
              resolve();
            });
          });
        }

        const fileContext = prioritizeWorkspaceFilesForAgent(
          originFilesSnapshot,
          originActiveFile,
          originOpenFiles,
          MAX_AGENT_FILES,
        );

        const installedParts = runtimes
          .filter((r) => r.installed)
          .map((r) => `${r.id}${r.version ? ` (${r.version})` : ''}`);
        if (pythonVersions.length > 0) {
          installedParts.push(`python-uv: ${pythonVersions.join(', ')}`);
        }
        if (nixPackages.length > 0) {
          installedParts.push(`nix: ${nixPackages.join(', ')}`);
        }
        const installedSummary =
          installedParts.length > 0 ? installedParts.join('; ') : 'python (default)';

        const res = await fetch('/api/agent/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            prompt,
            mode: agentMode.toLowerCase(),
            fastMode,
            workspaceId: originWsId ?? undefined,
            history: priorHistory,
            files: fileContext,
            activeRuntimes: installedSummary,
          }),
        });

        const rawText = await res.text();
        type AgentChatPayload = {
          text?: string;
          error?: string;
          modifiedFiles?: unknown;
          toolActions?: unknown;
        };
        let payload: AgentChatPayload | null = null;
        try {
          const parsedRaw: unknown = rawText ? JSON.parse(rawText) : null;
          payload = isPlainRecord(parsedRaw) ? (parsedRaw as AgentChatPayload) : null;
        } catch {
          payload = null;
        }

        if (!res.ok) {
          throw new Error(
            payload?.error || `A kérés sikertelen (${res.status} ${res.statusText})`.trim(),
          );
        }

        const rawToolActions = payload?.toolActions;
        const validToolActions = Array.isArray(rawToolActions)
          ? rawToolActions.filter(
              (a): a is { name: string; summary: string; ok: boolean } =>
                isPlainRecord(a) &&
                typeof a.summary === 'string' &&
                typeof a.ok === 'boolean',
            )
          : [];
        const hasModifiedFiles =
          Array.isArray(payload?.modifiedFiles) && payload.modifiedFiles.length > 0;

        if (
          activeAppIdRef.current === originAppId &&
          originWsId &&
          workspaceIdRef.current === originWsId &&
          (hasModifiedFiles || validToolActions.length > 0)
        ) {
          await syncRemoteWorkspaceFiles(originWsId).catch(() => undefined);
          if (controller.signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }
          if (activeAppIdRef.current === originAppId && workspaceIdRef.current === originWsId) {
            void refreshRuntimes(originWsId);
            void scanWorkspacePorts(originWsId);
          }
        }

        if (controller.signal.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }

        const responseText =
          typeof payload?.text === 'string' ? payload.text : '';
        if (!responseText.trim() && validToolActions.length === 0 && !hasModifiedFiles) {
          throw new Error(
            payload?.error || 'Az Ügynök üres választ adott vissza. Próbáld újra.',
          );
        }

        const parsed = parseAgentFileEdits(responseText);
        const assistantMsgId = generateUniqueId('msg');
        const enrichedEdits: AgentFileEdit[] = parsed.edits.map((edit, editIdx) => {
          const baseFile = getOwnFile(originFilesSnapshot, edit.fileName);
          const capturedBase = baseFile ? baseFile.content : null;
          fileEditBaseMapRef.current.set(
            `${originAppId}::${assistantMsgId}::${editIdx}::${edit.fileName}`,
            capturedBase,
          );
          return {
            ...edit,
            baseContent: capturedBase,
          };
        });

        const toolStepsText =
          validToolActions.length > 0
            ? `\n\n---\nVégrehajtott munkaterület-műveletek:\n${validToolActions
                .map((a) => `- ${a.ok ? '[ok]' : '[hiba]'} ${a.summary}`)
                .join('\n')}`
            : '';

        const assistantMsg: AgentMessage = {
          id: assistantMsgId,
          role: 'assistant',
          text:
            (parsed.cleanText ||
              (parsed.actions.length > 0
                ? 'Javasolt munkaterület-műveletek:'
                : hasModifiedFiles || validToolActions.length > 0
                  ? 'A munkaterület módosításai elkészültek.'
                  : 'Javasolt munkaterület-módosítások:')) + toolStepsText,
          timestamp: Date.now(),
          fileEdits: enrichedEdits.length > 0 ? enrichedEdits : undefined,
          actions: parsed.actions.length > 0 ? parsed.actions : undefined,
        };

        if (!appsRef.current.some((a) => a.id === originAppId)) {
          return true;
        }
        const stillSameApp = activeAppIdRef.current === originAppId;
        if (stillSameApp && mountedRef.current) {
          setChats((prev) =>
            prev.map((c) =>
              c.id === targetChatId
                ? { ...c, messages: [...c.messages, assistantMsg], updatedAt: Date.now() }
                : c,
            ),
          );
        } else {
          persistChatMessageForInactiveApp(
            originAppId,
            targetChatId,
            (c) => ({ ...c, messages: [...c.messages, assistantMsg], updatedAt: Date.now() }),
            appsRef.current,
            appSnapshotsCacheRef.current,
            handleStorageError,
          );
        }

        const latestSettings = settingsRef.current;
        if (latestSettings.agentAudio) {
          playNotificationChime();
        }
        if (
          latestSettings.agentPush &&
          typeof Notification !== 'undefined' &&
          Notification.permission === 'granted'
        ) {
          try {
            new Notification('Az Ügynök végzett', {
              body: assistantMsg.text.slice(0, 120),
            });
          } catch {
          }
        }
        return true;
      } catch (err) {
        if (!appsRef.current.some((a) => a.id === originAppId)) {
          return false;
        }
        const reason = controller.signal.reason;
        const message =
          reason === 'timeout'
            ? 'Az Ügynök kérése időtúllépés miatt megszakadt (180 mp). Próbáld újra.'
            : reason === 'cancelled' || (err instanceof DOMException && err.name === 'AbortError')
              ? 'Kérés megszakítva.'
              : err instanceof Error
                ? err.message
                : 'Az Ügynök szolgáltatás nem érhető el.';
        const errMsg: AgentMessage = {
          id: generateUniqueId('msg'),
          role: 'error',
          text: message,
          timestamp: Date.now(),
        };
        if (activeAppIdRef.current === originAppId && mountedRef.current) {
          setChats((prev) =>
            prev.map((c) =>
              c.id === targetChatId
                ? { ...c, messages: [...c.messages, errMsg], updatedAt: Date.now() }
                : c,
            ),
          );
        } else {
          persistChatMessageForInactiveApp(
            originAppId,
            targetChatId,
            (c) => ({ ...c, messages: [...c.messages, errMsg], updatedAt: Date.now() }),
            appsRef.current,
            appSnapshotsCacheRef.current,
            handleStorageError,
          );
        }
        return false;
      } finally {
        window.clearTimeout(timeoutId);
        if (abortControllersRef.current[sendKey] === controller) {
          delete abortControllersRef.current[sendKey];
          sendingKeysRef.current.delete(sendKey);
          if (mountedRef.current) {
            setSendingChatIds((prev) => {
              if (!(sendKey in prev)) return prev;
              const next = { ...prev };
              delete next[sendKey];
              return next;
            });
          }
        }
      }
    },
    [
      activeChat,
      agentMode,
      fastMode,
      flushPendingRemoteWrites,
      handleStorageError,
      nixPackages,
      pythonVersions,
      refreshRuntimes,
      runtimes,
      scanWorkspacePorts,
      syncRemoteWorkspaceFiles,
    ],
  );

  const handleApplyAgentEdit = useCallback(
    (messageId: string, edit: AgentFileEdit, editIndex: number) => {
      if (edit.applied) return;
      const originAppId = activeAppIdRef.current;
      const lockKey = `${originAppId}::${messageId}::${editIndex}`;
      if (applyingEditKeysRef.current.has(lockKey)) return;
      const activeWsId = workspaceIdRef.current;
      const existingFile = getOwnFile(filesRef.current, edit.fileName);
      const currentContent = existingFile ? existingFile.content : null;
      const baseKey = `${originAppId}::${messageId}::${editIndex}::${edit.fileName}`;
      const hasStoredBase = edit.baseContent !== undefined || fileEditBaseMapRef.current.has(baseKey);
      const expectedBase =
        edit.baseContent !== undefined
          ? edit.baseContent
          : fileEditBaseMapRef.current.get(baseKey);
      if (hasStoredBase && expectedBase !== currentContent) {
        setWorkspaceError(
          `A(z) ${edit.fileName} fájl módosult a javaslat óta. Kérj új javaslatot az ügynöktől a felülírás elkerüléséhez.`,
        );
        return;
      }

      applyingEditKeysRef.current.add(lockKey);
      const previousContent: string | null = existingFile ? existingFile.content : null;
      const updatedFile: WorkspaceFile = {
        name: edit.fileName,
        content: edit.content,
        language: getLanguageForFile(edit.fileName),
        category: getFileCategory(edit.fileName),
        modifiedAt: Date.now(),
      };

      const commit = async () => {
        try {
          if (activeWsId) {
            cancelPendingWriteForFile(activeWsId, edit.fileName);
            const gen = bumpFileGeneration(activeWsId, edit.fileName);
            try {
              await enqueueFileOperation(activeWsId, edit.fileName, async () => {
                const queueKey = `${activeWsId}::${edit.fileName}`;
                if ((fileWriteGenRef.current.get(queueKey) ?? 0) !== gen) return;
                await writeRemoteFile(activeWsId, toRemoteWorkspacePath(edit.fileName), edit.content);
              });
            } catch (err) {
              if (mountedRef.current && workspaceIdRef.current === activeWsId) {
                setWorkspaceError(
                  err instanceof Error
                    ? err.message
                    : `Nem sikerült alkalmazni a módosítást: ${edit.fileName}`,
                );
              }
              return;
            }
          }

          if (!mountedRef.current || activeAppIdRef.current !== originAppId) return;

          setFiles((prev) => ({ ...prev, [edit.fileName]: updatedFile }));
          setChats((prev) =>
            applyEditedFileToMap(prev, messageId, editIndex, (fe) => ({
              ...fe,
              applied: true,
              previousContent,
            })),
          );
        } finally {
          applyingEditKeysRef.current.delete(lockKey);
        }
      };

      void commit();
    },
    [bumpFileGeneration, cancelPendingWriteForFile, enqueueFileOperation],
  );

  const handleUndoAgentEdit = useCallback(
    (messageId: string, edit: AgentFileEdit, editIndex: number) => {
      if (edit.previousContent === undefined) return;
      const originAppId = activeAppIdRef.current;
      const lockKey = `${originAppId}::${messageId}::${editIndex}`;
      if (applyingEditKeysRef.current.has(lockKey)) return;
      const activeWsId = workspaceIdRef.current;
      const existing = getOwnFile(filesRef.current, edit.fileName);
      if (existing && existing.content !== edit.content) {
        setWorkspaceError(
          `A(z) ${edit.fileName} fájl az alkalmazás óta módosult, így a visszavonás elmaradt az adatvesztés elkerüléséhez.`,
        );
        return;
      }

      applyingEditKeysRef.current.add(lockKey);
      const shouldDelete = edit.previousContent === null;
      const restoredContent = edit.previousContent ?? '';

      const commitUndo = async () => {
        try {
          if (activeWsId) {
            cancelPendingWriteForFile(activeWsId, edit.fileName);
            const gen = bumpFileGeneration(activeWsId, edit.fileName);
            try {
              if (shouldDelete) {
                await enqueueFileOperation(activeWsId, edit.fileName, async () => {
                  const queueKey = `${activeWsId}::${edit.fileName}`;
                  if ((fileWriteGenRef.current.get(queueKey) ?? 0) !== gen) return;
                  await deleteRemoteFile(activeWsId, toRemoteWorkspacePath(edit.fileName));
                });
              } else {
                await enqueueFileOperation(activeWsId, edit.fileName, async () => {
                  const queueKey = `${activeWsId}::${edit.fileName}`;
                  if ((fileWriteGenRef.current.get(queueKey) ?? 0) !== gen) return;
                  await writeRemoteFile(activeWsId, toRemoteWorkspacePath(edit.fileName), restoredContent);
                });
              }
            } catch (err) {
              if (mountedRef.current && workspaceIdRef.current === activeWsId) {
                setWorkspaceError(
                  err instanceof Error
                    ? err.message
                    : `Nem sikerült visszavonni a módosítást: ${edit.fileName}`,
                );
              }
              return;
            }
          }

          if (!mountedRef.current || activeAppIdRef.current !== originAppId) return;

          if (shouldDelete) {
            delete editorViewStateRef.current.cursorByFile[edit.fileName];
            delete editorViewStateRef.current.scrollByFile[edit.fileName];
            const snapshotWithoutFile = { ...filesRef.current };
            delete snapshotWithoutFile[edit.fileName];
            setFiles((prev) => {
              if (!hasOwnFile(prev, edit.fileName)) return prev;
              const copy = { ...prev };
              delete copy[edit.fileName];
              return copy;
            });
            const matchingTabs = tabsRef.current
              .filter((t) => t.pane === 'codeEditor' && t.fileName === edit.fileName)
              .map((t) => t.id);
            if (matchingTabs.length > 0) {
              closeTabsBatch(matchingTabs, true, snapshotWithoutFile);
            } else if (activeFileNameRef.current === edit.fileName) {
              const fallbackFile = resolveInitialActiveFile(
                snapshotWithoutFile,
                tabsRef.current,
                activeTabIdRef.current,
              );
              activeFileNameRef.current = fallbackFile;
              setActiveFileName(fallbackFile);
            }
          } else {
            const restoredFile: WorkspaceFile = {
              name: edit.fileName,
              content: restoredContent,
              language: existing?.language ?? getLanguageForFile(edit.fileName),
              category: existing?.category ?? getFileCategory(edit.fileName),
              modifiedAt: Date.now(),
            };
            setFiles((prev) => ({ ...prev, [edit.fileName]: restoredFile }));
          }

          if (edit.baseContent === undefined) {
            fileEditBaseMapRef.current.set(
              `${originAppId}::${messageId}::${editIndex}::${edit.fileName}`,
              shouldDelete ? null : restoredContent,
            );
          }
          setChats((prev) =>
            applyEditedFileToMap(prev, messageId, editIndex, (fe) => ({
              ...fe,
              applied: false,
              previousContent: undefined,
            })),
          );
        } finally {
          applyingEditKeysRef.current.delete(lockKey);
        }
      };

      void commitUndo();
    },
    [bumpFileGeneration, cancelPendingWriteForFile, closeTabsBatch, enqueueFileOperation],
  );

  const handleExecuteAgentAction = useCallback(
    async (messageId: string, actionIndex: number, action: AgentActionItem) => {
      const originAppId = activeAppIdRef.current;
      const actionKey = `${originAppId}::${messageId}::${actionIndex}`;
      if (runningAgentActionKeysRef.current.has(actionKey)) return;

      const updateActionState = (
        status: 'running' | 'success' | 'error',
        output?: string,
      ) => {
        if (mountedRef.current && activeAppIdRef.current === originAppId) {
          setChats((prev) =>
            applyActionUpdateToChats(prev, messageId, actionIndex, status, output),
          );
        } else {
          if (!appsRef.current.some((a) => a.id === originAppId) || deletedAppStorageIds.has(originAppId)) {
            return;
          }
          const originSnap = appSnapshotsCacheRef.current[originAppId];
          if (!originSnap) return;
          const updated = applyActionUpdateToChats(
            originSnap.chats,
            messageId,
            actionIndex,
            status,
            output,
          );
          originSnap.chats = updated;
          void saveIdeAppFieldRemote(originAppId, 'chats', updated).catch(() => {
            handleStorageError('Nem sikerült menteni a művelet eredményét az adatbázisba.');
          });
        }
      };

      const activeWsId = workspaceIdRef.current;
      if (!activeWsId) {
        updateActionState(
          'error',
          'A munkaterület még nem áll készen.',
        );
        return;
      }

      runningAgentActionKeysRef.current.add(actionKey);
      updateActionState('running');
      try {
        await flushPendingRemoteWrites(false, activeWsId);
        let stdout = '';
        let stderr = '';
        let exitCode = 0;

        if (action.kind === 'installPythonVersion' && action.pythonVersion) {
          const res = await installPythonVersionRemote(activeWsId, action.pythonVersion);
          stdout = res.stdout;
          stderr = res.stderr;
          exitCode = res.exit_code;
          await refreshRuntimes(activeWsId);
        } else if (action.kind === 'installNix' && action.packages?.length) {
          const res = await installNixPackagesRemote(activeWsId, action.packages);
          stdout = res.stdout;
          stderr = res.stderr;
          exitCode = res.exit_code;
          await refreshRuntimes(activeWsId);
        } else if (action.kind === 'installRuntime' && action.runtime) {
          const res = await installWorkspaceRuntime(activeWsId, action.runtime);
          stdout = res.stdout;
          stderr = res.stderr;
          exitCode = res.exit_code;
          await refreshRuntimes(activeWsId);
        } else if (
          action.kind === 'installPackages' &&
          action.manager &&
          action.packages?.length
        ) {
          const res = await installWorkspacePackages(
            activeWsId,
            action.manager,
            action.packages,
          );
          stdout = res.stdout;
          stderr = res.stderr;
          exitCode = res.exit_code;
          await syncRemoteWorkspaceFiles(activeWsId).catch(() => undefined);
          await refreshRuntimes(activeWsId);
        } else if (action.kind === 'runCommand' && action.command) {
          const res = await runWorkspaceCommandRemote(activeWsId, action.command);
          stdout = res.stdout;
          stderr = res.stderr;
          exitCode = res.exit_code;
          await syncRemoteWorkspaceFiles(activeWsId).catch(() => undefined);
          await refreshRuntimes(activeWsId);
          await scanWorkspacePorts(activeWsId);
        } else {
          throw new Error('Érvénytelen ügynök-művelet paraméterek.');
        }

        const combinedOutput = [stdout, stderr]
          .filter((s) => s.length > 0)
          .join('\n')
          .slice(-MAX_AGENT_ACTION_OUTPUT_CHARS);
        updateActionState(
          exitCode === 0 ? 'success' : 'error',
          combinedOutput || `Kilépési kód: ${exitCode}`,
        );
      } catch (err) {
        updateActionState(
          'error',
          err instanceof Error ? err.message : 'A művelet végrehajtása sikertelen.',
        );
      } finally {
        runningAgentActionKeysRef.current.delete(actionKey);
      }
    },
    [
      flushPendingRemoteWrites,
      handleStorageError,
      refreshRuntimes,
      scanWorkspacePorts,
      syncRemoteWorkspaceFiles,
    ],
  );

  const handleQuickAction = useCallback(
    (id: QuickActionId) => {
      if (id === 'secrets') {
        openPane('secrets');
        return;
      }
      if (id === 'database') {
        openPane('database');
        return;
      }
      setQuickActionDrawer(id);
    },
    [openPane],
  );

  const activeApp = useMemo(
    () => apps.find((a) => a.id === activeAppId) ?? apps[0] ?? null,
    [apps, activeAppId],
  );

  const captureCurrentSnapshot = useCallback(
    (): AppSnapshotData => ({
      files: filesRef.current,
      secrets: secretsRef.current,
      workflows,
      chats,
      deployments,
      tabs: tabsRef.current,
      activeTabId: activeTabIdRef.current,
      activeFileName: activeFileNameRef.current,
      activeChatId: activeChatIdRef.current,
      cloudWorkspaceId: workspaceIdRef.current,
      previewPort: previewPortRef.current,
      previewSourceMode: previewSourceModeRef.current,
    }),
    [chats, deployments, workflows],
  );

  const captureCurrentSnapshotRef = useRef(captureCurrentSnapshot);
  useLayoutEffect(() => {
    captureCurrentSnapshotRef.current = captureCurrentSnapshot;
  });

  useEffect(() => {
    if (!isDbHydrated) return;
    const onPageHide = () => {
      const currentAppId = activeAppIdRef.current;
      if (!currentAppId || deletedAppStorageIds.has(currentAppId)) return;
      const snap = captureCurrentSnapshotRef.current();
      appSnapshotsCacheRef.current[currentAppId] = snap;
      sendIdeSnapshotBeacon(currentAppId, {
        app: appsRef.current.find((a) => a.id === currentAppId),
        meta: {
          activeAppId: currentAppId,
          viewMode: viewModeRef.current,
          settings: settingsRef.current,
        },
        snapshot: snap as unknown as Record<string, unknown>,
      });
    };
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
    };
  }, [isDbHydrated]);

  const switchWorkspaceAppState = useCallback(
    (targetId: string, openIntoIde: boolean, providedSnapshot?: AppSnapshotData) => {
      const currentId = activeAppIdRef.current;
      if (currentId !== targetId) {
        clearDeviceOverlayQueue('Alkalmazásváltás miatt megszakítva.');
        const currentSnap = captureCurrentSnapshot();
        appSnapshotsCacheRef.current[currentId] = currentSnap;
        const currentRecord = appsRef.current.find((a) => a.id === currentId);
        void saveIdeSnapshotRemote(currentId, {
          app: currentRecord,
          snapshot: currentSnap as unknown as Record<string, unknown>,
        }).catch(() => {
          handleStorageError('Nem sikerült elmenteni az előző alkalmazás állapotát az adatbázisba.');
        });
        const prevWsId = workspaceIdRef.current;
        if (prevWsId) {
          const prevLabel = appsRef.current.find((a) => a.id === currentId)?.name;
          void flushPendingRemoteWrites(false, prevWsId);
          void enqueueEditorStateSave(
            prevWsId,
            currentId,
            prevLabel,
            buildPersistedEditorState(),
          );
        }

        const prevRun = runSessionRef.current;
        if (prevRun) {
          const sock = prevRun.socket;
          if (sock && sock.readyState === WebSocket.OPEN) {
            try {
              sock.send(JSON.stringify({ type: 'cancel' }));
            } catch {
            }
          }
          stopRunSessionLocally(prevRun, true);
        }

        for (const timer of externalSyncTimersRef.current.values()) {
          window.clearTimeout(timer);
        }
        externalSyncTimersRef.current.clear();
        setExternalLinkedFiles({});

        const targetRecord = appsRef.current.find((a) => a.id === targetId) ?? null;
        const snap =
          providedSnapshot ??
          appSnapshotsCacheRef.current[targetId] ??
          buildNormalizedSnapshot(undefined, targetId, targetRecord);
        appSnapshotsCacheRef.current[targetId] = snap;
        const nextChatId = snap.activeChatId || snap.chats[0]?.id || '';
        immediateFieldSavedRef.current.set(`${targetId}::previewPort`, snap.previewPort);
        immediateFieldSavedRef.current.set(
          `${targetId}::previewSourceMode`,
          snap.previewSourceMode,
        );
        activeAppIdRef.current = targetId;
        setActiveAppId(targetId);
        filesRef.current = snap.files;
        setFiles(snap.files);
        setCommittedPreviewFiles(snap.files);
        secretsRef.current = snap.secrets;
        setSecrets(snap.secrets);
        setWorkflows(snap.workflows);
        setChats(snap.chats);
        activeChatIdRef.current = nextChatId;
        setActiveChatId(nextChatId);
        setDeployments(snap.deployments);
        tabsRef.current = snap.tabs;
        setTabs(snap.tabs);
        userNavigatedTabRef.current = false;
        activeTabIdRef.current = snap.activeTabId;
        setActiveTabId(snap.activeTabId);
        activeFileNameRef.current = snap.activeFileName;
        setActiveFileName(snap.activeFileName);
        setWorkspaceId(snap.cloudWorkspaceId);
        workspaceIdRef.current = snap.cloudWorkspaceId;
        setSandboxId(null);
        setSavedPackageManifest(null);
        editorViewStateRef.current = buildStableEditorViewKey();
        genericEditorTargetRef.current.clear();
        fileEditBaseMapRef.current.clear();
        remoteFileMetaRef.current.clear();
        lastRefreshedPreviewKeyRef.current = '';
        lastPreviewSignatureRef.current = null;
        setPreviewPort(snap.previewPort);
        previewPortRef.current = snap.previewPort;
        setPreviewSourceMode(snap.previewSourceMode);
        previewSourceModeRef.current = snap.previewSourceMode;
        setPreviewRevision((r) => r + 1);
        setIsRunning(false);
        setIsRunningScript(false);
        setPipActive(false);
        setWorkspaceError('');
        setLivePreviewInfo(null);
        setOpenPorts([]);
        setRuntimes([]);
        setUvInstalled(false);
        setNixInstalled(false);
        setPythonVersions([]);
        setNixPackages([]);
        setShellLines([
          'Munkaterület terminál készen áll. Írd be a „help” parancsot az elérhető parancsokhoz.',
        ]);
        resetAutoInstallState();
        setShowFileDrawer(false);
        setShowCommandPalette(false);
        setShowAppSwitcher(false);
        setShowChatsDrawer(false);
        setQuickActionDrawer(null);

        if (openIntoIde) {
          if (e2bConfiguredRef.current) {
            setSandboxStatus('connecting');
            void connectWorkspaceRef.current?.(snap.cloudWorkspaceId ?? undefined, false, true);
          } else {
            setSandboxStatus(e2bConfiguredRef.current === false ? 'unconfigured' : 'checking');
          }
        } else {
          setSandboxStatus(e2bConfiguredRef.current === false ? 'unconfigured' : 'checking');
        }
      } else if (
        openIntoIde &&
        e2bConfiguredRef.current &&
        sandboxStatusRef.current !== 'ready' &&
        sandboxStatusRef.current !== 'connecting'
      ) {
        void connectWorkspaceRef.current?.(workspaceIdRef.current ?? undefined, false, true);
      }

      if (openIntoIde) {
        const now = Date.now();
        setApps((prev) =>
          prev.map((a) => (a.id === targetId ? { ...a, lastOpenedAt: now } : a)),
        );
        setViewMode('ide');
      }
    },
    [
      buildPersistedEditorState,
      captureCurrentSnapshot,
      clearDeviceOverlayQueue,
      enqueueEditorStateSave,
      flushPendingRemoteWrites,
      handleStorageError,
      resetAutoInstallState,
      stopRunSessionLocally,
    ],
  );

  useLayoutEffect(() => {
    switchWorkspaceAppStateRef.current = switchWorkspaceAppState;
  });

  const handleGoHome = useCallback(() => {
    clearDeviceOverlayQueue('Főoldalra lépés miatt megszakítva.');
    const currentId = activeAppIdRef.current;
    const currentSnap = captureCurrentSnapshot();
    appSnapshotsCacheRef.current[currentId] = currentSnap;
    const currentRecord = appsRef.current.find((a) => a.id === currentId);
    void saveIdeSnapshotRemote(currentId, {
      app: currentRecord,
      meta: { viewMode: 'home' },
      snapshot: currentSnap as unknown as Record<string, unknown>,
    }).catch(() => {
      handleStorageError('Nem sikerült menteni a munkaterületet a főoldalra lépés előtt.');
    });
    const wsId = workspaceIdRef.current;
    if (wsId) {
      const label = appsRef.current.find((a) => a.id === currentId)?.name;
      void flushPendingRemoteWrites(false, wsId);
      void enqueueEditorStateSave(wsId, currentId, label, buildPersistedEditorState());
    }
    setShowFileDrawer(false);
    setShowMenuDrawer(false);
    setShowCommandPalette(false);
    setShowAppSwitcher(false);
    setShowChatsDrawer(false);
    setQuickActionDrawer(null);
    setViewMode('home');
  }, [
    buildPersistedEditorState,
    captureCurrentSnapshot,
    clearDeviceOverlayQueue,
    enqueueEditorStateSave,
    flushPendingRemoteWrites,
    handleStorageError,
  ]);

  const handleOpenApp = useCallback(
    (targetId: string) => {
      switchWorkspaceAppState(targetId, true);
    },
    [switchWorkspaceAppState],
  );

  const handleCreateApp = useCallback(
    (payload: { name: string; description: string; template: AppTemplateId }) => {
      const now = Date.now();
      const newId = generateUniqueId('app');
      const templateFiles = buildFilesForTemplate(payload.template, payload.name);
      const tplOption = APP_TEMPLATES.find((t) => t.id === payload.template);
      const entryFile = tplOption?.entryFile ?? 'README.md';
      const initialTabs: OpenTab[] = [
        { id: 'tab-agent', pane: 'agent', title: 'Ügynök', timestamp: now },
        ...(payload.template === 'web' ||
        payload.template === 'python-server' ||
        payload.template === 'node-server'
          ? [{ id: 'tab-preview', pane: 'preview' as const, title: 'Előnézet', timestamp: now + 1 }]
          : [
              {
                id: `tab-file-${entryFile}`,
                pane: 'codeEditor' as const,
                title: entryFile,
                fileName: entryFile,
                timestamp: now + 1,
              },
            ]),
      ];
      const newChat = createInitialChat();
      const newSnap: AppSnapshotData = {
        files: templateFiles,
        secrets: [],
        workflows: [],
        chats: [newChat],
        deployments: [],
        tabs: initialTabs,
        activeTabId: initialTabs[0]?.id ?? 'tab-agent',
        activeFileName: resolveInitialActiveFile(templateFiles, initialTabs, initialTabs[0]?.id ?? 'tab-agent', entryFile),
        activeChatId: newChat.id,
        cloudWorkspaceId: null,
        previewPort: 3000,
        previewSourceMode: payload.template === 'web' ? 'static' : 'live',
      };
      const newRecord: WorkspaceAppRecord = {
        id: newId,
        name: payload.name,
        description: payload.description || (tplOption?.description ?? ''),
        template: payload.template,
        createdAt: now,
        updatedAt: now,
        lastOpenedAt: now,
        fileCount: Object.keys(templateFiles).length,
        languages: extractLanguagesFromFiles(templateFiles),
        cloudWorkspaceId: null,
      };
      unblockAppStorage(newId);
      appSnapshotsCacheRef.current[newId] = newSnap;
      void saveIdeSnapshotRemote(newId, {
        app: newRecord,
        meta: { activeAppId: newId, viewMode: 'ide' },
        snapshot: newSnap as unknown as Record<string, unknown>,
      }).catch(() => {
        handleStorageError('Az új app nem mentődött az adatbázisba.');
      });

      appsRef.current = [newRecord, ...appsRef.current];
      setApps(appsRef.current);
      switchWorkspaceAppState(newId, true, newSnap);
    },
    [handleStorageError, switchWorkspaceAppState],
  );

  const handleRenameApp = useCallback(
    (appId: string, newName: string) => {
      const trimmed = newName.trim();
      if (!trimmed) return;
      const targetWsId = appsRef.current.find((a) => a.id === appId)?.cloudWorkspaceId ?? null;
      setApps((prev) =>
        prev.map((a) =>
          a.id === appId ? { ...a, name: trimmed, updatedAt: Date.now() } : a,
        ),
      );
      if (targetWsId && targetWsId === workspaceIdRef.current) {
        void enqueueEditorStateSave(targetWsId, appId, trimmed, buildPersistedEditorState());
      } else if (targetWsId) {
        void saveWorkspaceEditorState(targetWsId, {
          app_id: appId,
          label: trimmed,
        }).catch(() => undefined);
      }
    },
    [buildPersistedEditorState, enqueueEditorStateSave],
  );

  const handleDeleteApp = useCallback(
    (appId: string) => {
      if (deletingAppIdsRef.current.has(appId)) return;
      const currentApps = appsRef.current;
      if (currentApps.length <= 1) return;
      const victim = currentApps.find((a) => a.id === appId);
      if (!victim) return;
      deletingAppIdsRef.current.add(appId);

      const abortAndCleanupAppOperations = () => {
        const prefix = `${appId}::`;
        for (const [key, controller] of Object.entries(abortControllersRef.current)) {
          if (key.startsWith(prefix)) {
            controller.abort('cancelled');
            delete abortControllersRef.current[key];
          }
        }
        for (const key of Array.from(sendingKeysRef.current)) {
          if (key.startsWith(prefix)) {
            sendingKeysRef.current.delete(key);
          }
        }
        for (const key of Array.from(runningWorkflowKeysRef.current)) {
          if (key.startsWith(prefix)) {
            runningWorkflowKeysRef.current.delete(key);
          }
        }
        for (const key of Array.from(runningAgentActionKeysRef.current)) {
          if (key.startsWith(prefix)) {
            runningAgentActionKeysRef.current.delete(key);
          }
        }
        for (const key of Array.from(fileEditBaseMapRef.current.keys())) {
          if (key.startsWith(prefix)) {
            fileEditBaseMapRef.current.delete(key);
          }
        }
        setSendingChatIds((prev) => {
          const hasMatching = Object.keys(prev).some((k) => k.startsWith(prefix));
          if (!hasMatching) return prev;
          const next = { ...prev };
          for (const k of Object.keys(next)) {
            if (k.startsWith(prefix)) {
              delete next[k];
            }
          }
          return next;
        });
      };

      const finalizeLocalDelete = () => {
        deletingAppIdsRef.current.delete(appId);
        if (!mountedRef.current) return;
        const latestApps = appsRef.current;
        if (latestApps.length <= 1) return;
        const remaining = latestApps.filter((a) => a.id !== appId);
        if (remaining.length === 0) return;
        abortAndCleanupAppOperations();
        cancelAndBlockAppStorage(appId);
        delete appSnapshotsCacheRef.current[appId];
        appsRef.current = remaining;
        setApps(remaining);
        const nextActiveId =
          appId === activeAppIdRef.current && remaining[0]
            ? remaining[0].id
            : activeAppIdRef.current;
        if (appId === activeAppIdRef.current && remaining[0]) {
          switchWorkspaceAppState(remaining[0].id, false);
        }
        void deleteIdeAppRemote(appId, nextActiveId).catch(() => {
          handleStorageError('Az app törölve lett helyben, de az adatbázisból való eltávolítás hibát jelzett.');
        });
      };

      abortAndCleanupAppOperations();
      if (victim.cloudWorkspaceId) {
        void terminateWorkspaceSession(victim.cloudWorkspaceId)
          .then(() => {
            finalizeLocalDelete();
          })
          .catch((err: unknown) => {
            finalizeLocalDelete();
            if (!normalizeRemoteErrorIsNotFound(err) && mountedRef.current) {
              setWorkspaceError(
                err instanceof Error
                  ? `Az app törölve lett helyben, de a távoli leállítás hibát jelzett: ${err.message}`
                  : 'Az app törölve lett helyben.',
              );
            }
          });
      } else {
        finalizeLocalDelete();
      }
    },
    [handleStorageError, switchWorkspaceAppState],
  );

  const closeCommandPalette = useCallback(() => setShowCommandPalette(false), []);
  const closeAppSwitcher = useCallback(() => setShowAppSwitcher(false), []);
  const closeChatsDrawer = useCallback(() => setShowChatsDrawer(false), []);
  const closeQuickActionDrawer = useCallback(() => setQuickActionDrawer(null), []);

  const toolNavItems = useMemo(
    () => buildToolNavItems(settings.agentPosition),
    [settings.agentPosition],
  );

  const paletteItems = useMemo<PaletteItem[]>(() => {
    const navItems: PaletteItem[] = [
      {
        id: 'cmd-home-apps',
        label: 'Összes app (Főoldal)',
        description: 'Visszatérés az Appok kezdőlapra alkalmazások váltásához vagy létrehozásához.',
        kind: 'action',
      },
    ];
    const paneItems: PaletteItem[] = toolNavItems.map((item) => ({
      id: `cmd-pane-${item.pane}`,
      label: PANE_TITLES[item.pane],
      description: PANE_DESCRIPTIONS[item.pane],
      kind: 'pane',
      pane: item.pane,
    }));
    const fileItems: PaletteItem[] = Object.keys(files)
      .sort()
      .map((name) => ({
        id: `cmd-file-${name}`,
        label: name,
        description: `${files[name]?.language ?? 'Szöveg'} fájl`,
        kind: 'file',
        pane: 'codeEditor',
        fileName: name,
      }));
    return [...navItems, ...paneItems, ...fileItems];
  }, [files, toolNavItems]);

  const orderedTabs = useMemo(() => {
    const agentTabs = tabs.filter((t) => t.pane === 'agent');
    const otherTabs = tabs.filter((t) => t.pane !== 'agent');
    return [...agentTabs, ...otherTabs];
  }, [tabs]);

  const renderPane = (
    tab: OpenTab,
    onBackMobile?: () => void,
  ) => {
    const { pane, fileName: fileTarget, id: tabId } = tab;
    switch (pane) {
      case 'agent': {
        if (!activeChat) {
          return null;
        }
        const sendKey = `${activeAppId}::${activeChat.id}`;
        return (
          <AgentPane
            files={files}
            activeChat={activeChat}
            allChatsCount={chats.length}
            isSending={Boolean(sendingChatIds[sendKey])}
            mode={agentMode}
            fastMode={fastMode}
            onModeChange={setAgentMode}
            onFastModeToggle={() => setFastMode((v) => !v)}
            onSendMessage={handleSendAgentMessage}
            onCancelSend={() => handleCancelAgentMessage(activeChat.id)}
            onNewChat={handleNewChat}
            onOpenChatsDrawer={() => setShowChatsDrawer(true)}
            onApplyFileEdit={handleApplyAgentEdit}
            onUndoFileEdit={handleUndoAgentEdit}
            onExecuteAgentAction={(messageId, actionIndex, action) =>
              void handleExecuteAgentAction(messageId, actionIndex, action)
            }
            onOpenFile={openFile}
          />
        );
      }

      case 'codeEditor': {
        let resolvedName = fileTarget;
        if (!resolvedName) {
          const locked = genericEditorTargetRef.current.get(tabId);
          if (locked && hasOwnFile(files, locked)) {
            resolvedName = locked;
          } else {
            const candidate =
              (hasOwnFile(files, activeFileName) ? activeFileName : '') ||
              (Object.keys(files)[0] ?? '');
            if (candidate) {
              genericEditorTargetRef.current.set(tabId, candidate);
              resolvedName = candidate;
            }
          }
        }
        if (resolvedName && !hasOwnFile(files, resolvedName)) {
          return (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
              <p className="text-xs font-medium text-[var(--ide-text-primary)]">
                A(z) &quot;{resolvedName}&quot; fájl már nem létezik a munkaterületben.
              </p>
              <button
                type="button"
                onClick={() => closeTab(tabId, true)}
                className="h-8 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-3 text-xs font-medium hover:bg-[var(--ide-surface-hover)] cursor-pointer"
              >
                Lap bezárása
              </button>
            </div>
          );
        }
        const targetFile = resolvedName ? getOwnFile(files, resolvedName) : undefined;
        if (!targetFile) {
          return (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-xs text-[var(--ide-text-muted)]">
              <p>Nincs kijelölt fájl. Válassz vagy hozz létre egy fájlt a Fájlokban.</p>
              <button
                type="button"
                onClick={() => setShowFileDrawer(true)}
                className="h-8 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-3 text-xs font-medium text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer"
              >
                Fájlok megnyitása
              </button>
            </div>
          );
        }
        return (
          <CodeEditorPane
            file={targetFile}
            settings={settings}
            onChangeContent={handleFileContentChange}
            onDuplicateFile={handleDuplicateFile}
            onDeleteFile={handleDeleteFile}
            onRevealInTree={() => {
              setRevealNonce((n) => n + 1);
              setShowFileDrawer(true);
            }}
            onToggleWrap={() =>
              setSettings((prev) => ({ ...prev, wordWrap: !prev.wordWrap }))
            }
            onCloseTab={() => closeTab(tabId, true)}
            onBack={onBackMobile}
            initialViewState={{
              cursor: editorViewStateRef.current.cursorByFile[targetFile.name],
              scrollTop: editorViewStateRef.current.scrollByFile[targetFile.name],
            }}
            onViewStateChange={(fName, st) => {
              editorViewStateRef.current.cursorByFile[fName] = st.cursor;
              editorViewStateRef.current.scrollByFile[fName] = st.scrollTop;
              setEditorViewStateVersion((v) => v + 1);
            }}
          />
        );
      }

      case 'preview':
        return (
          <PreviewPane
            files={committedPreviewFiles}
            isRunning={isRunning}
            previewRevision={previewRevision}
            pipActive={pipActive}
            suppressIframe={
              pipActive &&
              (!workspaceId || sandboxStatus !== 'ready' || previewSourceMode === 'static')
            }
            workspaceId={workspaceId}
            liveUrl={livePreviewInfo?.url ?? null}
            proxyUrl={livePreviewInfo?.proxyUrl ?? null}
            previewPort={previewPort}
            openPorts={openPorts}
            previewSourceMode={previewSourceMode}
            onChangePreviewPort={(port) => {
              if (!isValidPortNumber(port)) return;
              setLivePreviewInfo(null);
              setPreviewPort(port);
              previewPortRef.current = port;
              setPreviewSourceMode('live');
              previewSourceModeRef.current = 'live';
              setIsRunning(true);
              const activeWs = workspaceIdRef.current;
              if (activeWs) {
                void refreshPreviewInfo(activeWs, port).finally(() => {
                  if (mountedRef.current && previewPortRef.current === port) {
                    setPreviewRevision((r) => r + 1);
                  }
                });
              } else {
                setPreviewRevision((r) => r + 1);
              }
            }}
            onChangePreviewMode={(mode) => {
              setPreviewSourceMode(mode);
              previewSourceModeRef.current = mode;
              setPreviewRevision((r) => r + 1);
            }}
            onScanPorts={() => {
              if (workspaceId) {
                void scanWorkspacePorts(workspaceId);
              }
            }}
            onToggleRun={() => void handleToggleRun()}
            onRefreshPreview={() => {
              const activeWs = workspaceIdRef.current;
              const doRefresh = async () => {
                if (activeWs) {
                  await flushPendingRemoteWrites(false, activeWs);
                  await Promise.allSettled([
                    refreshPreviewInfo(activeWs, previewPortRef.current),
                    scanWorkspacePorts(activeWs),
                  ]);
                }
                if (!mountedRef.current) return;
                setCommittedPreviewFiles(filesRef.current);
                setIsRunning(true);
                setPreviewRevision((r) => r + 1);
              };
              void doRefresh();
            }}
            onTogglePip={() => setPipActive((v) => !v)}
            onOpenEditor={openFile}
            onOpenShell={() => openShellTab('console')}
          />
        );

      case 'shell':
        return (
          <ShellPane
            lines={shellLines}
            onExecute={handleRunShellCommand}
            onClear={() => setShellLines(['Munkaterület terminál törölve.'])}
            workspaceId={workspaceId}
            workspaceStatus={sandboxStatus}
            theme={settings.theme}
            ptyReconnectNonce={ptyReconnectNonce}
            preferredCloudTab={shellTabRequest.tab}
            cloudTabNonce={shellTabRequest.nonce}
            onConnectWorkspace={() => void connectWorkspace(workspaceId ?? undefined)}
            onSyncWorkspaceFiles={workspaceId ? () => triggerWorkspaceFileSync(false) : undefined}
            onSessionInvalid={() => {
              const originAppId = activeAppIdRef.current;
              workspaceIdRef.current = null;
              setWorkspaceId(null);
              setSandboxId(null);
              if (appSnapshotsCacheRef.current[originAppId]) {
                appSnapshotsCacheRef.current[originAppId]!.cloudWorkspaceId = null;
              }
              void saveIdeAppFieldRemote(originAppId, 'cloudWorkspaceId', null).catch(() => undefined);
              setApps((prev) =>
                prev.map((a) => (a.id === originAppId ? { ...a, cloudWorkspaceId: null } : a)),
              );
              if (e2bConfiguredRef.current) {
                void connectWorkspace(undefined, true, true);
              }
            }}
            isSyncingFiles={isSyncingFiles}
          />
        );

      case 'secrets':
        return (
          <SecretsPane
            secrets={secrets}
            onSaveSecret={handleSaveSecret}
            onSaveSecretsBulk={handleSaveSecretsBulk}
            onDeleteSecret={handleDeleteSecret}
          />
        );

      case 'database':
        return (
          <DatabasePane
            workspaceId={workspaceId}
            onSyncEnvSecrets={handleSyncEnvSecrets}
            onOpenSecrets={() => openPane('secrets')}
          />
        );

      case 'workflows':
        return (
          <WorkflowsPane
            workflows={workflows}
            workspaceId={workspaceId}
            files={files}
            onCreateWorkflow={handleCreateWorkflow}
            onRunWorkflow={handleRunWorkflow}
            onOpenFile={openFile}
            shortcutRefreshNonce={shortcutRefreshNonce}
          />
        );

      case 'publishing':
        return (
          <PublishingPane
            workspaceId={workspaceId}
            secrets={secrets}
            deployments={deployments}
            onRefreshDeployments={async () => {
              const targetWs = workspaceIdRef.current;
              if (!targetWs) return;
              const reqGen = ++deploymentsGenRef.current;
              const res = await fetchWorkspaceDeployments(targetWs);
              if (
                mountedRef.current &&
                deploymentsGenRef.current === reqGen &&
                workspaceIdRef.current === targetWs
              ) {
                setDeployments(res.deployments);
              }
            }}
            onStopDeployment={async (deployId) => {
              const targetWs = workspaceIdRef.current;
              if (!targetWs) return;
              await stopWorkspaceDeploymentRemote(targetWs, deployId);
              const reqGen = ++deploymentsGenRef.current;
              try {
                const res = await fetchWorkspaceDeployments(targetWs);
                if (
                  mountedRef.current &&
                  deploymentsGenRef.current === reqGen &&
                  workspaceIdRef.current === targetWs
                ) {
                  setDeployments(res.deployments);
                }
              } catch {
                if (mountedRef.current && workspaceIdRef.current === targetWs) {
                  setDeployments((prev) =>
                    prev.map((d) => (d.id === deployId ? { ...d, status: 'Stopped' } : d)),
                  );
                }
              }
            }}
            onFetchLogs={async (deployId) => {
              const targetWs = workspaceIdRef.current;
              if (!targetWs) {
                throw new Error('A naplók lekéréséhez csatlakozz a munkaterülethez.');
              }
              return fetchDeploymentLogsRemote(targetWs, deployId);
            }}
            onPublish={async (payload) => {
              const targetWs = workspaceIdRef.current;
              if (!targetWs) {
                throw new Error('Publikálás előtt csatlakozz a munkaterülethez.');
              }
              await flushPendingRemoteWrites(false, targetWs);
              const secretsObj: Record<string, string> = {};
              for (const s of secretsRef.current) {
                secretsObj[s.key] = s.value;
              }
              const res = await publishWorkspaceDeployment(targetWs, {
                ...payload,
                secrets: secretsObj,
              });
              const reqGen = ++deploymentsGenRef.current;
              try {
                const refreshed = await fetchWorkspaceDeployments(targetWs);
                if (
                  mountedRef.current &&
                  deploymentsGenRef.current === reqGen &&
                  workspaceIdRef.current === targetWs
                ) {
                  setDeployments(refreshed.deployments);
                }
              } catch {
              }
              return res;
            }}
          />
        );

      case 'userSettings':
        return (
          <UserSettingsPane
            settings={settings}
            onUpdate={(k, v) => {
              if (
                k === 'agentPush' &&
                v === true &&
                typeof Notification !== 'undefined' &&
                Notification.permission !== 'granted'
              ) {
                void Notification.requestPermission()
                  .then((perm) => {
                    if (mountedRef.current) {
                      setSettings((prev) => ({
                        ...prev,
                        agentPush: perm === 'granted',
                      }));
                    }
                  })
                  .catch(() => {
                    if (mountedRef.current) {
                      setSettings((prev) => ({ ...prev, agentPush: false }));
                    }
                  });
                return;
              }
              setSettings((prev) => ({ ...prev, [k]: v }));
            }}
          />
        );

      case 'git':
        return (
          <GitPane
            workspaceId={workspaceId}
            onConnectWorkspace={() => void connectWorkspace(workspaceId ?? undefined)}
            onFilesChanged={() => {
              const targetWs = workspaceIdRef.current;
              if (targetWs) {
                void syncRemoteWorkspaceFiles(targetWs, { skipFlush: true }).catch((err: unknown) => {
                  if (mountedRef.current && workspaceIdRef.current === targetWs) {
                    setWorkspaceError(
                      err instanceof Error
                        ? err.message
                        : 'A Git módosítások szinkronizálása sikertelen.',
                    );
                  }
                });
              }
            }}
            onOpenFile={openFile}
          />
        );

      case 'developer':
        return (
          <DeveloperPane
            files={files}
            forwardPorts={settings.forwardPorts}
            sshKeys={sshKeys}
            workspaceId={workspaceId}
            workspaceStatus={sandboxStatus}
            sandboxId={sandboxId}
            e2bConfigured={e2bConfigured}
            workspaceError={workspaceError}
            openPorts={openPorts}
            previewPort={previewPort}
            runtimes={runtimes}
            runtimesLoading={runtimesLoading}
            uvInstalled={uvInstalled}
            nixInstalled={nixInstalled}
            pythonVersions={pythonVersions}
            nixPackages={nixPackages}
            onRefreshRuntimes={handleRefreshRuntimes}
            onInstallRuntime={handleInstallRuntime}
            onInstallPackages={handleInstallPackages}
            onInstallPythonVersion={handleInstallPythonVersion}
            onInstallNixPackages={handleInstallNixPackages}
            onSearchNixPackages={handleSearchNixPackages}
            onOpenAgent={() => openPane('agent')}
            onConnectWorkspace={(existingId) =>
              void connectWorkspace(existingId ?? workspaceId ?? undefined)
            }
            onNewWorkspace={() => void connectWorkspace(undefined, true)}
            onPauseWorkspace={
              workspaceId
                ? async () => {
                    const targetWsId = workspaceId;
                    const originAppId = activeAppIdRef.current;
                    const originLabel = appsRef.current.find((a) => a.id === originAppId)?.name;
                    const originState = buildPersistedEditorState();

                    const flushRes = await flushPendingRemoteWrites(false, targetWsId);
                    if (!flushRes.ok) {
                      throw new Error(
                        `Nem sikerült elmenteni a fájlokat szüneteltetés előtt: ${flushRes.failedFiles.join(', ')}`,
                      );
                    }
                    const stateSaved = await enqueueEditorStateSave(
                      targetWsId,
                      originAppId,
                      originLabel,
                      originState,
                    );
                    if (!stateSaved) {
                      throw new Error('Nem sikerült elmenteni a szerkesztő állapotát szüneteltetés előtt.');
                    }
                    const snapRes = await createPackageSnapshot(targetWsId);
                    if (
                      mountedRef.current &&
                      activeAppIdRef.current === originAppId &&
                      workspaceIdRef.current === targetWsId
                    ) {
                      setSavedPackageManifest(snapRes.manifest);
                    }
                    await pauseWorkspaceSession(targetWsId);
                    userPausedRef.current.add(targetWsId);
                    if (
                      mountedRef.current &&
                      activeAppIdRef.current === originAppId &&
                      workspaceIdRef.current === targetWsId
                    ) {
                      stopRunSessionLocally(runSessionRef.current, true);
                      setIsRunningScript(false);
                      setIsRunning(false);
                      setPipActive(false);
                      setSandboxStatus('checking');
                    }
                  }
                : undefined
            }
            onTerminateWorkspace={() => void handleTerminateWorkspace()}
            savedPackageManifest={savedPackageManifest}
            onSnapshotPackages={
              workspaceId
                ? async () => {
                    const targetWsId = workspaceId;
                    const originAppId = activeAppIdRef.current;
                    const res = await createPackageSnapshot(targetWsId);
                    if (
                      mountedRef.current &&
                      activeAppIdRef.current === originAppId &&
                      workspaceIdRef.current === targetWsId
                    ) {
                      setSavedPackageManifest(res.manifest);
                    }
                    return { totalCount: res.totalCount };
                  }
                : undefined
            }
            onRestorePackages={
              workspaceId
                ? async () => {
                    const targetWsId = workspaceId;
                    const originAppId = activeAppIdRef.current;
                    const res = await restorePackageSnapshot(targetWsId);
                    if (
                      mountedRef.current &&
                      activeAppIdRef.current === originAppId &&
                      workspaceIdRef.current === targetWsId
                    ) {
                      setSavedPackageManifest(res.manifest);
                      await refreshRuntimes(targetWsId);
                    }
                    return { restored: res.restored, errors: res.errors };
                  }
                : undefined
            }
            onSelectPreviewPort={(port) => {
              if (!isValidPortNumber(port)) return;
              setLivePreviewInfo(null);
              setPreviewPort(port);
              previewPortRef.current = port;
              setPreviewSourceMode('live');
              previewSourceModeRef.current = 'live';
              setIsRunning(true);
              openPane('preview');
              const activeWs = workspaceIdRef.current;
              if (activeWs) {
                void refreshPreviewInfo(activeWs, port).finally(() => {
                  if (mountedRef.current && previewPortRef.current === port) {
                    setPreviewRevision((r) => r + 1);
                  }
                });
              } else {
                setPreviewRevision((r) => r + 1);
              }
            }}
            onScanPorts={() => {
              if (workspaceId) {
                void scanWorkspacePorts(workspaceId);
              }
            }}
            onCompileTarget={
              workspaceId
                ? async (targetFile, backendType) => {
                    const targetWs = workspaceId;
                    await flushPendingRemoteWrites(false, targetWs);
                    return compileRemoteTarget(targetWs, targetFile, backendType);
                  }
                : undefined
            }
            onAddSshKey={(key) => {
              setSshKeys((prev) => [key, ...prev]);
              const targetWs = workspaceIdRef.current;
              if (targetWs) {
                const escapedKey = escapePosixSingleQuote(key.publicKey);
                void runWorkspaceCommandRemote(
                  targetWs,
                  `mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh" && touch "$HOME/.ssh/authorized_keys" && chmod 600 "$HOME/.ssh/authorized_keys" && grep -Fqx ${escapedKey} "$HOME/.ssh/authorized_keys" || printf '%s\\n' ${escapedKey} >> "$HOME/.ssh/authorized_keys"`,
                ).catch(() => undefined);
              }
            }}
            onDeleteSshKey={(id) =>
              setSshKeys((prev) => prev.filter((k) => k.id !== id))
            }
            onOpenFile={openFile}
            onRunCommand={(cmd) => {
              const targetWs = workspaceIdRef.current;
              const originAppId = activeAppIdRef.current;
              if (!targetWs) {
                handleRunShellCommand(cmd);
                openShellTab('console');
                return;
              }
              setShellLines((prev) => [...prev, `$ ${cmd}`].slice(-MAX_SHELL_LINES));
              openShellTab('console');
              void flushPendingRemoteWrites(false, targetWs)
                .then(() => runWorkspaceCommandRemote(targetWs, cmd))
                .then((res) => {
                  if (
                    !mountedRef.current ||
                    activeAppIdRef.current !== originAppId ||
                    workspaceIdRef.current !== targetWs
                  ) {
                    return;
                  }
                  const combined = [res.stdout, res.stderr]
                    .filter((s) => s.length > 0)
                    .join('\n');
                  const linesOut = combined.length > 0 ? combined.split(/\r?\n/) : [];
                  setShellLines((prev) =>
                    [...prev, ...linesOut, `Kilépési kód: ${res.exit_code}`].slice(
                      -MAX_SHELL_LINES,
                    ),
                  );
                  void syncRemoteWorkspaceFiles(targetWs).catch(() => undefined);
                  void refreshRuntimes(targetWs);
                  void scanWorkspacePorts(targetWs);
                })
                .catch((err: unknown) => {
                  if (
                    mountedRef.current &&
                    activeAppIdRef.current === originAppId &&
                    workspaceIdRef.current === targetWs
                  ) {
                    const msg = err instanceof Error ? err.message : 'A parancs sikertelen.';
                    setShellLines((prev) => [...prev, msg].slice(-MAX_SHELL_LINES));
                  }
                });
            }}
          />
        );

      case 'readme':
        return (
          <ReadmePane
            readmeContent={getOwnFile(files, 'README.md')?.content ?? null}
            onEditReadme={() => {
              if (hasOwnFile(files, 'README.md')) {
                openFile('README.md');
              } else {
                handleCreateFile('README.md');
              }
            }}
          />
        );
    }
  };

  if (!isDbHydrated) {
    return (
      <div className="flex h-dvh w-screen items-center justify-center bg-[var(--ide-bg-outer)] text-[var(--ide-text-secondary)]">
        <div className="flex items-center gap-2.5 text-sm font-medium">
          <span className="h-4 w-4 animate-spin rounded-full border-2 border-[var(--ide-border)] border-t-[var(--ide-accent)]" />
          <span>Munkaterület betöltése...</span>
        </div>
      </div>
    );
  }

  if (viewMode === 'home') {
    return (
      <div className="flex h-dvh w-screen flex-col overflow-hidden bg-[var(--ide-bg-outer)]">
        {storageWarning && (
          <div
            role="alert"
            className="flex items-center justify-between gap-2 border-b border-[var(--ide-amber-border)] bg-[var(--ide-amber-soft)] px-3 py-1.5 text-xs text-[var(--ide-amber)] shrink-0"
          >
            <span>{storageWarning}</span>
            <button
              type="button"
              onClick={() => setStorageWarning('')}
              aria-label="Tárhely-figyelmeztetés bezárása"
              className="rounded px-1.5 py-0.5 text-[11px] font-medium hover:bg-[var(--ide-amber-soft-strong)] cursor-pointer"
            >
              Bezárás
            </button>
          </div>
        )}
        <div className="flex-1 min-h-0">
          <HomePage
            apps={apps}
            activeAppId={activeAppId}
            theme={settings.theme}
            e2bConfigured={e2bConfigured}
            onToggleTheme={() =>
              setSettings((prev) => ({
                ...prev,
                theme: prev.theme === 'Dark' ? 'Light' : 'Dark',
              }))
            }
            onOpenApp={handleOpenApp}
            onCreateApp={handleCreateApp}
            onRenameApp={handleRenameApp}
            onDeleteApp={handleDeleteApp}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-dvh w-screen flex-col overflow-hidden bg-[var(--ide-bg-outer)] text-[var(--ide-text-primary)]">
      <a href="#main-workspace" className="skip-to-content">
        Ugrás a munkaterületre
      </a>

      <header className="flex h-12 sm:h-13 items-center justify-between gap-1.5 sm:gap-2 border-b border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2 sm:px-3 shrink-0">
        <div className="flex flex-1 items-center gap-1.5 sm:gap-2 min-w-0">
          <button
            type="button"
            onClick={handleGoHome}
            aria-label="Vissza az Appok főoldalra"
            title="Összes app"
            className="flex h-8 w-8 sm:h-9 sm:w-auto items-center justify-center gap-1.5 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] sm:px-2.5 text-xs font-medium text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer shrink-0"
          >
            <SvgIcon d={ICONS.home} size={15} />
            <span className="hidden md:inline">Appok</span>
          </button>

          <button
            type="button"
            onClick={() => setShowFileDrawer((v) => !v)}
            aria-label="Munkaterület fájljainak megnyitása"
            className="flex h-8 w-8 sm:h-9 sm:w-auto items-center justify-center gap-1.5 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] sm:px-2.5 text-xs font-medium text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer shrink-0"
          >
            <SvgIcon d={ICONS.folder} size={16} />
            <span className="hidden sm:inline">Fájlok</span>
          </button>

          <button
            type="button"
            onClick={() => openPane('agent')}
            className="flex flex-1 items-center gap-1.5 sm:gap-2 min-w-[64px] cursor-pointer text-left"
          >
            <span className="shrink-0"><AgentIcon size={18} /></span>
            <span className="truncate text-[13px] sm:text-sm font-semibold tracking-tight">
              {activeApp?.name ?? 'Munkaterület IDE'}
            </span>
          </button>

          <span className="hidden sm:inline text-xs text-[var(--ide-text-muted)] shrink-0 tabular-nums">
            · {Object.keys(files).length} fájl
          </span>
        </div>

        <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
          {activeTab && activeTab.pane !== 'agent' && (
            <button
              type="button"
              onClick={() => openPane('agent')}
              aria-label="Ügynök megnyitása"
              title="Ügynök"
              className="flex h-8 w-8 min-[460px]:w-auto sm:h-9 items-center justify-center gap-1.5 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] min-[460px]:px-2.5 text-xs font-medium text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer whitespace-nowrap"
            >
              <AgentIcon size={15} />
              <span className="hidden min-[460px]:inline">Ügynök</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => void handleToggleRun()}
            aria-pressed={isRunningScript || (!workspaceId && isRunning)}
            className={`flex h-8 sm:h-9 items-center gap-1.5 rounded-lg px-2.5 sm:px-3.5 text-xs font-semibold text-white cursor-pointer whitespace-nowrap ${
              isRunningScript || (!workspaceId && isRunning)
                ? 'bg-[var(--ide-red)] hover:opacity-90'
                : 'bg-[var(--ide-green)] hover:opacity-90'
            }`}
          >
            <SvgIcon
              d={isRunningScript || (!workspaceId && isRunning) ? ICONS.stopSquare : ICONS.playSmall}
              size={12}
            />
            <span>{isRunningScript || (!workspaceId && isRunning) ? 'Leállítás' : 'Futtatás'}</span>
          </button>

          <button
            type="button"
            onClick={() => setShowMenuDrawer(true)}
            aria-label="Menü megnyitása"
            className="flex h-8 w-8 sm:h-9 sm:w-auto items-center justify-center gap-1.5 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] sm:px-2.5 text-xs font-medium text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer whitespace-nowrap"
          >
            <SvgIcon d={ICONS.menu} size={16} />
            <span className="hidden sm:inline">Menü</span>
          </button>

          <button
            type="button"
            onClick={() =>
              setSettings((prev) => ({
                ...prev,
                theme: prev.theme === 'Dark' ? 'Light' : 'Dark',
              }))
            }
            aria-label={`Váltás ${settings.theme === 'Dark' ? 'világos' : 'sötét'} témára`}
            className="flex h-8 w-8 sm:h-9 sm:w-9 items-center justify-center rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)] cursor-pointer"
          >
            <SvgIcon d={settings.theme === 'Dark' ? ICONS.sun : ICONS.moon} size={16} />
          </button>
        </div>
      </header>

      {storageWarning && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 border-b border-[var(--ide-amber-border)] bg-[var(--ide-amber-soft)] px-3 py-1.5 text-xs text-[var(--ide-amber)] shrink-0"
        >
          <span>{storageWarning}</span>
          <button
            type="button"
            onClick={() => setStorageWarning('')}
            aria-label="Tárhely-figyelmeztetés bezárása"
            className="rounded px-1.5 py-0.5 text-[11px] font-medium hover:bg-[var(--ide-amber-soft-strong)] cursor-pointer"
          >
            Bezárás
          </button>
        </div>
      )}

      {autoInstallBanner.status !== 'idle' && (
        <div
          role="status"
          aria-live="polite"
          className={`flex flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5 text-xs shrink-0 ${
            autoInstallBanner.status === 'error'
              ? 'border-[var(--ide-red-border)] bg-[var(--ide-red-soft)] text-[var(--ide-red)]'
              : autoInstallBanner.status === 'done'
                ? 'border-[var(--ide-green-border)] bg-[var(--ide-green-soft)] text-[var(--ide-green)]'
                : 'border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] text-[var(--ide-text-secondary)]'
          }`}
        >
          <span>{autoInstallBanner.message}</span>
          {autoInstallBanner.status !== 'installing' && (
            <button
              type="button"
              onClick={() => showAutoInstallBanner('idle', '')}
              className="rounded px-1.5 py-0.5 text-[11px] font-medium hover:bg-[var(--ide-surface-hover)] cursor-pointer"
            >
              Bezárás
            </button>
          )}
        </div>
      )}

      {workspaceError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--ide-red-border)] bg-[var(--ide-red-soft)] px-3 py-1.5 text-xs text-[var(--ide-red)] shrink-0"
        >
          <span>{workspaceError}</span>
          <button
            type="button"
            onClick={() => setWorkspaceError('')}
            className="rounded px-1.5 py-0.5 text-[11px] font-medium hover:bg-[var(--ide-red-soft-strong)] cursor-pointer"
          >
            Bezárás
          </button>
        </div>
      )}

      <main
        id="main-workspace"
        onTouchStart={(e) => {
          if (e.touches.length !== 1) {
            swipeTouchStartRef.current = null;
            return;
          }
          const target = e.target as HTMLElement | null;
          const ignored = Boolean(
            target?.closest('input, textarea, select, .xterm, [data-no-swipe="true"]'),
          );
          swipeTouchStartRef.current = {
            x: e.touches[0]!.clientX,
            y: e.touches[0]!.clientY,
            ignored,
          };
        }}
        onTouchEnd={(e) => {
          const start = swipeTouchStartRef.current;
          swipeTouchStartRef.current = null;
          if (!start || start.ignored || e.changedTouches.length === 0) return;
          const touch = e.changedTouches[0]!;
          const dx = touch.clientX - start.x;
          const dy = Math.abs(touch.clientY - start.y);
          if (dy > 85) return;
          if (dx <= -65 && Math.abs(dx) > dy * 1.25) {
            setShowMenuDrawer(true);
          } else if (dx >= 75 && Math.abs(dx) > dy * 1.25 && activeTab?.pane !== 'agent') {
            openPane('agent');
          }
        }}
        className="flex flex-1 min-h-0 w-full flex-col overflow-hidden bg-[var(--ide-bg-primary)]"
      >
        <div className="flex-1 min-h-0 w-full overflow-hidden">
          {orderedTabs.map((tab) => {
            const isTabActive = tab.id === activeTab?.id;
            return (
              <div
                key={tab.id}
                aria-hidden={!isTabActive}
                className={isTabActive ? 'h-full w-full pane-enter' : 'hidden'}
              >
                {renderPane(tab, () => openPane('agent'))}
              </div>
            );
          })}
        </div>
      </main>

      {showFileDrawer && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Munkaterület fájljai"
          className="fixed inset-0 z-50 h-dvh w-screen bg-[var(--ide-bg-primary)]"
        >
          <FileTree
            files={files}
            activeFileName={activeFileName}
            revealNonce={revealNonce}
            onSelectFile={openFile}
            onCreateFile={handleCreateFile}
            onDuplicateFile={handleDuplicateFile}
            onDeleteFile={handleDeleteFile}
            onBack={() => setShowFileDrawer(false)}
            onRefreshFiles={workspaceId ? () => triggerWorkspaceFileSync(true) : undefined}
            isRefreshingFiles={isSyncingFiles}
            bookmarks={folderBookmarks}
            externalLinkedFiles={externalLinkedFiles}
            onAddBookmark={async () => {
              const created = await addFolderBookmark();
              if (created && mountedRef.current) {
                setFolderBookmarks((prev) => [created, ...prev.filter((b) => b.id !== created.id)]);
              }
            }}
            onRemoveBookmark={async (id) => {
              await removeFolderBookmark(id);
              if (mountedRef.current) {
                setFolderBookmarks((prev) => prev.filter((b) => b.id !== id));
              }
            }}
            onOpenExternalBookmarkFile={async (bookmark, item: ExternalBookmarkFileItem) => {
              const granted = await ensureDirectoryPermission(bookmark.handle, 'readwrite');
              if (!granted) {
                throw new Error('Olvasási/írási engedély megtagadva ehhez a külső mappához.');
              }
              const currentFilesSnapshot = filesRef.current;
              const otherFiles: Record<string, WorkspaceFile> = {};
              const rawCandidate = item.path.replace(/^\/+/, '');
              for (const [k, v] of Object.entries(currentFilesSnapshot)) {
                if (k !== rawCandidate) otherFiles[k] = v;
              }
              const validation = validateNewFileName(rawCandidate, otherFiles);
              if (!validation.ok) {
                throw new Error(validation.error);
              }
              const candidate = validation.fileName;
              const originAppId = activeAppIdRef.current;
              const text = await readExternalBookmarkFileText(item.handle);
              if (!mountedRef.current || activeAppIdRef.current !== originAppId) return;
              const wsFile: WorkspaceFile = {
                name: candidate,
                content: text,
                language: getLanguageForFile(candidate),
                category: getFileCategory(candidate),
                modifiedAt: Date.now(),
              };
              const activeWsId = workspaceIdRef.current;
              if (activeWsId) {
                cancelPendingWriteForFile(activeWsId, candidate);
                const gen = bumpFileGeneration(activeWsId, candidate);
                await enqueueFileOperation(activeWsId, candidate, async () => {
                  const queueKey = `${activeWsId}::${candidate}`;
                  if ((fileWriteGenRef.current.get(queueKey) ?? 0) !== gen) return;
                  await writeRemoteFile(activeWsId, toRemoteWorkspacePath(candidate), text);
                });
              }
              if (!mountedRef.current || activeAppIdRef.current !== originAppId) return;
              setFiles((prev) => ({ ...prev, [candidate]: wsFile }));
              setExternalLinkedFiles((prev) => ({
                ...prev,
                [candidate]: {
                  bookmarkId: bookmark.id,
                  bookmarkName: bookmark.name,
                  relPath: item.path,
                },
              }));
              openFile(candidate, true);
              setShowFileDrawer(false);
            }}
            onSaveBackExternalFile={async (fileName) => {
              const link = externalLinkedFilesRef.current[fileName];
              if (!link) return;
              const bookmark = folderBookmarksRef.current.find((b) => b.id === link.bookmarkId);
              if (!bookmark) {
                throw new Error('A hivatkozott mappa-könyvjelző már nem található.');
              }
              const current = getOwnFile(filesRef.current, fileName);
              await writeExternalBookmarkFileText(
                bookmark.handle,
                link.relPath,
                current?.content ?? '',
              );
            }}
            onImportFromFilesApp={async (imported) => {
              if (imported.length === 0) return;
              const originAppId = activeAppIdRef.current;
              const activeWsId = workspaceIdRef.current;
              const updates: Record<string, WorkspaceFile> = {};
              const invalidErrors: string[] = [];
              let lastName = '';
              const existingSnapshot: Record<string, WorkspaceFile> = { ...filesRef.current };
              for (const item of imported) {
                const trimmedCandidate = item.name.replace(/^\/+/, '').trim();
                const conflictCheckMap: Record<string, WorkspaceFile> = {};
                for (const [k, v] of Object.entries(existingSnapshot)) {
                  if (k !== trimmedCandidate) conflictCheckMap[k] = v;
                }
                const validation = validateNewFileName(trimmedCandidate, conflictCheckMap);
                if (!validation.ok) {
                  invalidErrors.push(`${item.name || 'névtelen'}: ${validation.error}`);
                  continue;
                }
                const cleaned = validation.fileName;
                const nextFile: WorkspaceFile = {
                  name: cleaned,
                  content: item.content,
                  language: getLanguageForFile(cleaned),
                  category: getFileCategory(cleaned),
                  modifiedAt: Date.now(),
                };
                updates[cleaned] = nextFile;
                existingSnapshot[cleaned] = nextFile;
                lastName = cleaned;
                if (activeWsId) {
                  cancelPendingWriteForFile(activeWsId, cleaned);
                  const gen = bumpFileGeneration(activeWsId, cleaned);
                  await enqueueFileOperation(activeWsId, cleaned, async () => {
                    const queueKey = `${activeWsId}::${cleaned}`;
                    if ((fileWriteGenRef.current.get(queueKey) ?? 0) !== gen) return;
                    await writeRemoteFile(activeWsId, toRemoteWorkspacePath(cleaned), item.content);
                  });
                }
              }
              if (!mountedRef.current || activeAppIdRef.current !== originAppId) return;
              if (invalidErrors.length > 0) {
                setWorkspaceError(`Néhány importált fájl kihagyva: ${invalidErrors.slice(0, 3).join(' ')}`);
              }
              if (!lastName) return;
              setFiles((prev) => ({ ...prev, ...updates }));
              openFile(lastName, true);
              setShowFileDrawer(false);
            }}
            onExportFile={async (fileName) => {
              const current = getOwnFile(filesRef.current, fileName);
              if (!current) return;
              await exportTextFileToDevice(fileName, current.content);
            }}
          />
        </div>
      )}

      <CommandPalette
        open={showCommandPalette}
        items={paletteItems}
        onClose={closeCommandPalette}
        onSelect={(item) => {
          if (item.kind === 'action' && item.id === 'cmd-home-apps') handleGoHome();
          else if (item.kind === 'file' && item.fileName) openFile(item.fileName);
          else if (item.pane) openPane(item.pane);
        }}
      />

      <AppSwitcher
        open={showAppSwitcher}
        tabs={orderedTabs}
        files={files}
        activeTabId={activeTab?.id ?? ''}
        onSelectTab={(tab) => {
          setActiveTabId(tab.id);
          if (tab.fileName && hasOwnFile(files, tab.fileName)) {
            setActiveFileName(tab.fileName);
          }
        }}
        onCloseTab={closeTab}
        onQuickAction={handleQuickAction}
        onOpenFiles={() => setShowFileDrawer(true)}
        onOpenSearch={() => setShowCommandPalette(true)}
        onOpenHome={handleGoHome}
        onClose={closeAppSwitcher}
      />

      <ChatsDrawer
        open={showChatsDrawer}
        chats={chats}
        activeChatId={activeChat?.id ?? ''}
        onSelectChat={setActiveChatId}
        onDeleteChat={handleDeleteChat}
        onNewChat={handleNewChat}
        onClose={closeChatsDrawer}
      />

      <QuickActionDrawer
        action={quickActionDrawer}
        onClose={closeQuickActionDrawer}
        onConfigureDatabase={() => {
          openPane('database');
        }}
        onOpenPane={(pane) => openPane(pane)}
        onOpenActiveEditor={() => {
          if (activeFileName && hasOwnFile(files, activeFileName)) {
            openFile(activeFileName);
          } else {
            const first = Object.keys(files)[0];
            if (first) {
              openFile(first);
            } else {
              setShowFileDrawer(true);
            }
          }
        }}
      />

      <FloatingPipPreview
        visible={pipActive}
        isRunning={isRunning}
        files={committedPreviewFiles}
        revision={previewRevision}
        liveSrc={
          workspaceId && sandboxStatus === 'ready' && previewSourceMode === 'live'
            ? (livePreviewInfo?.proxyUrl ?? livePreviewInfo?.url ?? null)
            : null
        }
        onExpand={() => {
          setPipActive(false);
          openPane('preview');
        }}
        onClose={() => setPipActive(false)}
      />

      <FullscreenMenuDrawer
        open={showMenuDrawer}
        activePane={activeTab?.pane ?? 'agent'}
        filesCount={Object.keys(files).length}
        secretsCount={secrets.length}
        appName={activeApp?.name ?? 'Munkaterület IDE'}
        onSelectPane={(pane) => {
          if (pane === 'codeEditor') {
            if (activeFileName && hasOwnFile(files, activeFileName)) {
              openFile(activeFileName);
            } else {
              const first = Object.keys(files)[0];
              if (first) {
                openFile(first);
              } else {
                setShowFileDrawer(true);
              }
            }
            return;
          }
          openPane(pane);
        }}
        onOpenFiles={() => setShowFileDrawer(true)}
        onOpenSearch={() => setShowCommandPalette(true)}
        onOpenHome={handleGoHome}
        onClose={() => setShowMenuDrawer(false)}
      />

      <DeviceBridgeOverlay task={deviceOverlayQueue[0] ?? null} />
    </div>
  );
}
