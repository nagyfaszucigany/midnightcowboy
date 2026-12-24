import type {
  GitBranchesResponse,
  GitCommitEntry,
  GitStashEntry,
  GitStatusResponse,
  PersistedEditorState,
  PersistedPackageManifest,
} from '../types/workspace';

export interface WorkspaceConfigResponse {
  configured: boolean;
  template: string;
  rootPath: string;
  defaultRuntime?: string;
}

export interface WorkspaceSessionResponse {
  workspace_id: string;
  sandbox_id?: string;
  status: string;
  root_path: string;
  template_id?: string;
  restored?: boolean;
  default_runtime?: string;
  editor_state?: PersistedEditorState;
  packages?: PersistedPackageManifest;
}

export interface WorkspaceFileEntry {
  name: string;
  path: string;
  is_directory: boolean;
  size: number | null;
  mtime_ms?: number | null;
}

export interface WorkspacePreviewResponse {
  port: number;
  url: string;
  proxy_url?: string;
}

export interface WorkspaceCompileResponse {
  stdout: string;
  stderr: string;
  exit_code: number;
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

export interface WorkspaceRuntimesResponse {
  defaultRuntime: string;
  runtimes: WorkspaceRuntimeEntry[];
  uvInstalled?: boolean;
  nixInstalled?: boolean;
  pythonVersions?: string[];
  nixPackages?: string[];
}

export interface NixSearchResult {
  attr: string;
  pname: string;
  version: string;
  description: string;
}

export interface WorkspacePythonInstallResponse {
  version: string;
  activeVersion: string | null;
  pythonVersions: string[];
  stdout: string;
  stderr: string;
  exit_code: number;
}

export interface WorkspaceNixInstallResponse {
  packages: string[];
  nixPackages: string[];
  stdout: string;
  stderr: string;
  exit_code: number;
}

export interface WorkspaceRuntimeInstallResponse {
  runtime: WorkspaceRuntimeEntry;
  stdout: string;
  stderr: string;
  exit_code: number;
}

export interface WorkspacePackagesInstallResponse {
  manager: PackageManagerId;
  packages: string[];
  stdout: string;
  stderr: string;
  exit_code: number;
}

export interface WorkspaceExecResponse {
  stdout: string;
  stderr: string;
  exit_code: number;
}

export class WorkspaceApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'WorkspaceApiError';
    this.status = status;
  }
}

function tryParseJson(raw: string): { ok: true; value: unknown } | { ok: false } {
  if (!raw.trim()) {
    return { ok: true, value: undefined };
  }
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

async function parseJsonResponse<T>(res: Response): Promise<T> {
  const raw = await res.text();
  const parsedResult = tryParseJson(raw);
  if (!res.ok) {
    const errObj =
      parsedResult.ok && parsedResult.value && typeof parsedResult.value === 'object'
        ? (parsedResult.value as { error?: string; detail?: string })
        : null;
    throw new WorkspaceApiError(
      errObj?.error ||
        errObj?.detail ||
        `Request failed (${res.status} ${res.statusText})`.trim(),
      res.status,
    );
  }
  if (!parsedResult.ok) {
    throw new WorkspaceApiError(
      `Invalid JSON response (${res.status} ${res.statusText})`.trim(),
      res.status,
    );
  }
  if (parsedResult.value === undefined) {
    if (res.status === 204) {
      return undefined as T;
    }
    throw new WorkspaceApiError(
      `Empty JSON response (${res.status} ${res.statusText})`.trim(),
      res.status,
    );
  }
  return parsedResult.value as T;
}

export async function fetchWorkspaceConfig(): Promise<WorkspaceConfigResponse> {
  const res = await fetch('/api/workspaces/config');
  return parseJsonResponse<WorkspaceConfigResponse>(res);
}

export async function createOrConnectWorkspace(params?: {
  workspace_id?: string;
  template?: string;
  app_id?: string;
  label?: string;
}): Promise<WorkspaceSessionResponse> {
  const res = await fetch('/api/workspaces', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params ?? {}),
  });
  return parseJsonResponse<WorkspaceSessionResponse>(res);
}

