import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  FileTree as AiFileTree,
  FileTreeActions,
  FileTreeFile,
  FileTreeFolder,
  FileTreeIcon,
  FileTreeName,
} from '@/components/ai-elements/file-tree';
import { useDismissOnOutsideClick } from '../lib/useOutsideClick';
import {
  ensureDirectoryPermission,
  listBookmarkFiles,
  supportsDirectoryBookmarks,
  type ExternalBookmarkFileItem,
  type ExternalFolderBookmark,
} from '../lib/externalFiles';
import { hasOwnFile } from '../lib/workspaceLogic';
import type { WorkspaceFile } from '../types/workspace';
import { FileTypeGlyph } from './FileIcons';
import { ICONS, SvgIcon } from './Icons';

interface FileTreeProps {
  files: Record<string, WorkspaceFile>;
  activeFileName: string;
  onSelectFile: (fileName: string) => void;
  onCreateFile: (fileName: string) => { ok: boolean; error?: string };
  onDuplicateFile: (fileName: string) => void;
  onDeleteFile: (fileName: string) => void;
  onBack?: () => void;
  searchQuery?: string;
  onSearchQueryChange?: (q: string) => void;
  compact?: boolean;
  revealNonce?: number;
  onRefreshFiles?: () => void;
  isRefreshingFiles?: boolean;
  bookmarks?: ExternalFolderBookmark[];
  externalLinkedFiles?: Record<string, { bookmarkId: string; bookmarkName: string; relPath: string }>;
  onAddBookmark?: () => Promise<void> | void;
  onRemoveBookmark?: (id: string) => Promise<void> | void;
  onOpenExternalBookmarkFile?: (
    bookmark: ExternalFolderBookmark,
    item: ExternalBookmarkFileItem,
  ) => Promise<void> | void;
  onSaveBackExternalFile?: (fileName: string) => Promise<void> | void;
  onImportFromFilesApp?: (imported: Array<{ name: string; content: string }>) => Promise<void> | void;
  onExportFile?: (fileName: string) => Promise<void> | void;
}

interface MenuState {
  fileName: string;
  top: number;
  left: number;
}

interface TreeFolderNode {
  name: string;
  path: string;
  folders: TreeFolderNode[];
  files: { file: WorkspaceFile; baseName: string }[];
}

const PACKAGER_FOLDER_PATH = '__packager__';

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function getParentFolderPaths(fileName: string): string[] {
  const parts = fileName.split('/').filter(Boolean);
  const parents: string[] = [];
  for (let i = 0; i < parts.length - 1; i += 1) {
    parents.push(parts.slice(0, i + 1).join('/'));
  }
  return parents;
}

function buildFolderTree(fileList: WorkspaceFile[], prefix = ''): TreeFolderNode {
  interface MutableNode {
    name: string;
    path: string;
    folders: Map<string, MutableNode>;
    files: { file: WorkspaceFile; baseName: string }[];
  }

  const root: MutableNode = {
    name: '',
    path: prefix,
    folders: new Map(),
    files: [],
  };

  for (const file of fileList) {
    const parts = file.name.split('/').filter(Boolean);
    if (parts.length === 0) continue;

    let current = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const segment = parts[i]!;
      const relPath = parts.slice(0, i + 1).join('/');
      const fullPath = prefix ? `${prefix}/${relPath}` : relPath;
      let next = current.folders.get(segment);
      if (!next) {
        next = {
          name: segment,
          path: fullPath,
          folders: new Map(),
          files: [],
        };
        current.folders.set(segment, next);
      }
      current = next;
    }
    current.files.push({ file, baseName: parts[parts.length - 1]! });
  }

  const finalize = (node: MutableNode): TreeFolderNode => ({
    name: node.name,
    path: node.path,
    folders: Array.from(node.folders.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(finalize),
    files: [...node.files].sort((a, b) => a.baseName.localeCompare(b.baseName)),
  });

  return finalize(root);
}

function collectFolderPaths(node: TreeFolderNode, out: Set<string>): void {
  for (const folder of node.folders) {
    out.add(folder.path);
    collectFolderPaths(folder, out);
  }
}

interface TreeFileItemProps {
  file: WorkspaceFile;
  displayName: string;
  isActive: boolean;
  isMenuOpen: boolean;
  compact: boolean;
  onToggleMenu: (fileName: string, buttonEl: HTMLButtonElement) => void;
  registerRowRef: (fileName: string, el: HTMLDivElement | null) => void;
  registerMenuBtnRef: (fileName: string, el: HTMLButtonElement | null) => void;
}

