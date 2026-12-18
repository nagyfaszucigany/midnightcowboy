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
}

export interface WorkspaceFileEntry {
  name: string;
  path: string;
  is_directory: boolean;
  size: number | null;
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

async function parseJsonResponse<T>(res: Response): Promise<T> {
  const raw = await res.text();
  let parsed: unknown = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const errObj = parsed as { error?: string; detail?: string } | null;
    throw new Error(
      errObj?.error ||
        errObj?.detail ||
        `Request failed (${res.status} ${res.statusText})`.trim(),
    );
  }
  return parsed as T;
}

export async function fetchWorkspaceConfig(): Promise<WorkspaceConfigResponse> {
  const res = await fetch('/api/workspaces/config');
  return parseJsonResponse<WorkspaceConfigResponse>(res);
}

export async function createOrConnectWorkspace(params?: {
  workspace_id?: string;
  template?: string;
}): Promise<WorkspaceSessionResponse> {
  const res = await fetch('/api/workspaces', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params ?? {}),
  });
  return parseJsonResponse<WorkspaceSessionResponse>(res);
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
  access: 'Public' | 'Private';
  deploymentType: 'Autoscale' | 'Reserved VM' | 'Static';
  buildCommand: string;
  runCommand: string;
  portMapping: string;
  port: number;
  pid: number | null;
  buildLog: string;
  status: 'Live' | 'Stopped' | 'Failed' | 'Superseded';
  publishedAt: number;
  accessToken?: string;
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
    access: 'Public' | 'Private';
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
  let parsed: unknown = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  const obj = parsed as {
    ok?: boolean;
    error?: string;
    deployment?: LiveDeploymentRecord;
  } | null;
  if (obj?.deployment) {
    return {
      ok: Boolean(obj.ok),
      error: obj.error,
      deployment: obj.deployment,
    };
  }
  if (!res.ok) {
    throw new Error(obj?.error || `Deployment failed (${res.status})`);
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
  channel: 'terminal' | 'run',
): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws/workspaces/${encodeURIComponent(workspaceId)}/${channel}`;
}