export interface PersistedSessionSummary {
  workspace_id: string;
  sandbox_id: string;
  template_id: string;
  status: string;
  app_id: string | null;
  label: string | null;
  created_at: number;
  last_opened_at: number;
  has_editor_state: boolean;
  package_counts: {
    pip: number;
    uv: number;
    npm: number;
    cargo: number;
    go: number;
    nix: number;
    pythonVersions: number;
    runtimes: number;
    updatedAt: number;
  } | null;
}

export async function fetchWorkspaceSessions(): Promise<{
  sessions: PersistedSessionSummary[];
}> {
  const res = await fetch('/api/workspaces/sessions');
  return parseJsonResponse(res);
}

export async function findWorkspaceSessionByApp(appId: string): Promise<{
  found: boolean;
  session: {
    workspace_id: string;
    sandbox_id: string;
    template_id: string;
    status: string;
    app_id: string | null;
    label: string | null;
    created_at: number;
    last_opened_at: number;
    editor_state: PersistedEditorState | null;
    packages: PersistedPackageManifest | null;
  } | null;
}> {
  const res = await fetch(
    `/api/workspaces/by-app/${encodeURIComponent(appId)}`,
  );
  return parseJsonResponse(res);
}

export async function fetchWorkspaceEditorState(workspaceId: string): Promise<{
  workspace_id: string;
  app_id: string | null;
  label: string | null;
  last_opened_at: number;
  editor_state: PersistedEditorState | null;
  packages: PersistedPackageManifest | null;
}> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/state`,
  );
  return parseJsonResponse(res);
}

export async function saveWorkspaceEditorState(
  workspaceId: string,
  payload: {
    app_id?: string;
    label?: string;
    editor_state?: PersistedEditorState;
  },
  opts?: { keepalive?: boolean },
): Promise<{ ok: boolean; editor_state: PersistedEditorState | null }> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/state`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: opts?.keepalive,
    },
  );
  return parseJsonResponse(res);
}

export async function getPackageSnapshot(workspaceId: string): Promise<{
  manifest: PersistedPackageManifest;
  totalCount: number;
}> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/packages/snapshot`,
  );
  return parseJsonResponse(res);
}

export async function createPackageSnapshot(workspaceId: string): Promise<{
  manifest: PersistedPackageManifest;
  totalCount: number;
}> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/packages/snapshot`,
    { method: 'POST' },
  );
  return parseJsonResponse(res);
}

export async function restorePackageSnapshot(
  workspaceId: string,
  manifest?: PersistedPackageManifest,
): Promise<{
  restored: Record<string, number>;
  errors: string[];
  manifest: PersistedPackageManifest;
}> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/packages/restore`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(manifest ? { manifest } : {}),
    },
  );
  return parseJsonResponse(res);
}

export async function fetchWorkspaceStatus(
  workspaceId: string,
): Promise<{ workspace_id: string; status: string; sandbox_id?: string }> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}`,
  );
  return parseJsonResponse(res);
}

export async function pauseWorkspaceSession(
  workspaceId: string,
): Promise<{ status: string }> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/pause`,
    { method: 'POST' },
  );
  return parseJsonResponse(res);
}

export async function terminateWorkspaceSession(
  workspaceId: string,
): Promise<{ status: string }> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}`,
    { method: 'DELETE' },
  );
  return parseJsonResponse(res);
}

export async function listRemoteFiles(
  workspaceId: string,
  targetPath = '/home/user/workspace',
  recursive = true,
): Promise<WorkspaceFileEntry[]> {
  const qs = new URLSearchParams({
    path: targetPath,
    recursive: recursive ? 'true' : 'false',
  });
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/files?${qs.toString()}`,
  );
  return parseJsonResponse<WorkspaceFileEntry[]>(res);
}

export async function readRemoteFile(
  workspaceId: string,
  filePath: string,
): Promise<{ path: string; content: string }> {
  const qs = new URLSearchParams({ path: filePath });
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/file?${qs.toString()}`,
  );
  return parseJsonResponse(res);
}