const TreeFileItem = memo(function TreeFileItem({
  file,
  displayName,
  isActive,
  isMenuOpen,
  compact,
  onToggleMenu,
  registerRowRef,
  registerMenuBtnRef,
}: TreeFileItemProps) {
  const rowRef = useCallback(
    (el: HTMLDivElement | null) => {
      registerRowRef(file.name, el);
    },
    [file.name, registerRowRef],
  );

  const menuBtnRef = useCallback(
    (el: HTMLButtonElement | null) => {
      registerMenuBtnRef(file.name, el);
    },
    [file.name, registerMenuBtnRef],
  );

  return (
    <FileTreeFile
      ref={rowRef}
      path={file.name}
      name={displayName}
      aria-current={isActive ? 'page' : undefined}
      className={`group rounded-lg px-2 transition-colors ${
        compact ? 'h-9' : 'h-10'
      } ${
        isActive
          ? 'bg-[var(--ide-surface-active)] text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-active)]'
          : 'text-[var(--ide-text-secondary)] hover:bg-[var(--ide-surface-hover)] hover:text-[var(--ide-text-primary)]'
      }`}
    >
      <span className="size-3.5 shrink-0" />
      <FileTreeIcon className="flex h-5 w-5 items-center justify-center">
        <FileTypeGlyph fileName={file.name} size={compact ? 16 : 18} />
      </FileTreeIcon>
      <FileTreeName className="flex-1 text-[13px] font-medium font-sans">
        {displayName}
      </FileTreeName>
      <FileTreeActions>
        <button
          ref={menuBtnRef}
          type="button"
          aria-label={`Fájlműveletek: ${file.name}`}
          aria-haspopup="menu"
          aria-expanded={isMenuOpen}
          onClick={(e) => {
            e.stopPropagation();
            onToggleMenu(file.name, e.currentTarget);
          }}
          className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--ide-text-muted)] hover:bg-[var(--ide-surface-hover)] hover:text-[var(--ide-text-primary)] cursor-pointer"
        >
          <SvgIcon d={ICONS.moreVert} size={15} />
        </button>
      </FileTreeActions>
    </FileTreeFile>
  );
});

interface TreeBranchProps {
  node: TreeFolderNode;
  activeFileName: string;
  openMenuFileName: string | null;
  compact: boolean;
  onToggleMenu: (fileName: string, buttonEl: HTMLButtonElement) => void;
  registerRowRef: (fileName: string, el: HTMLDivElement | null) => void;
  registerMenuBtnRef: (fileName: string, el: HTMLButtonElement | null) => void;
}

function TreeBranch({
  node,
  activeFileName,
  openMenuFileName,
  compact,
  onToggleMenu,
  registerRowRef,
  registerMenuBtnRef,
}: TreeBranchProps) {
  return (
    <>
      {node.folders.map((folder) => (
        <FileTreeFolder
          key={folder.path}
          path={folder.path}
          name={folder.name}
          className="font-sans text-[13px] text-[var(--ide-text-secondary)]"
        >
          <TreeBranch
            node={folder}
            activeFileName={activeFileName}
            openMenuFileName={openMenuFileName}
            compact={compact}
            onToggleMenu={onToggleMenu}
            registerRowRef={registerRowRef}
            registerMenuBtnRef={registerMenuBtnRef}
          />
        </FileTreeFolder>
      ))}
      {node.files.map(({ file, baseName }) => (
        <TreeFileItem
          key={file.name}
          file={file}
          displayName={baseName}
          isActive={activeFileName === file.name}
          isMenuOpen={openMenuFileName === file.name}
          compact={compact}
          onToggleMenu={onToggleMenu}
          registerRowRef={registerRowRef}
          registerMenuBtnRef={registerMenuBtnRef}
        />
      ))}
    </>
  );
}

