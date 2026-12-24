export interface ExternalFolderBookmark {
  id: string;
  name: string;
  handle: FileSystemDirectoryHandle;
  addedAt: number;
}

export interface ExternalBookmarkFileItem {
  name: string;
  path: string;
  handle: FileSystemFileHandle;
  size: number;
  lastModified: number;
}

const DB_NAME = 'workspace_external_bookmarks_db';
const STORE_NAME = 'folder_bookmarks';
const DB_VERSION = 1;

function openBookmarkDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('Az IndexedDB nem támogatott ebben a böngészőben.'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Nem sikerült megnyitni a könyvjelző-adatbázist.'));
  });
}

export function supportsDirectoryBookmarks(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function'
  );
}

export async function listFolderBookmarks(): Promise<ExternalFolderBookmark[]> {
  try {
    const db = await openBookmarkDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const store = tx.objectStore(STORE_NAME);
        const req = store.getAll();
        req.onsuccess = () => {
          const items = Array.isArray(req.result) ? (req.result as ExternalFolderBookmark[]) : [];
          resolve(items.sort((a, b) => b.addedAt - a.addedAt));
        };
        req.onerror = () => reject(req.error ?? new Error('Könyvjelzők lekérése sikertelen.'));
      });
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

export async function addFolderBookmark(): Promise<ExternalFolderBookmark | null> {
  const picker = (
    window as unknown as {
      showDirectoryPicker?: (opts?: { mode?: 'read' | 'readwrite' }) => Promise<FileSystemDirectoryHandle>;
    }
  ).showDirectoryPicker;
  if (typeof picker !== 'function') {
    throw new Error(
      'A külső mappa-könyvjelzőzés (File System Access API) nem támogatott ebben a böngészőben. Használd a Fájlok app megnyitása / exportálása opciót.',
    );
  }
  const handle = await picker({ mode: 'readwrite' });
  const bookmark: ExternalFolderBookmark = {
    id:
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `bm-${Date.now()}`,
    name: handle.name,
    handle,
    addedAt: Date.now(),
  };
  const db = await openBookmarkDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.put(bookmark);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? req.error ?? new Error('Könyvjelző mentése sikertelen.'));
      tx.onabort = () => reject(tx.error ?? req.error ?? new Error('Könyvjelző mentése megszakadt.'));
    });
  } finally {
    db.close();
  }
  return bookmark;
}

export async function removeFolderBookmark(id: string): Promise<void> {
  const db = await openBookmarkDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? req.error ?? new Error('Könyvjelző törlése sikertelen.'));
      tx.onabort = () => reject(tx.error ?? req.error ?? new Error('Könyvjelző törlése megszakadt.'));
    });
  } finally {
    db.close();
  }
}

export async function ensureDirectoryPermission(
  handle: FileSystemDirectoryHandle,
  mode: 'read' | 'readwrite' = 'readwrite',
): Promise<boolean> {
  const permApi = handle as FileSystemDirectoryHandle & {
    queryPermission?: (opts: { mode?: 'read' | 'readwrite' }) => Promise<'granted' | 'denied' | 'prompt'>;
    requestPermission?: (opts: { mode?: 'read' | 'readwrite' }) => Promise<'granted' | 'denied' | 'prompt'>;
  };
  if (typeof permApi.queryPermission === 'function') {
    const state = await permApi.queryPermission({ mode });
    if (state === 'granted') return true;
  }
  if (typeof permApi.requestPermission === 'function') {
    const state = await permApi.requestPermission({ mode });
    return state === 'granted';
  }
  return true;
}

const MAX_BOOKMARK_LIST_ITEMS = 400;

export interface ExternalBookmarkListResult {
  items: ExternalBookmarkFileItem[];
  truncated: boolean;
}

async function collectBookmarkFiles(
  handle: FileSystemDirectoryHandle,
  prefix: string,
  depth: number,
  state: { items: ExternalBookmarkFileItem[]; truncated: boolean },
): Promise<void> {
  if (depth > 4 || state.truncated) return;
  const iterable = handle as unknown as {
    entries: () => AsyncIterable<[string, FileSystemHandle]>;
  };
  for await (const [name, entry] of iterable.entries()) {
    if (state.items.length >= MAX_BOOKMARK_LIST_ITEMS) {
      state.truncated = true;
      break;
    }
    if (name.startsWith('.') || name === 'node_modules') continue;
    const relPath = prefix ? `${prefix}/${name}` : name;
    if (entry.kind === 'file') {
      const fileHandle = entry as FileSystemFileHandle;
      const file = await fileHandle.getFile();
      state.items.push({
        name,
        path: relPath,
        handle: fileHandle,
        size: file.size,
        lastModified: file.lastModified,
      });
    } else if (entry.kind === 'directory') {
      await collectBookmarkFiles(
        entry as FileSystemDirectoryHandle,
        relPath,
        depth + 1,
        state,
      );
    }
    if (state.items.length >= MAX_BOOKMARK_LIST_ITEMS) {
      state.truncated = true;
      break;
    }
  }
}

export async function listBookmarkFiles(
  handle: FileSystemDirectoryHandle,
): Promise<ExternalBookmarkListResult> {
  const state = { items: [] as ExternalBookmarkFileItem[], truncated: false };
  await collectBookmarkFiles(handle, '', 0, state);
  return {
    items: state.items.sort((a, b) => a.path.localeCompare(b.path)),
    truncated: state.truncated,
  };
}

export async function readExternalBookmarkFileText(
  handle: FileSystemFileHandle,
): Promise<string> {
  const file = await handle.getFile();
  if (file.size > 1024 * 1024) {
    throw new Error(`A fájl túl nagy szöveges szerkesztéshez (${Math.round(file.size / 1024)} KB).`);
  }
  return await file.text();
}

export async function writeExternalBookmarkFileText(
  dirHandle: FileSystemDirectoryHandle,
  relPath: string,
  content: string,
): Promise<void> {
  const granted = await ensureDirectoryPermission(dirHandle, 'readwrite');
  if (!granted) {
    throw new Error('Nincs írási engedély a külső könyvjelző mappára.');
  }
  const parts = relPath.split('/').filter(Boolean);
  if (parts.length === 0) {
    throw new Error('Érvénytelen fájlnév.');
  }
  let cursor = dirHandle;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cursor = await cursor.getDirectoryHandle(parts[i]!, { create: true });
  }
  const fileHandle = await cursor.getFileHandle(parts[parts.length - 1]!, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(content);
  await writable.close();
}

export async function exportTextFileToDevice(
  fileName: string,
  content: string,
): Promise<'shared' | 'downloaded'> {
  const baseName = fileName.split('/').pop() || 'document.txt';
  const file = new File([content], baseName, { type: 'text/plain;charset=utf-8' });
  const nav = navigator as Navigator & {
    canShare?: (data: { files?: File[] }) => boolean;
  };
  if (
    typeof nav.share === 'function' &&
    typeof nav.canShare === 'function' &&
    nav.canShare({ files: [file] })
  ) {
    try {
      await nav.share({ files: [file], title: baseName });
      return 'shared';
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new Error('Exportálás megszakítva.');
      }
    }
  }
  const blobUrl = URL.createObjectURL(file);
  const anchor = document.createElement('a');
  anchor.href = blobUrl;
  anchor.download = baseName;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(blobUrl), 2000);
  return 'downloaded';
}
