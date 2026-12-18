import fs from 'node:fs';
import path from 'node:path';
import posixPath from 'node:path/posix';
import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  HttpStatusError,
  RUNTIME_PATH_PREFIX,
  WORKSPACE_ROOT,
  getOrAwakeSession,
  runSandboxCommand,
  shellQuote,
} from './e2bWorkspaceManager.ts';

const DEPLOYMENTS_INDEX_FILE = path.resolve(
  process.cwd(),
  '.workspace-deployments.json',
);

const SAFE_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/;
const SAFE_ENV_KEY_REGEX = /^[A-Z_][A-Z0-9_]{0,127}$/;

export interface WorkspaceDeploymentRecord {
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

const deploymentsById = new Map<string, WorkspaceDeploymentRecord>();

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

loadDeploymentsIndex();

export function sanitizeDeploymentClientRecord(
  rec: WorkspaceDeploymentRecord,
): Omit<WorkspaceDeploymentRecord, 'logPath'> {
  const { logPath: _ignored, ...rest } = rec;
  return rest;
}

export function normalizeDeploySlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .split('/')[0]
    ?.split(':')[0] ?? '';

  const firstLabel = cleaned.includes('.') ? (cleaned.split('.')[0] ?? cleaned) : cleaned;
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
  sandbox: Awaited<ReturnType<typeof getOrAwakeSession>>['sandbox'],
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
  sandbox: Awaited<ReturnType<typeof getOrAwakeSession>>['sandbox'],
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


export async function publishWorkspaceApp(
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
    throw new HttpStatusError(400, 'Run command is required to publish a live service.');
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
    buildLog = [buildRes.stdout, buildRes.stderr].filter(Boolean).join('\n').slice(-12000);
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

export function listWorkspaceDeployments(workspaceId: string) {
  return Array.from(deploymentsById.values())
    .filter((d) => d.workspaceId === workspaceId)
    .sort((a, b) => b.publishedAt - a.publishedAt)
    .map(sanitizeDeploymentClientRecord);
}

export async function stopWorkspaceDeployment(
  workspaceId: string,
  deployId: string,
) {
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

export async function getDeploymentLogs(workspaceId: string, deployId: string) {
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

export function getPublishedAppBySlug(slug: string): WorkspaceDeploymentRecord | null {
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

export function parseCookieHeader(header: string | undefined): Record<string, string> {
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

export function verifyPublishedAppAccess(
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

export async function getWorkspaceDatabaseStatus(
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

export async function provisionWorkspaceDatabase(workspaceId: string) {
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
      installRes.stderr.trim() || installRes.stdout.trim() || 'PostgreSQL provisioning failed.',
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
    throw new HttpStatusError(400, 'Database file must reside in /home/user/workspace.');
  }
  return normalized;
}

export async function listWorkspaceDatabaseTables(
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
      throw new HttpStatusError(400, res.stderr.trim() || 'Failed to inspect SQLite database.');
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

export async function runWorkspaceDatabaseQuery(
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
    throw new HttpStatusError(400, 'SQL query must be between 1 and 20,000 characters.');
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
      throw new HttpStatusError(400, res.stderr.trim() || res.stdout.trim() || 'SQL execution error.');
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
    throw new HttpStatusError(400, res.stderr.trim() || res.stdout.trim() || 'PostgreSQL query error.');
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