export function FileTree({
  files,
  activeFileName,
  onSelectFile,
  onCreateFile,
  onDuplicateFile,
  onDeleteFile,
  onBack,
  searchQuery: externalQuery,
  onSearchQueryChange,
  compact = false,
  revealNonce = 0,
  onRefreshFiles,
  isRefreshingFiles = false,
  bookmarks = [],
  externalLinkedFiles = {},
  onAddBookmark,
  onRemoveBookmark,
  onOpenExternalBookmarkFile,
  onSaveBackExternalFile,
  onImportFromFilesApp,
  onExportFile,
}: FileTreeProps) {
  const createErrorId = useId();

  const isFullyControlled =
    externalQuery !== undefined && onSearchQueryChange !== undefined;

  const [internalQuery, setInternalQuery] = useState(externalQuery ?? '');
  const [showNewFileInput, setShowNewFileInput] = useState(false);
  const [newFileName, setNewFileName] = useState('');
  const [createError, setCreateError] = useState('');
  const [openMenu, setOpenMenu] = useState<MenuState | null>(null);
  const [expandedBookmarkIds, setExpandedBookmarkIds] = useState<Record<string, boolean>>({});
  const [bookmarkFilesById, setBookmarkFilesById] = useState<
    Record<string, ExternalBookmarkFileItem[]>
  >({});
  const [bookmarkTruncatedById, setBookmarkTruncatedById] = useState<Record<string, boolean>>({});
  const [bookmarkLoadingId, setBookmarkLoadingId] = useState<string | null>(null);
  const [bookmarkError, setBookmarkError] = useState<string>('');
  const filesAppInputRef = useRef<HTMLInputElement>(null);
  const canUseDirBookmarks = supportsDirectoryBookmarks();
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => {
    const initial = new Set<string>([PACKAGER_FOLDER_PATH]);
    for (const key of Object.keys(files)) {
      for (const parent of getParentFolderPaths(key)) {
        initial.add(parent);
      }
    }
    return initial;
  });

  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const menuBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const menuRef = useRef<HTMLDivElement>(null);
  const duplicateMenuItemRef = useRef<HTMLButtonElement>(null);
  const deleteMenuItemRef = useRef<HTMLButtonElement>(null);
  const lastRevealNonceRef = useRef<number>(revealNonce);
  const pendingRevealFileRef = useRef<string | null>(null);
  const restoreFocusFileRef = useRef<string | null>(null);
  const knownFolderPathsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!isFullyControlled && externalQuery !== undefined) {
      setInternalQuery(externalQuery);
    }
  }, [externalQuery, isFullyControlled]);

  const query = isFullyControlled ? externalQuery : internalQuery;

  const setQuery = useCallback(
    (val: string) => {
      if (!isFullyControlled) {
        setInternalQuery(val);
      }
      onSearchQueryChange?.(val);
    },
    [isFullyControlled, onSearchQueryChange],
  );

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpenMenu((prev) => {
      if (prev && restoreFocus) {
        restoreFocusFileRef.current = prev.fileName;
      }
      return null;
    });
  }, []);

  const dismissMenuOnOutsideClick = useCallback(() => {
    closeMenu(false);
  }, [closeMenu]);

  useDismissOnOutsideClick(Boolean(openMenu), dismissMenuOnOutsideClick);

  useEffect(() => {
    if (!openMenu && restoreFocusFileRef.current) {
      const targetName = restoreFocusFileRef.current;
      restoreFocusFileRef.current = null;
      menuBtnRefs.current.get(targetName)?.focus();
    }
  }, [openMenu]);

  const registerRowRef = useCallback((fileName: string, el: HTMLDivElement | null) => {
    if (el) {
      rowRefs.current.set(fileName, el);
    } else {
      rowRefs.current.delete(fileName);
    }
  }, []);

  const registerMenuBtnRef = useCallback(
    (fileName: string, el: HTMLButtonElement | null) => {
      if (el) {
        menuBtnRefs.current.set(fileName, el);
      } else {
        menuBtnRefs.current.delete(fileName);
      }
    },
    [],
  );

  const preparedFiles = useMemo(() => {
    const entries = Object.keys(files).map((key) => {
      const file = files[key]!;
      return {
        file,
        nameLower: file.name.toLowerCase(),
      };
    });
    entries.sort((a, b) => a.file.name.localeCompare(b.file.name));
    return entries;
  }, [files]);

  const totalFileCount = preparedFiles.length;
  const normalizedQuery = query.trim().toLowerCase();

  const { rootTree, packagerTree, visibleFileNames, allFolderPaths } = useMemo(() => {
    const root: WorkspaceFile[] = [];
    const packager: WorkspaceFile[] = [];
    const names = new Set<string>();
    const searchRegex = normalizedQuery
      ? new RegExp(escapeRegExp(normalizedQuery), 'iu')
      : null;

    for (const entry of preparedFiles) {
      const { file, nameLower } = entry;
      if (
        searchRegex &&
        !nameLower.includes(normalizedQuery) &&
        !searchRegex.test(file.content)
      ) {
        continue;
      }
      names.add(file.name);
      if (file.category === 'packager') {
        packager.push(file);
      } else {
        root.push(file);
      }
    }

    const rTree = buildFolderTree(root);
    const pTree = buildFolderTree(packager, PACKAGER_FOLDER_PATH);
    const folderSet = new Set<string>();
    collectFolderPaths(rTree, folderSet);
    if (packager.length > 0) {
      folderSet.add(PACKAGER_FOLDER_PATH);
      collectFolderPaths(pTree, folderSet);
    }

    return {
      rootTree: rTree,
      packagerTree: pTree,
      visibleFileNames: names,
      allFolderPaths: folderSet,
    };
  }, [preparedFiles, normalizedQuery]);

  knownFolderPathsRef.current = allFolderPaths;

  const effectiveExpandedPaths = useMemo(() => {
    if (normalizedQuery.length > 0) {
      return allFolderPaths;
    }
    return expandedPaths;
  }, [allFolderPaths, expandedPaths, normalizedQuery]);

  useEffect(() => {
    if (openMenu && (!hasOwnFile(files, openMenu.fileName) || !visibleFileNames.has(openMenu.fileName))) {
      setOpenMenu(null);
    }
  }, [files, openMenu, visibleFileNames]);

  const positionMenuToViewport = useCallback((fileName: string) => {
    const btn = menuBtnRefs.current.get(fileName);
    const menuEl = menuRef.current;
    if (!btn || !menuEl) return;

    const btnRect = btn.getBoundingClientRect();
    const menuRect = menuEl.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 8;

    const menuWidth = menuRect.width || 160;
    const menuHeight = menuRect.height || 88;

    let top = btnRect.bottom + 4;
    if (top + menuHeight > vh - margin) {
      const above = btnRect.top - menuHeight - 4;
      top = above >= margin ? above : Math.max(margin, vh - menuHeight - margin);
    }
    top = Math.max(margin, Math.min(top, Math.max(margin, vh - menuHeight - margin)));

    let left = btnRect.right - menuWidth;
    left = Math.max(margin, Math.min(left, Math.max(margin, vw - menuWidth - margin)));

    setOpenMenu((prev) => {
      if (!prev || prev.fileName !== fileName) return prev;
      if (prev.top === top && prev.left === left) return prev;
      return { fileName, top, left };
    });
  }, []);

  useLayoutEffect(() => {
    if (!openMenu) return;
    positionMenuToViewport(openMenu.fileName);
  }, [openMenu?.fileName, positionMenuToViewport]);

  useEffect(() => {
    if (!openMenu) return;
    duplicateMenuItemRef.current?.focus();

    const onResize = () => positionMenuToViewport(openMenu.fileName);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
    };
  }, [openMenu?.fileName, positionMenuToViewport]);

  useEffect(() => {
    if (revealNonce <= 0 || revealNonce === lastRevealNonceRef.current) {
      return;
    }
    lastRevealNonceRef.current = revealNonce;

    if (!activeFileName || !hasOwnFile(files, activeFileName)) {
      return;
    }

    const targetFile = files[activeFileName]!;
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      const prefix = targetFile.category === 'packager' ? `${PACKAGER_FOLDER_PATH}/` : '';
      if (targetFile.category === 'packager') {
        next.add(PACKAGER_FOLDER_PATH);
      }
      for (const parent of getParentFolderPaths(activeFileName)) {
        next.add(`${prefix}${parent}`);
      }
      return next;
    });
    if (!visibleFileNames.has(activeFileName) && query.trim() !== '') {
      setQuery('');
    }
    pendingRevealFileRef.current = activeFileName;
  }, [revealNonce, activeFileName, files, visibleFileNames, query, setQuery]);

  useEffect(() => {
    const targetName = pendingRevealFileRef.current;
    if (!targetName) return;

    const targetEl = rowRefs.current.get(targetName);
    if (!targetEl) return;

    pendingRevealFileRef.current = null;
    const raf = requestAnimationFrame(() => {
      rowRefs.current.get(targetName)?.scrollIntoView({
        block: 'nearest',
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      });
    });
    return () => cancelAnimationFrame(raf);
  }, [visibleFileNames, expandedPaths, activeFileName]);

  const handleTreeSelect = useCallback(
    (selectedPath: string) => {
      if (knownFolderPathsRef.current.has(selectedPath)) {
        setExpandedPaths((prev) => {
          const next = new Set(prev);
          if (next.has(selectedPath)) {
            next.delete(selectedPath);
          } else {
            next.add(selectedPath);
          }
          return next;
        });
        return;
      }
      onSelectFile(selectedPath);
    },
    [onSelectFile],
  );

  const handleToggleMenu = useCallback((fileName: string, buttonEl: HTMLButtonElement) => {
    const rect = buttonEl.getBoundingClientRect();
    setOpenMenu((prev) =>
      prev?.fileName === fileName
        ? null
        : {
            fileName,
            top: rect.bottom + 4,
            left: Math.max(8, rect.right - 160),
          },
    );
  }, []);

  const handleCreateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const res = onCreateFile(newFileName);
    if (!res.ok) {
      setCreateError(res.error ?? 'Nem sikerült létrehozni a fájlt.');
      return;
    }
    const createdParents = getParentFolderPaths(newFileName.trim());
    if (createdParents.length > 0) {
      setExpandedPaths((prev) => {
        const next = new Set(prev);
        for (const p of createdParents) next.add(p);
        return next;
      });
    }
    setNewFileName('');
    setCreateError('');
    setShowNewFileInput(false);
  };

  const handleMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
      return;
    }
    if (e.key === 'Tab') {
      closeMenu(false);
      return;
    }
    const menuItems = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [],
    );
    if (menuItems.length === 0) return;
    const currentIdx = menuItems.findIndex((item) => item === document.activeElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const nextIdx = currentIdx >= 0 ? (currentIdx + 1) % menuItems.length : 0;
      menuItems[nextIdx]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prevIdx =
        currentIdx >= 0
          ? (currentIdx - 1 + menuItems.length) % menuItems.length
          : menuItems.length - 1;
      menuItems[prevIdx]?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      menuItems[0]?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      menuItems[menuItems.length - 1]?.focus();
    }
  };

  const activeMenuTarget =
    openMenu && hasOwnFile(files, openMenu.fileName) && visibleFileNames.has(openMenu.fileName)
      ? openMenu
      : null;

  const hasPackagerFiles =
    packagerTree.files.length > 0 || packagerTree.folders.length > 0;

  return (
    <div className="flex h-full w-full flex-col bg-[var(--ide-bg-primary)] text-[var(--ide-text-primary)] select-none">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--ide-border)] px-3 py-2.5 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              aria-label="Vissza a fájlokból"
              className="flex h-9 w-9 items-center justify-center rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer shrink-0"
            >
              <SvgIcon d={ICONS.chevronLeft} size={18} />
            </button>
          )}
          <SvgIcon d={ICONS.folder} size={17} className="text-[var(--ide-text-muted)] shrink-0" />
          <span className="truncate text-sm font-semibold">Fájlok</span>
          <span className="text-xs text-[var(--ide-text-muted)] tabular-nums">
            ({totalFileCount})
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {onRefreshFiles && (
            <button
              type="button"
              onClick={onRefreshFiles}
              disabled={isRefreshingFiles}
              aria-label="Fájlok frissítése a sandboxból"
              className="flex h-8 items-center gap-1 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-2.5 text-xs font-medium text-[var(--ide-text-secondary)] hover:bg-[var(--ide-surface-hover)] hover:text-[var(--ide-text-primary)] disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
            >
              {isRefreshingFiles ? 'Szinkron...' : 'Frissítés'}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setShowNewFileInput((v) => !v);
              setCreateError('');
            }}
            aria-label="Új fájl létrehozása"
            aria-expanded={showNewFileInput}
            className="flex h-8 items-center gap-1.5 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-2.5 text-xs font-medium text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer whitespace-nowrap shrink-0"
          >
            <SvgIcon d={ICONS.plus} size={14} />
            Új fájl
          </button>
        </div>
      </div>

      {showNewFileInput && (
        <form
          onSubmit={handleCreateSubmit}
          className="border-b border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-3 py-2.5 space-y-2 shrink-0"
        >
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={newFileName}
              onChange={(e) => {
                setNewFileName(e.target.value);
                setCreateError('');
              }}
              placeholder="pl. src/app.ts vagy utils.py"
              autoFocus
              aria-label="Új fájlnév"
              aria-invalid={Boolean(createError)}
              aria-describedby={createError ? createErrorId : undefined}
              className="h-9 flex-1 min-w-0 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 text-xs text-[var(--ide-text-primary)] placeholder:text-[var(--ide-text-muted)]"
            />
            <button
              type="submit"
              className="h-9 rounded-lg bg-[var(--ide-accent)] px-3 text-xs font-semibold text-white hover:bg-[var(--ide-accent-hover)] cursor-pointer whitespace-nowrap shrink-0"
            >
              Létrehozás
            </button>
            <button
              type="button"
              onClick={() => {
                setShowNewFileInput(false);
                setCreateError('');
              }}
              className="h-9 rounded-lg border border-[var(--ide-border)] px-2.5 text-xs text-[var(--ide-text-secondary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer whitespace-nowrap shrink-0"
            >
              Mégse
            </button>
          </div>
          {createError && (
            <p id={createErrorId} role="alert" className="text-xs text-[var(--ide-red)]">
              {createError}
            </p>
          )}
        </form>
      )}

      <div className="px-3 py-2 shrink-0">
        <div className="flex items-center gap-2 rounded-lg border border-[var(--ide-border)] focus-within:border-[var(--ide-accent)] bg-[var(--ide-bg-secondary)] px-2.5 h-9 transition-colors">
          <SvgIcon d={ICONS.search} size={14} className="text-[var(--ide-text-muted)] shrink-0" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Fájlok vagy kód szűrése..."
            aria-label="Fájlok szűrése"
            className="borderless-focus w-full bg-transparent text-xs text-[var(--ide-text-primary)] placeholder:text-[var(--ide-text-muted)]"
          />
          {query && (
            <button
              type="button"
              aria-label="Szűrő törlése"
              onClick={() => setQuery('')}
              className="text-[var(--ide-text-muted)] hover:text-[var(--ide-text-primary)] cursor-pointer"
            >
              <SvgIcon d={ICONS.close} size={14} />
            </button>
          )}
        </div>
      </div>

      <div
        onScroll={() => closeMenu(false)}
        className="flex-1 overflow-y-auto px-1 pb-4"
      >
        {visibleFileNames.size > 0 ? (
          <AiFileTree
            expanded={effectiveExpandedPaths}
            onExpandedChange={setExpandedPaths}
            selectedPath={activeFileName}
            onSelect={handleTreeSelect}
            className="rounded-none border-0 bg-transparent font-sans text-[13px]"
          >
            <TreeBranch
              node={rootTree}
              activeFileName={activeFileName}
              openMenuFileName={activeMenuTarget?.fileName ?? null}
              compact={compact}
              onToggleMenu={handleToggleMenu}
              registerRowRef={registerRowRef}
              registerMenuBtnRef={registerMenuBtnRef}
            />
            {hasPackagerFiles && (
              <div className="mt-2 border-t border-[var(--ide-border-subtle)] pt-2">
                <FileTreeFolder
                  path={PACKAGER_FOLDER_PATH}
                  name={`Csomagkezelő fájlok (${packagerTree.files.length + packagerTree.folders.length})`}
                  className="font-sans text-xs text-[var(--ide-text-muted)]"
                >
                  <TreeBranch
                    node={packagerTree}
                    activeFileName={activeFileName}
                    openMenuFileName={activeMenuTarget?.fileName ?? null}
                    compact={compact}
                    onToggleMenu={handleToggleMenu}
                    registerRowRef={registerRowRef}
                    registerMenuBtnRef={registerMenuBtnRef}
                  />
                </FileTreeFolder>
              </div>
            )}
          </AiFileTree>
        ) : (
          <div className="py-8 px-4 text-center text-xs text-[var(--ide-text-muted)]">
            {totalFileCount === 0 && !normalizedQuery
              ? 'Még nincsenek fájlok ebben a munkaterületben. Kattints az Új fájl gombra a létrehozáshoz.'
              : `Nincs a(z) \u201e${query}\u201d keresésnek megfelelő fájl.`}
          </div>
        )}

        {(onImportFromFilesApp || onAddBookmark) && (
          <div className="mt-3 border-t border-[var(--ide-border-subtle)] px-2 pt-3 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ide-text-muted)]">
                Fájlok app és külső mappák
              </span>
              <div className="flex items-center gap-1.5">
                {onImportFromFilesApp && (
                  <>
                    <input
                      ref={filesAppInputRef}
                      type="file"
                      accept=".txt,.md,.markdown,.py,.js,.mjs,.cjs,.ts,.tsx,.jsx,.html,.htm,.css,.json,.yml,.yaml,.toml,.xml,.svg,.csv,.sql,.sh,.bash,.env,.ini,.cfg,.conf,.zig,.fut,.rs,.go,.rb,.php,.java,.kt,.kts,.swift,.dart,.lua,.nix,.c,.h,.cpp,.hpp,text/*,application/json,application/javascript,application/xml"
                      multiple
                      onChange={async (e) => {
                        const selected = e.target.files;
                        if (!selected || selected.length === 0) return;
                        setBookmarkError('');
                        try {
                          const imported: Array<{ name: string; content: string }> = [];
                          for (const file of Array.from(selected).slice(0, 20)) {
                            if (file.size > 1024 * 1024) {
                              throw new Error(`A fájl túl nagy (${file.name}, max 1 MB).`);
                            }
                            const isBinaryMime =
                              Boolean(file.type) &&
                              !file.type.startsWith('text/') &&
                              file.type !== 'image/svg+xml' &&
                              !/json|javascript|ecmascript|xml|yaml|x-sh|x-python|typescript|sql|toml|csv/.test(
                                file.type,
                              );
                            if (isBinaryMime) {
                              throw new Error(
                                `Csak szöveges vagy forráskód fájlok importálhatók (${file.name}).`,
                              );
                            }
                            const textContent = await file.text();
                            if (textContent.includes('\0')) {
                              throw new Error(
                                `A bináris fájl nem szerkeszthető szövegként (${file.name}).`,
                              );
                            }
                            imported.push({
                              name: file.name,
                              content: textContent,
                            });
                          }
                          await onImportFromFilesApp(imported);
                        } catch (err) {
                          setBookmarkError(
                            err instanceof Error
                              ? err.message
                              : 'Nem sikerült betölteni a Fájlok appból.',
                          );
                        } finally {
                          e.target.value = '';
                        }
                      }}
                      className="hidden"
                    />
                    <button
                      type="button"
                      onClick={() => filesAppInputRef.current?.click()}
                      className="h-7 rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-2 text-[11px] font-medium text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)] cursor-pointer whitespace-nowrap"
                    >
                      Megnyitás (Fájlok)
                    </button>
                  </>
                )}
                {onAddBookmark && canUseDirBookmarks && (
                  <button
                    type="button"
                    onClick={async () => {
                      setBookmarkError('');
                      try {
                        await onAddBookmark();
                      } catch (err) {
                        setBookmarkError(
                          err instanceof Error
                            ? err.message
                            : 'Nem sikerült hozzáadni a mappakönyvjelzőt.',
                        );
                      }
                    }}
                    className="h-7 rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-2 text-[11px] font-medium text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)] cursor-pointer whitespace-nowrap"
                  >
                    + Mappa könyvjelző
                  </button>
                )}
              </div>
            </div>

            {bookmarkError && (
              <p role="alert" className="text-[11px] text-[var(--ide-red)]">
                {bookmarkError}
              </p>
            )}

            {bookmarks.length > 0 ? (
              <div className="space-y-1.5">
                {bookmarks.map((bm) => {
                  const isOpen = Boolean(expandedBookmarkIds[bm.id]);
                  const items = bookmarkFilesById[bm.id] ?? [];
                  const isLoading = bookmarkLoadingId === bm.id;
                  return (
                    <div
                      key={bm.id}
                      className="rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-2 space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={async () => {
                            const nextOpen = !isOpen;
                            setExpandedBookmarkIds((prev) => ({ ...prev, [bm.id]: nextOpen }));
                            if (!nextOpen) return;
                            setBookmarkLoadingId(bm.id);
                            setBookmarkError('');
                            try {
                              const ok = await ensureDirectoryPermission(bm.handle, 'readwrite');
                              if (!ok) {
                                throw new Error('Nincs hozzáférési engedély a mappához.');
                              }
                              const listed = await listBookmarkFiles(bm.handle);
                              setBookmarkFilesById((prev) => ({ ...prev, [bm.id]: listed.items }));
                              setBookmarkTruncatedById((prev) => ({
                                ...prev,
                                [bm.id]: listed.truncated,
                              }));
                            } catch (err) {
                              setBookmarkError(
                                err instanceof Error
                                  ? err.message
                                  : 'Nem sikerült listázni a külső mappa fájljait.',
                              );
                            } finally {
                              setBookmarkLoadingId(null);
                            }
                          }}
                          className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs font-medium text-[var(--ide-text-primary)] cursor-pointer"
                        >
                          <SvgIcon
                            d={isOpen ? ICONS.chevronDown : ICONS.chevronRight}
                            size={13}
                            className="shrink-0 text-[var(--ide-text-muted)]"
                          />
                          <SvgIcon
                            d={ICONS.folder}
                            size={14}
                            className="shrink-0 text-[var(--ide-accent)]"
                          />
                          <span className="truncate">{bm.name}</span>
                        </button>
                        {onRemoveBookmark && (
                          <button
                            type="button"
                            aria-label={`${bm.name} könyvjelző eltávolítása`}
                            onClick={() => void onRemoveBookmark(bm.id)}
                            className="flex h-6 w-6 items-center justify-center rounded text-[var(--ide-text-muted)] hover:text-[var(--ide-red)] cursor-pointer shrink-0"
                          >
                            <SvgIcon d={ICONS.trash} size={12} />
                          </button>
                        )}
                      </div>

                      {isOpen && (
                        <div className="max-h-40 overflow-y-auto space-y-0.5 pl-3">
                          {isLoading ? (
                            <p className="py-1 text-[11px] text-[var(--ide-text-muted)]">
                              Betöltés...
                            </p>
                          ) : items.length === 0 ? (
                            <p className="py-1 text-[11px] text-[var(--ide-text-muted)]">
                              Üres mappa
                            </p>
                          ) : (
                            <>
                              {items.map((item) => (
                                <button
                                  key={item.path}
                                  type="button"
                                  onClick={() => void onOpenExternalBookmarkFile?.(bm, item)}
                                  className="flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-[11px] text-[var(--ide-text-secondary)] hover:bg-[var(--ide-surface-hover)] hover:text-[var(--ide-text-primary)] cursor-pointer"
                                >
                                  <FileTypeGlyph fileName={item.name} size={13} />
                                  <span className="truncate">{item.path}</span>
                                </button>
                              ))}
                              {bookmarkTruncatedById[bm.id] && (
                                <p className="pt-1 text-[10px] text-[var(--ide-amber)]">
                                  Csak az első 400 fájl látható.
                                </p>
                              )}
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="text-[11px] leading-relaxed text-[var(--ide-text-muted)]">
                {canUseDirBookmarks
                  ? 'Tűzz ki külső mappát egyetlen kattintással a közvetlen szerkesztéshez, vagy nyiss meg fájlokat az Apple Fájlok appból.'
                  : 'Nyiss meg fájlokat az Apple Fájlok / iCloud Drive választóból, majd szerkeszd és oszd meg őket vissza.'}
              </p>
            )}
          </div>
        )}
      </div>

      {activeMenuTarget && (
        <div
          ref={menuRef}
          role="menu"
          aria-label={`Műveletek: ${activeMenuTarget.fileName}`}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={handleMenuKeyDown}
          style={{ top: activeMenuTarget.top, left: activeMenuTarget.left }}
          className="menu-animate fixed z-50 w-52 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-1 shadow-xl"
        >
          <button
            ref={duplicateMenuItemRef}
            type="button"
            role="menuitem"
            onClick={() => {
              const target = activeMenuTarget.fileName;
              closeMenu(true);
              onDuplicateFile(target);
            }}
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-xs text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer whitespace-nowrap"
          >
            <SvgIcon d={ICONS.duplicate} size={14} className="text-[var(--ide-text-muted)]" />
            Duplikálás
          </button>
          {onExportFile && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const target = activeMenuTarget.fileName;
                closeMenu(false);
                void onExportFile(target);
              }}
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-xs text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer whitespace-nowrap"
            >
              <SvgIcon d={ICONS.download} size={14} className="text-[var(--ide-text-muted)]" />
              Export / Megosztás
            </button>
          )}
          {onSaveBackExternalFile && externalLinkedFiles[activeMenuTarget.fileName] && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const target = activeMenuTarget.fileName;
                closeMenu(false);
                void onSaveBackExternalFile(target);
              }}
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-xs text-[var(--ide-accent)] hover:bg-[var(--ide-surface-hover)] cursor-pointer whitespace-nowrap"
            >
              <SvgIcon d={ICONS.folder} size={14} />
              Mentés külső mappába
            </button>
          )}
          <button
            ref={deleteMenuItemRef}
            type="button"
            role="menuitem"
            onClick={() => {
              const target = activeMenuTarget.fileName;
              closeMenu(false);
              onDeleteFile(target);
            }}
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-xs text-[var(--ide-red)] hover:bg-[var(--ide-red-soft)] cursor-pointer whitespace-nowrap"
          >
            <SvgIcon d={ICONS.trash} size={14} />
            Fájl törlése
          </button>
        </div>
      )}
    </div>
  );
}