export async function writeRemoteFile(
  workspaceId: string,
  filePath: string,
  content: string,
  keepalive = false,
): Promise<{ success: boolean; path: string }> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/file`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: filePath, content }),
      keepalive,
    },
  );
  return parseJsonResponse(res);
}

export async function deleteRemoteFile(
  workspaceId: string,
  filePath: string,
): Promise<{ success: boolean }> {
  const qs = new URLSearchParams({ path: filePath });
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/file?${qs.toString()}`,
    { method: 'DELETE' },
  );
  return parseJsonResponse(res);
}

export async function fetchWorkspacePreview(
  workspaceId: string,
  port: number,
): Promise<WorkspacePreviewResponse> {
  const qs = new URLSearchParams({ port: String(port) });
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/preview?${qs.toString()}`,
  );
  return parseJsonResponse(res);
}

export async function fetchOpenWorkspacePorts(
  workspaceId: string,
): Promise<{ ports: number[] }> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/ports`,
  );
  return parseJsonResponse(res);
}

export async function compileRemoteTarget(
  workspaceId: string,
  targetFile: string,
  backendType: 'c' | 'multicore' = 'multicore',
): Promise<WorkspaceCompileResponse> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/compile`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target_file: targetFile,
        backend_type: backendType,
      }),
    },
  );
  return parseJsonResponse(res);
}

export async function fetchWorkspaceRuntimes(
  workspaceId: string,
): Promise<WorkspaceRuntimesResponse> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/runtimes`,
  );
  return parseJsonResponse<WorkspaceRuntimesResponse>(res);
}

export async function installWorkspaceRuntime(
  workspaceId: string,
  runtime: SupportedRuntimeId | string,
): Promise<WorkspaceRuntimeInstallResponse> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/runtimes/install`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runtime }),
    },
  );
  return parseJsonResponse<WorkspaceRuntimeInstallResponse>(res);
}

export async function installWorkspacePackages(
  workspaceId: string,
  manager: PackageManagerId,
  packages: string[],
): Promise<WorkspacePackagesInstallResponse> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/packages/install`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ manager, packages }),
    },
  );
  return parseJsonResponse<WorkspacePackagesInstallResponse>(res);
}

export async function runWorkspaceCommandRemote(
  workspaceId: string,
  command: string,
): Promise<WorkspaceExecResponse> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/exec`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command }),
    },
  );
  return parseJsonResponse<WorkspaceExecResponse>(res);
}

export async function installPythonVersionRemote(
  workspaceId: string,
  version: string,
): Promise<WorkspacePythonInstallResponse> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/python/install`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version }),
    },
  );
  return parseJsonResponse<WorkspacePythonInstallResponse>(res);
}

export async function installNixPackagesRemote(
  workspaceId: string,
  packages: string[],
): Promise<WorkspaceNixInstallResponse> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/nix/install`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ packages }),
    },
  );
  return parseJsonResponse<WorkspaceNixInstallResponse>(res);
}

export async function searchNixPackagesRemote(
  workspaceId: string,
  query: string,
): Promise<{ query: string; results: NixSearchResult[] }> {
  const qs = new URLSearchParams({ q: query });
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/nix/search?${qs.toString()}`,
  );
  return parseJsonResponse<{ query: string; results: NixSearchResult[] }>(res);
}

export interface LiveDeploymentRecord {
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
  buildLog: string;
  status: 'Live' | 'Stopped' | 'Failed' | 'Superseded';
  publishedAt: number;
}

export interface WorkspaceDatabaseStatus {
  postgresInstalled: boolean;
  postgresRunning: boolean;
  databaseUrlConfigured: boolean;
  maskedDatabaseUrl: string | null;
  sqliteFiles: string[];
}

