import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { PANE_DESCRIPTIONS, PANE_TITLES, QUICK_ACTIONS } from '../lib/workspaceData';
import { bundleWebPreviewHtml, filterCommandItems, getOwnFile } from '../lib/workspaceLogic';
import type {
  ChatSession,
  OpenTab,
  PaneType,
  QuickActionId,
  WorkspaceFile,
} from '../types/workspace';
import { FileTypeGlyph } from './FileIcons';
import { AgentIcon, ICONS, SvgIcon } from './Icons';

export interface PaletteItem {
  id: string;
  label: string;
  description: string;
  kind: 'pane' | 'file' | 'action';
  pane?: PaneType;
  fileName?: string;
}

const PALETTE_KIND_LABELS: Record<PaletteItem['kind'], string> = {
  pane: 'Panel',
  file: 'Fájl',
  action: 'Művelet',
};


interface CommandPaletteProps {
  open: boolean;
  items: PaletteItem[];
  onClose: () => void;
  onSelect: (item: PaletteItem) => void;
}

export function CommandPalette({ open, items, onClose, onSelect }: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  useLayoutEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    if (!open) return;
    prevFocusRef.current = document.activeElement as HTMLElement | null;
    setQuery('');
    setSelectedIndex(0);
    const raf = requestAnimationFrame(() => inputRef.current?.focus());
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
      }
    };
    document.addEventListener('keydown', handleKey);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener('keydown', handleKey);
      prevFocusRef.current?.focus?.();
    };
  }, [open]);

  const filtered = useMemo(() => filterCommandItems(items, query), [items, query]);
  const activeIdx = filtered.length > 0 ? Math.min(selectedIndex, filtered.length - 1) : -1;

  useEffect(() => {
    if (activeIdx >= 0) {
      itemRefs.current[activeIdx]?.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIdx]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-[var(--ide-overlay)] p-4 pt-16 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Parancspaletta"
        onClick={(e) => e.stopPropagation()}
        className="menu-animate w-full max-w-lg overflow-hidden rounded-2xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] shadow-2xl"
      >
        <div className="flex items-center gap-2.5 border-b border-[var(--ide-border)] focus-within:border-[var(--ide-accent)] px-3.5 py-3">
          <SvgIcon d={ICONS.search} size={16} className="text-[var(--ide-text-muted)] shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                if (filtered.length > 0) {
                  setSelectedIndex((prev) => (prev + 1) % filtered.length);
                }
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                if (filtered.length > 0) {
                  setSelectedIndex((prev) => (prev - 1 + filtered.length) % filtered.length);
                }
              } else if (e.key === 'Enter' && activeIdx >= 0 && filtered[activeIdx]) {
                e.preventDefault();
                onSelect(filtered[activeIdx]);
                onClose();
              }
            }}
            placeholder="Ugrás eszközre, panelre vagy fájlra..."
            aria-label="Parancsok és fájlok keresése"
            className="borderless-focus flex-1 bg-transparent text-sm text-[var(--ide-text-primary)] placeholder:text-[var(--ide-text-muted)]"
          />
          <button
            type="button"
            onClick={onClose}
            aria-label="Parancspaletta bezárása"
            className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--ide-text-muted)] hover:text-[var(--ide-text-primary)] cursor-pointer"
          >
            <SvgIcon d={ICONS.close} size={15} />
          </button>
        </div>

        <div role="listbox" aria-label="Keresési találatok" className="max-h-80 overflow-y-auto p-1.5 space-y-0.5">
          {filtered.map((item, idx) => {
            const isSelected = idx === activeIdx;
            return (
              <button
                key={item.id}
                ref={(el) => {
                  itemRefs.current[idx] = el;
                }}
                role="option"
                aria-selected={isSelected}
                type="button"
                onMouseEnter={() => setSelectedIndex(idx)}
                onClick={() => {
                  onSelect(item);
                  onClose();
                }}
                className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-left cursor-pointer ${
                  isSelected ? 'bg-[var(--ide-surface-active)]' : 'hover:bg-[var(--ide-surface-hover)]'
                }`}
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  {item.kind === 'file' && item.fileName ? (
                    <FileTypeGlyph fileName={item.fileName} size={16} />
                  ) : item.kind === 'action' ? (
                    <SvgIcon d={ICONS.home} size={16} className="text-[var(--ide-accent)]" />
                  ) : item.pane === 'agent' ? (
                    <AgentIcon size={16} />
                  ) : (
                    <SvgIcon d={ICONS.brackets} size={16} className="text-[var(--ide-accent)]" />
                  )}
                  <div className="min-w-0">
                    <p className="truncate text-xs font-semibold text-[var(--ide-text-primary)]">
                      {item.label}
                    </p>
                    <p className="truncate text-[11px] text-[var(--ide-text-muted)]">
                      {item.description}
                    </p>
                  </div>
                </div>
                <span className="text-[10px] uppercase tracking-wider text-[var(--ide-text-muted)] shrink-0">
                  {PALETTE_KIND_LABELS[item.kind]}
                </span>
              </button>
            );
          })}

          {filtered.length === 0 && (
            <div className="py-8 text-center text-xs text-[var(--ide-text-muted)]">
              Nincs találat a következőre: &ldquo;{query}&rdquo;.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}


interface AppSwitcherProps {
  open: boolean;
  tabs: OpenTab[];
  files: Record<string, WorkspaceFile>;
  activeTabId: string;
  onSelectTab: (tab: OpenTab) => void;
  onCloseTab: (tabId: string) => void;
  onQuickAction: (action: QuickActionId) => void;
  onOpenFiles: () => void;
  onOpenSearch: () => void;
  onOpenHome?: () => void;
  onClose: () => void;
}

export function AppSwitcher({
  open,
  tabs,
  files,
  activeTabId,
  onSelectTab,
  onCloseTab,
  onQuickAction,
  onOpenFiles,
  onOpenSearch,
  onOpenHome,
  onClose,
}: AppSwitcherProps) {
  const doneBtnRef = useRef<HTMLButtonElement>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  useLayoutEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    if (!open) return;
    prevFocusRef.current = document.activeElement as HTMLElement | null;
    const raf = requestAnimationFrame(() => doneBtnRef.current?.focus());
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
      }
    };
    document.addEventListener('keydown', handleKey);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener('keydown', handleKey);
      prevFocusRef.current?.focus?.();
    };
  }, [open]);

  if (!open) return null;

  const actionIcon: Record<QuickActionId, string> = {
    secrets: ICONS.lock,
    database: ICONS.database,
    newTab: ICONS.plus,
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Munkaterület lapok"
      className="fixed inset-0 z-40 flex flex-col justify-between bg-[var(--ide-bg-outer)] p-4"
    >
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <SvgIcon d={ICONS.appSwitcher} size={18} className="text-[var(--ide-accent)]" />
          <span className="text-sm font-semibold">Munkaterület lapok ({tabs.length})</span>
        </div>
        <button
          ref={doneBtnRef}
          type="button"
          onClick={onClose}
          className="flex h-9 items-center gap-1.5 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-3 text-xs font-medium cursor-pointer"
        >
          <span>Kész</span>
        </button>
      </div>

      <div className="switcher-cards-scroll flex gap-3 overflow-x-auto py-4 px-1">
        {tabs.map((tab) => {
          const isActive = tab.id === activeTabId;
          const fileInfo = tab.fileName ? getOwnFile(files, tab.fileName) : undefined;
          const cardDescription =
            tab.pane === 'codeEditor' && tab.fileName
              ? fileInfo
                ? `${fileInfo.language} · ${fileInfo.content.split('\n').length} sor`
                : 'A fájl már nincs a munkaterületben'
              : PANE_DESCRIPTIONS[tab.pane];

          return (
            <div
              key={tab.id}
              className={`flex w-60 shrink-0 flex-col justify-between rounded-2xl border p-3.5 ${
                isActive
                  ? 'border-[var(--ide-accent)] bg-[var(--ide-bg-secondary)]'
                  : 'border-[var(--ide-border)] bg-[var(--ide-bg-primary)]'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-xs font-semibold">
                  {tab.fileName ?? PANE_TITLES[tab.pane]}
                </span>
                {tabs.length > 1 && (
                  <button
                    type="button"
                    aria-label={`${tab.title} bezárása`}
                    onClick={() => onCloseTab(tab.id)}
                    className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--ide-text-muted)] hover:bg-[var(--ide-surface-hover)] hover:text-[var(--ide-red)] cursor-pointer"
                  >
                    <SvgIcon d={ICONS.close} size={14} />
                  </button>
                )}
              </div>

              <button
                type="button"
                onClick={() => {
                  onSelectTab(tab);
                  onClose();
                }}
                className="mt-4 flex h-28 flex-col justify-between rounded-xl border border-[var(--ide-border-subtle)] bg-[var(--ide-bg-tertiary)] p-3 text-left cursor-pointer"
              >
                <span className="text-[11px] font-medium text-[var(--ide-accent)]">
                  {PANE_TITLES[tab.pane]}
                </span>
                <span className="line-clamp-2 text-[11px] text-[var(--ide-text-muted)]">
                  {cardDescription}
                </span>
              </button>
            </div>
          );
        })}
      </div>

      <div className="space-y-3">
        <div className="grid grid-cols-3 gap-2">
          {QUICK_ACTIONS.map((qa) => (
            <button
              key={qa.id}
              type="button"
              onClick={() => {
                onClose();
                onQuickAction(qa.id);
              }}
              className="flex flex-col items-center justify-center gap-1.5 rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] py-2.5 text-xs font-medium cursor-pointer"
            >
              <span style={{ color: qa.color }}>
                <SvgIcon d={actionIcon[qa.id]} size={16} />
              </span>
              <span className="truncate text-[11px]">{qa.label}</span>
            </button>
          ))}
        </div>

        <div className="flex gap-2">
          {onOpenHome && (
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenHome();
              }}
              className="flex h-11 flex-1 items-center justify-center gap-2 rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] text-xs font-semibold cursor-pointer"
            >
              <SvgIcon d={ICONS.home} size={16} />
              <span>Appok</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              onClose();
              onOpenFiles();
            }}
            className="flex h-11 flex-1 items-center justify-center gap-2 rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] text-xs font-semibold cursor-pointer"
          >
            <SvgIcon d={ICONS.folder} size={16} />
            <span>Fájlok</span>
          </button>
          <button
            type="button"
            onClick={() => {
              onClose();
              onOpenSearch();
            }}
            className="flex h-11 flex-1 items-center justify-center gap-2 rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] text-xs font-semibold cursor-pointer"
          >
            <SvgIcon d={ICONS.search} size={16} />
            <span>Keresés</span>
          </button>
        </div>
      </div>
    </div>
  );
}


