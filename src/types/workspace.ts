export type PaneType =
  | 'agent'
  | 'publishing'
  | 'preview'
  | 'secrets'
  | 'database'
  | 'shell'
  | 'userSettings'
  | 'workflows'
  | 'readme'
  | 'codeEditor'
  | 'developer'
  | 'git';

export interface PersistedEditorState {
  tabs?: Array<{ id: string; type: string; fileName?: string; title?: string }>;
  activeTabId?: string;
  activeFileName?: string;
  previewPort?: number;
  previewSourceMode?: string;
  cursorByFile?: Record<string, { start: number; end: number }>;
  scrollByFile?: Record<string, number>;
  updatedAt?: number;
}

export interface PersistedPackageManifest {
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

export interface GitFileChange {
  path: string;
  status: string;
  oldPath?: string;
}

export interface GitRemoteEntry {
  name: string;
  fetchUrl: string;
  pushUrl: string;
}

export interface GitStatusResponse {
  initialized: boolean;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  userName: string;
  userEmail: string;
  remotes: GitRemoteEntry[];
  staged: GitFileChange[];
  unstaged: GitFileChange[];
  untracked: string[];
  conflicted: string[];
  stashCount: number;
}

export interface GitCommitEntry {
  hash: string;
  shortHash: string;
  authorName: string;
  authorEmail: string;
  timestamp: number;
  subject: string;
  refs: string[];
}

export interface GitBranchesResponse {
  local: Array<{ name: string; current: boolean; upstream: string | null }>;
  remote: string[];
}

export interface GitStashEntry {
  index: number;
  ref: string;
  message: string;
}

export interface WorkspaceFile {
  name: string;
  content: string;
  language: string;
  category: 'root' | 'packager';
  modifiedAt: number;
}

export interface SecretEntry {
  id: string;
  key: string;
  value: string;
  isConfig: boolean;
  updatedAt: number;
}

export interface WorkflowItem {
  id: string;
  name: string;
  command: string;
  description: string;
  lastRunAt?: number;
  lastStatus?: 'idle' | 'running' | 'success' | 'error';
  lastOutput?: string;
}

export interface AgentFileEdit {
  fileName: string;
  content: string;
  applied?: boolean;
  previousContent?: string | null;
  baseContent?: string | null;
  partial?: boolean;
}

export type AgentActionKind =
  | 'installRuntime'
  | 'installPythonVersion'
  | 'installNix'
  | 'installPackages'
  | 'runCommand';

export interface AgentActionItem {
  id: string;
  kind: AgentActionKind;
  label: string;
  runtime?: string;
  pythonVersion?: string;
  manager?: 'pip' | 'uv' | 'npm' | 'cargo' | 'go' | 'nix';
  packages?: string[];
  command?: string;
  status?: 'idle' | 'running' | 'success' | 'error';
  output?: string;
}

export interface AgentMessage {
  id: string;
  role: 'user' | 'assistant' | 'error';
  text: string;
  timestamp: number;
  fileEdits?: AgentFileEdit[];
  actions?: AgentActionItem[];
}

export interface ChatSession {
  id: string;
  title: string;
  messages: AgentMessage[];
  createdAt: number;
  updatedAt: number;
}

export interface OpenTab {
  id: string;
  pane: PaneType;
  title: string;
  fileName?: string;
  timestamp: number;
}

export type QuickActionId = 'secrets' | 'database' | 'newTab';

export interface UserSettingsState {
  agentPosition: 'leftSidebar' | 'rightSidebar';
  agentAudio: boolean;
  agentPush: boolean;
  autoPreview: boolean;
  forwardPorts: 'automatic' | 'manual' | 'off' | 'disabled';
  fontSize: 12 | 13 | 14 | 16;
  indentSize: 2 | 4;
  wordWrap: boolean;
  theme: 'Dark' | 'Light';
}

export interface DeploymentRecord {
  id: string;
  workspaceId?: string;
  slug?: string;
  url: string;
  directUrl?: string;
  deploymentType: 'Autoscale' | 'Reserved VM' | 'Static';
  publishedAt: number;
  buildCommand: string;
  runCommand: string;
  portMapping: string;
  port?: number;
  pid?: number | null;
  buildLog?: string;
  status?: 'Live' | 'Stopped' | 'Failed' | 'Superseded';
}

export interface SshKeyRecord {
  id: string;
  label: string;
  publicKey: string;
  privateKeyPem: string;
  createdAt: number;
}

export type AppTemplateId = 'web' | 'python-server' | 'python-cli' | 'node-server' | 'blank';

export interface WorkspaceAppRecord {
  id: string;
  name: string;
  description: string;
  template: AppTemplateId;
  createdAt: number;
  updatedAt: number;
  lastOpenedAt: number;
  fileCount: number;
  languages: string[];
  cloudWorkspaceId?: string | null;
}