export interface WorkspaceDatabaseTableInfo {
  name: string;
  schema: string;
  rowCount: number;
  columns: { name: string; type: string; nullable: boolean }[];
}

export interface WorkspaceDatabaseQueryResult {
  columns: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
  durationMs: number;
  message: string;
}

export async function fetchWorkspaceDeployments(
  workspaceId: string,
): Promise<{ deployments: LiveDeploymentRecord[] }> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/deployments`,
  );
  return parseJsonResponse(res);
}

export async function publishWorkspaceDeployment(
  workspaceId: string,
  payload: {
    domain: string;
    deploymentType: 'Autoscale' | 'Reserved VM' | 'Static';
    buildCommand: string;
    runCommand: string;
    portMapping: string;
    secrets: Record<string, string>;
  },
): Promise<{
  ok: boolean;
  error?: string;
  deployment: LiveDeploymentRecord;
}> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/deployments`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
  );
  const raw = await res.text();
  const parsedResult = tryParseJson(raw);
  const obj =
    parsedResult.ok && parsedResult.value && typeof parsedResult.value === 'object'
      ? (parsedResult.value as {
          ok?: boolean;
          error?: string;
          deployment?: LiveDeploymentRecord;
        })
      : null;
  if (obj?.deployment) {
    return {
      ok: Boolean(obj.ok),
      error: obj.error,
      deployment: obj.deployment,
    };
  }
  if (!res.ok) {
    throw new WorkspaceApiError(
      obj?.error || `Deployment failed (${res.status} ${res.statusText})`.trim(),
      res.status,
    );
  }
  if (!parsedResult.ok || !obj) {
    throw new WorkspaceApiError(
      `Invalid deployment response (${res.status} ${res.statusText})`.trim(),
      res.status,
    );
  }
  return obj as {
    ok: boolean;
    error?: string;
    deployment: LiveDeploymentRecord;
  };
}

export async function stopWorkspaceDeploymentRemote(
  workspaceId: string,
  deployId: string,
): Promise<{ deployment: LiveDeploymentRecord }> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/deployments/${encodeURIComponent(deployId)}/stop`,
    { method: 'POST' },
  );
  return parseJsonResponse(res);
}

export async function fetchDeploymentLogsRemote(
  workspaceId: string,
  deployId: string,
): Promise<{ status: string; buildLog: string; runtimeLog: string }> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/deployments/${encodeURIComponent(deployId)}/logs`,
  );
  return parseJsonResponse(res);
}

export async function fetchWorkspaceDatabaseStatus(
  workspaceId: string,
): Promise<WorkspaceDatabaseStatus> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/database/status`,
  );
  return parseJsonResponse(res);
}

export async function provisionWorkspaceDatabaseRemote(
  workspaceId: string,
): Promise<{ status: WorkspaceDatabaseStatus; envVars: Record<string, string> }> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/database/provision`,
    { method: 'POST' },
  );
  return parseJsonResponse(res);
}

export async function fetchWorkspaceDatabaseTables(
  workspaceId: string,
  target?: string,
): Promise<{
  engine: 'postgresql' | 'sqlite';
  target: string;
  tables: WorkspaceDatabaseTableInfo[];
}> {
  const qs = target ? `?${new URLSearchParams({ target }).toString()}` : '';
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/database/tables${qs}`,
  );
  return parseJsonResponse(res);
}

export async function runWorkspaceDatabaseQueryRemote(
  workspaceId: string,
  sql: string,
  target?: string,
): Promise<WorkspaceDatabaseQueryResult> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/database/query`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql, target }),
    },
  );
  return parseJsonResponse(res);
}