interface ChatsDrawerProps {
  open: boolean;
  chats: ChatSession[];
  activeChatId: string;
  onSelectChat: (id: string) => void;
  onDeleteChat: (id: string) => void;
  onNewChat: () => void;
  onClose: () => void;
}

export function ChatsDrawer({
  open,
  chats,
  activeChatId,
  onSelectChat,
  onDeleteChat,
  onNewChat,
  onClose,
}: ChatsDrawerProps) {
  const newChatBtnRef = useRef<HTMLButtonElement>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  useLayoutEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    if (!open) return;
    prevFocusRef.current = document.activeElement as HTMLElement | null;
    const raf = requestAnimationFrame(() => newChatBtnRef.current?.focus());
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
      }
    };
    document.addEventListener('keydown', handleKey);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener('keydown', handleKey);
      prevFocusRef.current?.focus?.();
    };
  }, [open]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-[var(--ide-overlay)] p-0 sm:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Ügynök csevegési előzmények"
        onClick={(e) => e.stopPropagation()}
        className="drawer-slide-up w-full sm:max-w-md rounded-t-2xl sm:rounded-2xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-4 space-y-3 shadow-2xl"
      >
        <div className="flex items-center justify-between">
          <span className="text-sm font-semibold">Ügynök csevegési előzmények</span>
          <div className="flex items-center gap-1.5">
            <button
              ref={newChatBtnRef}
              type="button"
              onClick={() => {
                onNewChat();
                onClose();
              }}
              className="h-8 rounded-lg bg-[var(--ide-accent)] px-2.5 text-xs font-semibold text-white cursor-pointer"
            >
              Új csevegés
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Csevegési előzmények bezárása"
              className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--ide-text-muted)] hover:text-[var(--ide-text-primary)] cursor-pointer"
            >
              <SvgIcon d={ICONS.close} size={15} />
            </button>
          </div>
        </div>

        <div className="max-h-72 overflow-y-auto space-y-1.5">
          {chats.map((c) => (
            <div
              key={c.id}
              className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2.5 ${
                c.id === activeChatId
                  ? 'border-[var(--ide-accent)] bg-[var(--ide-surface-active)]'
                  : 'border-[var(--ide-border)] bg-[var(--ide-bg-primary)]'
              }`}
            >
              <button
                type="button"
                onClick={() => {
                  onSelectChat(c.id);
                  onClose();
                }}
                className="min-w-0 flex-1 text-left cursor-pointer"
              >
                <p className="truncate text-xs font-semibold">{c.title}</p>
                <p className="text-[11px] text-[var(--ide-text-muted)]">
                  {c.messages.length} üzenet
                </p>
              </button>
              {chats.length > 1 && (
                <button
                  type="button"
                  aria-label={`Csevegés törlése: ${c.title}`}
                  onClick={() => onDeleteChat(c.id)}
                  className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--ide-text-muted)] hover:text-[var(--ide-red)] cursor-pointer"
                >
                  <SvgIcon d={ICONS.trash} size={14} />
                </button>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}


interface QuickActionDrawerProps {
  action: QuickActionId | null;
  onClose: () => void;
  onConfigureDatabase: () => void;
  onOpenPane: (pane: PaneType) => void;
  onOpenActiveEditor: () => void;
}

export function QuickActionDrawer({
  action,
  onClose,
  onConfigureDatabase,
  onOpenPane,
  onOpenActiveEditor,
}: QuickActionDrawerProps) {
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  useLayoutEffect(() => {
    onCloseRef.current = onClose;
  });
  const isOpen = Boolean(action && action !== 'secrets');

  useEffect(() => {
    if (!isOpen) return;
    prevFocusRef.current = document.activeElement as HTMLElement | null;
    const raf = requestAnimationFrame(() => closeBtnRef.current?.focus());
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
      }
    };
    document.addEventListener('keydown', handleKey);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener('keydown', handleKey);
      prevFocusRef.current?.focus?.();
    };
  }, [isOpen]);

  if (!isOpen || !action) return null;

  const toolPanes: PaneType[] = [
    'agent',
    'preview',
    'shell',
    'database',
    'secrets',
    'workflows',
    'publishing',
    'developer',
    'userSettings',
    'readme',
  ];

  const drawerTitle =
    action === 'database'
      ? 'Munkaterület adatbázis beállítása'
      : 'Munkaterület eszköz megnyitása';

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-[var(--ide-overlay)] p-0 sm:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={drawerTitle}
        onClick={(e) => e.stopPropagation()}
        className="drawer-slide-up w-full sm:max-w-md rounded-t-2xl sm:rounded-2xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-4 space-y-4 shadow-2xl"
      >
        <div className="flex items-center justify-between">
          <span className="text-sm font-semibold">{drawerTitle}</span>
          <button
            ref={closeBtnRef}
            type="button"
            onClick={onClose}
            aria-label="Ablak bezárása"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--ide-text-muted)] cursor-pointer"
          >
            <SvgIcon d={ICONS.close} size={15} />
          </button>
        </div>

        {action === 'database' && (
          <div className="space-y-3">
            <p className="text-xs text-[var(--ide-text-secondary)]">
              Nyisd meg az Adatbázis panelt PostgreSQL létrehozásához, táblák böngészéséhez vagy
              SQL-lekérdezések futtatásához Postgres vagy SQLite fájlokon.
            </p>
            <button
              type="button"
              onClick={() => {
                onConfigureDatabase();
                onClose();
              }}
              className="h-10 w-full rounded-xl bg-[var(--ide-accent)] text-xs font-semibold text-white cursor-pointer"
            >
              Adatbázis-kezelő megnyitása
            </button>
          </div>
        )}

        {action === 'newTab' && (
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => {
                onOpenActiveEditor();
                onClose();
              }}
              className="flex h-10 items-center justify-start rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-3 text-xs font-medium hover:border-[var(--ide-accent)] cursor-pointer"
            >
              Kódszerkesztő
            </button>
            {toolPanes.map((pane) => (
              <button
                key={pane}
                type="button"
                onClick={() => {
                  onOpenPane(pane);
                  onClose();
                }}
                className="flex h-10 items-center justify-start rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-3 text-xs font-medium hover:border-[var(--ide-accent)] cursor-pointer"
              >
                {PANE_TITLES[pane]}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}


interface FloatingPipPreviewProps {
  visible: boolean;
  isRunning: boolean;
  files: Record<string, WorkspaceFile>;
  revision: number;
  liveSrc?: string | null;
  onExpand: () => void;
  onClose: () => void;
}

export function FloatingPipPreview({
  visible,
  isRunning,
  files,
  revision,
  liveSrc = null,
  onExpand,
  onClose,
}: FloatingPipPreviewProps) {
  const html = useMemo(() => {
    if (!visible || !isRunning || liveSrc) return '';
    return bundleWebPreviewHtml(files);
  }, [visible, isRunning, files, liveSrc]);

  if (!visible) return null;

  return (
    <div className="fixed bottom-20 right-4 z-40 w-64 overflow-hidden rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] shadow-2xl">
      <div className="flex items-center justify-between border-b border-[var(--ide-border)] px-2.5 py-1.5">
        <span className="text-[11px] font-semibold">Élő előnézet (PiP)</span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onExpand}
            className="rounded px-1.5 py-0.5 text-[10px] font-medium text-[var(--ide-accent)] hover:bg-[var(--ide-surface-hover)] cursor-pointer"
          >
            Nagyítás
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Kép a képben előnézet bezárása"
            className="flex h-6 w-6 items-center justify-center rounded text-[var(--ide-text-muted)] hover:text-[var(--ide-text-primary)] cursor-pointer"
          >
            <SvgIcon d={ICONS.close} size={12} />
          </button>
        </div>
      </div>
      <div className="h-36 w-full bg-[var(--ide-bg-primary)]">
        {isRunning ? (
          liveSrc ? (
            <iframe
              key={`${revision}-${liveSrc}`}
              title="Lebegő PiP előnézet"
              src={liveSrc}
              allow="clipboard-read; clipboard-write"
              className="h-full w-full border-0 bg-white"
            />
          ) : (
            <iframe
              key={revision}
              title="Lebegő PiP előnézet"
              sandbox="allow-scripts allow-forms allow-modals allow-same-origin"
              srcDoc={html}
              className="h-full w-full border-0 bg-white"
            />
          )
        ) : (
          <div className="flex h-full w-full items-center justify-center p-3 text-center text-[11px] text-[var(--ide-text-muted)]">
            Az előnézet leállítva
          </div>
        )}
      </div>
    </div>
  );
}

interface FullscreenMenuDrawerProps {
  open: boolean;
  activePane: PaneType;
  filesCount: number;
  secretsCount: number;
  appName: string;
  onSelectPane: (pane: PaneType) => void;
  onOpenFiles: () => void;
  onOpenSearch: () => void;
  onOpenHome: () => void;
  onClose: () => void;
}

const MENU_DRAWER_ITEMS: Array<{ pane: PaneType; icon: string }> = [
  { pane: 'agent', icon: ICONS.aiSparkle },
  { pane: 'preview', icon: ICONS.monitor },
  { pane: 'codeEditor', icon: ICONS.codeAngleBrackets },
  { pane: 'shell', icon: ICONS.shell },
  { pane: 'secrets', icon: ICONS.lock },
  { pane: 'database', icon: ICONS.database },
  { pane: 'workflows', icon: ICONS.bolt },
  { pane: 'publishing', icon: ICONS.publish },
  { pane: 'git', icon: ICONS.git },
  { pane: 'developer', icon: ICONS.cube },
  { pane: 'userSettings', icon: ICONS.gear },
  { pane: 'readme', icon: ICONS.readme },
];

export function FullscreenMenuDrawer({
  open,
  activePane,
  filesCount,
  secretsCount,
  appName,
  onSelectPane,
  onOpenFiles,
  onOpenSearch,
  onOpenHome,
  onClose,
}: FullscreenMenuDrawerProps) {
  const swipeStartRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Munkaterület menü"
      onTouchStart={(e) => {
        if (e.touches.length === 1) {
          swipeStartRef.current = { x: e.touches[0]!.clientX, y: e.touches[0]!.clientY };
        }
      }}
      onTouchEnd={(e) => {
        const start = swipeStartRef.current;
        swipeStartRef.current = null;
        if (!start || e.changedTouches.length === 0) return;
        const dx = e.changedTouches[0]!.clientX - start.x;
        const dy = Math.abs(e.changedTouches[0]!.clientY - start.y);
        if (dx > 60 && dy < 90) {
          onClose();
        }
      }}
      className="fixed inset-0 z-50 flex h-dvh w-screen flex-col bg-[var(--ide-bg-primary)] text-[var(--ide-text-primary)] menu-animate"
    >
      <div className="flex h-14 items-center justify-between gap-3 border-b border-[var(--ide-border)] px-4 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <AgentIcon size={20} />
          <span className="truncate text-sm font-semibold">{appName}</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Menü bezárása"
          className="flex h-10 w-10 items-center justify-center rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)] cursor-pointer shrink-0"
        >
          <SvgIcon d={ICONS.close} size={18} />
        </button>
      </div>

      <div className="ios-scroll flex-1 overflow-y-auto px-3 py-3">
        <div className="mx-auto w-full max-w-xl divide-y divide-[var(--ide-border-subtle)] overflow-hidden rounded-2xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)]">
          <button
            type="button"
            onClick={() => {
              onClose();
              onOpenFiles();
            }}
            className="flex min-h-[52px] w-full items-center justify-between gap-3 px-4 py-3 text-left hover:bg-[var(--ide-surface-hover)] cursor-pointer"
          >
            <div className="flex items-center gap-3 min-w-0">
              <SvgIcon d={ICONS.folder} size={18} className="text-[var(--ide-accent)] shrink-0" />
              <span className="text-sm font-medium">Fájlok</span>
            </div>
            <div className="flex items-center gap-2 shrink-0 text-xs text-[var(--ide-text-muted)]">
              <span className="tabular-nums">{filesCount}</span>
              <SvgIcon d={ICONS.chevronRight} size={15} />
            </div>
          </button>

          <button
            type="button"
            onClick={() => {
              onClose();
              onOpenSearch();
            }}
            className="flex min-h-[52px] w-full items-center justify-between gap-3 px-4 py-3 text-left hover:bg-[var(--ide-surface-hover)] cursor-pointer"
          >
            <div className="flex items-center gap-3 min-w-0">
              <SvgIcon d={ICONS.search} size={18} className="text-[var(--ide-text-secondary)] shrink-0" />
              <span className="text-sm font-medium">Keresés</span>
            </div>
            <SvgIcon d={ICONS.chevronRight} size={15} className="text-[var(--ide-text-muted)] shrink-0" />
          </button>

          {MENU_DRAWER_ITEMS.map(({ pane, icon }) => {
            const isSelected = activePane === pane;
            const title = PANE_TITLES[pane];
            const desc = PANE_DESCRIPTIONS[pane];
            return (
              <button
                key={pane}
                type="button"
                onClick={() => {
                  onSelectPane(pane);
                  onClose();
                }}
                className={`flex min-h-[56px] w-full items-center justify-between gap-3 px-4 py-3 text-left cursor-pointer ${
                  isSelected
                    ? 'bg-[var(--ide-surface-active)] text-[var(--ide-text-primary)]'
                    : 'hover:bg-[var(--ide-surface-hover)]'
                }`}
              >
                <div className="flex items-center gap-3 min-w-0">
                  {pane === 'agent' ? (
                    <AgentIcon size={18} />
                  ) : (
                    <SvgIcon
                      d={icon}
                      size={18}
                      className={isSelected ? 'text-[var(--ide-accent)] shrink-0' : 'text-[var(--ide-text-secondary)] shrink-0'}
                    />
                  )}
                  <div className="min-w-0">
                    <div className="text-sm font-medium truncate">{title}</div>
                    {desc && (
                      <div className="text-xs text-[var(--ide-text-muted)] truncate">{desc}</div>
                    )}
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0 text-xs text-[var(--ide-text-muted)]">
                  {pane === 'secrets' && secretsCount > 0 && (
                    <span className="tabular-nums">{secretsCount}</span>
                  )}
                  <SvgIcon d={ICONS.chevronRight} size={15} />
                </div>
              </button>
            );
          })}

          <button
            type="button"
            onClick={() => {
              onClose();
              onOpenHome();
            }}
            className="flex min-h-[52px] w-full items-center justify-between gap-3 px-4 py-3 text-left hover:bg-[var(--ide-surface-hover)] cursor-pointer"
          >
            <div className="flex items-center gap-3 min-w-0">
              <SvgIcon d={ICONS.home} size={18} className="text-[var(--ide-text-secondary)] shrink-0" />
              <span className="text-sm font-medium">Összes app</span>
            </div>
            <SvgIcon d={ICONS.chevronRight} size={15} className="text-[var(--ide-text-muted)] shrink-0" />
          </button>
        </div>
      </div>
    </div>
  );
}

