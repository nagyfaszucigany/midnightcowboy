import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FileTypeGlyph } from './components/FileIcons';
import { FileTree } from './components/FileTree';
import { AgentIcon, ICONS, SvgIcon } from './components/Icons';
import {
  AppSwitcher,
  ChatsDrawer,
  CommandPalette,
  FloatingPipPreview,
  QuickActionDrawer,
  type PaletteItem,
} from './components/Overlays';
import { AgentPane } from './components/panes/AgentPane';
import { CodeEditorPane } from './components/panes/CodeEditorPane';
import { DatabasePane } from './components/panes/DatabaseAuthPanes';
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
  saveWorkspaceEditorState,
  searchNixPackagesRemote,
  stopWorkspaceDeploymentRemote,
  terminateWorkspaceSession,
  writeRemoteFile,
  type PackageManagerId,
  type WorkspaceRuntimeEntry,
} from './lib/workspaceApi';
import {
  MAX_AGENT_FILES,
  detectProjectRunCommand,
  executeShellCommand,
  getFileCategory,
  getLanguageForFile,
  getOwnFile,
  hasOwnFile,
  isLikelyWebProject,
  isPreviewAssetFile,
  parseAgentFileEdits,
  prioritizeWorkspaceFilesForAgent,
  validateNewFileName,
  type ShellExecutionResult,
} from './lib/workspaceLogic';
import {
  autoInstallWorkspaceImports,
  scanWorkspacePythonImports,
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
]);

function toRemoteWorkspacePath(fileName: string): string {
  const trimmed = fileName.trim();
  if (trimmed.startsWith(`${REMOTE_WORKSPACE_ROOT}/`) || trimmed === REMOTE_WORKSPACE_ROOT) {
    return trimmed;
  }
  return `${REMOTE_WORKSPACE_ROOT}/${trimmed.replace(/^\/+/, '')}`;
}

function fromRemoteWorkspacePath(remotePath: string): string {
  if (remotePath.startsWith(`${REMOTE_WORKSPACE_ROOT}/`)) {
    return remotePath.slice(REMOTE_WORKSPACE_ROOT.length + 1);
  }
  return remotePath.replace(/^\/+/, '');
}

function shouldSkipRemoteSync(remotePath: string, size: number | null): boolean {
  if (size !== null && size > 512 * 1024) return true;
  const rel = fromRemoteWorkspacePath(remotePath);
  if (!rel) return true;
  const segments = rel.split('/');
  if (segments.some((seg) => IGNORED_SYNC_DIRS.has(seg))) return true;
  const dotIdx = rel.lastIndexOf('.');
  if (dotIdx !== -1 && BINARY_SYNC_EXTS.has(rel.slice(dotIdx).toLowerCase())) {
    return true;
  }
  return false;
}

