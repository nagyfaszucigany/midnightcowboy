import { useMemo, useRef, useState, type FormEvent } from 'react';
import { APP_TEMPLATES } from '../lib/workspaceData';
import type { AppTemplateId, WorkspaceAppRecord } from '../types/workspace';
import { AgentIcon, ICONS, SvgIcon } from './Icons';

interface HomePageProps {
  apps: WorkspaceAppRecord[];
  activeAppId: string;
  theme: 'Dark' | 'Light';
  e2bConfigured: boolean | null;
  onToggleTheme: () => void;
  onOpenApp: (appId: string) => void;
  onCreateApp: (payload: {
    name: string;
    description: string;
    template: AppTemplateId;
  }) => void;
  onRenameApp: (appId: string, name: string) => void;
  onDeleteApp: (appId: string) => void;
}

type TemplateFilter = 'all' | 'web' | 'python' | 'node' | 'blank';

function formatRelativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'épp most';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} p. ezelőtt`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} ó. ezelőtt`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days} n. ezelőtt`;
  return new Date(ts).toLocaleDateString('hu-HU');
}

function getTemplateLabel(template: AppTemplateId): string {
  return APP_TEMPLATES.find((t) => t.id === template)?.label ?? 'Munkaterület';
}

function localizeLegacyAppName(name: string): string {
  if (name === 'Current Workspace' || name === 'Workspace Starter') return 'Jelenlegi munkaterület';
  return name;
}

function localizeLegacyAppDescription(desc: string): string {
  if (desc === 'Your active workspace project.' || desc === 'Active workspace project.') {
    return 'Az aktív munkaterület-projekted.';
  }
  return desc;
}

function matchesFilter(app: WorkspaceAppRecord, filter: TemplateFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'web') return app.template === 'web';
  if (filter === 'python') return app.template === 'python-server' || app.template === 'python-cli';
  if (filter === 'node') return app.template === 'node-server';
  return app.template === 'blank';
}

export function HomePage({
  apps,
  activeAppId,
  theme,
  e2bConfigured,
  onToggleTheme,
  onOpenApp,
  onCreateApp,
  onRenameApp,
  onDeleteApp,
}: HomePageProps) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [selectedTemplate, setSelectedTemplate] = useState<AppTemplateId>('web');
  const [formError, setFormError] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [filter, setFilter] = useState<TemplateFilter>('all');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const nameInputRef = useRef<HTMLInputElement>(null);
  const createSectionRef = useRef<HTMLElement>(null);
  const appsSectionRef = useRef<HTMLElement>(null);
  const mainScrollRef = useRef<HTMLElement>(null);

  const activeApp = useMemo(
    () => apps.find((a) => a.id === activeAppId) ?? apps[0] ?? null,
    [apps, activeAppId],
  );

  const sortedApps = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return [...apps]
      .filter((app) => matchesFilter(app, filter))
      .filter((app) => {
        if (!q) return true;
        return (
          app.name.toLowerCase().includes(q) ||
          app.description.toLowerCase().includes(q) ||
          app.languages.some((l) => l.toLowerCase().includes(q))
        );
      })
      .sort((a, b) => {
        if (a.id === activeAppId && b.id !== activeAppId) return -1;
        if (b.id === activeAppId && a.id !== activeAppId) return 1;
        return b.lastOpenedAt - a.lastOpenedAt;
      });
  }, [activeAppId, apps, filter, searchQuery]);

  const focusCreateForm = () => {
    createSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    window.setTimeout(() => nameInputRef.current?.focus(), 120);
  };

  const handleSubmitCreate = (e: FormEvent) => {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setFormError('Adj meg egy nevet az új alkalmazásnak.');
      nameInputRef.current?.focus();
      return;
    }
    setFormError('');
    onCreateApp({
      name: trimmedName,
      description: description.trim(),
      template: selectedTemplate,
    });
    setName('');
    setDescription('');
  };

  const startRename = (app: WorkspaceAppRecord) => {
    setRenamingId(app.id);
    setRenameValue(localizeLegacyAppName(app.name));
    setConfirmDeleteId(null);
  };

  const commitRename = (appId: string) => {
    const trimmed = renameValue.trim();
    if (trimmed) {
      onRenameApp(appId, trimmed);
    }
    setRenamingId(null);
    setRenameValue('');
  };

  return (
    <div className="flex h-dvh w-screen flex-col overflow-hidden bg-[var(--ide-bg-outer)] text-[var(--ide-text-primary)]">
      <header className="flex h-14 items-center justify-between gap-8 border-b border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-4 sm:px-6 shrink-0">
        <button
          type="button"
          onClick={() => mainScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' })}
          className="flex items-center gap-2.5 text-base font-bold tracking-tight text-[var(--ide-text-primary)] whitespace-nowrap shrink-0 cursor-pointer"
        >
          <AgentIcon size={20} />
          <span>Workspace IDE</span>
        </button>

        <nav
          aria-label="Főoldal szekciók"
          className="hidden md:flex items-center gap-6 text-sm font-medium text-[var(--ide-text-secondary)]"
        >
          <button
            type="button"
            onClick={() => {
              if (activeApp) onOpenApp(activeApp.id);
            }}
            className="hover:text-[var(--ide-text-primary)] hover:underline underline-offset-4 whitespace-nowrap shrink-0 cursor-pointer"
          >
            Jelenlegi app
          </button>
          <button
            type="button"
            onClick={focusCreateForm}
            className="hover:text-[var(--ide-text-primary)] hover:underline underline-offset-4 whitespace-nowrap shrink-0 cursor-pointer"
          >
            Új app létrehozása
          </button>
          <button
            type="button"
            onClick={() => appsSectionRef.current?.scrollIntoView({ behavior: 'smooth' })}
            className="hover:text-[var(--ide-text-primary)] hover:underline underline-offset-4 whitespace-nowrap shrink-0 cursor-pointer"
          >
            Összes app
          </button>
        </nav>

        <div className="flex items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={`Váltás ${theme === 'Dark' ? 'világos' : 'sötét'} témára`}
            className="flex h-10 w-10 items-center justify-center rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer shrink-0"
          >
            <SvgIcon d={theme === 'Dark' ? ICONS.sun : ICONS.moon} size={16} />
          </button>
          <button
            type="button"
            onClick={focusCreateForm}
            className="flex h-10 items-center gap-1.5 rounded-lg bg-[var(--ide-accent)] px-4 text-xs font-semibold text-white hover:bg-[var(--ide-accent-hover)] whitespace-nowrap shrink-0 cursor-pointer"
          >
            <SvgIcon d={ICONS.plus} size={14} />
            <span>Új app</span>
          </button>
        </div>
      </header>

      <main
        ref={mainScrollRef}
        className="ios-scroll safe-bottom-offset flex-1 overflow-y-auto bg-[var(--ide-bg-primary)]"
      >
        <div className="mx-auto w-full max-w-6xl space-y-10 px-4 py-6 sm:px-8 sm:py-10">
          <section className="space-y-6">
            <div className="space-y-2">
              <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-[var(--ide-text-primary)] [text-wrap:balance]">
                Alkalmazások készítése, futtatása és kezelése
              </h1>
              <p className="max-w-2xl text-sm text-[var(--ide-text-secondary)]">
                Lépj vissza az aktív munkaterületre pontosan ott, ahol abbahagytad, válts a projektjeid között, vagy indíts új alkalmazást sablonból.
              </p>
            </div>

            <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 items-stretch">
              {activeApp && (
                <article className="flex flex-col justify-between gap-6 rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-6 lg:col-span-5">
                  <div className="space-y-4">
                    <div className="flex items-center justify-between gap-3 text-xs text-[var(--ide-text-muted)]">
                      <span>Jelenlegi munkaterület</span>
                      <span className="tabular-nums">
                        Frissítve: {formatRelativeTime(activeApp.updatedAt)}
                      </span>
                    </div>

                    <div className="space-y-1.5">
                      <h2 className="text-xl font-semibold tracking-tight text-[var(--ide-text-primary)] break-words">
                        {localizeLegacyAppName(activeApp.name)}
                      </h2>
                      <p className="text-sm leading-relaxed text-[var(--ide-text-secondary)] line-clamp-3">
                        {localizeLegacyAppDescription(activeApp.description) || 'Az aktív munkaterület-projekted.'}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--ide-text-muted)] tabular-nums">
                      <span>{getTemplateLabel(activeApp.template)}</span>
                      <span aria-hidden="true">·</span>
                      <span>{activeApp.fileCount} fájl</span>
                      {activeApp.languages.length > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>{activeApp.languages.join(', ')}</span>
                        </>
                      )}
                      <span aria-hidden="true">·</span>
                      <span>
                        {activeApp.cloudWorkspaceId
                          ? 'Felhős sandbox csatlakoztatva'
                          : e2bConfigured
                            ? 'Felhős sandbox kész'
                            : 'Böngészős munkaterület'}
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center gap-3 pt-2 border-t border-[var(--ide-border-subtle)]">
                    <button
                      type="button"
                      onClick={() => onOpenApp(activeApp.id)}
                      className="flex h-11 flex-1 items-center justify-center gap-2 rounded-lg bg-[var(--ide-accent)] px-4 text-sm font-semibold text-white hover:bg-[var(--ide-accent-hover)] whitespace-nowrap cursor-pointer"
                    >
                      <span>Jelenlegi app megnyitása</span>
                      <SvgIcon d={ICONS.chevronRight} size={15} />
                    </button>
                  </div>
                </article>
              )}

              <section
                ref={createSectionRef}
                aria-labelledby="create-app-heading"
                className={`rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-6 ${
                  activeApp ? 'lg:col-span-7' : 'lg:col-span-12'
                }`}
              >
                <form onSubmit={handleSubmitCreate} className="flex h-full flex-col justify-between gap-5">
                  <div className="space-y-4">
                    <div className="flex items-center justify-between gap-3">
                      <h2
                        id="create-app-heading"
                        className="text-base font-semibold tracking-tight text-[var(--ide-text-primary)]"
                      >
                        Új alkalmazás létrehozása
                      </h2>
                      <span className="text-xs text-[var(--ide-text-muted)]">
                        {e2bConfigured ? 'E2B sandbox engedélyezve' : 'Helyi + Ügynök kész'}
                      </span>
                    </div>

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <label
                          htmlFor="new-app-name"
                          className="block text-xs font-medium text-[var(--ide-text-secondary)]"
                        >
                          Alkalmazás neve
                        </label>
                        <input
                          ref={nameInputRef}
                          id="new-app-name"
                          type="text"
                          value={name}
                          onChange={(e) => {
                            setName(e.target.value);
                            if (formError) setFormError('');
                          }}
                          placeholder="pl. Analitikai vezérlőpult"
                          maxLength={60}
                          className="h-10 w-full rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-3 text-sm text-[var(--ide-text-primary)] placeholder:text-[var(--ide-text-muted)]"
                        />
                      </div>

                      <div className="space-y-1.5">
                        <label
                          htmlFor="new-app-desc"
                          className="block text-xs font-medium text-[var(--ide-text-secondary)]"
                        >
                          Leírás (opcionális)
                        </label>
                        <input
                          id="new-app-desc"
                          type="text"
                          value={description}
                          onChange={(e) => setDescription(e.target.value)}
                          placeholder="Rövid összefoglaló az alkalmazás céljáról"
                          maxLength={140}
                          className="h-10 w-full rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-3 text-sm text-[var(--ide-text-primary)] placeholder:text-[var(--ide-text-muted)]"
                        />
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <span className="block text-xs font-medium text-[var(--ide-text-secondary)]">
                        Kezdő sablon
                      </span>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
                        {APP_TEMPLATES.map((tpl) => {
                          const isSelected = tpl.id === selectedTemplate;
                          return (
                            <button
                              key={tpl.id}
                              type="button"
                              onClick={() => setSelectedTemplate(tpl.id)}
                              aria-pressed={isSelected}
                              className={`flex flex-col items-start gap-0.5 rounded-lg border px-3 py-2.5 text-left transition-colors cursor-pointer ${
                                isSelected
                                  ? 'border-[var(--ide-accent)] bg-[var(--ide-surface-active)]'
                                  : 'border-[var(--ide-border)] bg-[var(--ide-bg-primary)] hover:bg-[var(--ide-surface-hover)]'
                              }`}
                            >
                              <span className="text-xs font-semibold text-[var(--ide-text-primary)] whitespace-nowrap">
                                {tpl.label}
                              </span>
                              <span className="text-[11px] text-[var(--ide-text-muted)] truncate w-full">
                                {tpl.runtimeLabel}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>

                  {formError && (
                    <p role="alert" className="text-xs font-medium text-[var(--ide-red)]">
                      {formError}
                    </p>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[var(--ide-border-subtle)]">
                    <span className="text-xs text-[var(--ide-text-muted)]">
                      {APP_TEMPLATES.find((t) => t.id === selectedTemplate)?.description}
                    </span>
                    <button
                      type="submit"
                      className="flex h-10 items-center gap-2 rounded-lg bg-[var(--ide-text-primary)] px-4 text-xs font-semibold text-[var(--ide-bg-primary)] hover:opacity-90 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <SvgIcon d={ICONS.plus} size={14} />
                      <span>Létrehozás és megnyitás</span>
                    </button>
                  </div>
                </form>
              </section>
            </div>
          </section>

          <section ref={appsSectionRef} aria-labelledby="apps-list-heading" className="space-y-4">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between border-b border-[var(--ide-border)] pb-4">
              <div className="flex items-baseline gap-2.5">
                <h2
                  id="apps-list-heading"
                  className="text-lg font-semibold tracking-tight text-[var(--ide-text-primary)]"
                >
                  Alkalmazásaid
                </h2>
                <span className="font-mono text-xs text-[var(--ide-text-muted)] tabular-nums">
                  {apps.length}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="relative flex-1 sm:w-56 sm:flex-initial">
                  <SvgIcon
                    d={ICONS.search}
                    size={14}
                    className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--ide-text-muted)]"
                  />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Appok szűrése..."
                    aria-label="Appok szűrése"
                    className="h-9 w-full rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] pl-8 pr-3 text-xs text-[var(--ide-text-primary)] placeholder:text-[var(--ide-text-muted)]"
                  />
                </div>

                <div
                  role="group"
                  aria-label="Appok szűrése környezet szerint"
                  className="flex items-center gap-1 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-0.5"
                >
                  {(
                    [
                      ['all', 'Mind'],
                      ['web', 'Web'],
                      ['python', 'Python'],
                      ['node', 'Node'],
                      ['blank', 'Üres'],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setFilter(key)}
                      className={`h-7 rounded-md px-2.5 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                        filter === key
                          ? 'bg-[var(--ide-bg-primary)] text-[var(--ide-text-primary)] border border-[var(--ide-border)]'
                          : 'text-[var(--ide-text-muted)] hover:text-[var(--ide-text-primary)]'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {sortedApps.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-6 py-12 text-center">
                <p className="text-sm font-medium text-[var(--ide-text-primary)]">
                  Nincs a szűrésnek megfelelő alkalmazás.
                </p>
                <p className="text-xs text-[var(--ide-text-muted)]">
                  Töröld a keresési szűrőt, vagy hozz létre egy új alkalmazást fent.
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('');
                    setFilter('all');
                  }}
                  className="h-9 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-4 text-xs font-medium text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer"
                >
                  Szűrő visszaállítása
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
                {sortedApps.map((app) => {
                  const isCurrent = app.id === activeAppId;
                  const isRenaming = renamingId === app.id;
                  const isConfirmingDelete = confirmDeleteId === app.id;

                  return (
                    <article
                      key={app.id}
                      className={`flex flex-col justify-between gap-4 rounded-xl border p-5 transition-colors ${
                        isCurrent
                          ? 'border-[var(--ide-accent)] bg-[var(--ide-bg-secondary)]'
                          : 'border-[var(--ide-border)] bg-[var(--ide-bg-secondary)]'
                      }`}
                    >
                      <div className="space-y-3">
                        <div className="flex items-start justify-between gap-2">
                          {isRenaming ? (
                            <form
                              onSubmit={(e) => {
                                e.preventDefault();
                                commitRename(app.id);
                              }}
                              className="flex flex-1 items-center gap-1.5"
                            >
                              <input
                                type="text"
                                value={renameValue}
                                onChange={(e) => setRenameValue(e.target.value)}
                                autoFocus
                                onKeyDown={(e) => {
                                  if (e.key === 'Escape') {
                                    setRenamingId(null);
                                  }
                                }}
                                aria-label="Új alkalmazásnév"
                                className="h-8 min-w-0 flex-1 rounded-md border border-[var(--ide-accent)] bg-[var(--ide-bg-primary)] px-2 text-sm font-semibold text-[var(--ide-text-primary)]"
                              />
                              <button
                                type="submit"
                                className="h-8 rounded-md bg-[var(--ide-accent)] px-2.5 text-xs font-semibold text-white cursor-pointer"
                              >
                                Mentés
                              </button>
                            </form>
                          ) : (
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center justify-between gap-2">
                                <h3 className="truncate text-base font-semibold text-[var(--ide-text-primary)]">
                                  {localizeLegacyAppName(app.name)}
                                </h3>
                                {isCurrent && (
                                  <span className="text-[11px] font-semibold text-[var(--ide-accent)] whitespace-nowrap shrink-0">
                                    Aktív
                                  </span>
                                )}
                              </div>
                            </div>
                          )}
                        </div>

                        <p className="line-clamp-2 text-xs leading-relaxed text-[var(--ide-text-secondary)]">
                          {localizeLegacyAppDescription(app.description) || 'Munkaterület-projekt.'}
                        </p>

                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-[var(--ide-text-muted)] tabular-nums">
                          <span>{getTemplateLabel(app.template)}</span>
                          <span aria-hidden="true">·</span>
                          <span>{app.fileCount} fájl</span>
                          {app.languages.length > 0 && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>{app.languages.join(', ')}</span>
                            </>
                          )}
                          <span aria-hidden="true">·</span>
                          <span>{formatRelativeTime(app.lastOpenedAt)}</span>
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-2 border-t border-[var(--ide-border-subtle)] pt-3">
                        {isConfirmingDelete ? (
                          <div className="flex w-full items-center justify-between gap-2">
                            <span className="text-xs font-medium text-[var(--ide-red)]">
                              Törlöd ezt az appot?
                            </span>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(null)}
                                className="h-8 rounded-md border border-[var(--ide-border)] px-2.5 text-xs font-medium text-[var(--ide-text-secondary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer"
                              >
                                Mégse
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setConfirmDeleteId(null);
                                  onDeleteApp(app.id);
                                }}
                                className="h-8 rounded-md bg-[var(--ide-red)] px-2.5 text-xs font-semibold text-white hover:opacity-90 cursor-pointer"
                              >
                                Törlés
                              </button>
                            </div>
                          </div>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => onOpenApp(app.id)}
                              className={`flex h-9 flex-1 items-center justify-center gap-1.5 rounded-lg px-3 text-xs font-semibold whitespace-nowrap cursor-pointer ${
                                isCurrent
                                  ? 'bg-[var(--ide-accent)] text-white hover:bg-[var(--ide-accent-hover)]'
                                  : 'border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)]'
                              }`}
                            >
                              <span>{isCurrent ? 'Folytatás' : 'Megnyitás'}</span>
                              <SvgIcon d={ICONS.chevronRight} size={13} />
                            </button>

                            <button
                              type="button"
                              onClick={() => startRename(app)}
                              aria-label={`${localizeLegacyAppName(app.name)} átnevezése`}
                              className="flex h-9 w-9 items-center justify-center rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] text-[var(--ide-text-muted)] hover:text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer shrink-0"
                            >
                              <SvgIcon d={ICONS.pencil} size={14} />
                            </button>

                            {apps.length > 1 && (
                              <button
                                type="button"
                                onClick={() => {
                                  setRenamingId(null);
                                  setConfirmDeleteId(app.id);
                                }}
                                aria-label={`${localizeLegacyAppName(app.name)} törlése`}
                                className="flex h-9 w-9 items-center justify-center rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] text-[var(--ide-text-muted)] hover:text-[var(--ide-red)] hover:bg-[var(--ide-red-soft)] cursor-pointer shrink-0"
                              >
                                <SvgIcon d={ICONS.trash} size={14} />
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </main>
    </div>
  );
}
