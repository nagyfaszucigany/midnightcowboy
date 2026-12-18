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
import { useDismissOnOutsideClick } from '../lib/useOutsideClick';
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
}

interface MenuState {
  fileName: string;
  top: number;
  left: number;
}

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

interface FileRowProps {
  file: WorkspaceFile;
  isActive: boolean;
  isMenuOpen: boolean;
  compact: boolean;
  onSelectFile: (fileName: string) => void;
  onToggleMenu: (fileName: string, buttonEl: HTMLButtonElement) => void;
  registerRowRef: (fileName: string, el: HTMLDivElement | null) => void;
  registerMenuBtnRef: (fileName: string, el: HTMLButtonElement | null) => void;
}

const FileRow = memo(function FileRow({
  file,
  isActive,
  isMenuOpen,
  compact,
  onSelectFile,
  onToggleMenu,
  registerRowRef,
  registerMenuBtnRef,
}: FileRowProps) {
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

  const rowPadding = compact ? 'h-9 px-2.5' : 'h-11 px-3';

  return (
    <div
      ref={rowRef}
      className={`group relative flex items-center justify-between rounded-lg transition-colors ${rowPadding} ${
        isActive
          ? 'bg-[var(--ide-surface-active)] text-[var(--ide-text-primary)]'
          : 'hover:bg-[var(--ide-surface-hover)] text-[var(--ide-text-secondary)]'
      }`}
    >
      <button
        type="button"
        aria-current={isActive ? 'page' : undefined}
        onClick={() => onSelectFile(file.name)}
        className="flex min-w-0 flex-1 items-center gap-2.5 text-left h-full cursor-pointer"
      >
        <span className="shrink-0 flex items-center justify-center w-5 h-5">
          <FileTypeGlyph fileName={file.name} size={compact ? 16 : 18} />
        </span>
        <span className="truncate text-[13px] font-medium">{file.name}</span>
      </button>

      <div className="relative flex items-center shrink-0">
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
          className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--ide-text-muted)] hover:text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer"
        >
          <SvgIcon d={ICONS.moreVert} size={15} />
        </button>
      </div>
    </div>
  );
});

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
}: FileTreeProps) {
  const createErrorId = useId();
  const packagerSectionId = useId();

  const isFullyControlled =
    externalQuery !== undefined && onSearchQueryChange !== undefined;

  const [internalQuery, setInternalQuery] = useState(externalQuery ?? '');
  const [showNewFileInput, setShowNewFileInput] = useState(false);
  const [newFileName, setNewFileName] = useState('');
  const [createError, setCreateError] = useState('');
  const [openMenu, setOpenMenu] = useState<MenuState | null>(null);
  const [packagerExpanded, setPackagerExpanded] = useState(true);

  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const menuBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const menuRef = useRef<HTMLDivElement>(null);
  const duplicateMenuItemRef = useRef<HTMLButtonElement>(null);
  const deleteMenuItemRef = useRef<HTMLButtonElement>(null);
  const lastRevealNonceRef = useRef<number>(revealNonce);
  const pendingRevealFileRef = useRef<string | null>(null);
  const restoreFocusFileRef = useRef<string | null>(null);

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

  const { rootFiles, packagerFiles, visibleFileNames } = useMemo(() => {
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

    return { rootFiles: root, packagerFiles: packager, visibleFileNames: names };
  }, [preparedFiles, normalizedQuery]);

  const isPackagerOpen =
    packagerExpanded || (normalizedQuery.length > 0 && packagerFiles.length > 0);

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
    if (targetFile.category === 'packager') {
      setPackagerExpanded(true);
    }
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
  }, [visibleFileNames, isPackagerOpen, activeFileName]);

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
    setNewFileName('');
    setCreateError('');
    setShowNewFileInput(false);
  };

  const handleMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (document.activeElement === duplicateMenuItemRef.current) {
        deleteMenuItemRef.current?.focus();
      } else {
        duplicateMenuItemRef.current?.focus();
      }
    } else if (e.key === 'Tab') {
      closeMenu(false);
    }
  };

  const activeMenuTarget =
    openMenu && hasOwnFile(files, openMenu.fileName) && visibleFileNames.has(openMenu.fileName)
      ? openMenu
      : null;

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
        className="flex-1 overflow-y-auto px-2 pb-4 space-y-0.5"
      >
        {rootFiles.map((file) => (
          <FileRow
            key={file.name}
            file={file}
            isActive={activeFileName === file.name}
            isMenuOpen={activeMenuTarget?.fileName === file.name}
            compact={compact}
            onSelectFile={onSelectFile}
            onToggleMenu={handleToggleMenu}
            registerRowRef={registerRowRef}
            registerMenuBtnRef={registerMenuBtnRef}
          />
        ))}

        {packagerFiles.length > 0 && (
          <div className="pt-2 mt-2 border-t border-[var(--ide-border-subtle)]">
            <button
              type="button"
              aria-expanded={isPackagerOpen}
              aria-controls={packagerSectionId}
              onClick={() => setPackagerExpanded((v) => !v)}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-xs font-medium text-[var(--ide-text-muted)] hover:text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer"
            >
              <SvgIcon
                d={isPackagerOpen ? ICONS.chevronDown : ICONS.chevronRight}
                size={14}
              />
              <span>Csomagkezelő fájlok</span>
              <span className="tabular-nums">({packagerFiles.length})</span>
            </button>
            {isPackagerOpen && (
              <div id={packagerSectionId} className="mt-0.5 space-y-0.5">
                {packagerFiles.map((file) => (
                  <FileRow
                    key={file.name}
                    file={file}
                    isActive={activeFileName === file.name}
                    isMenuOpen={activeMenuTarget?.fileName === file.name}
                    compact={compact}
                    onSelectFile={onSelectFile}
                    onToggleMenu={handleToggleMenu}
                    registerRowRef={registerRowRef}
                    registerMenuBtnRef={registerMenuBtnRef}
                  />
                ))}
              </div>
            )}
          </div>
        )}

        {visibleFileNames.size === 0 && (
          <div className="py-10 px-4 text-center text-xs text-[var(--ide-text-muted)]">
            {totalFileCount === 0 && !normalizedQuery
              ? 'Még nincsenek fájlok ebben a munkaterületben. Kattints az Új fájl gombra a létrehozáshoz.'
              : `Nincs a(z) \u201e${query}\u201d keresésnek megfelelő fájl.`}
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
          className="menu-animate fixed z-50 w-40 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-1 shadow-xl"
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
