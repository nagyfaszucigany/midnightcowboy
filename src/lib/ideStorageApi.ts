export interface IdeBootstrapResponse {
  empty: boolean;
  apps: unknown[];
  activeAppId: string | null;
  viewMode: 'home' | 'ide';
  settings: unknown;
  sshKeys: unknown[] | null;
  snapshots: Record<string, Record<string, unknown>>;
}

const writeQueue = new Map<string, Promise<void>>();

function enqueueWrite(queueKey: string, task: () => Promise<void>): Promise<void> {
  const prev = writeQueue.get(queueKey) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  writeQueue.set(queueKey, next);
  return next.finally(() => {
    if (writeQueue.get(queueKey) === next) {
      writeQueue.delete(queueKey);
    }
  });
}

async function assertOkJson<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data?.error) message = data.error;
    } catch {
    }
    throw new Error(message);
  }
  return (await res.json()) as T;
}

export async function fetchIdeBootstrap(): Promise<IdeBootstrapResponse> {
  const res = await fetch('/api/ide-state/bootstrap', { cache: 'no-store' });
  return assertOkJson<IdeBootstrapResponse>(res);
}

export async function migrateIdeStateToDb(payload: {
  apps: unknown[];
  activeAppId?: string;
  viewMode?: 'home' | 'ide';
  settings?: unknown;
  sshKeys?: unknown[];
  snapshots: Record<string, unknown>;
}): Promise<IdeBootstrapResponse> {
  const res = await fetch('/api/ide-state/migrate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return assertOkJson<IdeBootstrapResponse>(res);
}

export function saveIdeMetaRemote(
  meta: {
    activeAppId?: string;
    viewMode?: 'home' | 'ide';
    settings?: unknown;
    sshKeys?: unknown[];
    apps?: unknown[];
  },
  opts?: { keepalive?: boolean },
): Promise<void> {
  return enqueueWrite('meta', async () => {
    const res = await fetch('/api/ide-state/meta', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(meta),
      keepalive: opts?.keepalive,
    });
    if (!res.ok) {
      throw new Error(`Meta save failed (${res.status})`);
    }
  });
}

export function saveIdeSnapshotRemote(
  appId: string,
  payload: {
    app?: unknown;
    meta?: Record<string, unknown>;
    snapshot: Record<string, unknown>;
  },
  opts?: { keepalive?: boolean },
): Promise<void> {
  return enqueueWrite(`snapshot:${appId}`, async () => {
    const res = await fetch(`/api/ide-state/apps/${encodeURIComponent(appId)}/snapshot`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: opts?.keepalive,
    });
    if (!res.ok) {
      throw new Error(`Snapshot save failed (${res.status})`);
    }
  });
}

export function saveIdeAppFieldRemote(
  appId: string,
  field: string,
  value: unknown,
  opts?: { keepalive?: boolean },
): Promise<void> {
  return enqueueWrite(`field:${appId}:${field}`, async () => {
    const res = await fetch(
      `/api/ide-state/apps/${encodeURIComponent(appId)}/field/${encodeURIComponent(field)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value }),
        keepalive: opts?.keepalive,
      },
    );
    if (!res.ok) {
      throw new Error(`Field save failed (${res.status})`);
    }
  });
}

export function sendIdeSnapshotBeacon(
  appId: string,
  payload: {
    app?: unknown;
    meta?: Record<string, unknown>;
    snapshot: Record<string, unknown>;
  },
): boolean {
  if (typeof navigator === 'undefined' || typeof navigator.sendBeacon !== 'function') {
    return false;
  }
  try {
    const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
    return navigator.sendBeacon(
      `/api/ide-state/apps/${encodeURIComponent(appId)}/beacon`,
      blob,
    );
  } catch {
    return false;
  }
}

export async function deleteIdeAppRemote(
  appId: string,
  nextActiveAppId?: string,
): Promise<void> {
  const qs = nextActiveAppId
    ? `?${new URLSearchParams({ nextActiveAppId }).toString()}`
    : '';
  const res = await fetch(`/api/ide-state/apps/${encodeURIComponent(appId)}${qs}`, {
    method: 'DELETE',
  });
  if (!res.ok) {
    throw new Error(`App delete failed (${res.status})`);
  }
}
