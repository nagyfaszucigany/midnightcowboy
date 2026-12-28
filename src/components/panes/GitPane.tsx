import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArrowDown,
  ArrowUp,
  Check,
  Download,
  ExternalLink,
  FileCode2,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  History,
  KeyRound,
  Link2,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  Upload,
} from 'lucide-react';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { ScrollArea } from '../ui/scroll-area';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';
import { Textarea } from '../ui/textarea';
import {
  fetchGitBranches,
  fetchGitDiff,
  fetchGitLog,
  fetchGitStashes,
  fetchGitStatus,
  gitCheckout,
  gitClone,
  gitCommit,
  gitCreateBranch,
  gitDeleteBranch,
  gitDiscard,
  gitFetch,
  gitInit,
  gitManageRemote,
  gitMerge,
  gitPull,
  gitPush,
  gitSaveConfig,
  gitStage,
  gitStashAction,
  gitUnstage,
} from '../../lib/workspaceApi';
import type {
  GitBranchesResponse,
  GitCommitEntry,
  GitStashEntry,
  GitStatusResponse,
} from '../../types/workspace';

interface GitPaneProps {
  workspaceId: string | null;
  onConnectWorkspace?: () => void;
  onFilesChanged?: () => void;
  onOpenFile?: (fileName: string) => void;
  showToast?: (msg: string) => void;
}

function formatStatusBadge(code: string): { label: string; className: string } {
  const c = code.toUpperCase();
  if (c === 'A') return { label: 'Új', className: 'text-emerald-400 border-emerald-500/30 bg-emerald-500/10' };
  if (c === 'D') return { label: 'Törölt', className: 'text-red-400 border-red-500/30 bg-red-500/10' };
  if (c === 'R') return { label: 'Átnev.', className: 'text-sky-400 border-sky-500/30 bg-sky-500/10' };
  if (c === 'U') return { label: 'Ütközés', className: 'text-amber-400 border-amber-500/30 bg-amber-500/10' };
  return { label: 'Mód.', className: 'text-amber-300 border-amber-500/30 bg-amber-500/10' };
}

function DiffViewer({
  title,
  diff,
  truncated,
  onClose,
}: {
  title: string;
  diff: string;
  truncated?: boolean;
  onClose: () => void;
}) {
  const lines = useMemo(() => (diff ? diff.split(/\r?\n/) : []), [diff]);
  return (
    <div className="flex flex-col rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg)] overflow-hidden">
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--ide-border)] bg-[var(--ide-surface)]">
        <span className="text-xs font-mono truncate text-[var(--ide-text)]">{title}</span>
        <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={onClose}>
          Bezárás
        </Button>
      </div>
      <div className="max-h-72 overflow-auto font-mono text-[11px] leading-5">
        {lines.length === 0 ? (
          <div className="px-3 py-4 text-[var(--ide-text-muted)] text-center">
            Nincs megjeleníthető eltérés.
          </div>
        ) : (
          lines.map((line, i) => {
            let cls = 'text-[var(--ide-text-muted)]';
            if (line.startsWith('+') && !line.startsWith('+++')) {
              cls = 'bg-emerald-500/10 text-emerald-300';
            } else if (line.startsWith('-') && !line.startsWith('---')) {
              cls = 'bg-red-500/10 text-red-300';
            } else if (line.startsWith('@@')) {
              cls = 'bg-sky-500/10 text-sky-300';
            } else if (line.startsWith('diff ') || line.startsWith('index ')) {
              cls = 'text-[var(--ide-text)] font-semibold bg-[var(--ide-surface)]/50';
            }
            return (
              <div key={i} className={`px-3 whitespace-pre ${cls}`}>
                {line || ' '}
              </div>
            );
          })
        )}
        {truncated && (
          <div className="px-3 py-1.5 text-[11px] text-amber-300 bg-amber-500/10 border-t border-[var(--ide-border)]">
            A diff túl hosszú, a megjelenítés csonkolva lett.
          </div>
        )}
      </div>
    </div>
  );
}