export function buildWorkspaceWsUrl(
  workspaceId: string,
  channel: 'terminal' | 'run' | 'device',
): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws/workspaces/${encodeURIComponent(workspaceId)}/${channel}`;
}

function gitBase(workspaceId: string): string {
  return `/api/workspaces/${encodeURIComponent(workspaceId)}/git`;
}

export async function fetchGitStatus(
  workspaceId: string,
): Promise<GitStatusResponse> {
  const res = await fetch(`${gitBase(workspaceId)}/status`);
  return parseJsonResponse(res);
}

export async function gitInit(
  workspaceId: string,
  defaultBranch = 'main',
): Promise<{ ok: boolean; status: GitStatusResponse }> {
  const res = await fetch(`${gitBase(workspaceId)}/init`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ defaultBranch }),
  });
  return parseJsonResponse(res);
}

export async function gitClone(
  workspaceId: string,
  params: { url: string; branch?: string; token?: string },
): Promise<{ ok: boolean; status: GitStatusResponse }> {
  const res = await fetch(`${gitBase(workspaceId)}/clone`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return parseJsonResponse(res);
}

export async function gitSaveConfig(
  workspaceId: string,
  params: { userName?: string; userEmail?: string },
): Promise<{ ok: boolean; status: GitStatusResponse }> {
  const res = await fetch(`${gitBase(workspaceId)}/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return parseJsonResponse(res);
}

export async function gitStage(
  workspaceId: string,
  params: { paths?: string[]; all?: boolean },
): Promise<{ ok: boolean; status: GitStatusResponse }> {
  const res = await fetch(`${gitBase(workspaceId)}/stage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return parseJsonResponse(res);
}

export async function gitUnstage(
  workspaceId: string,
  params: { paths?: string[]; all?: boolean },
): Promise<{ ok: boolean; status: GitStatusResponse }> {
  const res = await fetch(`${gitBase(workspaceId)}/unstage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return parseJsonResponse(res);
}

export async function gitDiscard(
  workspaceId: string,
  params: { paths: string[]; untracked?: boolean },
): Promise<{ ok: boolean; status: GitStatusResponse }> {
  const res = await fetch(`${gitBase(workspaceId)}/discard`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return parseJsonResponse(res);
}

export async function gitCommit(
  workspaceId: string,
  params: { message: string; amend?: boolean },
): Promise<{ ok: boolean; output: string; status: GitStatusResponse }> {
  const res = await fetch(`${gitBase(workspaceId)}/commit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return parseJsonResponse(res);
}

export async function fetchGitDiff(
  workspaceId: string,
  params: { path?: string; staged?: boolean; commit?: string },
): Promise<{ diff: string; truncated: boolean }> {
  const qs = new URLSearchParams();
  if (params.path) qs.set('path', params.path);
  if (params.staged) qs.set('staged', 'true');
  if (params.commit) qs.set('commit', params.commit);
  const res = await fetch(`${gitBase(workspaceId)}/diff?${qs.toString()}`);
  return parseJsonResponse(res);
}

export async function fetchGitLog(
  workspaceId: string,
  limit = 40,
): Promise<{ commits: GitCommitEntry[] }> {
  const qs = new URLSearchParams({ limit: String(limit) });
  const res = await fetch(`${gitBase(workspaceId)}/log?${qs.toString()}`);
  return parseJsonResponse(res);
}

export async function fetchGitBranches(
  workspaceId: string,
): Promise<GitBranchesResponse> {
  const res = await fetch(`${gitBase(workspaceId)}/branches`);
  return parseJsonResponse(res);
}

export async function gitCreateBranch(
  workspaceId: string,
  name: string,
  checkout = true,
): Promise<{
  ok: boolean;
  status: GitStatusResponse;
  branches: GitBranchesResponse;
}> {
  const res = await fetch(`${gitBase(workspaceId)}/branches`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, checkout }),
  });
  return parseJsonResponse(res);
}

export async function gitDeleteBranch(
  workspaceId: string,
  name: string,
  force = false,
): Promise<{
  ok: boolean;
  status: GitStatusResponse;
  branches: GitBranchesResponse;
}> {
  const qs = new URLSearchParams({ name, force: force ? 'true' : 'false' });
  const res = await fetch(`${gitBase(workspaceId)}/branches?${qs.toString()}`, {
    method: 'DELETE',
  });
  return parseJsonResponse(res);
}

export async function gitCheckout(
  workspaceId: string,
  target: string,
): Promise<{
  ok: boolean;
  status: GitStatusResponse;
  branches: GitBranchesResponse;
}> {
  const res = await fetch(`${gitBase(workspaceId)}/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target }),
  });
  return parseJsonResponse(res);
}

