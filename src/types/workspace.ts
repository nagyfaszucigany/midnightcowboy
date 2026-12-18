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
  | 'developer';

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
  previousContent?: string;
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
  forwardPorts: string;
  fontSize: number;
  indentSize: number;
  wordWrap: boolean;
  theme: 'Dark' | 'Light';
}

export interface DeploymentRecord {
  id: string;
  workspaceId?: string;
  slug?: string;
  url: string;
  directUrl?: string;
  access: 'Public' | 'Private';
  deploymentType: 'Autoscale' | 'Reserved VM' | 'Static';
  publishedAt: number;
  buildCommand: string;
  runCommand: string;
  portMapping: string;
  port?: number;
  pid?: number | null;
  buildLog?: string;
  accessToken?: string;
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