export function GitPane({
  workspaceId,
  onConnectWorkspace,
  onFilesChanged,
  onOpenFile,
  showToast,
}: GitPaneProps) {
  const [status, setStatus] = useState<GitStatusResponse | null>(null);
  const [branches, setBranches] = useState<GitBranchesResponse>({ local: [], remote: [] });
  const [commits, setCommits] = useState<GitCommitEntry[]>([]);
  const [stashes, setStashes] = useState<GitStashEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [tab, setTab] = useState<'changes' | 'history' | 'branches'>('changes');

  const [gitToken, setGitToken] = useState('');
  const [showTokenBar, setShowTokenBar] = useState(false);

  const [cloneUrl, setCloneUrl] = useState('');
  const [cloneBranch, setCloneBranch] = useState('');
  const [defaultBranch, setDefaultBranch] = useState('main');

  const [commitMessage, setCommitMessage] = useState('');
  const [amendCommit, setAmendCommit] = useState(false);

  const [diffView, setDiffView] = useState<{
    title: string;
    diff: string;
    truncated?: boolean;
  } | null>(null);

  const [newBranchName, setNewBranchName] = useState('');
  const [remoteName, setRemoteName] = useState('origin');
  const [remoteUrl, setRemoteUrl] = useState('');
  const [userName, setUserName] = useState('');
  const [userEmail, setUserEmail] = useState('');
  const [stashMessage, setStashMessage] = useState('');
  const [pendingConfirm, setPendingConfirm] = useState<string | null>(null);

  const notify = useCallback(
    (msg: string) => {
      setNotice(msg);
      setError(null);
      showToast?.(msg);
    },
    [showToast],
  );

  const refreshAll = useCallback(async () => {
    if (!workspaceId) return;
    setLoading(true);
    setError(null);
    try {
      const st = await fetchGitStatus(workspaceId);
      setStatus(st);
      setUserName(st.userName || '');
      setUserEmail(st.userEmail || '');
      if (st.initialized) {
        const [br, lg, sl] = await Promise.all([
          fetchGitBranches(workspaceId).catch(() => ({ local: [], remote: [] })),
          fetchGitLog(workspaceId, 50).catch(() => ({ commits: [] })),
          fetchGitStashes(workspaceId).catch(() => ({ stashes: [] })),
        ]);
        setBranches(br);
        setCommits(lg.commits);
        setStashes(sl.stashes);
      } else {
        setBranches({ local: [], remote: [] });
        setCommits([]);
        setStashes([]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Nem sikerült lekérni a Git állapotot.');
    } finally {
      setLoading(false);
    }
  }, [workspaceId]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const runAction = useCallback(
    async (
      key: string,
      fn: () => Promise<void>,
      opts?: { syncFiles?: boolean },
    ) => {
      if (!workspaceId) return;
      setBusy(key);
      setError(null);
      setPendingConfirm(null);
      try {
        await fn();
        if (opts?.syncFiles) onFilesChanged?.();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Git művelet sikertelen.');
      } finally {
        setBusy(null);
      }
    },
    [workspaceId, onFilesChanged],
  );

  const openDiff = useCallback(
    async (label: string, params: { path?: string; staged?: boolean; commit?: string }) => {
      if (!workspaceId) return;
      setBusy(`diff:${label}`);
      try {
        const res = await fetchGitDiff(workspaceId, params);
        setDiffView({ title: label, diff: res.diff, truncated: res.truncated });
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Nem sikerült betölteni a diffet.');
      } finally {
        setBusy(null);
      }
    },
    [workspaceId],
  );

  if (!workspaceId) {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-3 p-6 text-center bg-[var(--ide-bg)]">
        <GitBranch className="size-9 text-[var(--ide-text-muted)]" />
        <div className="space-y-1 max-w-sm">
          <h3 className="text-sm font-semibold text-[var(--ide-text)]">
            Git verziókezelés
          </h3>
          <p className="text-xs text-[var(--ide-text-muted)]">
            A Git parancsok futtatásához csatlakozz a felhős munkaterülethez.
          </p>
        </div>
        {onConnectWorkspace && (
          <Button size="sm" onClick={onConnectWorkspace}>
            Munkaterület csatlakoztatása
          </Button>
        )}
      </div>
    );
  }

  if (!status && loading) {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-2 p-6 text-center bg-[var(--ide-bg)]">
        <RefreshCw className="size-5 animate-spin text-[var(--ide-accent)]" />
        <p className="text-xs text-[var(--ide-text-muted)]">Git állapot betöltése...</p>
      </div>
    );
  }

  if (!status) {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-3 p-6 text-center bg-[var(--ide-bg)]">
        <GitBranch className="size-8 text-[var(--ide-text-muted)]" />
        <div className="space-y-1 max-w-sm">
          <h3 className="text-sm font-semibold text-[var(--ide-text)]">Git állapot</h3>
          <p className="text-xs text-[var(--ide-text-muted)]">
            {error || 'Nem sikerült lekérni a Git állapotot.'}
          </p>
        </div>
        <Button size="sm" onClick={() => void refreshAll()} disabled={loading}>
          <RefreshCw className={`size-3.5 mr-1.5 ${loading ? 'animate-spin' : ''}`} />
          Újrapróbálás
        </Button>
      </div>
    );
  }

  if (!status.initialized) {
    return (
      <ScrollArea className="h-full bg-[var(--ide-bg)]">
        <div className="p-4 space-y-4 max-w-lg mx-auto">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <GitBranch className="size-4 text-[var(--ide-accent)]" />
              <h2 className="text-sm font-semibold text-[var(--ide-text)]">Git</h2>
            </div>
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2"
              onClick={() => void refreshAll()}
              disabled={loading}
            >
              <RefreshCw className={`size-3.5 ${loading ? 'animate-spin' : ''}`} />
            </Button>
          </div>

          {error && (
            <div className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
              {error}
            </div>
          )}

          <div className="rounded-lg border border-[var(--ide-border)] bg-[var(--ide-surface)] p-4 space-y-3">
            <div className="space-y-1">
              <h3 className="text-sm font-medium text-[var(--ide-text)]">
                Új Git repository indítása
              </h3>
              <p className="text-xs text-[var(--ide-text-muted)]">
                Inicializálja a repót a projektben, és automatikusan kizárja a{' '}
                <code className="font-mono">.env</code> fájlt és a belső állapotfájlokat.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Input
                value={defaultBranch}
                onChange={(e) => setDefaultBranch(e.target.value)}
                placeholder="main"
                className="h-8 text-xs font-mono"
              />
              <Button
                size="sm"
                className="h-8 shrink-0"
                disabled={busy !== null}
                onClick={() =>
                  void runAction('init', async () => {
                    await gitInit(workspaceId, defaultBranch.trim() || 'main');
                    notify('Git repository inicializálva.');
                    await refreshAll();
                  })
                }
              >
                <GitBranch className="size-3.5 mr-1.5" />
                {busy === 'init' ? 'Indítás...' : 'Inicializálás'}
              </Button>
            </div>
          </div>

          <div className="rounded-lg border border-[var(--ide-border)] bg-[var(--ide-surface)] p-4 space-y-3">
            <div className="space-y-1">
              <h3 className="text-sm font-medium text-[var(--ide-text)]">
                Repository klónozása
              </h3>
              <p className="text-xs text-[var(--ide-text-muted)]">
                Másolj be egy HTTPS vagy SSH Git URL-t. Privát tárolóhoz a token csak a memóriában marad.
              </p>
            </div>
            <div className="space-y-2">
              <Input
                value={cloneUrl}
                onChange={(e) => setCloneUrl(e.target.value)}
                placeholder="https://github.com/felhasznalo/projekt.git"
                className="h-8 text-xs font-mono"
              />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <Input
                  value={cloneBranch}
                  onChange={(e) => setCloneBranch(e.target.value)}
                  placeholder="Ág (opcionális)"
                  className="h-8 text-xs font-mono"
                />
                <Input
                  type="password"
                  value={gitToken}
                  onChange={(e) => setGitToken(e.target.value)}
                  placeholder="Hozzáférési token (opcionális)"
                  autoComplete="off"
                  className="h-8 text-xs"
                />
              </div>
              <Button
                size="sm"
                variant="secondary"
                className="h-8 w-full"
                disabled={busy !== null || !cloneUrl.trim()}
                onClick={() =>
                  void runAction(
                    'clone',
                    async () => {
                      await gitClone(workspaceId, {
                        url: cloneUrl.trim(),
                        branch: cloneBranch.trim() || undefined,
                        token: gitToken.trim() || undefined,
                      });
                      notify('Repository sikeresen klónozva.');
                      await refreshAll();
                    },
                    { syncFiles: true },
                  )
                }
              >
                <Download className="size-3.5 mr-1.5" />
                {busy === 'clone' ? 'Klónozás...' : 'Klónozás a munkaterületre'}
              </Button>
            </div>
          </div>
        </div>
      </ScrollArea>
    );
  }

  const totalPending =
    status.staged.length +
    status.unstaged.length +
    status.untracked.length +
    status.conflicted.length;

  return (
    <div className="flex flex-col h-full bg-[var(--ide-bg)] text-[var(--ide-text)]">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-b border-[var(--ide-border)] bg-[var(--ide-surface)]">
        <div className="flex items-center gap-2 min-w-0">
          <Badge variant="outline" className="gap-1 font-mono text-[11px] h-6 px-2">
            <GitBranch className="size-3 text-[var(--ide-accent)]" />
            <span className="truncate max-w-[140px]">{status.branch || 'HEAD'}</span>
          </Badge>
          {(status.ahead > 0 || status.behind > 0) && (
            <span className="flex items-center gap-1.5 text-[11px] font-mono text-[var(--ide-text-muted)]">
              {status.ahead > 0 && (
                <span className="flex items-center gap-0.5 text-emerald-400">
                  <ArrowUp className="size-3" />
                  {status.ahead}
                </span>
              )}
              {status.behind > 0 && (
                <span className="flex items-center gap-0.5 text-sky-400">
                  <ArrowDown className="size-3" />
                  {status.behind}
                </span>
              )}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1">
          <Button
            size="sm"
            variant={showTokenBar || gitToken ? 'secondary' : 'ghost'}
            className="h-7 px-2 text-xs gap-1"
            onClick={() => setShowTokenBar((v) => !v)}
            title="Git token (csak memóriában)"
          >
            <KeyRound className="size-3.5" />
            <span className="hidden sm:inline">{gitToken ? 'Token aktív' : 'Token'}</span>
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs gap-1"
            disabled={busy !== null}
            onClick={() =>
              void runAction('fetch', async () => {
                await gitFetch(workspaceId, {
                  prune: true,
                  token: gitToken.trim() || undefined,
                });
                notify('Távoli adatok frissítve (fetch).');
                await refreshAll();
              })
            }
            title="Fetch"
          >
            <RefreshCw className={`size-3.5 ${busy === 'fetch' || loading ? 'animate-spin' : ''}`} />
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs gap-1"
            disabled={busy !== null || status.remotes.length === 0}
            onClick={() =>
              void runAction(
                'pull',
                async () => {
                  const res = await gitPull(workspaceId, {
                    token: gitToken.trim() || undefined,
                  });
                  notify(res.output || 'Változások lehúzva (pull).');
                  await refreshAll();
                },
                { syncFiles: true },
              )
            }
            title="Pull"
          >
            <Download className="size-3.5" />
            <span className="hidden sm:inline">Pull</span>
          </Button>
          <Button
            size="sm"
            variant="default"
            className="h-7 px-2 text-xs gap-1"
            disabled={busy !== null || status.remotes.length === 0}
            onClick={() =>
              void runAction('push', async () => {
                const defaultRemote = status.remotes[0]?.name;
                await gitPush(workspaceId, {
                  remote: !status.upstream ? defaultRemote : undefined,
                  branch: !status.upstream && status.branch ? status.branch : undefined,
                  setUpstream: !status.upstream,
                  token: gitToken.trim() || undefined,
                });
                notify('Commitok feltöltve (push).');
                await refreshAll();
              })
            }
            title="Push"
          >
            <Upload className="size-3.5" />
            <span className="hidden sm:inline">Push</span>
          </Button>
        </div>
      </div>

      {showTokenBar && (
        <div className="flex items-center gap-2 px-3 py-2 border-b border-[var(--ide-border)] bg-[var(--ide-surface)]/70">
          <KeyRound className="size-3.5 text-[var(--ide-text-muted)] shrink-0" />
          <Input
            type="password"
            value={gitToken}
            onChange={(e) => setGitToken(e.target.value)}
            placeholder="GitHub / GitLab személyes token (csak memóriában marad)"
            autoComplete="off"
            className="h-7 text-xs"
          />
          {gitToken && (
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs"
              onClick={() => setGitToken('')}
            >
              Törlés
            </Button>
          )}
        </div>
      )}

      {(error || notice) && (
        <div
          className={`px-3 py-1.5 text-xs border-b border-[var(--ide-border)] flex items-center justify-between gap-2 ${
            error
              ? 'bg-red-500/10 text-red-300'
              : 'bg-emerald-500/10 text-emerald-300'
          }`}
        >
          <span className="truncate">{error || notice}</span>
          <button
            type="button"
            className="text-[11px] opacity-80 hover:opacity-100 shrink-0"
            onClick={() => {
              setError(null);
              setNotice(null);
            }}
          >
            Bezár
          </button>
        </div>
      )}

      <Tabs
        value={tab}
        onValueChange={(v) => setTab(v as 'changes' | 'history' | 'branches')}
        className="flex flex-col flex-1 min-h-0"
      >
        <TabsList className="mx-3 mt-2 grid grid-cols-3 h-8">
          <TabsTrigger value="changes" className="text-xs gap-1">
            <GitCommitHorizontal className="size-3.5" />
            <span>Változások</span>
            {totalPending > 0 && (
              <Badge variant="secondary" className="h-4 px-1 text-[10px]">
                {totalPending}
              </Badge>
            )}
          </TabsTrigger>
          <TabsTrigger value="history" className="text-xs gap-1">
            <History className="size-3.5" />
            <span>Előzmények</span>
          </TabsTrigger>
          <TabsTrigger value="branches" className="text-xs gap-1">
            <GitBranch className="size-3.5" />
            <span>Ágak & Távoli</span>
          </TabsTrigger>
        </TabsList>

        <TabsContent value="changes" className="flex-1 min-h-0 mt-0">
          <ScrollArea className="h-full">
            <div className="p-3 space-y-3">
              <div className="rounded-lg border border-[var(--ide-border)] bg-[var(--ide-surface)] p-2.5 space-y-2">
                <Textarea
                  value={commitMessage}
                  onChange={(e) => setCommitMessage(e.target.value)}
                  placeholder="Commit üzenet (pl. Új belépési űrlap)"
                  className="min-h-[60px] text-xs resize-none"
                  onKeyDown={(e) => {
                    if (
                      (e.metaKey || e.ctrlKey) &&
                      e.key === 'Enter' &&
                      busy === null &&
                      commitMessage.trim() &&
                      (amendCommit || status.staged.length > 0)
                    ) {
                      void runAction('commit', async () => {
                        await gitCommit(workspaceId, {
                          message: commitMessage.trim(),
                          amend: amendCommit,
                        });
                        setCommitMessage('');
                        setAmendCommit(false);
                        notify('Commit sikeresen létrehozva.');
                        await refreshAll();
                      });
                    }
                  }}
                />
                <div className="flex items-center justify-between gap-2">
                  <label className="flex items-center gap-1.5 text-[11px] text-[var(--ide-text-muted)] cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={amendCommit}
                      onChange={(e) => setAmendCommit(e.target.checked)}
                      className="h-4 w-4 rounded border border-[var(--ide-border)] accent-[var(--ide-accent)]"
                    />
                    Utolsó commit módosítása (amend)
                  </label>
                  <Button
                    size="sm"
                    className="h-7 px-3 text-xs"
                    disabled={
                      busy !== null ||
                      !commitMessage.trim() ||
                      (!amendCommit && status.staged.length === 0)
                    }
                    onClick={() =>
                      void runAction('commit', async () => {
                        await gitCommit(workspaceId, {
                          message: commitMessage.trim(),
                          amend: amendCommit,
                        });
                        setCommitMessage('');
                        setAmendCommit(false);
                        notify('Commit sikeresen létrehozva.');
                        await refreshAll();
                      })
                    }
                  >
                    <Check className="size-3.5 mr-1" />
                    {busy === 'commit' ? 'Mentés...' : 'Commit'}
                  </Button>
                </div>
              </div>

              {diffView && (
                <DiffViewer
                  title={diffView.title}
                  diff={diffView.diff}
                  truncated={diffView.truncated}
                  onClose={() => setDiffView(null)}
                />
              )}

              {status.conflicted.length > 0 && (
                <div className="space-y-1">
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-amber-400 px-1">
                    <AlertTriangle className="size-3.5" />
                    Ütközések ({status.conflicted.length})
                  </div>
                  {status.conflicted.map((file) => (
                    <div
                      key={`conflict:${file}`}
                      className="flex items-center justify-between gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5"
                    >
                      <button
                        type="button"
                        className="text-xs font-mono truncate text-left hover:underline"
                        onClick={() => onOpenFile?.(file)}
                      >
                        {file}
                      </button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-6 px-1.5"
                        onClick={() =>
                          void runAction(`stage:${file}`, async () => {
                            await gitStage(workspaceId, { paths: [file] });
                            await refreshAll();
                          })
                        }
                        title="Megoldottként jelöl (stage)"
                      >
                        <Plus className="size-3.5" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}

              <div className="space-y-1">
                <div className="flex items-center justify-between px-1">
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-[var(--ide-text-muted)]">
                    Előkészítve (Staged) · {status.staged.length}
                  </span>
                  {status.staged.length > 0 && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-6 px-1.5 text-[11px]"
                      disabled={busy !== null}
                      onClick={() =>
                        void runAction('unstage-all', async () => {
                          await gitUnstage(workspaceId, { all: true });
                          await refreshAll();
                        })
                      }
                    >
                      Mind kivesz
                    </Button>
                  )}
                </div>
                {status.staged.length === 0 ? (
                  <div className="text-[11px] text-[var(--ide-text-muted)] px-2 py-2 rounded-md border border-dashed border-[var(--ide-border)]">
                    Nincs előkészített fájl a commit-hoz.
                  </div>
                ) : (
                  status.staged.map((item) => {
                    const badge = formatStatusBadge(item.status);
                    return (
                      <div
                        key={`staged:${item.path}`}
                        className="flex items-center justify-between gap-2 rounded-md border border-[var(--ide-border)] bg-[var(--ide-surface)] px-2.5 py-1.5"
                      >
                        <button
                          type="button"
                          className="flex items-center gap-2 min-w-0 flex-1 text-left"
                          onClick={() =>
                            void openDiff(`Staged: ${item.path}`, {
                              path: item.path,
                              staged: true,
                            })
                          }
                        >
                          <FileCode2 className="size-3.5 text-emerald-400 shrink-0" />
                          <span className="text-xs font-mono truncate">{item.path}</span>
                          <Badge
                            variant="outline"
                            className={`text-[10px] h-4 px-1 shrink-0 ${badge.className}`}
                          >
                            {badge.label}
                          </Badge>
                        </button>
                        <div className="flex items-center gap-0.5 shrink-0">
                          {onOpenFile && (
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-6 w-6 p-0"
                              onClick={() => onOpenFile(item.path)}
                              title="Megnyitás szerkesztőben"
                            >
                              <ExternalLink className="size-3" />
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-6 w-6 p-0"
                            disabled={busy !== null}
                            onClick={() =>
                              void runAction(`unstage:${item.path}`, async () => {
                                await gitUnstage(workspaceId, { paths: [item.path] });
                                await refreshAll();
                              })
                            }
                            title="Kivétel stage-ből"
                          >
                            <Minus className="size-3.5" />
                          </Button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between px-1">
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-[var(--ide-text-muted)]">
                    Módosítások · {status.unstaged.length + status.untracked.length}
                  </span>
                  {status.unstaged.length + status.untracked.length > 0 && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-6 px-1.5 text-[11px]"
                      disabled={busy !== null}
                      onClick={() =>
                        void runAction('stage-all', async () => {
                          await gitStage(workspaceId, { all: true });
                          await refreshAll();
                        })
                      }
                    >
                      Mind hozzáad
                    </Button>
                  )}
                </div>

                {status.unstaged.length === 0 && status.untracked.length === 0 ? (
                  <div className="text-[11px] text-[var(--ide-text-muted)] px-2 py-2 rounded-md border border-dashed border-[var(--ide-border)]">
                    Tiszta munkakönyvtár, nincs módosított fájl.
                  </div>
                ) : (
                  <>
                    {status.unstaged.map((item) => {
                      const badge = formatStatusBadge(item.status);
                      const confirmKey = `discard:${item.path}`;
                      return (
                        <div
                          key={`unstaged:${item.path}`}
                          className="flex items-center justify-between gap-2 rounded-md border border-[var(--ide-border)] bg-[var(--ide-surface)] px-2.5 py-1.5"
                        >
                          <button
                            type="button"
                            className="flex items-center gap-2 min-w-0 flex-1 text-left"
                            onClick={() =>
                              void openDiff(item.path, { path: item.path, staged: false })
                            }
                          >
                            <FileCode2 className="size-3.5 text-amber-400 shrink-0" />
                            <span className="text-xs font-mono truncate">{item.path}</span>
                            <Badge
                              variant="outline"
                              className={`text-[10px] h-4 px-1 shrink-0 ${badge.className}`}
                            >
                              {badge.label}
                            </Badge>
                          </button>
                          <div className="flex items-center gap-0.5 shrink-0">
                            {pendingConfirm === confirmKey ? (
                              <div className="flex items-center gap-1">
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  className="h-6 px-1.5 text-[10px]"
                                  onClick={() => setPendingConfirm(null)}
                                >
                                  Mégse
                                </Button>
                                <Button
                                  size="sm"
                                  variant="destructive"
                                  className="h-6 px-2 text-[10px]"
                                  onClick={() =>
                                    void runAction(
                                      confirmKey,
                                      async () => {
                                        await gitDiscard(workspaceId, {
                                          paths: [item.path],
                                          untracked: false,
                                        });
                                        notify(`Elvetve: ${item.path}`);
                                        await refreshAll();
                                      },
                                      { syncFiles: true },
                                    )
                                  }
                                >
                                  Biztos?
                                </Button>
                              </div>
                            ) : (
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-6 w-6 p-0"
                                onClick={() => setPendingConfirm(confirmKey)}
                                title="Változtatások elvetése"
                              >
                                <RotateCcw className="size-3" />
                              </Button>
                            )}
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-6 w-6 p-0"
                              disabled={busy !== null}
                              onClick={() =>
                                void runAction(`stage:${item.path}`, async () => {
                                  await gitStage(workspaceId, { paths: [item.path] });
                                  await refreshAll();
                                })
                              }
                              title="Hozzáadás (Stage)"
                            >
                              <Plus className="size-3.5" />
                            </Button>
                          </div>
                        </div>
                      );
                    })}

                    {status.untracked.map((file) => {
                      const confirmKey = `clean:${file}`;
                      return (
                        <div
                          key={`untracked:${file}`}
                          className="flex items-center justify-between gap-2 rounded-md border border-[var(--ide-border)] bg-[var(--ide-surface)] px-2.5 py-1.5"
                        >
                          <button
                            type="button"
                            className="flex items-center gap-2 min-w-0 flex-1 text-left"
                            onClick={() =>
                              void openDiff(`Új fájl: ${file}`, { path: file, staged: false })
                            }
                          >
                            <FileCode2 className="size-3.5 text-sky-400 shrink-0" />
                            <span className="text-xs font-mono truncate">{file}</span>
                            <Badge
                              variant="outline"
                              className="text-[10px] h-4 px-1 shrink-0 text-sky-400 border-sky-500/30 bg-sky-500/10"
                            >
                              Új
                            </Badge>
                          </button>
                          <div className="flex items-center gap-0.5 shrink-0">
                            {pendingConfirm === confirmKey ? (
                              <div className="flex items-center gap-1">
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  className="h-6 px-1.5 text-[10px]"
                                  onClick={() => setPendingConfirm(null)}
                                >
                                  Mégse
                                </Button>
                                <Button
                                  size="sm"
                                  variant="destructive"
                                  className="h-6 px-2 text-[10px]"
                                  onClick={() =>
                                    void runAction(
                                      confirmKey,
                                      async () => {
                                        await gitDiscard(workspaceId, {
                                          paths: [file],
                                          untracked: true,
                                        });
                                        notify(`Törölve: ${file}`);
                                        await refreshAll();
                                      },
                                      { syncFiles: true },
                                    )
                                  }
                                >
                                  Törlés?
                                </Button>
                              </div>
                            ) : (
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-6 w-6 p-0"
                                onClick={() => setPendingConfirm(confirmKey)}
                                title="Fájl törlése"
                              >
                                <Trash2 className="size-3" />
                              </Button>
                            )}
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-6 w-6 p-0"
                              disabled={busy !== null}
                              onClick={() =>
                                void runAction(`stage:${file}`, async () => {
                                  await gitStage(workspaceId, { paths: [file] });
                                  await refreshAll();
                                })
                              }
                              title="Hozzáadás (Stage)"
                            >
                              <Plus className="size-3.5" />
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </>
                )}
              </div>
            </div>
          </ScrollArea>
        </TabsContent>

        <TabsContent value="history" className="flex-1 min-h-0 mt-0">
          <ScrollArea className="h-full">
            <div className="p-3 space-y-2">
              {diffView && (
                <DiffViewer
                  title={diffView.title}
                  diff={diffView.diff}
                  truncated={diffView.truncated}
                  onClose={() => setDiffView(null)}
                />
              )}
              {commits.length === 0 ? (
                <div className="text-xs text-center text-[var(--ide-text-muted)] py-8">
                  Még nincs commit ebben a repository-ban.
                </div>
              ) : (
                commits.map((c) => (
                  <button
                    key={c.hash}
                    type="button"
                    className="w-full text-left rounded-lg border border-[var(--ide-border)] bg-[var(--ide-surface)] hover:border-[var(--ide-accent)]/60 p-2.5 space-y-1 transition-colors"
                    onClick={() =>
                      void openDiff(`${c.shortHash} — ${c.subject}`, { commit: c.hash })
                    }
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-xs font-medium text-[var(--ide-text)] break-words">
                        {c.subject}
                      </span>
                      <Badge variant="outline" className="font-mono text-[10px] shrink-0">
                        {c.shortHash}
                      </Badge>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--ide-text-muted)]">
                      <span>{c.authorName}</span>
                      <span>·</span>
                      <span>{new Date(c.timestamp).toLocaleString('hu-HU')}</span>
                      {c.refs.map((r) => (
                        <Badge key={r} variant="secondary" className="text-[10px] h-4 px-1">
                          {r}
                        </Badge>
                      ))}
                    </div>
                  </button>
                ))
              )}
            </div>
          </ScrollArea>
        </TabsContent>

        <TabsContent value="branches" className="flex-1 min-h-0 mt-0">
          <ScrollArea className="h-full">
            <div className="p-3 space-y-4">
              <div className="rounded-lg border border-[var(--ide-border)] bg-[var(--ide-surface)] p-3 space-y-2.5">
                <div className="flex items-center gap-1.5 text-xs font-semibold">
                  <GitBranch className="size-3.5 text-[var(--ide-accent)]" />
                  Ágak (Branches)
                </div>
                <div className="flex gap-2">
                  <Input
                    value={newBranchName}
                    onChange={(e) => setNewBranchName(e.target.value)}
                    placeholder="feature/uj-funkcio"
                    className="h-7 text-xs font-mono"
                  />
                  <Button
                    size="sm"
                    className="h-7 px-2.5 text-xs shrink-0"
                    disabled={busy !== null || !newBranchName.trim()}
                    onClick={() =>
                      void runAction('create-branch', async () => {
                        await gitCreateBranch(workspaceId, newBranchName.trim(), true);
                        notify(`Új ág létrehozva: ${newBranchName.trim()}`);
                        setNewBranchName('');
                        await refreshAll();
                      })
                    }
                  >
                    <Plus className="size-3.5 mr-1" />
                    Új ág
                  </Button>
                </div>
                <div className="space-y-1">
                  {branches.local.map((b) => {
                    const confirmKey = `del-branch:${b.name}`;
                    return (
                      <div
                        key={b.name}
                        className="flex items-center justify-between gap-2 rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg)] px-2.5 py-1.5"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="text-xs font-mono truncate">{b.name}</span>
                          {b.current && (
                            <Badge variant="secondary" className="text-[10px] h-4 px-1">
                              Aktív
                            </Badge>
                          )}
                        </div>
                        {!b.current && (
                          <div className="flex items-center gap-1 shrink-0">
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-6 px-2 text-[11px]"
                              disabled={busy !== null}
                              onClick={() =>
                                void runAction(
                                  `checkout:${b.name}`,
                                  async () => {
                                    await gitCheckout(workspaceId, b.name);
                                    notify(`Ágváltás: ${b.name}`);
                                    await refreshAll();
                                  },
                                  { syncFiles: true },
                                )
                              }
                            >
                              Váltás
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-6 w-6 p-0"
                              disabled={busy !== null}
                              onClick={() =>
                                void runAction(
                                  `merge:${b.name}`,
                                  async () => {
                                    await gitMerge(workspaceId, b.name);
                                    notify(`Összevonva: ${b.name}`);
                                    await refreshAll();
                                  },
                                  { syncFiles: true },
                                )
                              }
                              title="Összevonás az aktív ágba (merge)"
                            >
                              <GitMerge className="size-3.5" />
                            </Button>
                            {pendingConfirm === confirmKey ? (
                              <div className="flex items-center gap-1">
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  className="h-6 px-1.5 text-[10px]"
                                  onClick={() => setPendingConfirm(null)}
                                >
                                  Mégse
                                </Button>
                                <Button
                                  size="sm"
                                  variant="destructive"
                                  className="h-6 px-1.5 text-[10px]"
                                  onClick={() =>
                                    void runAction(confirmKey, async () => {
                                      await gitDeleteBranch(workspaceId, b.name, false);
                                      notify(`Ág törölve: ${b.name}`);
                                      await refreshAll();
                                    })
                                  }
                                >
                                  Törlés?
                                </Button>
                              </div>
                            ) : (
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-6 w-6 p-0"
                                onClick={() => setPendingConfirm(confirmKey)}
                                title="Ág törlése"
                              >
                                <Trash2 className="size-3" />
                              </Button>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="rounded-lg border border-[var(--ide-border)] bg-[var(--ide-surface)] p-3 space-y-2.5">
                <div className="flex items-center gap-1.5 text-xs font-semibold">
                  <Link2 className="size-3.5 text-[var(--ide-accent)]" />
                  Távoli tárolók (Remotes)
                </div>
                {status.remotes.map((r) => (
                  <div
                    key={r.name}
                    className="flex items-center justify-between gap-2 rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg)] px-2.5 py-1.5"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-mono font-semibold">{r.name}</div>
                      <div className="text-[11px] font-mono text-[var(--ide-text-muted)] truncate">
                        {r.fetchUrl}
                      </div>
                    </div>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-6 w-6 p-0 shrink-0"
                      disabled={busy !== null}
                      onClick={() =>
                        void runAction(`rm-remote:${r.name}`, async () => {
                          await gitManageRemote(workspaceId, {
                            action: 'remove',
                            name: r.name,
                          });
                          notify(`Távoli törölve: ${r.name}`);
                          await refreshAll();
                        })
                      }
                    >
                      <Trash2 className="size-3" />
                    </Button>
                  </div>
                ))}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <Input
                    value={remoteName}
                    onChange={(e) => setRemoteName(e.target.value)}
                    placeholder="origin"
                    className="h-7 text-xs font-mono"
                  />
                  <Input
                    value={remoteUrl}
                    onChange={(e) => setRemoteUrl(e.target.value)}
                    placeholder="https://github.com/..."
                    className="h-7 text-xs font-mono sm:col-span-2"
                  />
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  className="h-7 px-3 text-xs"
                  disabled={busy !== null || !remoteName.trim() || !remoteUrl.trim()}
                  onClick={() =>
                    void runAction('save-remote', async () => {
                      const exists = status.remotes.some(
                        (r) => r.name === remoteName.trim(),
                      );
                      await gitManageRemote(workspaceId, {
                        action: exists ? 'set-url' : 'add',
                        name: remoteName.trim(),
                        url: remoteUrl.trim(),
                      });
                      setRemoteUrl('');
                      notify('Távoli tároló mentve.');
                      await refreshAll();
                    })
                  }
                >
                  Távoli mentése
                </Button>
              </div>

              <div className="rounded-lg border border-[var(--ide-border)] bg-[var(--ide-surface)] p-3 space-y-2.5">
                <div className="flex items-center gap-1.5 text-xs font-semibold">
                  <Archive className="size-3.5 text-[var(--ide-accent)]" />
                  Félretett változások (Stash) · {stashes.length}
                </div>
                <div className="flex gap-2">
                  <Input
                    value={stashMessage}
                    onChange={(e) => setStashMessage(e.target.value)}
                    placeholder="Stash leírás (opcionális)"
                    className="h-7 text-xs"
                  />
                  <Button
                    size="sm"
                    variant="secondary"
                    className="h-7 px-2.5 text-xs shrink-0"
                    disabled={busy !== null}
                    onClick={() =>
                      void runAction(
                        'stash-push',
                        async () => {
                          await gitStashAction(workspaceId, {
                            action: 'push',
                            message: stashMessage.trim() || undefined,
                          });
                          setStashMessage('');
                          notify('Változások félretéve (stash).');
                          await refreshAll();
                        },
                        { syncFiles: true },
                      )
                    }
                  >
                    Félretétel
                  </Button>
                </div>
                {stashes.map((s) => (
                  <div
                    key={s.ref}
                    className="flex items-center justify-between gap-2 rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg)] px-2.5 py-1.5"
                  >
                    <div className="min-w-0">
                      <div className="text-[11px] font-mono text-[var(--ide-accent)]">
                        {s.ref}
                      </div>
                      <div className="text-xs truncate">{s.message}</div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-6 px-2 text-[11px]"
                        disabled={busy !== null}
                        onClick={() =>
                          void runAction(
                            `stash-pop:${s.index}`,
                            async () => {
                              await gitStashAction(workspaceId, {
                                action: 'pop',
                                index: s.index,
                              });
                              notify('Stash visszaállítva.');
                              await refreshAll();
                            },
                            { syncFiles: true },
                          )
                        }
                      >
                        Pop
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-6 w-6 p-0"
                        disabled={busy !== null}
                        onClick={() =>
                          void runAction(`stash-drop:${s.index}`, async () => {
                            await gitStashAction(workspaceId, {
                              action: 'drop',
                              index: s.index,
                            });
                            await refreshAll();
                          })
                        }
                      >
                        <Trash2 className="size-3" />
                      </Button>
                    </div>
                  </div>
                ))}
              </div>

              <div className="rounded-lg border border-[var(--ide-border)] bg-[var(--ide-surface)] p-3 space-y-2.5">
                <div className="text-xs font-semibold">Szerző beállítások (git config)</div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <Input
                    value={userName}
                    onChange={(e) => setUserName(e.target.value)}
                    placeholder="Név"
                    className="h-7 text-xs"
                  />
                  <Input
                    value={userEmail}
                    onChange={(e) => setUserEmail(e.target.value)}
                    placeholder="email@pelda.hu"
                    className="h-7 text-xs"
                  />
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  className="h-7 px-3 text-xs"
                  disabled={busy !== null}
                  onClick={() =>
                    void runAction('save-config', async () => {
                      await gitSaveConfig(workspaceId, {
                        userName: userName.trim() || undefined,
                        userEmail: userEmail.trim() || undefined,
                      });
                      notify('Szerzői adatok elmentve.');
                      await refreshAll();
                    })
                  }
                >
                  Mentés
                </Button>
              </div>
            </div>
          </ScrollArea>
        </TabsContent>
      </Tabs>
    </div>
  );
}