export async function gitMerge(
  workspaceId: string,
  branch: string,
): Promise<{ ok: boolean; output: string; status: GitStatusResponse }> {
  const res = await fetch(`${gitBase(workspaceId)}/merge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ branch }),
  });
  return parseJsonResponse(res);
}

export async function gitManageRemote(
  workspaceId: string,
  params: { action: 'add' | 'set-url' | 'remove'; name: string; url?: string },
): Promise<{ ok: boolean; status: GitStatusResponse }> {
  const res = await fetch(`${gitBase(workspaceId)}/remote`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return parseJsonResponse(res);
}

export async function gitFetch(
  workspaceId: string,
  params?: { prune?: boolean; token?: string },
): Promise<{
  ok: boolean;
  output: string;
  status: GitStatusResponse;
  branches: GitBranchesResponse;
}> {
  const res = await fetch(`${gitBase(workspaceId)}/fetch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params ?? {}),
  });
  return parseJsonResponse(res);
}

export async function gitPull(
  workspaceId: string,
  params?: { remote?: string; branch?: string; token?: string },
): Promise<{ ok: boolean; output: string; status: GitStatusResponse }> {
  const res = await fetch(`${gitBase(workspaceId)}/pull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params ?? {}),
  });
  return parseJsonResponse(res);
}

export async function gitPush(
  workspaceId: string,
  params?: {
    remote?: string;
    branch?: string;
    setUpstream?: boolean;
    token?: string;
  },
): Promise<{ ok: boolean; output: string; status: GitStatusResponse }> {
  const res = await fetch(`${gitBase(workspaceId)}/push`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params ?? {}),
  });
  return parseJsonResponse(res);
}

export async function fetchGitStashes(
  workspaceId: string,
): Promise<{ stashes: GitStashEntry[] }> {
  const res = await fetch(`${gitBase(workspaceId)}/stash`);
  return parseJsonResponse(res);
}

export async function gitStashAction(
  workspaceId: string,
  params: {
    action: 'push' | 'pop' | 'apply' | 'drop';
    message?: string;
    index?: number;
  },
): Promise<{ ok: boolean; output: string; status: GitStatusResponse }> {
  const res = await fetch(`${gitBase(workspaceId)}/stash`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return parseJsonResponse(res);
}

export interface ShortcutInputFilePayload {
  name: string;
  content: string;
  encoding?: 'utf8' | 'base64';
}

export interface ShortcutJobEntry {
  jobId: string;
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
  output: string;
  background: boolean;
  statusUrl: string;
  timedOutWaiting?: boolean;
}

export async function runWorkspaceShortcutRemote(
  workspaceId: string,
  params: {
    script?: string;
    code?: string;
    args?: string[];
    stdin?: string;
    files?: ShortcutInputFilePayload[];
    background?: boolean;
    timeoutMs?: number;
  },
): Promise<ShortcutJobEntry> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/shortcuts/run`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    },
  );
  return parseJsonResponse(res);
}

export async function fetchShortcutJobsRemote(
  workspaceId: string,
): Promise<{ jobs: ShortcutJobEntry[] }> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/shortcuts/jobs`,
  );
  return parseJsonResponse(res);
}

export async function cancelShortcutJobRemote(
  workspaceId: string,
  jobId: string,
): Promise<ShortcutJobEntry> {
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/shortcuts/jobs/${encodeURIComponent(jobId)}/cancel`,
    { method: 'POST' },
  );
  return parseJsonResponse(res);
}