function formatSecretsEnv(secretsList: SecretEntry[]): string {
  return secretsList
    .map((entry) => {
      const singleLine = entry.value.replace(/\r?\n/g, '\\n');
      const quoted = `'${singleLine.replace(/'/g, `'\\''`)}'`;
      return `${entry.key}=${quoted}`;
    })
    .join('\n')
    .concat(secretsList.length > 0 ? '\n' : '');
}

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
]);

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function readFilesStorage(
  key: string,
  fallback: Record<string, WorkspaceFile>,
): Record<string, WorkspaceFile> {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) return fallback;
    const clean: Record<string, WorkspaceFile> = {};
    for (const entryKey of Object.keys(parsed)) {
      if (entryKey === '__proto__' || entryKey === 'constructor' || entryKey === 'prototype') {
        continue;
      }
      const item = parsed[entryKey];
      if (!isPlainRecord(item)) continue;
      if (
        typeof item.name === 'string' &&
        typeof item.content === 'string' &&
        typeof item.language === 'string'
      ) {
        clean[entryKey] = {
          name: item.name,
          content: item.content,
          language: item.language,
          category: item.category === 'packager' ? 'packager' : 'root',
          modifiedAt: typeof item.modifiedAt === 'number' ? item.modifiedAt : Date.now(),
        };
      }
    }
    return clean;
  } catch {
    return fallback;
  }
}

function readArrayStorage<T>(
  key: string,
  fallback: T[],
  guard: (item: unknown) => item is T,
): T[] {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return fallback;
    return parsed.filter(guard);
  } catch {
    return fallback;
  }
}

function readSettingsStorage(key: string, fallback: UserSettingsState): UserSettingsState {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) return fallback;
    const fontSize =
      typeof parsed.fontSize === 'number' && [12, 13, 14, 16].includes(parsed.fontSize)
        ? parsed.fontSize
        : fallback.fontSize;
    return {
      agentPosition:
        parsed.agentPosition === 'rightSidebar' || parsed.agentPosition === 'leftSidebar'
          ? parsed.agentPosition
          : fallback.agentPosition,
      agentAudio: typeof parsed.agentAudio === 'boolean' ? parsed.agentAudio : fallback.agentAudio,
      agentPush: typeof parsed.agentPush === 'boolean' ? parsed.agentPush : fallback.agentPush,
      autoPreview:
        typeof parsed.autoPreview === 'boolean' ? parsed.autoPreview : fallback.autoPreview,
      forwardPorts:
        typeof parsed.forwardPorts === 'string' ? parsed.forwardPorts : fallback.forwardPorts,
      fontSize,
      indentSize: parsed.indentSize === 2 || parsed.indentSize === 4 ? parsed.indentSize : fallback.indentSize,
      wordWrap: typeof parsed.wordWrap === 'boolean' ? parsed.wordWrap : fallback.wordWrap,
      theme: parsed.theme === 'Dark' || parsed.theme === 'Light' ? parsed.theme : fallback.theme,
    };
  } catch {
    return fallback;
  }
}

function readTabsStorage(
  key: string,
  files: Record<string, WorkspaceFile>,
  fallback: OpenTab[],
): OpenTab[] {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return fallback;
    const valid: OpenTab[] = [];
    for (const item of parsed) {
      if (!isPlainRecord(item)) continue;
      if (typeof item.id !== 'string' || typeof item.title !== 'string') continue;
      if (typeof item.pane !== 'string' || !VALID_PANES.has(item.pane as PaneType)) continue;
      const pane = item.pane as PaneType;
      const fileName = typeof item.fileName === 'string' ? item.fileName : undefined;
      if (pane === 'codeEditor' && (!fileName || !hasOwnFile(files, fileName))) {
        continue;
      }
      valid.push({
        id: item.id,
        pane,
        title: item.title,
        fileName,
        timestamp: typeof item.timestamp === 'number' ? item.timestamp : Date.now(),
      });
    }
    return valid.length > 0 ? valid : fallback;
  } catch {
    return fallback;
  }
}

function isSecretEntry(v: unknown): v is SecretEntry {
  return (
    isPlainRecord(v) &&
    typeof v.id === 'string' &&
    typeof v.key === 'string' &&
    typeof v.value === 'string' &&
    typeof v.isConfig === 'boolean'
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
    typeof v.title === 'string' &&
    Array.isArray(v.messages)
  );
}

function isDeploymentRecord(v: unknown): v is DeploymentRecord {
  return (
    isPlainRecord(v) &&
    typeof v.id === 'string' &&
    typeof v.url === 'string' &&
    typeof v.publishedAt === 'number'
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
    typeof v.name === 'string' &&
    typeof v.template === 'string' &&
    typeof v.createdAt === 'number' &&
    typeof v.updatedAt === 'number'
  );
}

function buildInitialLegacyAppRecord(): WorkspaceAppRecord {
  const legacyFiles = readFilesStorage(STORAGE_KEYS.files, DEFAULT_FILES);
  const meta = inferAppMetaFromFiles(legacyFiles);
  let legacyCloudId: string | null = null;
  try {
    legacyCloudId = window.localStorage.getItem(STORAGE_KEYS.cloudWorkspaceId) || null;
  } catch {
    legacyCloudId = null;
  }
  const now = Date.now();
  return {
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
  };
}

function readAppsRegistry(): WorkspaceAppRecord[] {
  const existing = readArrayStorage(APP_REGISTRY_KEY, [], isWorkspaceAppRecord);
  if (existing.length > 0) {
    return existing.map((app) => ({
      ...app,
      description: typeof app.description === 'string' ? app.description : '',
      lastOpenedAt: typeof app.lastOpenedAt === 'number' ? app.lastOpenedAt : app.updatedAt,
      fileCount: typeof app.fileCount === 'number' ? app.fileCount : 0,
      languages: Array.isArray(app.languages)
        ? app.languages.filter((l): l is string => typeof l === 'string')
        : [],
    }));
  }
  const legacy = buildInitialLegacyAppRecord();
  try {
    window.localStorage.setItem(APP_REGISTRY_KEY, JSON.stringify([legacy]));
  } catch {
  }
  return [legacy];
}

function readInitialActiveAppId(apps: WorkspaceAppRecord[]): string {
  try {
    const saved = window.localStorage.getItem(ACTIVE_APP_ID_KEY);
    if (saved && apps.some((a) => a.id === saved)) {
      return saved;
    }
  } catch {
  }
  return apps[0]?.id ?? LEGACY_APP_ID;
}

function readInitialViewMode(): 'home' | 'ide' {
  try {
    const saved = window.localStorage.getItem(VIEW_MODE_KEY);
    if (saved === 'ide') return 'ide';
  } catch {
  }
  return 'home';
}

interface AppSnapshotData {
  files: Record<string, WorkspaceFile>;
  secrets: SecretEntry[];
  workflows: WorkflowItem[];
  chats: ChatSession[];
  deployments: DeploymentRecord[];
  tabs: OpenTab[];
  activeTabId: string;
  cloudWorkspaceId: string | null;
  previewPort: number;
  previewSourceMode: 'live' | 'static';
}

function loadAppSnapshot(appId: string): AppSnapshotData {
  const files = readFilesStorage(getAppStorageKey(appId, 'files'), DEFAULT_FILES);
  const secrets = readArrayStorage(getAppStorageKey(appId, 'secrets'), DEFAULT_SECRETS, isSecretEntry);
  const workflows = readArrayStorage(
    getAppStorageKey(appId, 'workflows'),
    DEFAULT_WORKFLOWS,
    isWorkflowItem,
  );
  const storedChats = readArrayStorage(getAppStorageKey(appId, 'chats'), [], isChatSession);
  const chats = storedChats.length > 0 ? storedChats : [createInitialChat()];
  const deployments = readArrayStorage(
    getAppStorageKey(appId, 'deployments'),
    [],
    isDeploymentRecord,
  );
  const tabs = readTabsStorage(getAppStorageKey(appId, 'tabs'), files, DEFAULT_TABS);
  let activeTabId = tabs[0]?.id ?? 'tab-agent';
  try {
    const rawTab = window.localStorage.getItem(getAppStorageKey(appId, 'activeTabId'));
    const parsed = rawTab ? (JSON.parse(rawTab) as unknown) : null;
    if (typeof parsed === 'string' && tabs.some((t) => t.id === parsed)) {
      activeTabId = parsed;
    }
  } catch {
  }
  let cloudWorkspaceId: string | null = null;
  try {
    cloudWorkspaceId = window.localStorage.getItem(getAppStorageKey(appId, 'cloudWorkspaceId')) || null;
  } catch {
    cloudWorkspaceId = null;
  }
  let previewPort = 3000;
  try {
    const rawPort = window.localStorage.getItem(getAppStorageKey(appId, 'previewPort'));
    const parsedPort = rawPort ? Number.parseInt(rawPort, 10) : 3000;
    if (
      Number.isFinite(parsedPort) &&
      parsedPort > 0 &&
      parsedPort <= 65535 &&
      !NON_HTTP_PREVIEW_PORTS.has(parsedPort)
    ) {
      previewPort = parsedPort;
    }
  } catch {
  }
  let previewSourceMode: 'live' | 'static' = 'live';
  try {
    previewSourceMode =
      window.localStorage.getItem(getAppStorageKey(appId, 'previewMode')) === 'static'
        ? 'static'
        : 'live';
  } catch {
  }
  return {
    files,
    secrets,
    workflows,
    chats,
    deployments,
    tabs,
    activeTabId,
    cloudWorkspaceId,
    previewPort,
    previewSourceMode,
  };
}

function persistAppSnapshotSync(appId: string, snapshot: AppSnapshotData): void {
  try {
    window.localStorage.setItem(getAppStorageKey(appId, 'files'), JSON.stringify(snapshot.files));
    window.localStorage.setItem(
      getAppStorageKey(appId, 'secrets'),
      JSON.stringify(snapshot.secrets),
    );
    window.localStorage.setItem(
      getAppStorageKey(appId, 'workflows'),
      JSON.stringify(snapshot.workflows),
    );
    window.localStorage.setItem(getAppStorageKey(appId, 'chats'), JSON.stringify(snapshot.chats));
    window.localStorage.setItem(
      getAppStorageKey(appId, 'deployments'),
      JSON.stringify(snapshot.deployments),
    );
    window.localStorage.setItem(getAppStorageKey(appId, 'tabs'), JSON.stringify(snapshot.tabs));
    window.localStorage.setItem(
      getAppStorageKey(appId, 'activeTabId'),
      JSON.stringify(snapshot.activeTabId),
    );
    window.localStorage.setItem(
      getAppStorageKey(appId, 'previewPort'),
      String(snapshot.previewPort),
    );
    window.localStorage.setItem(
      getAppStorageKey(appId, 'previewMode'),
      snapshot.previewSourceMode,
    );
    if (snapshot.cloudWorkspaceId) {
      window.localStorage.setItem(
        getAppStorageKey(appId, 'cloudWorkspaceId'),
        snapshot.cloudWorkspaceId,
      );
    } else {
      window.localStorage.removeItem(getAppStorageKey(appId, 'cloudWorkspaceId'));
    }
  } catch {
  }
}

function removeAppStorageKeys(appId: string): void {
  for (const field of APP_SCOPED_FIELDS) {
    try {
      window.localStorage.removeItem(getAppStorageKey(appId, field));
    } catch {
    }
  }
}

function useDebouncedPersist<T>(
  key: string,
  value: T,
  onQuotaError: (msg: string) => void,
  delayMs = 350,
) {
  const latestRef = useRef(value);
  const lastKeyRef = useRef(key);
  const mountedRef = useRef(false);
  latestRef.current = value;

  useEffect(() => {
    if (lastKeyRef.current !== key) {
      lastKeyRef.current = key;
      return;
    }
    if (!mountedRef.current) {
      mountedRef.current = true;
      return;
    }

    const writeNow = () => {
      try {
        window.localStorage.setItem(key, JSON.stringify(latestRef.current));
      } catch (err) {
        const msg =
          err instanceof DOMException && err.name === 'QuotaExceededError'
            ? 'A böngésző tárhelykvótája betelt; a legutóbbi módosítások újratöltés után elveszhetnek.'
            : 'Nem sikerült menteni a munkaterület módosításait a böngésző tárhelyébe.';
        onQuotaError(msg);
      }
    };

    const timer = window.setTimeout(writeNow, delayMs);
    const onUnload = () => {
      window.clearTimeout(timer);
      writeNow();
    };
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('beforeunload', onUnload);
    };
  }, [key, value, delayMs, onQuotaError]);
}

function playNotificationChime() {
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(660, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.12);
    gain.gain.setValueAtTime(0.05, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.18);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.19);
    osc.onended = () => {
      void ctx.close().catch(() => undefined);
    };
  } catch {
  }
}

function createInitialChat(): ChatSession {
  const ts = Date.now();
  return {
    id: `chat-${ts}`,
    title: 'Új ügynök-munkamenet',
    messages: [],
    createdAt: ts,
    updatedAt: ts,
  };
}

const TOOL_NAV_ITEMS: { pane: PaneType; label: string; icon: string }[] = [
  { pane: 'agent', label: 'Ügynök', icon: ICONS.aiSparkle },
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

export default function App() {
  const isDesktop = useIsDesktop();
  const [storageWarning, setStorageWarning] = useState<string>('');
  const handleStorageError = useCallback((msg: string) => setStorageWarning(msg), []);

  const [apps, setApps] = useState<WorkspaceAppRecord[]>(() => readAppsRegistry());
  const [activeAppId, setActiveAppId] = useState<string>(() =>
    readInitialActiveAppId(readAppsRegistry()),
  );
  const [viewMode, setViewMode] = useState<'home' | 'ide'>(() => readInitialViewMode());
  const initialSnapshotRef = useRef<AppSnapshotData | null>(null);
  if (!initialSnapshotRef.current) {
    initialSnapshotRef.current = loadAppSnapshot(activeAppId);
  }
  const initialSnapshot = initialSnapshotRef.current;

  const [files, setFiles] = useState<Record<string, WorkspaceFile>>(
    () => initialSnapshot.files,
  );
  const [secrets, setSecrets] = useState<SecretEntry[]>(() => initialSnapshot.secrets);
  const [settings, setSettings] = useState<UserSettingsState>(() =>
    readSettingsStorage(STORAGE_KEYS.settings, DEFAULT_SETTINGS),
  );
  const [workflows, setWorkflows] = useState<WorkflowItem[]>(() => initialSnapshot.workflows);
  const [chats, setChats] = useState<ChatSession[]>(() => initialSnapshot.chats);
  const [deployments, setDeployments] = useState<DeploymentRecord[]>(
    () => initialSnapshot.deployments,
  );
  const [sshKeys, setSshKeys] = useState<SshKeyRecord[]>(() =>
    readArrayStorage(STORAGE_KEYS.sshKeys, [], isSshKeyRecord),
  );

  const [tabs, setTabs] = useState<OpenTab[]>(() => initialSnapshot.tabs);
  const [activeTabId, setActiveTabId] = useState<string>(() => initialSnapshot.activeTabId);
  const [activeFileName, setActiveFileName] = useState<string>(() =>
    hasOwnFile(initialSnapshot.files, 'index.html')
      ? 'index.html'
      : (Object.keys(initialSnapshot.files)[0] ?? ''),
  );
  const [revealNonce, setRevealNonce] = useState<number>(0);
  const tabButtonRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [previewRevision, setPreviewRevision] = useState<number>(1);
  const [committedPreviewFiles, setCommittedPreviewFiles] = useState<Record<string, WorkspaceFile>>(
    () => initialSnapshot.files,
  );
  const [pipActive, setPipActive] = useState<boolean>(false);
  const [shellLines, setShellLines] = useState<string[]>([
    'Munkaterület terminál készen áll. Írd be a „help” parancsot az elérhető parancsokhoz.',
  ]);

  const [e2bConfigured, setE2bConfigured] = useState<boolean | null>(null);
  const [workspaceId, setWorkspaceId] = useState<string | null>(
    () => initialSnapshot.cloudWorkspaceId,
  );
  const [sandboxId, setSandboxId] = useState<string | null>(null);
  const [sandboxStatus, setSandboxStatus] = useState<
    'checking' | 'unconfigured' | 'connecting' | 'ready' | 'error'
  >('checking');
  const [isRunningScript, setIsRunningScript] = useState<boolean>(false);
  const autoInstallRef = useRef<{
    signature: string;
    attemptedSignature: string;
    busy: boolean;
    queued: boolean;
    inFlight: Promise<void> | null;
  }>({
    signature: '',
    attemptedSignature: '',
    busy: false,
    queued: false,
    inFlight: null,
  });
  const [autoInstallBanner, setAutoInstallBanner] = useState<{
    status: 'idle' | 'installing' | 'done' | 'error';
    message: string;
  }>({ status: 'idle', message: '' });
  const autoInstallClearTimerRef = useRef<number | null>(null);
  const [shellTabRequest, setShellTabRequest] = useState<{
    tab: 'terminal' | 'console';
    nonce: number;
  }>({ tab: 'terminal', nonce: 0 });
  const connectWorkspaceRef = useRef<
    ((targetId?: string, forceNew?: boolean, silent?: boolean) => Promise<boolean>) | null
  >(null);
  const runSocketRef = useRef<WebSocket | null>(null);
  const [workspaceError, setWorkspaceError] = useState<string>('');
  const [savedPackageManifest, setSavedPackageManifest] =
    useState<PersistedPackageManifest | null>(null);
  const editorViewStateRef = useRef<{
    cursorByFile: Record<string, { start: number; end: number }>;
    scrollByFile: Record<string, number>;
  }>({ cursorByFile: {}, scrollByFile: {} });
  const appsRef = useRef<WorkspaceAppRecord[]>(apps);
  appsRef.current = apps;
  const [previewPort, setPreviewPort] = useState<number>(() => initialSnapshot.previewPort);
  const [previewSourceMode, setPreviewSourceMode] = useState<'live' | 'static'>(
    () => initialSnapshot.previewSourceMode,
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

  const pendingWritesRef = useRef<Map<string, { timer: number; content: string }>>(
    new Map(),
  );
  const activeAppIdRef = useRef(activeAppId);
  activeAppIdRef.current = activeAppId;
  const viewModeRef = useRef(viewMode);
  viewModeRef.current = viewMode;
  const filesRef = useRef(files);
  filesRef.current = files;
  const secretsRef = useRef(secrets);
  secretsRef.current = secrets;
  const workspaceIdRef = useRef(workspaceId);
  workspaceIdRef.current = workspaceId;
  const e2bConfiguredRef = useRef(e2bConfigured);
  e2bConfiguredRef.current = e2bConfigured;
  const sandboxStatusRef = useRef(sandboxStatus);
  sandboxStatusRef.current = sandboxStatus;

  const [activeChatId, setActiveChatId] = useState<string>(() => initialSnapshot.chats[0]?.id ?? '');
  const [agentMode, setAgentMode] = useState<'Build' | 'Plan'>('Build');
  const [fastMode, setFastMode] = useState<boolean>(false);
  const [sendingChatIds, setSendingChatIds] = useState<Record<string, boolean>>({});
  const abortControllersRef = useRef<Record<string, AbortController>>({});

  const [showFileDrawer, setShowFileDrawer] = useState<boolean>(false);
  const [showCommandPalette, setShowCommandPalette] = useState<boolean>(false);
  const [showAppSwitcher, setShowAppSwitcher] = useState<boolean>(false);
  const [showChatsDrawer, setShowChatsDrawer] = useState<boolean>(false);
  const [quickActionDrawer, setQuickActionDrawer] = useState<QuickActionId | null>(null);

  useDebouncedPersist(APP_REGISTRY_KEY, apps, handleStorageError);
  useDebouncedPersist(getAppStorageKey(activeAppId, 'files'), files, handleStorageError);
  useDebouncedPersist(getAppStorageKey(activeAppId, 'secrets'), secrets, handleStorageError);
  useDebouncedPersist(STORAGE_KEYS.settings, settings, handleStorageError);
  useDebouncedPersist(getAppStorageKey(activeAppId, 'workflows'), workflows, handleStorageError);
  useDebouncedPersist(getAppStorageKey(activeAppId, 'chats'), chats, handleStorageError);
  useDebouncedPersist(getAppStorageKey(activeAppId, 'deployments'), deployments, handleStorageError);
  useDebouncedPersist(STORAGE_KEYS.sshKeys, sshKeys, handleStorageError);
  useDebouncedPersist(getAppStorageKey(activeAppId, 'tabs'), tabs, handleStorageError);
  useDebouncedPersist(getAppStorageKey(activeAppId, 'activeTabId'), activeTabId, handleStorageError);

  useEffect(() => {
    try {
      window.localStorage.setItem(ACTIVE_APP_ID_KEY, activeAppId);
    } catch {
    }
  }, [activeAppId]);

  useEffect(() => {
    try {
      window.localStorage.setItem(VIEW_MODE_KEY, viewMode);
    } catch {
    }
  }, [viewMode]);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', settings.theme === 'Dark');
  }, [settings.theme]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        getAppStorageKey(activeAppId, 'previewPort'),
        String(previewPort),
      );
    } catch {
    }
  }, [activeAppId, previewPort]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        getAppStorageKey(activeAppId, 'previewMode'),
        previewSourceMode,
      );
    } catch {
    }
  }, [activeAppId, previewSourceMode]);

  useEffect(() => {
    const fileCount = Object.keys(files).length;
    const languages = extractLanguagesFromFiles(files);
    setApps((prev) =>
      prev.map((app) => {
        if (app.id !== activeAppId) return app;
        const langsSame =
          app.languages.length === languages.length &&
          app.languages.every((l, idx) => l === languages[idx]);
        if (
          app.fileCount === fileCount &&
          langsSame &&
          (app.cloudWorkspaceId ?? null) === (workspaceId ?? null)
        ) {
          return app;
        }
        return {
          ...app,
          fileCount,
          languages,
          cloudWorkspaceId: workspaceId,
          updatedAt: Date.now(),
        };
      }),
    );
  }, [activeAppId, files, workspaceId]);

  const previewPortRef = useRef(previewPort);
  previewPortRef.current = previewPort;

  const flushPendingRemoteWrites = useCallback(async (keepalive = false): Promise<void> => {
    const activeWsId = workspaceIdRef.current;
    const entries = Array.from(pendingWritesRef.current.entries());
    pendingWritesRef.current.clear();
    const jobs: Promise<unknown>[] = [];
    for (const [fileName, pending] of entries) {
      window.clearTimeout(pending.timer);
      if (activeWsId) {
        jobs.push(
          writeRemoteFile(
            activeWsId,
            toRemoteWorkspacePath(fileName),
            pending.content,
            keepalive,
          ).catch(() => undefined),
        );
      }
    }
    if (jobs.length > 0) await Promise.allSettled(jobs);
  }, []);

  useEffect(() => {
    const onUnload = () => {
      void flushPendingRemoteWrites(true);
    };
    window.addEventListener('pagehide', onUnload);
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.removeEventListener('pagehide', onUnload);
      window.removeEventListener('beforeunload', onUnload);
    };
  }, [flushPendingRemoteWrites]);

  const syncRemoteWorkspaceFiles = useCallback(async (wsId: string) => {
    await flushPendingRemoteWrites(false);
    const entries = await listRemoteFiles(wsId, REMOTE_WORKSPACE_ROOT, true);
    const candidates = entries
      .filter((e) => !e.is_directory && !shouldSkipRemoteSync(e.path, e.size))
      .slice(0, 80);

    if (candidates.length === 0) {
      const localEntries = Object.values(filesRef.current);
      if (localEntries.length > 0) {
        await Promise.allSettled(
          localEntries.map((f) =>
            writeRemoteFile(wsId, toRemoteWorkspacePath(f.name), f.content),
          ),
        );
      }
      return;
    }

    const synced: Record<string, WorkspaceFile> = {};
    const batchSize = 8;
    for (let i = 0; i < candidates.length; i += batchSize) {
      const batch = candidates.slice(i, i + batchSize);
      const results = await Promise.allSettled(
        batch.map(async (entry) => {
          const data = await readRemoteFile(wsId, entry.path);
          const relName = fromRemoteWorkspacePath(data.path);
          return {
            name: relName,
            content: data.content,
            language: getLanguageForFile(relName),
            category: getFileCategory(relName),
            modifiedAt: Date.now(),
          } satisfies WorkspaceFile;
        }),
      );
      for (const item of results) {
        if (item.status === 'fulfilled' && item.value.name) {
          synced[item.value.name] = item.value;
        }
      }
    }

    if (Object.keys(synced).length > 0) {
      setFiles(synced);
      setCommittedPreviewFiles(synced);
      setActiveFileName((prev) =>
        hasOwnFile(synced, prev)
          ? prev
          : hasOwnFile(synced, 'index.html')
            ? 'index.html'
            : hasOwnFile(synced, 'README.md')
              ? 'README.md'
              : (Object.keys(synced)[0] ?? ''),
      );
    }
  }, [flushPendingRemoteWrites]);

  const refreshPreviewInfo = useCallback(async (wsId: string, port: number) => {
    try {
      const info = await fetchWorkspacePreview(wsId, port);
      setLivePreviewInfo({
        url: info.url,
        proxyUrl: info.proxy_url ?? `/preview-proxy/${encodeURIComponent(wsId)}/${port}/`,
      });
    } catch {
    }
  }, []);

  const scanWorkspacePorts = useCallback(
    async (wsId: string) => {
      try {
        const res = await fetchOpenWorkspacePorts(wsId);
        const webPorts = res.ports.filter((p) => !NON_HTTP_PREVIEW_PORTS.has(p));
        setOpenPorts(webPorts);
        if (
          settings.forwardPorts === 'automatic' &&
          webPorts.length > 0 &&
          (!webPorts.includes(previewPort) || NON_HTTP_PREVIEW_PORTS.has(previewPort))
        ) {
          const preferred =
            webPorts.find(
              (p) => p === 5173 || p === 3000 || p === 8000 || p === 8080 || p === 4173 || p === 5000,
            ) ?? webPorts[0]!;
          setPreviewPort(preferred);
        } else if (NON_HTTP_PREVIEW_PORTS.has(previewPort)) {
          setPreviewPort(3000);
        }
      } catch {
      }
    },
    [previewPort, settings.forwardPorts],
  );

  const refreshRuntimes = useCallback(async (wsId: string) => {
    setRuntimesLoading(true);
    try {
      const res = await fetchWorkspaceRuntimes(wsId);
      setRuntimes(res.runtimes);
      setUvInstalled(Boolean(res.uvInstalled));
      setNixInstalled(Boolean(res.nixInstalled));
      setPythonVersions(Array.isArray(res.pythonVersions) ? res.pythonVersions : []);
      setNixPackages(Array.isArray(res.nixPackages) ? res.nixPackages : []);
    } catch {
    } finally {
      setRuntimesLoading(false);
    }
  }, []);

  const ensureDefaultMainPy = useCallback(async (wsId: string): Promise<void> => {
    if (hasOwnFile(filesRef.current, 'main.py')) return;
    const existing = await readRemoteFile(`${wsId}`, `${REMOTE_WORKSPACE_ROOT}/main.py`)
      .then((res) => res.content)
      .catch(() => null);
    const content = existing && existing.trim().length > 0 ? existing : DEFAULT_MAIN_PY;
    if (!hasOwnFile(filesRef.current, 'main.py')) {
      const mainFile: WorkspaceFile = {
        name: 'main.py',
        content,
        language: getLanguageForFile('main.py'),
        category: getFileCategory('main.py'),
        modifiedAt: Date.now(),
      };
      setFiles((prev) => (hasOwnFile(prev, 'main.py') ? prev : { ...prev, 'main.py': mainFile }));
    }
    if (existing === null) {
      await writeRemoteFile(wsId, `${REMOTE_WORKSPACE_ROOT}/main.py`, content).catch(
        () => undefined,
      );
    }
  }, []);

  const connectWorkspace = useCallback(
    async (targetId?: string, forceNew = false, silent = false): Promise<boolean> => {
      if (!silent) {
        setSandboxStatus('connecting');
      }
      if (!silent) setWorkspaceError('');
      try {
        const currentApp = activeAppIdRef.current;
        const appLabel = appsRef.current.find((a) => a.id === currentApp)?.name;
        const session = await createOrConnectWorkspace(
          forceNew
            ? { app_id: currentApp, label: appLabel }
            : targetId
              ? { workspace_id: targetId, app_id: currentApp, label: appLabel }
              : { app_id: currentApp, label: appLabel },
        );
        setWorkspaceId(session.workspace_id);
        setSandboxId(session.sandbox_id ?? null);
        setSandboxStatus('ready');
        setPtyReconnectNonce((n) => n + 1);
        try {
          window.localStorage.setItem(
            getAppStorageKey(currentApp, 'cloudWorkspaceId'),
            session.workspace_id,
          );
        } catch {
        }
        setApps((prev) =>
          prev.map((a) =>
            a.id === currentApp
              ? { ...a, cloudWorkspaceId: session.workspace_id, updatedAt: Date.now() }
              : a,
          ),
        );

        if (session.packages) {
          setSavedPackageManifest(session.packages);
        }
        if (session.restored && session.editor_state) {
          const st = session.editor_state;
          if (st.cursorByFile) {
            editorViewStateRef.current.cursorByFile = { ...st.cursorByFile };
          }
          if (st.scrollByFile) {
            editorViewStateRef.current.scrollByFile = { ...st.scrollByFile };
          }
          if (Array.isArray(st.tabs) && st.tabs.length > 0) {
            const restoredTabs: OpenTab[] = st.tabs
              .filter((t) => Boolean(t.id))
              .map((t) => ({
                id: t.id,
                pane: t.type as PaneType,
                title: t.title || t.fileName || PANE_TITLES[t.type as PaneType] || t.type,
                fileName: t.fileName,
                timestamp: Date.now(),
              }));
            if (restoredTabs.length > 0) {
              setTabs(restoredTabs);
              if (st.activeTabId && restoredTabs.some((t) => t.id === st.activeTabId)) {
                setActiveTabId(st.activeTabId);
              }
            }
          }
          if (st.activeFileName) {
            setActiveFileName(st.activeFileName);
          }
          if (st.previewPort && !NON_HTTP_PREVIEW_PORTS.has(st.previewPort)) {
            setPreviewPort(st.previewPort);
          }
          if (st.previewSourceMode === 'live' || st.previewSourceMode === 'static') {
            setPreviewSourceMode(st.previewSourceMode);
          }
        }

        await syncRemoteWorkspaceFiles(session.workspace_id);
        if (Object.keys(filesRef.current).length === 0) {
          await ensureDefaultMainPy(session.workspace_id);
        }
        if (secretsRef.current.length > 0 && !session.restored) {
          await writeRemoteFile(
            session.workspace_id,
            `${REMOTE_WORKSPACE_ROOT}/.env`,
            formatSecretsEnv(secretsRef.current),
          ).catch(() => undefined);
        }
        await refreshPreviewInfo(session.workspace_id, previewPortRef.current);
        await scanWorkspacePorts(session.workspace_id);
        await refreshRuntimes(session.workspace_id);
        await fetchWorkspaceDeployments(session.workspace_id)
          .then((res) => setDeployments(res.deployments))
          .catch(() => undefined);
        return true;
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : 'Nem sikerült csatlakozni az E2B munkaterülethez.';
        if (!silent) {
          setWorkspaceError(msg);
          setSandboxStatus('error');
        }
        return false;
      }
    },
    [
      ensureDefaultMainPy,
      refreshPreviewInfo,
      refreshRuntimes,
      scanWorkspacePorts,
      syncRemoteWorkspaceFiles,
    ],
  );
  connectWorkspaceRef.current = connectWorkspace;

  const buildPersistedEditorState = useCallback((): PersistedEditorState => {
    return {
      tabs: tabs.map((t) => ({
        id: t.id,
        type: t.pane,
        fileName: t.fileName,
        title: t.title,
      })),
      activeTabId,
      activeFileName,
      previewPort,
      previewSourceMode,
      cursorByFile: editorViewStateRef.current.cursorByFile,
      scrollByFile: editorViewStateRef.current.scrollByFile,
      updatedAt: Date.now(),
    };
  }, [tabs, activeTabId, activeFileName, previewPort, previewSourceMode]);

  const buildPersistedEditorStateRef = useRef(buildPersistedEditorState);
  buildPersistedEditorStateRef.current = buildPersistedEditorState;

  useEffect(() => {
    if (!workspaceId || sandboxStatus !== 'ready') return;
    const timer = window.setTimeout(() => {
      const currentApp = activeAppIdRef.current;
      const appLabel = appsRef.current.find((a) => a.id === currentApp)?.name;
      void saveWorkspaceEditorState(workspaceId, {
        app_id: currentApp,
        label: appLabel,
        editor_state: buildPersistedEditorStateRef.current(),
      }).catch(() => undefined);
    }, 900);
    return () => window.clearTimeout(timer);
  }, [
    workspaceId,
    sandboxStatus,
    tabs,
    activeTabId,
    activeFileName,
    previewPort,
    previewSourceMode,
  ]);

  useEffect(() => {
    const flushState = () => {
      const wsId = workspaceIdRef.current;
      if (!wsId) return;
      const currentApp = activeAppIdRef.current;
      const appLabel = appsRef.current.find((a) => a.id === currentApp)?.name;
      void saveWorkspaceEditorState(
        wsId,
        {
          app_id: currentApp,
          label: appLabel,
          editor_state: buildPersistedEditorStateRef.current(),
        },
        { keepalive: true },
      ).catch(() => undefined);
    };
    window.addEventListener('pagehide', flushState);
    return () => window.removeEventListener('pagehide', flushState);
  }, []);

  const handleTerminateWorkspace = useCallback(async () => {
    if (!workspaceId) return;
    for (const pending of pendingWritesRef.current.values()) {
      window.clearTimeout(pending.timer);
    }
    pendingWritesRef.current.clear();
    setWorkspaceError('');
    try {
      await terminateWorkspaceSession(workspaceId);
      const currentApp = activeAppIdRef.current;
      try {
        window.localStorage.removeItem(getAppStorageKey(currentApp, 'cloudWorkspaceId'));
      } catch {
      }
      setApps((prev) =>
        prev.map((a) => (a.id === currentApp ? { ...a, cloudWorkspaceId: null } : a)),
      );
      setWorkspaceId(null);
      setSandboxId(null);
      setLivePreviewInfo(null);
      setOpenPorts([]);
      setRuntimes([]);
      setUvInstalled(false);
      setNixInstalled(false);
      setPythonVersions([]);
      setNixPackages([]);
      setSandboxStatus(e2bConfigured ? 'checking' : 'unconfigured');
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : 'Nem sikerült leállítani a sandboxot.');
    }
  }, [e2bConfigured, workspaceId]);

  const handleRefreshRuntimes = useCallback(() => {
    if (workspaceId) {
      void refreshRuntimes(workspaceId);
    }
  }, [refreshRuntimes, workspaceId]);

  const handleInstallRuntime = useCallback(
    async (runtimeId: string) => {
      if (!workspaceId) {
        throw new Error('Előbb indíts el vagy csatlakoztass egy sandboxot.');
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
        throw new Error('Előbb indíts el vagy csatlakoztass egy sandboxot.');
      }
      await flushPendingRemoteWrites(false);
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
        throw new Error('Előbb indíts el vagy csatlakoztass egy sandboxot.');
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
        throw new Error('Előbb indíts el vagy csatlakoztass egy sandboxot.');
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
        throw new Error('Előbb indíts el vagy csatlakoztass egy sandboxot.');
      }
      return searchNixPackagesRemote(workspaceId, query);
    },
    [workspaceId],
  );

  useEffect(() => {
    let cancelled = false;
    const initCloudWorkspace = async () => {
      try {
        const cfg = await fetchWorkspaceConfig();
        if (cancelled) return;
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
        await connectWorkspace(savedId);
      } catch (err) {
        if (!cancelled) {
          setE2bConfigured(false);
          setSandboxStatus('error');
          setWorkspaceError(
            err instanceof Error ? err.message : 'A munkaterület háttérszolgáltatás ellenőrzése sikertelen.',
          );
        }
      }
    };
    void initCloudWorkspace();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!workspaceId || sandboxStatus !== 'ready') return;
    void refreshPreviewInfo(workspaceId, previewPort);
  }, [workspaceId, sandboxStatus, previewPort, refreshPreviewInfo]);

  useEffect(() => {
    if (!workspaceId) return;
    let lastPing = 0;
    let inFlight = false;
    const keepAlive = () => {
      if (document.visibilityState === 'hidden') return;
      if (inFlight) return;
      const now = Date.now();
      if (now - lastPing < 10_000) return;
      lastPing = now;
      inFlight = true;
      void fetchWorkspaceStatus(workspaceId)
        .then((res) => {
          const normalized = String(res.status || '').toLowerCase();
          if (normalized === 'paused' || normalized === 'starting') {
            void connectWorkspaceRef.current?.(workspaceId, false, true);
          }
        })
        .catch(() => {
        })
        .finally(() => {
          inFlight = false;
        });
    };
    document.addEventListener('visibilitychange', keepAlive);
    window.addEventListener('pageshow', keepAlive);
    window.addEventListener('online', keepAlive);
    window.addEventListener('focus', keepAlive);
    return () => {
      document.removeEventListener('visibilitychange', keepAlive);
      window.removeEventListener('pageshow', keepAlive);
      window.removeEventListener('online', keepAlive);
      window.removeEventListener('focus', keepAlive);
    };
  }, [workspaceId]);

  const previewAssetSignature = useMemo(
    () =>
      Object.keys(files)
        .filter((name) => isPreviewAssetFile(name))
        .sort()
        .map((name) => `${name}:${files[name]?.modifiedAt ?? 0}`)
        .join('|'),
    [files],
  );
  const lastPreviewSignatureRef = useRef(previewAssetSignature);

  useEffect(() => {
    if (!settings.autoPreview || !isRunning) return;
    if (previewAssetSignature === lastPreviewSignatureRef.current) return;

    const timer = window.setTimeout(() => {
      lastPreviewSignatureRef.current = previewAssetSignature;
      setCommittedPreviewFiles(files);
      setPreviewRevision((r) => r + 1);
    }, 350);

    return () => window.clearTimeout(timer);
  }, [files, isRunning, previewAssetSignature, settings.autoPreview]);

  useEffect(() => {
    tabButtonRefs.current[activeTabId]?.scrollIntoView({
      behavior: 'smooth',
      block: 'nearest',
      inline: 'nearest',
    });
  }, [activeTabId]);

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
        setShellLines((prev) => [...prev.slice(-140), `${prefix} ${data.text}`]);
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

  useEffect(() => {
    if (
      !workspaceId ||
      sandboxStatus !== 'ready' ||
      (!isRunning && !isRunningScript && activeTab?.pane !== 'preview' && !pipActive)
    ) {
      return;
    }
    const timer = window.setInterval(() => {
      void scanWorkspacePorts(workspaceId);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [activeTab?.pane, isRunning, isRunningScript, pipActive, sandboxStatus, scanWorkspacePorts, workspaceId]);

  const pythonImportsInfo = useMemo(() => {
    const pyFiles: Record<string, WorkspaceFile> = {};
    let hasPython = false;
    for (const [name, file] of Object.entries(files)) {
      if (name.endsWith('.py')) {
        pyFiles[name] = file;
        hasPython = true;
      }
    }
    if (!hasPython) {
      return { packages: [] as string[], directories: [] as string[], signature: '' };
    }
    const scan = scanWorkspacePythonImports(pyFiles);
    const sortedPkgs = [...scan.packages].sort((a, b) => a.localeCompare(b));
    const sortedDirs = [...scan.directories].sort((a, b) => a.localeCompare(b));
    return {
      packages: sortedPkgs,
      directories: sortedDirs,
      signature:
        sortedPkgs.length > 0 || sortedDirs.length > 0
          ? `${sortedPkgs.join(',')}||${sortedDirs.join(',')}`
          : '',
    };
  }, [files]);

  const runBackgroundPythonAutoInstall = useCallback(
    async (wsId: string, forceRetry = false): Promise<void> => {
      const currentFiles = filesRef.current;
      const pyFiles: Record<string, WorkspaceFile> = {};
      let hasPython = false;
      for (const [name, file] of Object.entries(currentFiles)) {
        if (name.endsWith('.py')) {
          pyFiles[name] = file;
          hasPython = true;
        }
      }
      if (!hasPython) return;

      const scan = scanWorkspacePythonImports(pyFiles);
      const sortedPkgs = [...scan.packages].sort((a, b) => a.localeCompare(b));
      const sortedDirs = [...scan.directories].sort((a, b) => a.localeCompare(b));
      const signature =
        sortedPkgs.length > 0 || sortedDirs.length > 0
          ? `${sortedPkgs.join(',')}||${sortedDirs.join(',')}`
          : '';
      if (!signature) return;
      if (autoInstallRef.current.signature === signature) return;
      if (!forceRetry && autoInstallRef.current.attemptedSignature === signature) return;
      if (autoInstallRef.current.busy) {
        autoInstallRef.current.queued = true;
        if (forceRetry && autoInstallRef.current.inFlight) {
          await autoInstallRef.current.inFlight;
          if (autoInstallRef.current.signature === signature) return;
        } else {
          return;
        }
      }

      if (autoInstallClearTimerRef.current !== null) {
        window.clearTimeout(autoInstallClearTimerRef.current);
        autoInstallClearTimerRef.current = null;
      }

      autoInstallRef.current.busy = true;
      autoInstallRef.current.attemptedSignature = signature;

      const previewLabel = sortedPkgs.slice(0, 5).join(', ');
      const extraCount = sortedPkgs.length > 5 ? ` +${sortedPkgs.length - 5}` : '';
      if (sortedPkgs.length > 0) {
        setAutoInstallBanner({
          status: 'installing',
          message: `Python csomagok automatikus ellenőrzése / telepítése: ${previewLabel}${extraCount}`,
        });
      }

      const task = (async () => {
        try {
          const res = await autoInstallWorkspaceImports(wsId, currentFiles);
          if (res.installedPackages.length > 0) {
            const installedList = res.installedPackages.join(', ');
            setShellLines((prev) =>
              [...prev, `Automatikusan telepített Python csomagok: ${installedList}`].slice(-200),
            );
            setAutoInstallBanner({
              status: 'done',
              message: `Automatikusan telepítve: ${installedList}`,
            });
            autoInstallClearTimerRef.current = window.setTimeout(() => {
              setAutoInstallBanner({ status: 'idle', message: '' });
              autoInstallClearTimerRef.current = null;
            }, 4500);
            void createPackageSnapshot(wsId)
              .then((snap) => setSavedPackageManifest(snap.manifest))
              .catch(() => undefined);
          } else if (res.failedPackages.length === 0) {
            setAutoInstallBanner({ status: 'idle', message: '' });
          }

          if (res.failedPackages.length > 0) {
            const failedList = res.failedPackages.join(', ');
            setShellLines((prev) =>
              [...prev, `Sikertelen automatikus Python csomagtelepítés: ${failedList}`].slice(-200),
            );
            setAutoInstallBanner({
              status: 'error',
              message: `Nem sikerült telepíteni: ${failedList}`,
            });
            autoInstallClearTimerRef.current = window.setTimeout(() => {
              setAutoInstallBanner({ status: 'idle', message: '' });
              autoInstallClearTimerRef.current = null;
            }, 6000);
          } else {
            autoInstallRef.current.signature = signature;
          }
        } catch {
          setAutoInstallBanner({
            status: 'error',
            message: 'A háttérben futó Python csomagtelepítés megszakadt.',
          });
          autoInstallClearTimerRef.current = window.setTimeout(() => {
            setAutoInstallBanner({ status: 'idle', message: '' });
            autoInstallClearTimerRef.current = null;
          }, 5000);
        } finally {
          autoInstallRef.current.busy = false;
          autoInstallRef.current.inFlight = null;
          if (autoInstallRef.current.queued) {
            autoInstallRef.current.queued = false;
            void runBackgroundPythonAutoInstall(wsId, false);
          }
        }
      })();
      autoInstallRef.current.inFlight = task;
      await task;
    },
    [],
  );

  useEffect(() => {
    if (!workspaceId || sandboxStatus !== 'ready') return;
    if (!pythonImportsInfo.signature) return;
    if (pythonImportsInfo.signature === autoInstallRef.current.signature) return;
    if (pythonImportsInfo.signature === autoInstallRef.current.attemptedSignature) return;

    const timer = window.setTimeout(() => {
      void runBackgroundPythonAutoInstall(workspaceId, false);
    }, 900);
    return () => window.clearTimeout(timer);
  }, [
    workspaceId,
    sandboxStatus,
    pythonImportsInfo.signature,
    runBackgroundPythonAutoInstall,
  ]);

  useEffect(() => {
    return () => {
      if (autoInstallClearTimerRef.current !== null) {
        window.clearTimeout(autoInstallClearTimerRef.current);
      }
    };
  }, []);

  const fallbackChatRef = useRef<ChatSession | null>(null);
  if (!fallbackChatRef.current) {
    fallbackChatRef.current = createInitialChat();
  }

  const activeChat = useMemo(
    () => chats.find((c) => c.id === activeChatId) ?? chats[0] ?? fallbackChatRef.current!,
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

  const openPane = useCallback((pane: PaneType, fileName?: string) => {
    const id = pane === 'codeEditor' && fileName ? `tab-file-${fileName}` : `tab-${pane}`;
    const title = pane === 'codeEditor' && fileName ? fileName : PANE_TITLES[pane];
    if (pane === 'codeEditor' && fileName) {
      setActiveFileName(fileName);
    }
    setTabs((prev) => {
      if (prev.some((t) => t.id === id)) return prev;
      return [...prev, { id, pane, title, fileName, timestamp: Date.now() }];
    });
    setActiveTabId(id);
  }, []);

  const openFile = useCallback(
    (fileName: string) => {
      if (!hasOwnFile(files, fileName)) return;
      openPane('codeEditor', fileName);
      setShowFileDrawer(false);
    },
    [files, openPane],
  );

  const closeTab = useCallback(
    (tabId: string) => {
      if (tabs.length <= 1) return;
      const closedIdx = tabs.findIndex((t) => t.id === tabId);
      if (closedIdx === -1) return;
      const remaining = tabs.filter((t) => t.id !== tabId);
      setTabs(remaining);
      if (activeTabId === tabId) {
        const next = remaining[Math.min(closedIdx, remaining.length - 1)] ?? remaining[0];
        if (next) {
          setActiveTabId(next.id);
          if (next.fileName) setActiveFileName(next.fileName);
        }
      }
    },
    [activeTabId, tabs],
  );

  const runSessionRef = useRef<{
    workspaceId: string;
    command: string;
    socket: WebSocket | null;
    retryTimer: number | null;
    retries: number;
    exited: boolean;
    stopping: boolean;
    lineBuffer: string;
    receivedChars: number;
    opened: boolean;
  } | null>(null);

  const appendRunOutput = useCallback((chunk: string): void => {
    const session = runSessionRef.current;
    if (!session) return;
    session.lineBuffer += chunk;
    const parts = session.lineBuffer.split(/\r?\n/);
    session.lineBuffer = parts.pop() ?? '';
    const complete = parts.filter((line) => line.length > 0);
    if (complete.length === 0) return;
    setShellLines((prev) => [...prev, ...complete].slice(-200));
  }, []);

  const openRunSocket = useCallback((wsId: string): void => {
    const session = runSessionRef.current;
    if (!session || session.workspaceId !== wsId) return;
    if (session.retryTimer !== null) {
      window.clearTimeout(session.retryTimer);
      session.retryTimer = null;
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
    const ws = new WebSocket(buildWorkspaceWsUrl(wsId, 'run'));
    session.socket = ws;
    runSocketRef.current = ws;
    ws.onopen = () => {
      if (runSessionRef.current !== session) return;
      session.retries = 0;
      if (!session.opened) {
        session.opened = true;
        ws.send(JSON.stringify({ command: session.command, offset: 0 }));
        return;
      }
      ws.send(JSON.stringify({ type: 'attach', offset: session.receivedChars }));
    };
    ws.onmessage = (event) => {
      if (runSessionRef.current !== session) return;
      try {
        const msg = JSON.parse(String(event.data)) as {
          type?: string;
          data?: string;
          code?: number;
          cursor?: number;
        };
        if (
          (msg.type === 'stdout' || msg.type === 'stderr') &&
          typeof msg.data === 'string'
        ) {
          appendRunOutput(msg.data);
          const urlMatch = msg.data.match(
            /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{2,5})/i,
          );
          if (urlMatch && urlMatch[1]) {
            const detectedPort = Number.parseInt(urlMatch[1], 10);
            if (
              Number.isFinite(detectedPort) &&
              detectedPort > 0 &&
              detectedPort <= 65535 &&
              !NON_HTTP_PREVIEW_PORTS.has(detectedPort)
            ) {
              setPreviewPort(detectedPort);
              void scanWorkspacePorts(wsId);
            }
          }
        }
        if (typeof msg.cursor === 'number' && Number.isFinite(msg.cursor)) {
          session.receivedChars = msg.cursor;
        } else if (
          (msg.type === 'stdout' || msg.type === 'stderr') &&
          typeof msg.data === 'string'
        ) {
          session.receivedChars += msg.data.length;
        }
        if (msg.type === 'exit') {
          session.exited = true;
          const code = typeof msg.code === 'number' ? msg.code : 0;
          if (session.lineBuffer.trim().length > 0) {
            const tail = session.lineBuffer;
            session.lineBuffer = '';
            setShellLines((prev) => [...prev, tail].slice(-200));
          }
          if (!session.stopping) {
            setShellLines((prev) => [...prev, `A folyamat kilépett (${code} kód)`].slice(-200));
          }
          const executedCommand = session.command;
          runSessionRef.current = null;
          runSocketRef.current = null;
          setIsRunningScript(false);
          ws.close();
          void syncRemoteWorkspaceFiles(wsId).catch(() => undefined);
          void scanWorkspacePorts(wsId);
          if (!session.stopping) {
            if (isLikelyWebProject(filesRef.current, executedCommand)) {
              openPane('preview');
              void refreshPreviewInfo(wsId, previewPortRef.current);
            }
          }
        }
      } catch {
      }
    };
    ws.onerror = () => {
      if (runSessionRef.current !== session) return;
    };
    ws.onclose = () => {
      if (runSocketRef.current === ws) runSocketRef.current = null;
      if (runSessionRef.current !== session) return;
      if (session.exited || session.stopping) return;
      session.socket = null;
      if (session.retries >= 12) {
        session.exited = true;
        runSessionRef.current = null;
        setIsRunningScript(false);
        setShellLines((prev) => [...prev, 'Megszakadt a kapcsolat a munkaterület futtatásával.'].slice(-200));
        return;
      }
      session.retries += 1;
      session.retryTimer = window.setTimeout(() => {
        if (runSessionRef.current !== session) return;
        session.retryTimer = null;
        openRunSocket(wsId);
      }, 1500);
    };
  }, [appendRunOutput, openPane, refreshPreviewInfo, scanWorkspacePorts, syncRemoteWorkspaceFiles]);

  const openShellTab = useCallback(
    (tab: 'terminal' | 'console') => {
      setShellTabRequest((prev) => ({ tab, nonce: prev.nonce + 1 }));
      openPane('shell');
    },
    [openPane],
  );

  const handleStartRun = useCallback(async (): Promise<void> => {
    if (!workspaceId) {
      const localRunCommand = detectProjectRunCommand(files);
      if (isLikelyWebProject(files, localRunCommand)) {
        setIsRunning(true);
        setCommittedPreviewFiles(files);
        setPreviewRevision((r) => r + 1);
        openPane('preview');
      } else {
        openShellTab('console');
      }
      return;
    }
    setWorkspaceError('');
    if (sandboxStatusRef.current !== 'ready') {
      const ok = (await connectWorkspaceRef.current?.(workspaceId, false, true)) ?? false;
      if (!ok) {
        setWorkspaceError('A sandbox nem érhető el. Újrapróbálkozás a háttérben...');
        return;
      }
    }
    await flushPendingRemoteWrites(false);
    if (Object.keys(filesRef.current).length === 0) {
      await ensureDefaultMainPy(workspaceId);
    }

    const currentFiles = filesRef.current;
    const runCommand = detectProjectRunCommand(currentFiles);
    const isWeb = isLikelyWebProject(currentFiles, runCommand);

    if (isWeb) {
      setIsRunning(true);
      setCommittedPreviewFiles(currentFiles);
      setPreviewRevision((r) => r + 1);
    }

    const hasPythonFiles = Object.keys(currentFiles).some((name) => name.endsWith('.py'));
    if (hasPythonFiles) {
      await runBackgroundPythonAutoInstall(workspaceId, true);
    }

    await syncRemoteWorkspaceFiles(workspaceId).catch(() => undefined);

    const existing = runSessionRef.current;
    if (existing) {
      if (existing.workspaceId === workspaceId && !existing.exited && existing.opened) {
        if (
          !existing.socket ||
          (existing.socket.readyState !== WebSocket.OPEN &&
            existing.socket.readyState !== WebSocket.CONNECTING)
        ) {
          openRunSocket(workspaceId);
        }
        setIsRunningScript(true);
        if (isWeb) {
          openPane('preview');
        } else {
          openShellTab('console');
        }
        return;
      }
      if (existing.retryTimer !== null) window.clearTimeout(existing.retryTimer);
    }

    runSessionRef.current = {
      workspaceId,
      command: runCommand,
      socket: null,
      retryTimer: null,
      retries: 0,
      exited: false,
      stopping: false,
      lineBuffer: '',
      receivedChars: 0,
      opened: false,
    };
    setIsRunningScript(true);
    setShellLines((prev) => [...prev, `$ ${runCommand}`].slice(-200));
    openRunSocket(workspaceId);
    void scanWorkspacePorts(workspaceId);
    if (isWeb) {
      void refreshPreviewInfo(workspaceId, previewPortRef.current);
      openPane('preview');
    } else {
      openShellTab('console');
    }
  }, [
    ensureDefaultMainPy,
    files,
    flushPendingRemoteWrites,
    openPane,
    openRunSocket,
    openShellTab,
    refreshPreviewInfo,
    runBackgroundPythonAutoInstall,
    scanWorkspacePorts,
    syncRemoteWorkspaceFiles,
    workspaceId,
  ]);

  const handleStopRun = useCallback(async (): Promise<void> => {
    const session = runSessionRef.current;
    const ws = runSocketRef.current;
    if (session) {
      session.stopping = true;
      if (session.retryTimer !== null) {
        window.clearTimeout(session.retryTimer);
        session.retryTimer = null;
      }
    }
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'cancel' }));
      } catch {
      }
    }
    setIsRunningScript(false);
    setIsRunning(false);
    if (workspaceId && session?.command) {
      const escapedFirstToken = session.command.split(/\s+/)[0] || 'python3';
      const safeToken =
        escapedFirstToken.length > 1
          ? `[${escapedFirstToken[0]}]${escapedFirstToken.slice(1)}`
          : escapedFirstToken;
      await runWorkspaceCommandRemote(
        workspaceId,
        `pkill -f '${safeToken}' || true`,
      ).catch(() => undefined);
    }
    setShellLines((prev) => [...prev, 'Munkaterület szkript leállítva.'].slice(-200));
    if (session) {
      session.exited = true;
      const socket = session.socket;
      runSessionRef.current = null;
      runSocketRef.current = null;
      if (socket) {
        try {
          socket.close();
        } catch {
        }
      }
    }
  }, [workspaceId]);

  const handleToggleRun = useCallback((): void => {
    if (isRunningScript) {
      void handleStopRun();
    } else {
      void handleStartRun();
    }
  }, [handleStartRun, handleStopRun, isRunningScript]);

  useEffect(() => {
    if (!isRunningScript) return;
    const timer = window.setInterval(() => {
      const ws = runSocketRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'ping' }));
        } catch {
        }
      }
    }, 15_000);
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      const session = runSessionRef.current;
      if (!session || session.exited || session.stopping) return;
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

  const handleFileContentChange = useCallback(
    (fileName: string, content: string) => {
      setFiles((prev) => {
        const existing = getOwnFile(prev, fileName);
        if (!existing) return prev;
        return {
          ...prev,
          [fileName]: { ...existing, content, modifiedAt: Date.now() },
        };
      });

      const activeWsId = workspaceIdRef.current;
      if (activeWsId) {
        const prevPending = pendingWritesRef.current.get(fileName);
        if (prevPending) {
          window.clearTimeout(prevPending.timer);
        }
        const timer = window.setTimeout(() => {
          pendingWritesRef.current.delete(fileName);
          void writeRemoteFile(
            activeWsId,
            toRemoteWorkspacePath(fileName),
            content,
          ).catch(() => undefined);
        }, 350);
        pendingWritesRef.current.set(fileName, { timer, content });
      }
    },
    [],
  );

  const handleCreateFile = useCallback(
    (rawName: string): { ok: boolean; error?: string } => {
      const validation = validateNewFileName(rawName, files);
      if (!validation.ok) {
        return validation;
      }
      const cleaned = validation.fileName;
      const newFile: WorkspaceFile = {
        name: cleaned,
        content: '',
        language: getLanguageForFile(cleaned),
        category: getFileCategory(cleaned),
        modifiedAt: Date.now(),
      };
      setFiles((prev) => ({ ...prev, [cleaned]: newFile }));
      if (workspaceId) {
        void writeRemoteFile(workspaceId, toRemoteWorkspacePath(cleaned), '').catch(
          () => undefined,
        );
      }
      openPane('codeEditor', cleaned);
      setShowFileDrawer(false);
      return { ok: true };
    },
    [files, openPane, workspaceId],
  );

  const handleDuplicateFile = useCallback(
    (fileName: string) => {
      const src = getOwnFile(files, fileName);
      if (!src) return;
      const dotIdx = fileName.lastIndexOf('.');
      let copyName =
        dotIdx > 0
          ? `${fileName.slice(0, dotIdx)}.copy${fileName.slice(dotIdx)}`
          : `${fileName}.copy`;
      let n = 2;
      while (hasOwnFile(files, copyName)) {
        copyName =
          dotIdx > 0
            ? `${fileName.slice(0, dotIdx)}.copy${n}${fileName.slice(dotIdx)}`
            : `${fileName}.copy${n}`;
        n += 1;
      }
      setFiles((prev) => ({
        ...prev,
        [copyName]: {
          ...src,
          name: copyName,
          category: getFileCategory(copyName),
          modifiedAt: Date.now(),
        },
      }));
      if (workspaceId) {
        void writeRemoteFile(
          workspaceId,
          toRemoteWorkspacePath(copyName),
          src.content,
        ).catch(() => undefined);
      }
      openPane('codeEditor', copyName);
    },
    [files, openPane, workspaceId],
  );

  const handleDeleteFile = useCallback(
    (fileName: string) => {
      const pending = pendingWritesRef.current.get(fileName);
      if (pending) {
        window.clearTimeout(pending.timer);
        pendingWritesRef.current.delete(fileName);
      }
      setFiles((prev) => {
        if (!hasOwnFile(prev, fileName)) return prev;
        const next = { ...prev };
        delete next[fileName];
        return next;
      });
      if (workspaceId) {
        void deleteRemoteFile(workspaceId, toRemoteWorkspacePath(fileName)).catch(
          () => undefined,
        );
      }
      closeTab(`tab-file-${fileName}`);
      if (activeFileName === fileName) {
        const fallback = Object.keys(files).find((k) => k !== fileName) ?? '';
        setActiveFileName(fallback);
      }
    },
    [activeFileName, closeTab, files, workspaceId],
  );

  const applyShellResult = useCallback(
    (res: ShellExecutionResult) => {
      const mutations =
        res.fileMutations ?? (res.fileMutation ? [res.fileMutation] : []);
      if (mutations.length > 0) {
        const deletedNames: string[] = [];
        let nextFilesSnapshot: Record<string, WorkspaceFile> | null = null;
        setFiles((prev) => {
          const next = { ...prev };
          for (const mut of mutations) {
            if (mut.type === 'write') {
              next[mut.fileName] = {
                name: mut.fileName,
                content: mut.content ?? '',
                language: getLanguageForFile(mut.fileName),
                category: getFileCategory(mut.fileName),
                modifiedAt: Date.now(),
              };
            } else if (mut.type === 'append') {
              const existing = getOwnFile(next, mut.fileName);
              next[mut.fileName] = {
                name: mut.fileName,
                content: (existing?.content ?? '') + (mut.content ?? ''),
                language: existing?.language ?? getLanguageForFile(mut.fileName),
                category: existing?.category ?? getFileCategory(mut.fileName),
                modifiedAt: Date.now(),
              };
            } else if (mut.type === 'touch') {
              const existing = getOwnFile(next, mut.fileName);
              next[mut.fileName] = existing
                ? { ...existing, modifiedAt: Date.now() }
                : {
                    name: mut.fileName,
                    content: '',
                    language: getLanguageForFile(mut.fileName),
                    category: getFileCategory(mut.fileName),
                    modifiedAt: Date.now(),
                  };
            } else if (mut.type === 'delete') {
              if (hasOwnFile(next, mut.fileName)) {
                delete next[mut.fileName];
                deletedNames.push(mut.fileName);
              }
            }
          }
          nextFilesSnapshot = next;
          return next;
        });

        if (workspaceId && nextFilesSnapshot) {
          const snapshot = nextFilesSnapshot as Record<string, WorkspaceFile>;
          for (const mut of mutations) {
            if (mut.type === 'delete') {
              void deleteRemoteFile(workspaceId, toRemoteWorkspacePath(mut.fileName)).catch(
                () => undefined,
              );
            } else {
              const updated = getOwnFile(snapshot, mut.fileName);
              if (updated) {
                void writeRemoteFile(
                  workspaceId,
                  toRemoteWorkspacePath(mut.fileName),
                  updated.content,
                ).catch(() => undefined);
              }
            }
          }
        }

        for (const deleted of deletedNames) {
          closeTab(`tab-file-${deleted}`);
        }
        if (deletedNames.includes(activeFileName)) {
          const remainingKeys = Object.keys(nextFilesSnapshot ?? files).filter(
            (k) => !deletedNames.includes(k),
          );
          setActiveFileName(remainingKeys[0] ?? '');
        }
      }

      if (res.runPreview) {
        setCommittedPreviewFiles(files);
        setIsRunning(true);
        setPreviewRevision((r) => r + 1);
      }
    },
    [activeFileName, closeTab, files, workspaceId],
  );

  const handleRunShellCommand = useCallback(
    (rawCmd: string) => {
      const res = executeShellCommand(rawCmd, { files, secrets });
      if (res.clear) {
        setShellLines(['Munkaterület terminál törölve.']);
        return;
      }
      applyShellResult(res);
      setShellLines((prev) => [...prev.slice(-140), `$ ${rawCmd}`, ...res.output]);
    },
    [applyShellResult, files, secrets],
  );

  const handleSaveSecret = useCallback((key: string, value: string, isConfig: boolean) => {
    setSecrets((prev) => {
      const existing = prev.find((s) => s.key === key);
      const next = existing
        ? prev.map((s) =>
            s.id === existing.id ? { ...s, value, isConfig, updatedAt: Date.now() } : s,
          )
        : [
            {
              id: `var-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              key,
              value,
              isConfig,
              updatedAt: Date.now(),
            },
            ...prev,
          ];
      if (workspaceIdRef.current) {
        void writeRemoteFile(
          workspaceIdRef.current,
          `${REMOTE_WORKSPACE_ROOT}/.env`,
          formatSecretsEnv(next),
        ).catch(() => undefined);
      }
      return next;
    });
  }, []);

  const handleDeleteSecret = useCallback((id: string) => {
    setSecrets((prev) => {
      const next = prev.filter((s) => s.id !== id);
      if (workspaceIdRef.current) {
        void writeRemoteFile(
          workspaceIdRef.current,
          `${REMOTE_WORKSPACE_ROOT}/.env`,
          formatSecretsEnv(next),
        ).catch(() => undefined);
      }
      return next;
    });
  }, []);

  const handleSyncEnvSecrets = useCallback((vars: Record<string, string>) => {
    setSecrets((prev) => {
      let next = [...prev];
      const now = Date.now();
      for (const [key, value] of Object.entries(vars)) {
        const existing = next.find((s) => s.key === key);
        if (existing) {
          next = next.map((s) =>
            s.id === existing.id ? { ...s, value, updatedAt: now } : s,
          );
        } else {
          next = [
            {
              id: `var-${now}-${Math.random().toString(36).slice(2, 6)}`,
              key,
              value,
              isConfig: key === 'PGHOST' || key === 'PGPORT' || key === 'PGUSER' || key === 'PGDATABASE',
              updatedAt: now,
            },
            ...next,
          ];
        }
      }
      return next;
    });
  }, []);

  const handleCreateWorkflow = useCallback(
    (name: string, command: string, description: string) => {
      setWorkflows((prev) => [
        {
          id: `wf-${Date.now()}`,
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

      if (workspaceId) {
        setWorkflows((prev) =>
          prev.map((w) =>
            w.id === id
              ? {
                  ...w,
                  lastRunAt: Date.now(),
                  lastStatus: 'running',
                  lastOutput: 'Futtatás a sandboxban...',
                }
              : w,
          ),
        );

        const activeWsId = workspaceId;
        void flushPendingRemoteWrites(false)
          .then(() => runWorkspaceCommandRemote(activeWsId, target.command))
          .then((res) => {
            const combined = [res.stdout.trim(), res.stderr.trim()]
              .filter(Boolean)
              .join('\n')
              .slice(-8000);
            setWorkflows((prev) =>
              prev.map((w) =>
                w.id === id
                  ? {
                      ...w,
                      lastRunAt: Date.now(),
                      lastStatus: res.exit_code === 0 ? 'success' : 'error',
                      lastOutput: combined || `Kilépési kód: ${res.exit_code}`,
                    }
                  : w,
              ),
            );
            void syncRemoteWorkspaceFiles(activeWsId).catch(() => undefined);
            void scanWorkspacePorts(activeWsId);
          })
          .catch((err: unknown) => {
            setWorkflows((prev) =>
              prev.map((w) =>
                w.id === id
                  ? {
                      ...w,
                      lastRunAt: Date.now(),
                      lastStatus: 'error',
                      lastOutput:
                        err instanceof Error ? err.message : 'A parancs végrehajtása sikertelen.',
                    }
                  : w,
              ),
            );
          });
        return;
      }

      const res = executeShellCommand(target.command, { files, secrets });
      applyShellResult(res);
      const outputText = res.output.join('\n') || 'Kész.';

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
      applyShellResult,
      files,
      scanWorkspacePorts,
      secrets,
      syncRemoteWorkspaceFiles,
      workflows,
      workspaceId,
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
      abortControllersRef.current[id]?.abort('cancelled');
      delete abortControllersRef.current[id];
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
    const controller = abortControllersRef.current[chatId];
    if (controller) {
      controller.abort('cancelled');
    }
  }, []);

  const handleSendAgentMessage = useCallback(
    async (prompt: string): Promise<boolean> => {
      if (!activeChat || sendingChatIds[activeChat.id]) return false;
      const targetChatId = activeChat.id;
      const priorHistory = activeChat.messages
        .filter((m) => m.role !== 'error')
        .slice(-10)
        .map((m) => ({ role: m.role, text: m.text }));

      const userMsg: AgentMessage = {
        id: `msg-${Date.now()}-u`,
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
      setSendingChatIds((prev) => ({ ...prev, [targetChatId]: true }));

      const controller = new AbortController();
      abortControllersRef.current[targetChatId] = controller;
      const timeoutId = window.setTimeout(() => controller.abort('timeout'), 180_000);

      const originAppId = activeAppIdRef.current;
      try {
        const activeWsId = workspaceIdRef.current;
        if (activeWsId) {
          await flushPendingRemoteWrites(false);
        }

        const fileContext = prioritizeWorkspaceFilesForAgent(
          filesRef.current,
          activeFileName,
          openFileNames,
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
            workspaceId: activeWsId ?? undefined,
            history: priorHistory,
            files: fileContext,
            activeRuntimes: installedSummary,
          }),
        });

        const rawText = await res.text();
        let payload: {
          text?: string;
          error?: string;
          modifiedFiles?: string[];
          toolActions?: { name: string; summary: string; ok: boolean }[];
        } | null = null;
        try {
          payload = rawText
            ? (JSON.parse(rawText) as {
                text?: string;
                error?: string;
                modifiedFiles?: string[];
                toolActions?: { name: string; summary: string; ok: boolean }[];
              })
            : null;
        } catch {
          payload = null;
        }

        if (!res.ok) {
          throw new Error(
            payload?.error || `A kérés sikertelen (${res.status} ${res.statusText})`.trim(),
          );
        }
        if (!payload || typeof payload.text !== 'string' || !payload.text.trim()) {
          throw new Error(
            payload?.error || 'Az Ügynök üres választ adott vissza. Próbáld újra.',
          );
        }

        const stillSameApp = activeAppIdRef.current === originAppId;
        if (
          stillSameApp &&
          activeWsId &&
          ((Array.isArray(payload.modifiedFiles) && payload.modifiedFiles.length > 0) ||
            (Array.isArray(payload.toolActions) && payload.toolActions.length > 0))
        ) {
          await syncRemoteWorkspaceFiles(activeWsId).catch(() => undefined);
          void refreshRuntimes(activeWsId);
          void scanWorkspacePorts(activeWsId);
        }

        const parsed = parseAgentFileEdits(payload.text);
        const toolStepsText =
          Array.isArray(payload.toolActions) && payload.toolActions.length > 0
            ? `\n\n---\nVégrehajtott munkaterület-műveletek:\n${payload.toolActions
                .map((a) => `- ${a.ok ? '[ok]' : '[hiba]'} ${a.summary}`)
                .join('\n')}`
            : '';

        const assistantMsg: AgentMessage = {
          id: `msg-${Date.now()}-a`,
          role: 'assistant',
          text:
            (parsed.cleanText ||
              (parsed.actions.length > 0
                ? 'Javasolt munkaterület-műveletek:'
                : 'Javasolt munkaterület-módosítások:')) + toolStepsText,
          timestamp: Date.now(),
          fileEdits: parsed.edits.length > 0 ? parsed.edits : undefined,
          actions: parsed.actions.length > 0 ? parsed.actions : undefined,
        };

        if (stillSameApp) {
          setChats((prev) =>
            prev.map((c) =>
              c.id === targetChatId
                ? { ...c, messages: [...c.messages, assistantMsg], updatedAt: Date.now() }
                : c,
            ),
          );
        } else {
          try {
            const originChats = readArrayStorage(
              getAppStorageKey(originAppId, 'chats'),
              [],
              isChatSession,
            );
            const updatedOrigin = originChats.map((c) =>
              c.id === targetChatId
                ? { ...c, messages: [...c.messages, assistantMsg], updatedAt: Date.now() }
                : c,
            );
            window.localStorage.setItem(
              getAppStorageKey(originAppId, 'chats'),
              JSON.stringify(updatedOrigin),
            );
          } catch {
          }
        }

        if (settings.agentAudio) {
          playNotificationChime();
        }
        if (
          settings.agentPush &&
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
          id: `msg-${Date.now()}-e`,
          role: 'error',
          text: message,
          timestamp: Date.now(),
        };
        if (activeAppIdRef.current === originAppId) {
          setChats((prev) =>
            prev.map((c) =>
              c.id === targetChatId
                ? { ...c, messages: [...c.messages, errMsg], updatedAt: Date.now() }
                : c,
            ),
          );
        }
        return false;
      } finally {
        window.clearTimeout(timeoutId);
        if (abortControllersRef.current[targetChatId] === controller) {
          delete abortControllersRef.current[targetChatId];
        }
        setSendingChatIds((prev) => {
          const next = { ...prev };
          delete next[targetChatId];
          return next;
        });
      }
    },
    [
      activeChat,
      activeFileName,
      agentMode,
      fastMode,
      flushPendingRemoteWrites,
      openFileNames,
      nixPackages,
      pythonVersions,
      refreshRuntimes,
      runtimes,
      scanWorkspacePorts,
      sendingChatIds,
      settings.agentAudio,
      settings.agentPush,
      syncRemoteWorkspaceFiles,
    ],
  );

  const handleApplyAgentEdit = useCallback(
    (messageId: string, edit: AgentFileEdit, editIndex: number) => {
      const previousContent = getOwnFile(files, edit.fileName)?.content ?? '';
      const updatedFile: WorkspaceFile = {
        name: edit.fileName,
        content: edit.content,
        language: getLanguageForFile(edit.fileName),
        category: getFileCategory(edit.fileName),
        modifiedAt: Date.now(),
      };

      setFiles((prev) => ({
        ...prev,
        [edit.fileName]: updatedFile,
      }));
      if (workspaceId) {
        void writeRemoteFile(
          workspaceId,
          toRemoteWorkspacePath(edit.fileName),
          edit.content,
        ).catch(() => undefined);
      }

      setChats((prev) =>
        prev.map((c) => ({
          ...c,
          messages: c.messages.map((m) =>
            m.id === messageId && m.fileEdits
              ? {
                  ...m,
                  fileEdits: m.fileEdits.map((fe, idx) =>
                    idx === editIndex ? { ...fe, applied: true, previousContent } : fe,
                  ),
                }
              : m,
          ),
        })),
      );

      if (settings.autoPreview && isRunning && isPreviewAssetFile(edit.fileName)) {
        const nextSnapshot = { ...files, [edit.fileName]: updatedFile };
        setCommittedPreviewFiles(nextSnapshot);
        setPreviewRevision((r) => r + 1);
      }
    },
    [files, isRunning, settings.autoPreview, workspaceId],
  );

  const handleUndoAgentEdit = useCallback(
    (messageId: string, edit: AgentFileEdit, editIndex: number) => {
      if (typeof edit.previousContent !== 'string') return;
      const restoredContent = edit.previousContent;
      const existing = getOwnFile(files, edit.fileName);
      const restoredFile: WorkspaceFile = {
        name: edit.fileName,
        content: restoredContent,
        language: existing?.language ?? getLanguageForFile(edit.fileName),
        category: existing?.category ?? getFileCategory(edit.fileName),
        modifiedAt: Date.now(),
      };

      setFiles((prev) => ({
        ...prev,
        [edit.fileName]: restoredFile,
      }));
      if (workspaceId) {
        void writeRemoteFile(
          workspaceId,
          toRemoteWorkspacePath(edit.fileName),
          restoredContent,
        ).catch(() => undefined);
      }

      setChats((prev) =>
        prev.map((c) => ({
          ...c,
          messages: c.messages.map((m) =>
            m.id === messageId && m.fileEdits
              ? {
                  ...m,
                  fileEdits: m.fileEdits.map((fe, idx) =>
                    idx === editIndex ? { ...fe, applied: false, previousContent: undefined } : fe,
                  ),
                }
              : m,
          ),
        })),
      );

      if (settings.autoPreview && isRunning && isPreviewAssetFile(edit.fileName)) {
        const nextSnapshot = { ...files, [edit.fileName]: restoredFile };
        setCommittedPreviewFiles(nextSnapshot);
        setPreviewRevision((r) => r + 1);
      }
    },
    [files, isRunning, settings.autoPreview, workspaceId],
  );

  const handleExecuteAgentAction = useCallback(
    async (messageId: string, actionIndex: number, action: AgentActionItem) => {
      const updateActionState = (
        status: 'running' | 'success' | 'error',
        output?: string,
      ) => {
        setChats((prev) =>
          prev.map((c) => ({
            ...c,
            messages: c.messages.map((m) =>
              m.id === messageId && m.actions
                ? {
                    ...m,
                    actions: m.actions.map((act, idx) =>
                      idx === actionIndex ? { ...act, status, output } : act,
                    ),
                  }
                : m,
            ),
          })),
        );
      };

      const activeWsId = workspaceIdRef.current;
      if (!activeWsId) {
        updateActionState(
          'error',
          'A sandbox nincs csatlakoztatva. Add meg az E2B_API_KEY kulcsot, és indítsd el a sandboxot a Fejlesztő -> Erőforrások fülön.',
        );
        return;
      }

      updateActionState('running');
      try {
        await flushPendingRemoteWrites(false);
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

        const combinedOutput = [stdout.trim(), stderr.trim()]
          .filter(Boolean)
          .join('\n')
          .slice(-6000);
        updateActionState(
          exitCode === 0 ? 'success' : 'error',
          combinedOutput || `Kilépési kód: ${exitCode}`,
        );
      } catch (err) {
        updateActionState(
          'error',
          err instanceof Error ? err.message : 'A művelet végrehajtása sikertelen.',
        );
      }
    },
    [refreshRuntimes, scanWorkspacePorts, syncRemoteWorkspaceFiles],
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
      tabs,
      activeTabId,
      cloudWorkspaceId: workspaceIdRef.current,
      previewPort,
      previewSourceMode,
    }),
    [activeTabId, chats, deployments, previewPort, previewSourceMode, tabs, workflows],
  );

  const switchWorkspaceAppState = useCallback(
    (targetId: string, openIntoIde: boolean) => {
      const currentId = activeAppIdRef.current;
      if (currentId !== targetId) {
        persistAppSnapshotSync(currentId, captureCurrentSnapshot());
        void flushPendingRemoteWrites(false);

        const prevRun = runSessionRef.current;
        if (prevRun) {
          prevRun.stopping = true;
          if (prevRun.retryTimer !== null) {
            window.clearTimeout(prevRun.retryTimer);
          }
          try {
            prevRun.socket?.close();
          } catch {
          }
          runSessionRef.current = null;
          runSocketRef.current = null;
        }

        const snap = loadAppSnapshot(targetId);
        activeAppIdRef.current = targetId;
        setActiveAppId(targetId);
        setFiles(snap.files);
        setCommittedPreviewFiles(snap.files);
        setSecrets(snap.secrets);
        setWorkflows(snap.workflows);
        setChats(snap.chats);
        setActiveChatId(snap.chats[0]?.id ?? '');
        setDeployments(snap.deployments);
        setTabs(snap.tabs);
        setActiveTabId(snap.activeTabId);
        setActiveFileName(
          hasOwnFile(snap.files, 'index.html')
            ? 'index.html'
            : hasOwnFile(snap.files, 'main.py')
              ? 'main.py'
              : (Object.keys(snap.files)[0] ?? ''),
        );
        setWorkspaceId(snap.cloudWorkspaceId);
        workspaceIdRef.current = snap.cloudWorkspaceId;
        setSandboxId(null);
        setPreviewPort(snap.previewPort);
        setPreviewSourceMode(snap.previewSourceMode);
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
        autoInstallRef.current = {
          signature: '',
          attemptedSignature: '',
          busy: false,
          queued: false,
          inFlight: null,
        };
        setAutoInstallBanner({ status: 'idle', message: '' });
        setShowFileDrawer(false);
        setShowCommandPalette(false);
        setShowAppSwitcher(false);
        setShowChatsDrawer(false);
        setQuickActionDrawer(null);

        if (openIntoIde) {
          if (e2bConfiguredRef.current) {
            setSandboxStatus('connecting');
            if (snap.cloudWorkspaceId) {
              void connectWorkspaceRef.current?.(snap.cloudWorkspaceId, false, false);
            } else {
              void connectWorkspaceRef.current?.(undefined, false, false);
            }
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
        const targetCloudId = workspaceIdRef.current;
        if (targetCloudId) {
          void connectWorkspaceRef.current?.(targetCloudId, false, false);
        } else {
          void connectWorkspaceRef.current?.(undefined, false, false);
        }
      }

      if (openIntoIde) {
        const now = Date.now();
        setApps((prev) =>
          prev.map((a) => (a.id === targetId ? { ...a, lastOpenedAt: now } : a)),
        );
        setViewMode('ide');
      }
    },
    [captureCurrentSnapshot, flushPendingRemoteWrites],
  );

  const handleGoHome = useCallback(() => {
    persistAppSnapshotSync(activeAppIdRef.current, captureCurrentSnapshot());
    void flushPendingRemoteWrites(false);
    setShowFileDrawer(false);
    setShowCommandPalette(false);
    setShowAppSwitcher(false);
    setShowChatsDrawer(false);
    setQuickActionDrawer(null);
    setViewMode('home');
  }, [captureCurrentSnapshot, flushPendingRemoteWrites]);

  const handleOpenApp = useCallback(
    (targetId: string) => {
      switchWorkspaceAppState(targetId, true);
    },
    [switchWorkspaceAppState],
  );

  const handleCreateApp = useCallback(
    (payload: { name: string; description: string; template: AppTemplateId }) => {
      const now = Date.now();
      const newId = `app-${now}-${Math.random().toString(36).slice(2, 6)}`;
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
        cloudWorkspaceId: null,
        previewPort: 3000,
        previewSourceMode: payload.template === 'web' ? 'static' : 'live',
      };
      persistAppSnapshotSync(newId, newSnap);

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
      setApps((prev) => [newRecord, ...prev]);
      switchWorkspaceAppState(newId, true);
    },
    [switchWorkspaceAppState],
  );

  const handleRenameApp = useCallback((appId: string, newName: string) => {
    const trimmed = newName.trim();
    if (!trimmed) return;
    setApps((prev) =>
      prev.map((a) => (a.id === appId ? { ...a, name: trimmed, updatedAt: Date.now() } : a)),
    );
  }, []);

  const handleDeleteApp = useCallback(
    (appId: string) => {
      if (apps.length <= 1) return;
      const victim = apps.find((a) => a.id === appId);
      const remaining = apps.filter((a) => a.id !== appId);
      if (remaining.length === 0) return;
      if (appId === activeAppIdRef.current && remaining[0]) {
        switchWorkspaceAppState(remaining[0].id, false);
      }
      setApps(remaining);
      removeAppStorageKeys(appId);
      if (victim?.cloudWorkspaceId) {
        void terminateWorkspaceSession(victim.cloudWorkspaceId).catch(() => undefined);
      }
    },
    [apps, switchWorkspaceAppState],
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
    const paneItems: PaletteItem[] = TOOL_NAV_ITEMS.map((item) => ({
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
  }, [files]);

  const renderPane = (
    pane: PaneType,
    fileTarget?: string,
    onBackMobile?: () => void,
    previewSuppressIframe = false,
  ) => {
    switch (pane) {
      case 'agent':
        return (
          <AgentPane
            files={files}
            activeChat={activeChat}
            allChatsCount={chats.length}
            isSending={Boolean(sendingChatIds[activeChat.id])}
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

      case 'codeEditor': {
        if (fileTarget && !hasOwnFile(files, fileTarget)) {
          return (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
              <p className="text-xs font-medium text-[var(--ide-text-primary)]">
                A(z) &quot;{fileTarget}&quot; fájl már nem létezik a munkaterületben.
              </p>
              <button
                type="button"
                onClick={() => closeTab(`tab-file-${fileTarget}`)}
                className="h-8 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-3 text-xs font-medium hover:bg-[var(--ide-surface-hover)] cursor-pointer"
              >
                Lap bezárása
              </button>
            </div>
          );
        }
        const targetFile =
          (fileTarget ? getOwnFile(files, fileTarget) : undefined) ??
          getOwnFile(files, activeFileName) ??
          Object.values(files)[0];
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
            onCloseTab={() => closeTab(`tab-file-${targetFile.name}`)}
            onBack={onBackMobile}
            initialViewState={{
              cursor: editorViewStateRef.current.cursorByFile[targetFile.name],
              scrollTop: editorViewStateRef.current.scrollByFile[targetFile.name],
            }}
            onViewStateChange={(fName, st) => {
              editorViewStateRef.current.cursorByFile[fName] = st.cursor;
              editorViewStateRef.current.scrollByFile[fName] = st.scrollTop;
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
            suppressIframe={previewSuppressIframe}
            workspaceId={workspaceId}
            liveUrl={livePreviewInfo?.url ?? null}
            proxyUrl={livePreviewInfo?.proxyUrl ?? null}
            previewPort={previewPort}
            openPorts={openPorts}
            previewSourceMode={previewSourceMode}
            onChangePreviewPort={(port) => {
              setPreviewPort(port);
              setPreviewSourceMode('live');
              setIsRunning(true);
              setPreviewRevision((r) => r + 1);
            }}
            onChangePreviewMode={(mode) => {
              setPreviewSourceMode(mode);
              setPreviewRevision((r) => r + 1);
            }}
            onScanPorts={() => {
              if (workspaceId) {
                void scanWorkspacePorts(workspaceId);
              }
            }}
            onToggleRun={() => void handleToggleRun()}
            onRefreshPreview={() => {
              setCommittedPreviewFiles(files);
              setIsRunning(true);
              setPreviewRevision((r) => r + 1);
              if (workspaceId) {
                void refreshPreviewInfo(workspaceId, previewPort);
                void scanWorkspacePorts(workspaceId);
              }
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
          />
        );

      case 'secrets':
        return (
          <SecretsPane
            secrets={secrets}
            onSaveSecret={handleSaveSecret}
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
            onCreateWorkflow={handleCreateWorkflow}
            onRunWorkflow={handleRunWorkflow}
          />
        );

      case 'publishing':
        return (
          <PublishingPane
            workspaceId={workspaceId}
            secrets={secrets}
            deployments={deployments}
            onRefreshDeployments={async () => {
              if (!workspaceId) return;
              const res = await fetchWorkspaceDeployments(workspaceId);
              setDeployments(res.deployments);
            }}
            onStopDeployment={async (deployId) => {
              if (!workspaceId) return;
              await stopWorkspaceDeploymentRemote(workspaceId, deployId);
              const res = await fetchWorkspaceDeployments(workspaceId);
              setDeployments(res.deployments);
            }}
            onFetchLogs={async (deployId) => {
              if (!workspaceId) {
                return { status: 'Stopped', buildLog: '', runtimeLog: '' };
              }
              return fetchDeploymentLogsRemote(workspaceId, deployId);
            }}
            onPublish={async (payload) => {
              if (!workspaceId) {
                throw new Error('Publikálás előtt csatlakozz egy felhős munkaterület-sandboxhoz.');
              }
              await flushPendingRemoteWrites(false);
              const secretsObj: Record<string, string> = {};
              for (const s of secrets) {
                secretsObj[s.key] = s.value;
              }
              const res = await publishWorkspaceDeployment(workspaceId, {
                ...payload,
                secrets: secretsObj,
              });
              const refreshed = await fetchWorkspaceDeployments(workspaceId);
              setDeployments(refreshed.deployments);
              return res;
            }}
          />
        );

      case 'userSettings':
        return (
          <UserSettingsPane
            settings={settings}
            onUpdate={(k, v) => {
              setSettings((prev) => ({ ...prev, [k]: v }));
              if (
                k === 'agentPush' &&
                v === true &&
                typeof Notification !== 'undefined' &&
                Notification.permission === 'default'
              ) {
                void Notification.requestPermission().catch(() => undefined);
              }
            }}
          />
        );

      case 'git':
        return (
          <GitPane
            workspaceId={workspaceId}
            onConnectWorkspace={() => void connectWorkspace(workspaceId ?? undefined)}
            onFilesChanged={() => {
              if (workspaceId) {
                void syncRemoteWorkspaceFiles(workspaceId);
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
                    await flushPendingRemoteWrites(false);
                    await saveWorkspaceEditorState(workspaceId, {
                      app_id: activeAppIdRef.current,
                      label: appsRef.current.find((a) => a.id === activeAppIdRef.current)?.name,
                      editor_state: buildPersistedEditorStateRef.current(),
                    }).catch(() => undefined);
                    await createPackageSnapshot(workspaceId)
                      .then((res) => setSavedPackageManifest(res.manifest))
                      .catch(() => undefined);
                    await pauseWorkspaceSession(workspaceId);
                    setSandboxStatus('checking');
                  }
                : undefined
            }
            onTerminateWorkspace={() => void handleTerminateWorkspace()}
            savedPackageManifest={savedPackageManifest}
            onSnapshotPackages={
              workspaceId
                ? async () => {
                    const res = await createPackageSnapshot(workspaceId);
                    setSavedPackageManifest(res.manifest);
                    return { totalCount: res.totalCount };
                  }
                : undefined
            }
            onRestorePackages={
              workspaceId
                ? async () => {
                    const res = await restorePackageSnapshot(workspaceId);
                    setSavedPackageManifest(res.manifest);
                    await refreshRuntimes(workspaceId);
                    return { restored: res.restored, errors: res.errors };
                  }
                : undefined
            }
            onSelectPreviewPort={(port) => {
              setPreviewPort(port);
              setPreviewSourceMode('live');
              setIsRunning(true);
              setPreviewRevision((r) => r + 1);
              openPane('preview');
            }}
            onScanPorts={() => {
              if (workspaceId) {
                void scanWorkspacePorts(workspaceId);
              }
            }}
            onCompileTarget={
              workspaceId
                ? (targetFile, backendType) =>
                    compileRemoteTarget(workspaceId, targetFile, backendType)
                : undefined
            }
            onAddSshKey={(key) => {
              setSshKeys((prev) => [key, ...prev]);
              if (workspaceId) {
                const escapedKey = key.publicKey.replace(/'/g, `'\\''`);
                void runWorkspaceCommandRemote(
                  workspaceId,
                  `mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh" && touch "$HOME/.ssh/authorized_keys" && chmod 600 "$HOME/.ssh/authorized_keys" && grep -Fqx '${escapedKey}' "$HOME/.ssh/authorized_keys" || printf '%s\\n' '${escapedKey}' >> "$HOME/.ssh/authorized_keys"`,
                ).catch(() => undefined);
              }
            }}
            onDeleteSshKey={(id) =>
              setSshKeys((prev) => prev.filter((k) => k.id !== id))
            }
            onOpenFile={openFile}
            onRunCommand={(cmd) => {
              if (!workspaceId) {
                handleRunShellCommand(cmd);
                openPane('shell');
                return;
              }
              setShellLines((prev) => [...prev.slice(-160), `$ ${cmd}`]);
              openPane('shell');
              void runWorkspaceCommandRemote(workspaceId, cmd)
                .then((res) => {
                  const linesOut = [res.stdout, res.stderr]
                    .filter(Boolean)
                    .join('\n')
                    .split(/\r?\n/)
                    .filter((l) => l.length > 0);
                  setShellLines((prev) =>
                    [...prev, ...linesOut, `Kilépési kód: ${res.exit_code}`].slice(-200),
                  );
                  void scanWorkspacePorts(workspaceId);
                })
                .catch((err: unknown) => {
                  const msg = err instanceof Error ? err.message : 'A parancs sikertelen.';
                  setShellLines((prev) => [...prev, msg].slice(-200));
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

  if (viewMode === 'home') {
    return (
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
    );
  }

  return (
    <div className="flex h-dvh w-screen flex-col overflow-hidden bg-[var(--ide-bg-outer)] text-[var(--ide-text-primary)]">
      <a href="#main-workspace" className="skip-to-content">
        Ugrás a munkaterületre
      </a>

      <header className="flex h-13 items-center justify-between gap-2 border-b border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-3 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={handleGoHome}
            aria-label="Vissza az Appok főoldalra"
            title="Összes app"
            className="flex h-9 items-center gap-1.5 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-2.5 text-xs font-medium text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer shrink-0"
          >
            <SvgIcon d={ICONS.home} size={15} />
            <span className="hidden md:inline">Appok</span>
          </button>

          <button
            type="button"
            onClick={() => setShowFileDrawer((v) => !v)}
            aria-label="Munkaterület fájljainak megnyitása"
            className="flex h-9 items-center gap-1.5 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-2.5 text-xs font-medium text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer shrink-0"
          >
            <SvgIcon d={ICONS.folder} size={16} />
            <span className="hidden sm:inline">Fájlok</span>
          </button>

          <button
            type="button"
            onClick={() => openPane('agent')}
            className="flex items-center gap-2 min-w-0 cursor-pointer"
          >
            <AgentIcon size={20} />
            <span className="truncate text-sm font-semibold tracking-tight">
              {activeApp?.name ?? 'Munkaterület IDE'}
            </span>
          </button>

          <span className="hidden sm:inline text-xs text-[var(--ide-text-muted)] truncate tabular-nums">
            · {Object.keys(files).length} fájl
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => setShowCommandPalette(true)}
            aria-label="Parancspaletta megnyitása"
            className="flex h-9 items-center gap-2 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-3 text-xs text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer whitespace-nowrap"
          >
            <SvgIcon d={ICONS.search} size={14} />
            <span className="hidden sm:inline">Keresés fájlokban és eszközökben</span>
            <kbd className="hidden md:inline rounded border border-[var(--ide-border)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--ide-text-muted)]">
              {shortcutHint}
            </kbd>
          </button>

          <button
            type="button"
            onClick={() => void handleToggleRun()}
            aria-pressed={isRunningScript}
            className={`flex h-9 items-center gap-1.5 rounded-lg px-3.5 text-xs font-semibold text-white cursor-pointer whitespace-nowrap ${
              isRunningScript
                ? 'bg-[var(--ide-red)] hover:opacity-90'
                : 'bg-[var(--ide-green)] hover:opacity-90'
            }`}
          >
            <SvgIcon d={isRunningScript ? ICONS.stopSquare : ICONS.playSmall} size={12} />
            <span>{isRunningScript ? 'Leállítás' : 'Futtatás'}</span>
          </button>

          <button
            type="button"
            onClick={() => openPane('developer')}
            aria-label="Sandbox beállítások megnyitása"
            className="hidden sm:flex h-9 items-center gap-1.5 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-2.5 text-xs font-medium text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer whitespace-nowrap"
          >
            <SvgIcon d={ICONS.cube} size={15} />
            <span>
              {sandboxStatus === 'connecting'
                ? 'Csatlakozás...'
                : sandboxStatus === 'ready'
                  ? 'Sandbox'
                  : sandboxStatus === 'unconfigured'
                    ? 'Nincs sandbox'
                    : 'Sandbox'}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setQuickActionDrawer('newTab')}
            aria-label="Munkaterület eszközeinek megnyitása"
            className="hidden lg:flex h-9 items-center gap-1.5 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-2.5 text-xs font-medium text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer whitespace-nowrap"
          >
            <SvgIcon d={ICONS.plus} size={15} />
            <span>Eszközök</span>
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
            className="flex h-9 w-9 items-center justify-center rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)] cursor-pointer"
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
              onClick={() => setAutoInstallBanner({ status: 'idle', message: '' })}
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
          <div className="flex items-center gap-2">
            {e2bConfigured && (
              <button
                type="button"
                onClick={() => void connectWorkspace(undefined, true)}
                className="rounded bg-[var(--ide-red-soft-strong)] px-2 py-0.5 text-[11px] font-medium hover:bg-[var(--ide-red-soft-strong)] cursor-pointer"
              >
                Új sandbox
              </button>
            )}
            <button
              type="button"
              onClick={() => setWorkspaceError('')}
              className="rounded px-1.5 py-0.5 text-[11px] font-medium hover:bg-[var(--ide-red-soft-strong)] cursor-pointer"
            >
              Bezárás
            </button>
          </div>
        </div>
      )}

      {isDesktop ? (
      <main
        id="main-workspace"
        className="flex flex-1 min-h-0 w-full flex-col overflow-hidden bg-[var(--ide-bg-primary)]"
      >
        <div className="flex items-center gap-1 overflow-x-auto border-b border-[var(--ide-border)] bg-[var(--ide-bg-tertiary)] px-2 py-1.5 shrink-0">
          {tabs.map((tab) => {
            const isActive = tab.id === activeTab?.id;
            const displayTitle = tab.fileName ?? PANE_TITLES[tab.pane];
            return (
              <div
                key={tab.id}
                ref={(el) => {
                  tabButtonRefs.current[tab.id] = el;
                }}
                className={`group flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium shrink-0 ${
                  isActive
                    ? 'border-[var(--ide-border)] bg-[var(--ide-bg-primary)] text-[var(--ide-text-primary)]'
                    : 'border-transparent text-[var(--ide-text-muted)] hover:bg-[var(--ide-surface-hover)] hover:text-[var(--ide-text-primary)]'
                }`}
              >
                <button
                  type="button"
                  onClick={() => {
                    setActiveTabId(tab.id);
                    if (tab.fileName) setActiveFileName(tab.fileName);
                  }}
                  className="flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                >
                  {tab.fileName ? (
                    <FileTypeGlyph fileName={tab.fileName} size={14} />
                  ) : tab.pane === 'agent' ? (
                    <AgentIcon size={14} />
                  ) : null}
                  <span>{displayTitle}</span>
                </button>
                {tabs.length > 1 && (
                  <button
                    type="button"
                    aria-label={`${displayTitle} bezárása`}
                    onClick={() => closeTab(tab.id)}
                    className="flex h-5 w-5 items-center justify-center rounded text-[var(--ide-text-muted)] hover:text-[var(--ide-red)] cursor-pointer"
                  >
                    <SvgIcon d={ICONS.close} size={11} />
                  </button>
                )}
              </div>
            );
          })}

          <button
            type="button"
            onClick={() => setQuickActionDrawer('newTab')}
            aria-label="Új eszközlap megnyitása"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--ide-text-muted)] hover:bg-[var(--ide-surface-hover)] hover:text-[var(--ide-text-primary)] cursor-pointer shrink-0"
          >
            <SvgIcon d={ICONS.plus} size={14} />
          </button>
        </div>

        <div className="flex-1 min-h-0 w-full overflow-hidden">
          {tabs.map((tab) => {
            const isVisible = tab.id === activeTab?.id;
            return (
              <div
                key={tab.id}
                aria-hidden={!isVisible}
                className={isVisible ? 'h-full w-full pane-enter' : 'hidden'}
              >
                {renderPane(
                  tab.pane,
                  tab.fileName,
                  undefined,
                  tab.pane === 'preview' && !isVisible,
                )}
              </div>
            );
          })}
        </div>
      </main>
      ) : (
      <>
      <main
        id="main-workspace"
        className="flex flex-1 min-h-0 flex-col overflow-hidden bg-[var(--ide-bg-primary)]"
      >
        <div className="flex-1 min-h-0 overflow-hidden">
          {tabs.map((tab) => {
            const isVisible = tab.id === activeTab?.id;
            return (
              <div
                key={tab.id}
                aria-hidden={!isVisible}
                className={isVisible ? 'h-full w-full pane-enter' : 'hidden'}
              >
                {renderPane(
                  tab.pane,
                  tab.fileName,
                  () => openPane('agent'),
                  tab.pane === 'preview' && !isVisible,
                )}
              </div>
            );
          })}
        </div>
      </main>

      <nav
        aria-label="Mobil munkaterület-navigáció"
        className="flex h-15 items-center justify-around border-t border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2 shrink-0"
      >
        <button
          type="button"
          onClick={() => openPane('agent')}
          className={`flex h-11 flex-1 flex-col items-center justify-center gap-0.5 rounded-lg text-[11px] font-medium cursor-pointer ${
            activeTab?.pane === 'agent'
              ? 'text-[var(--ide-accent)]'
              : 'text-[var(--ide-text-muted)]'
          }`}
        >
          <AgentIcon size={18} />
          <span>Ügynök</span>
        </button>

        <button
          type="button"
          onClick={() => openPane('codeEditor', activeFileName)}
          className={`flex h-11 flex-1 flex-col items-center justify-center gap-0.5 rounded-lg text-[11px] font-medium cursor-pointer ${
            activeTab?.pane === 'codeEditor'
              ? 'text-[var(--ide-accent)]'
              : 'text-[var(--ide-text-muted)]'
          }`}
        >
          <SvgIcon d={ICONS.codeAngleBrackets} size={18} />
          <span>Kód</span>
        </button>

        <button
          type="button"
          onClick={() => openPane('preview')}
          className={`flex h-11 flex-1 flex-col items-center justify-center gap-0.5 rounded-lg text-[11px] font-medium cursor-pointer ${
            activeTab?.pane === 'preview'
              ? 'text-[var(--ide-accent)]'
              : 'text-[var(--ide-text-muted)]'
          }`}
        >
          <SvgIcon d={ICONS.monitor} size={18} />
          <span>Előnézet</span>
        </button>

        <button
          type="button"
          onClick={() => openPane('shell')}
          className={`flex h-11 flex-1 flex-col items-center justify-center gap-0.5 rounded-lg text-[11px] font-medium cursor-pointer ${
            activeTab?.pane === 'shell'
              ? 'text-[var(--ide-accent)]'
              : 'text-[var(--ide-text-muted)]'
          }`}
        >
          <SvgIcon d={ICONS.shell} size={18} />
          <span>Terminál</span>
        </button>

        <button
          type="button"
          onClick={() => setShowAppSwitcher(true)}
          aria-label="Munkaterület lapok és eszközök megnyitása"
          className="flex h-11 flex-1 flex-col items-center justify-center gap-0.5 rounded-lg text-[11px] font-medium text-[var(--ide-text-muted)] cursor-pointer"
        >
          <SvgIcon d={ICONS.appSwitcher} size={18} />
          <span>Lapok ({tabs.length})</span>
        </button>
      </nav>
      </>
      )}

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
          />
        </div>
      )}

      <CommandPalette
        open={showCommandPalette}
        items={paletteItems}
        onClose={() => setShowCommandPalette(false)}
        onSelect={(item) => {
          if (item.kind === 'action' && item.id === 'cmd-home-apps') handleGoHome();
          else if (item.kind === 'file' && item.fileName) openFile(item.fileName);
          else if (item.pane) openPane(item.pane);
        }}
      />

      <AppSwitcher
        open={showAppSwitcher}
        tabs={tabs}
        files={files}
        activeTabId={activeTab?.id ?? ''}
        onSelectTab={(tab) => {
          setActiveTabId(tab.id);
          if (tab.fileName) setActiveFileName(tab.fileName);
        }}
        onCloseTab={closeTab}
        onQuickAction={handleQuickAction}
        onOpenFiles={() => setShowFileDrawer(true)}
        onOpenSearch={() => setShowCommandPalette(true)}
        onOpenHome={handleGoHome}
        onClose={() => setShowAppSwitcher(false)}
      />

      <ChatsDrawer
        open={showChatsDrawer}
        chats={chats}
        activeChatId={activeChat.id}
        onSelectChat={setActiveChatId}
        onDeleteChat={handleDeleteChat}
        onNewChat={handleNewChat}
        onClose={() => setShowChatsDrawer(false)}
      />

      <QuickActionDrawer
        action={quickActionDrawer}
        onClose={() => setQuickActionDrawer(null)}
        onConfigureDatabase={() => {
          openPane('database');
        }}
        onOpenPane={(pane) => openPane(pane)}
        onOpenActiveEditor={() => openPane('codeEditor', activeFileName)}
      />

      <FloatingPipPreview
        visible={pipActive}
        isRunning={isRunning}
        files={committedPreviewFiles}
        revision={previewRevision}
        liveSrc={
          workspaceId && previewSourceMode === 'live'
            ? (livePreviewInfo?.proxyUrl ?? livePreviewInfo?.url ?? null)
            : null
        }
        onExpand={() => {
          setPipActive(false);
          openPane('preview');
        }}
        onClose={() => setPipActive(false)}
      />
    </div>
  );
}
