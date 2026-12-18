import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GoogleGenAI,
  ThinkingLevel,
  Type,
  createPartFromFunctionResponse,
  type Content,
  type FunctionDeclaration,
} from '@google/genai';
import { WebSocketServer } from 'ws';
import {
  HttpStatusError,
  attachWorkspaceWebSockets,
  compileWorkspaceTarget,
  createOrResumeWorkspace,
  createWorkspaceDirectory,
  deleteWorkspaceFile,
  detectOpenWorkspacePorts,
  getWorkspaceConfigInfo,
  getWorkspacePreviewUrl,
  getWorkspaceStatus,
  handlePreviewHttpProxy,
  installNixPackages,
  installPythonVersion,
  installWorkspacePackages,
  installWorkspaceRuntime,
  listWorkspaceFiles,
  listWorkspaceRuntimes,
  moveWorkspaceEntry,
  pauseWorkspace,
  readWorkspaceFile,
  runWorkspaceCommand,
  searchNixPackages,
  terminateWorkspace,
  writeWorkspaceFile,
} from './server/e2bWorkspaceManager.ts';
import {
  getDeploymentLogs,
  getPublishedAppBySlug,
  getWorkspaceDatabaseStatus,
  listWorkspaceDatabaseTables,
  listWorkspaceDeployments,
  provisionWorkspaceDatabase,
  publishWorkspaceApp,
  runWorkspaceDatabaseQuery,
  stopWorkspaceDeployment,
  verifyPublishedAppAccess,
} from './server/workspaceServices.ts';

dotenv.config({ path: '.env.local' });
dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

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
      const body = req.body as {
        target_file?: unknown;
        backend_type?: unknown;
      } | undefined;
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
      const body = req.body as {
        manager?: unknown;
        packages?: unknown;
      } | undefined;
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
        for (const [k, v] of Object.entries(body.secrets as Record<string, unknown>)) {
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
        portMapping: typeof body.portMapping === 'string' ? body.portMapping : '3000 -> 80',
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
      const target = typeof req.query.target === 'string' ? req.query.target : undefined;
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
    description: 'List files and directories inside /home/user/workspace or a subdirectory.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        path: {
          type: Type.STRING,
          description: 'Relative or workspace path to list (defaults to workspace root).',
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
    description: 'Execute a shell command in /home/user/workspace inside the cloud sandbox.',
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
      const targetPath = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : undefined;
      const entries = await listWorkspaceFiles(workspaceId, targetPath);
      const filtered = entries
        .filter((e) => !isBlockedAgentPath(e.path))
        .map((e) => ({ name: e.name, path: e.path, is_directory: e.is_directory, size: e.size }));
      return {
        output: { entries: filtered },
        summary: `Listed ${filtered.length} entries${targetPath ? ` in ${targetPath}` : ''}`,
        ok: true,
      };
    }
    if (name === 'read_file') {
      const filePath = typeof args.path === 'string' ? args.path.trim() : '';
      if (!filePath || isBlockedAgentPath(filePath)) {
        return { output: { error: 'Access to requested file path is not allowed.' }, summary: `Blocked read: ${filePath}`, ok: false };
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
        return { output: { error: 'Cannot write to protected path.' }, summary: `Blocked write: ${filePath}`, ok: false };
      }
      const res = await writeWorkspaceFile(workspaceId, filePath, content);
      modifiedFiles.add(filePath.replace(/^\/home\/user\/workspace\//, '').replace(/^\/+/, ''));
      return {
        output: { ok: true, path: res.path, bytes: content.length },
        summary: `Wrote ${filePath}`,
        ok: true,
      };
    }
    if (name === 'run_command') {
      const command = typeof args.command === 'string' ? args.command.trim() : '';
      if (!command) {
        return { output: { error: 'Command cannot be empty.' }, summary: 'Empty command', ok: false };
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
      const manager = typeof args.manager === 'string' ? args.manager.trim().toLowerCase() : '';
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
    return { output: { error: `Unknown tool: ${name}` }, summary: `Unknown tool: ${name}`, ok: false };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Tool execution error';
    return { output: { error: message }, summary: `${name} failed: ${message}`, ok: false };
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
            ...(hasSandboxTools ? { tools: [{ functionDeclarations: WORKSPACE_AGENT_TOOL_DECLARATIONS }] } : {}),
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
