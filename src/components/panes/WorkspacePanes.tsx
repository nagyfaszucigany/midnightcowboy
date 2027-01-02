import { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { copyTextToClipboard } from '../../lib/clipboard';
import {
  bundleWebPreviewHtml,
  computeWorkspaceMetrics,
  encodeOpenSshEd25519PublicKey,
  encodePkcs8PrivateKeyPem,
  formatBulkSecrets,
  getNixConfigFileNames,
  normalizeAndValidatePublishDomain,
  parseBulkSecretsInput,
  validateEnvVarKey,
  type BulkSecretFormat,
} from '../../lib/workspaceLogic';
import {
  cancelShortcutJobRemote,
  fetchShortcutJobsRemote,
  runWorkspaceShortcutRemote,
  type NixSearchResult,
  type PackageManagerId,
  type ShortcutInputFilePayload,
  type ShortcutJobEntry,
  type WorkspaceNixInstallResponse,
  type WorkspacePythonInstallResponse,
  type WorkspaceRuntimeEntry,
} from '../../lib/workspaceApi';
import type {
  DeploymentRecord,
  SecretEntry,
  SshKeyRecord,
  UserSettingsState,
  WorkflowItem,
  WorkspaceFile,
} from '../../types/workspace';
import {
  CopyIcon,
  ExternalLinkIcon,
  PictureInPicture2Icon,
  PlayIcon,
  RefreshCwIcon,
  SquareIcon,
} from 'lucide-react';
import {
  EnvironmentVariable,
  EnvironmentVariableCopyButton,
  EnvironmentVariableGroup,
  EnvironmentVariableName,
  EnvironmentVariableValue,
  EnvironmentVariables,
  EnvironmentVariablesContent,
  EnvironmentVariablesHeader,
  EnvironmentVariablesTitle,
  EnvironmentVariablesToggle,
} from '@/components/ai-elements/environment-variables';
import {
  Terminal,
  TerminalActions,
  TerminalClearButton,
  TerminalContent,
  TerminalCopyButton,
  TerminalHeader,
  TerminalTitle,
} from '@/components/ai-elements/terminal';
import {
  WebPreview,
  WebPreviewBody,
  WebPreviewConsole,
  WebPreviewNavigation,
  WebPreviewNavigationButton,
  WebPreviewUrl,
} from '@/components/ai-elements/web-preview';
import { Badge } from '@/components/ui/badge';
import { ICONS, NixFlakeIcon, SvgIcon } from '../Icons';
import { PtyTerminal } from '../PtyTerminal';
import { Toggle } from '../Toggle';


interface PreviewPaneProps {
  files: Record<string, WorkspaceFile>;
  isRunning: boolean;
  previewRevision: number;
  pipActive: boolean;
  suppressIframe?: boolean;
  workspaceId?: string | null;
  liveUrl?: string | null;
  proxyUrl?: string | null;
  previewPort?: number;
  openPorts?: number[];
  previewSourceMode?: 'live' | 'static';
  onChangePreviewPort?: (port: number) => void;
  onChangePreviewMode?: (mode: 'live' | 'static') => void;
  onScanPorts?: () => void;
  onToggleRun: () => void;
  onRefreshPreview: () => void;
  onTogglePip: () => void;
  onOpenEditor: (fileName: string) => void;
  onOpenShell?: () => void;
}

interface PreviewConsoleEntry {
  level: 'log' | 'warn' | 'error';
  message: string;
  timestamp: Date;
}

const MAX_PREVIEW_CONSOLE_LOGS = 150;
const ANSI_OUTPUT_RE =
  /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/g;

function stripAnsiOutput(value: string): string {
  return value.replace(ANSI_OUTPUT_RE, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function PreviewPane({
  files,
  isRunning,
  previewRevision,
  pipActive,
  suppressIframe = false,
  workspaceId = null,
  liveUrl = null,
  proxyUrl = null,
  previewPort = 3000,
  openPorts = [],
  previewSourceMode = 'static',
  onChangePreviewPort,
  onChangePreviewMode,
  onScanPorts,
  onToggleRun,
  onRefreshPreview,
  onTogglePip,
  onOpenEditor,
  onOpenShell,
}: PreviewPaneProps) {
  const [portInput, setPortInput] = useState(String(previewPort));
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [consoleLogs, setConsoleLogs] = useState<PreviewConsoleEntry[]>([]);
  const [forceLoadPort, setForceLoadPort] = useState<number | null>(null);
  const copyUrlTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyUrlTimerRef.current !== null) {
        window.clearTimeout(copyUrlTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    setPortInput(String(previewPort));
  }, [previewPort]);

  useEffect(() => {
    setConsoleLogs([]);
  }, [previewRevision, isRunning, previewSourceMode, previewPort]);

  useEffect(() => {
    if (!isRunning) return;
    const handleMessage = (event: MessageEvent) => {
      const data = event.data as
        | { source?: string; level?: string; text?: string }
        | null
        | undefined;
      if (!data || data.source !== 'workspace-preview') return;
      const rawLevel = data.level;
      const level: 'log' | 'warn' | 'error' =
        rawLevel === 'error' ? 'error' : rawLevel === 'warn' ? 'warn' : 'log';
      const message = typeof data.text === 'string' ? data.text : String(data.text ?? '');
      setConsoleLogs((prev) =>
        [...prev, { level, message, timestamp: new Date() }].slice(-MAX_PREVIEW_CONSOLE_LOGS),
      );
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [isRunning]);

  const useLiveRemote = Boolean(
    workspaceId && previewSourceMode === 'live' && (proxyUrl || liveUrl),
  );

  const bundledHtml = useMemo(
    () =>
      isRunning && !suppressIframe && !useLiveRemote
        ? bundleWebPreviewHtml(files)
        : '',
    [files, isRunning, suppressIframe, useLiveRemote],
  );

  const portSuggestions = useMemo(() => {
    const merged = new Set<number>([...openPorts, 3000, 5173, 8000]);
    return Array.from(merged).sort((a, b) => a - b);
  }, [openPorts]);

  const previewEntryFile = useMemo(() => {
    const fileKeys = Object.keys(files);
    if (previewSourceMode === 'static') {
      if (files['index.html']) return 'index.html';
      const firstHtml = fileKeys.find((name) => name.toLowerCase().endsWith('.html'));
      if (firstHtml) return firstHtml;
    }
    const candidates = [
      'main.py',
      'app.py',
      'server.py',
      'index.html',
      'server.ts',
      'server.js',
      'index.ts',
      'index.js',
      'app.ts',
      'app.js',
    ];
    for (const candidate of candidates) {
      if (files[candidate]) return candidate;
    }
    const firstNonPackager = Object.values(files).find((f) => f.category !== 'packager')?.name;
    return firstNonPackager ?? fileKeys[0] ?? 'main.py';
  }, [files, previewSourceMode]);

  const displayUrl = useLiveRemote
    ? proxyUrl || liveUrl || `http://localhost:${previewPort}`
    : `preview://${previewEntryFile}`;

  const handlePortSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = Number.parseInt(portInput, 10);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 65535) {
      onChangePreviewPort?.(parsed);
      onChangePreviewMode?.('live');
    }
  };

  const handleCopyUrl = async () => {
    if (!liveUrl) return;
    const ok = await copyTextToClipboard(liveUrl);
    if (!ok) return;
    setCopiedUrl(true);
    if (copyUrlTimerRef.current !== null) {
      window.clearTimeout(copyUrlTimerRef.current);
    }
    copyUrlTimerRef.current = window.setTimeout(() => {
      setCopiedUrl(false);
      copyUrlTimerRef.current = null;
    }, 1500);
  };

  return (
    <WebPreview
      defaultUrl={displayUrl}
      className="h-full w-full rounded-none border-0 bg-[var(--ide-bg-primary)] text-[var(--ide-text-primary)]"
    >
      <WebPreviewNavigation className="flex-wrap gap-1.5 border-b border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 py-2 shrink-0">
        {workspaceId && onChangePreviewMode && (
          <div
            role="group"
            aria-label="Előnézet forrásmód"
            className="flex items-center gap-0.5 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-0.5 shrink-0"
          >
            <button
              type="button"
              aria-pressed={previewSourceMode === 'live'}
              onClick={() => onChangePreviewMode('live')}
              className={`rounded-md px-2 py-0.5 text-[11px] font-medium cursor-pointer whitespace-nowrap ${
                previewSourceMode === 'live'
                  ? 'bg-[var(--ide-accent)] text-white'
                  : 'text-[var(--ide-text-muted)] hover:text-[var(--ide-text-primary)]'
              }`}
            >
              Élő port
            </button>
            <button
              type="button"
              aria-pressed={previewSourceMode === 'static'}
              onClick={() => onChangePreviewMode('static')}
              className={`rounded-md px-2 py-0.5 text-[11px] font-medium cursor-pointer whitespace-nowrap ${
                previewSourceMode === 'static'
                  ? 'bg-[var(--ide-accent)] text-white'
                  : 'text-[var(--ide-text-muted)] hover:text-[var(--ide-text-primary)]'
              }`}
            >
              Statikus HTML
            </button>
          </div>
        )}

        <WebPreviewUrl
          readOnly
          value={useLiveRemote ? liveUrl || displayUrl : `Előnézet · ${previewEntryFile}`}
          aria-label="Előnézeti cím"
          className="order-last basis-full sm:order-none sm:basis-auto sm:flex-1 h-8 min-w-0 border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] font-mono text-xs text-[var(--ide-text-secondary)]"
        />

        <div className="ml-auto sm:ml-0 flex items-center gap-1 shrink-0">
          <WebPreviewNavigationButton
            tooltip="Előnézet újratöltése"
            aria-label="Előnézet újratöltése"
            onClick={onRefreshPreview}
          >
            <RefreshCwIcon className="size-3.5" />
          </WebPreviewNavigationButton>

          {useLiveRemote && liveUrl && (
            <>
              <WebPreviewNavigationButton
                tooltip={copiedUrl ? 'Másolva!' : 'URL másolása'}
                aria-label="URL másolása"
                onClick={() => void handleCopyUrl()}
              >
                <CopyIcon className={`size-3.5 ${copiedUrl ? 'text-[var(--ide-green)]' : ''}`} />
              </WebPreviewNavigationButton>
              <a
                href={liveUrl}
                target="_blank"
                rel="noopener noreferrer"
                title="Megnyitás új lapon"
                aria-label="Megnyitás új lapon"
                className="flex h-8 w-8 items-center justify-center rounded-md text-[var(--ide-text-secondary)] hover:bg-[var(--ide-surface-hover)] hover:text-[var(--ide-text-primary)]"
              >
                <ExternalLinkIcon className="size-3.5" />
              </a>
            </>
          )}

          <WebPreviewNavigationButton
            tooltip={pipActive ? 'PiP bezárása' : 'Lebegő előnézet (PiP)'}
            aria-label="Lebegő előnézet (PiP)"
            aria-pressed={pipActive}
            onClick={onTogglePip}
            className={
              pipActive
                ? 'h-8 w-8 p-0 bg-[var(--ide-surface-active)] text-[var(--ide-accent)]'
                : 'h-8 w-8 p-0 hover:text-foreground'
            }
          >
            <PictureInPicture2Icon className="size-3.5" />
          </WebPreviewNavigationButton>

          <button
            type="button"
            onClick={onToggleRun}
            className={`ml-0.5 hidden sm:flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold text-white cursor-pointer whitespace-nowrap ${
              isRunning
                ? 'bg-[var(--ide-red)] hover:opacity-90'
                : 'bg-[var(--ide-green)] hover:opacity-90'
            }`}
          >
            {isRunning ? (
              <SquareIcon className="size-3 fill-current" />
            ) : (
              <PlayIcon className="size-3 fill-current" />
            )}
            <span>{isRunning ? 'Leállítás' : 'Futtatás'}</span>
          </button>
        </div>
      </WebPreviewNavigation>

      {workspaceId && previewSourceMode === 'live' && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--ide-border-subtle)] bg-[var(--ide-bg-secondary)] px-3 py-1.5 shrink-0">
          <form onSubmit={handlePortSubmit} className="flex items-center gap-1.5">
            <label htmlFor="preview-port-input" className="text-[11px] font-medium text-[var(--ide-text-muted)]">
              Port
            </label>
            <input
              id="preview-port-input"
              type="number"
              min={1}
              max={65535}
              value={portInput}
              onChange={(e) => setPortInput(e.target.value)}
              className="h-7 w-20 rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2 font-mono text-xs text-[var(--ide-text-primary)]"
            />
            <button
              type="submit"
              className="h-7 rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2 text-[11px] font-medium text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)] cursor-pointer"
            >
              Csatlakozás
            </button>
            <div className="hidden sm:flex items-center gap-1 ml-1">
              {portSuggestions.map((p) => {
                const isDetected = openPorts.includes(p);
                return (
                  <button
                    key={p}
                    type="button"
                    onClick={() => {
                      setPortInput(String(p));
                      onChangePreviewPort?.(p);
                    }}
                    className={`h-6 rounded px-2 font-mono text-[11px] cursor-pointer border ${
                      previewPort === p
                        ? 'border-[var(--ide-accent)] bg-[var(--ide-surface-active)] text-[var(--ide-text-primary)]'
                        : isDetected
                          ? 'border-[var(--ide-green-border)] bg-[var(--ide-green-soft)] text-[var(--ide-green)]'
                          : 'border-[var(--ide-border)] text-[var(--ide-text-muted)] hover:text-[var(--ide-text-primary)]'
                    }`}
                  >
                    :{p}
                  </button>
                );
              })}
            </div>
          </form>

          <div className="flex items-center gap-2 min-w-0">
            {onScanPorts && (
              <button
                type="button"
                onClick={onScanPorts}
                className="h-7 rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2 text-[11px] font-medium text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)] cursor-pointer whitespace-nowrap"
              >
                Portok keresése
              </button>
            )}
          </div>
        </div>
      )}

      {isRunning ? (
        suppressIframe ? (
          <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
            <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)]">
              <SvgIcon d={ICONS.monitor} size={24} className="text-[var(--ide-green)]" />
            </div>
            <h3 className="text-sm font-semibold text-[var(--ide-text-primary)]">
              Az előnézet egy másik panelben fut
            </h3>
            <p className="mt-1 max-w-xs text-xs leading-relaxed text-[var(--ide-text-muted)]">
              Az aktív Előnézet lap már megjeleníti az élő keretet, így a szkriptek és a konzol nem futnak le kétszer.
            </p>
          </div>
        ) : useLiveRemote ? (
          (openPorts.length === 0 || !openPorts.includes(previewPort)) && forceLoadPort !== previewPort ? (
            <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
              <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)]">
                <SvgIcon d={ICONS.monitor} size={24} className="text-[var(--ide-text-muted)]" />
              </div>
              <h3 className="text-sm font-semibold text-[var(--ide-text-primary)]">
                Nem fut webszerver a(z) {previewPort} porton
              </h3>
              <p className="mt-1 max-w-sm text-xs leading-relaxed text-[var(--ide-text-muted)]">
                Ha konzolos/Python szkriptet futtatsz, a kimenetet a Konzol fülön látod. Ha webszervert indítottál, várj pár másodpercet vagy keresd újra a portokat.
              </p>
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                {onScanPorts && (
                  <button
                    type="button"
                    onClick={onScanPorts}
                    className="flex h-8 items-center rounded-lg bg-[var(--ide-accent)] px-3 text-xs font-semibold text-white hover:opacity-90 cursor-pointer whitespace-nowrap"
                  >
                    Portok keresése
                  </button>
                )}
                {onOpenShell && (
                  <button
                    type="button"
                    onClick={onOpenShell}
                    className="flex h-8 items-center rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-3 text-xs font-medium text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer whitespace-nowrap"
                  >
                    Konzol megnyitása
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setForceLoadPort(previewPort)}
                  className="flex h-8 items-center rounded-lg border border-[var(--ide-border)] bg-transparent px-3 text-xs font-medium text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)] cursor-pointer whitespace-nowrap"
                >
                  Betöltés mégis
                </button>
              </div>
            </div>
          ) : (
            <WebPreviewBody
              key={`${previewRevision}-${previewPort}-${proxyUrl ?? liveUrl ?? ''}`}
              title="Élő alkalmazás előnézet"
              src={proxyUrl || liveUrl || undefined}
              allow="clipboard-read; clipboard-write"
              className="border-0 bg-white"
            />
          )
        ) : (
          <WebPreviewBody
            key={previewRevision}
            title="Élő alkalmazás előnézet"
            sandbox="allow-scripts allow-forms allow-modals allow-same-origin"
            srcDoc={bundledHtml}
            className="border-0 bg-white"
          />
        )
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center p-6 pb-10 text-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)]">
            <SvgIcon d={ICONS.monitor} size={24} className="text-[var(--ide-text-muted)]" />
          </div>
          <h3 className="text-sm font-semibold text-[var(--ide-text-primary)]">
            Az előnézet leállítva
          </h3>
          <p className="mt-1 max-w-xs text-xs leading-relaxed text-[var(--ide-text-muted)]">
            {workspaceId && previewSourceMode === 'live'
              ? `Nyomd meg a Futtatás gombot az élő előnézet csatolásához a(z) ${previewPort} porthoz.`
              : 'Nyomd meg a Futtatás gombot az előnézet elindításához.'}
          </p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={onToggleRun}
              className="flex h-9 items-center gap-1.5 rounded-lg bg-[var(--ide-green)] px-4 text-xs font-semibold text-white hover:opacity-90 cursor-pointer whitespace-nowrap"
            >
              <PlayIcon className="size-3 fill-current" />
              <span>Előnézet futtatása</span>
            </button>
            <button
              type="button"
              onClick={() => onOpenEditor(previewEntryFile)}
              className="flex h-9 items-center rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-3 text-xs font-medium text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer whitespace-nowrap"
            >
              {previewEntryFile} szerkesztése
            </button>
          </div>
        </div>
      )}

      <WebPreviewConsole
        title="Konzol"
        emptyMessage="Nincs konzolkimenet"
        logs={consoleLogs}
        className="border-t border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] text-[var(--ide-text-primary)] shrink-0"
      />
    </WebPreview>
  );
}


interface SecretsPaneProps {
  secrets: SecretEntry[];
  onSaveSecret: (key: string, value: string, isConfig: boolean) => void;
  onSaveSecretsBulk?: (entries: Array<{ key: string; value: string }>, isConfig: boolean) => void;
  onDeleteSecret: (id: string) => void;
}

export function SecretsPane({
  secrets,
  onSaveSecret,
  onSaveSecretsBulk,
  onDeleteSecret,
}: SecretsPaneProps) {
  const [entryMode, setEntryMode] = useState<'single' | 'bulk'>('single');
  const [keyInput, setKeyInput] = useState('');
  const [valInput, setValInput] = useState('');
  const [bulkFormatMode, setBulkFormatMode] = useState<'auto' | BulkSecretFormat>('auto');
  const [bulkInput, setBulkInput] = useState('');
  const [bulkNotice, setBulkNotice] = useState('');
  const [isConfig, setIsConfig] = useState(false);
  const [error, setError] = useState('');
  const [showAllValues, setShowAllValues] = useState(false);
  const [copyAnnouncement, setCopyAnnouncement] = useState('');
  const [copyError, setCopyError] = useState('');

  const keyInputRef = useRef<HTMLInputElement>(null);
  const bulkTextareaRef = useRef<HTMLTextAreaElement>(null);
  const bulkFileInputRef = useRef<HTMLInputElement>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const announceCopy = (message: string, isError = false) => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyError(isError ? message : '');
    setCopyAnnouncement(message);
    if (!isError) {
      copyTimerRef.current = window.setTimeout(() => {
        setCopyAnnouncement('');
        copyTimerRef.current = null;
      }, 1500);
    }
  };

  const bulkParse = useMemo(
    () => parseBulkSecretsInput(bulkInput, bulkFormatMode),
    [bulkInput, bulkFormatMode],
  );

  const handleBulkFormatNow = () => {
    if (!bulkInput.trim()) return;
    if (!bulkParse.ok) {
      setError(bulkParse.error);
      bulkTextareaRef.current?.focus();
      return;
    }
    setBulkInput(bulkParse.formatted);
    setError('');
    setBulkNotice(
      `Automatikusan formázva (${bulkParse.format === 'json' ? 'JSON' : '.env'}, ${bulkParse.entries.length} db).`,
    );
  };

  const handleSwitchBulkFormat = (nextMode: 'auto' | BulkSecretFormat) => {
    setBulkFormatMode(nextMode);
    setError('');
    setBulkNotice('');
    if (!bulkInput.trim()) return;
    const currentParsed = parseBulkSecretsInput(bulkInput, 'auto');
    if (currentParsed.ok && nextMode !== 'auto') {
      const converted = formatBulkSecrets(currentParsed.entries, nextMode);
      setBulkInput(converted);
      setBulkNotice(
        `Átalakítva és formázva: ${nextMode === 'json' ? 'JSON' : '.env'} (${currentParsed.entries.length} db).`,
      );
    } else if (currentParsed.ok && nextMode === 'auto') {
      setBulkInput(currentParsed.formatted);
    }
  };

  const handleBulkPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = e.clipboardData.getData('text');
    if (!pasted) return;
    const el = e.currentTarget;
    const start = el.selectionStart ?? bulkInput.length;
    const end = el.selectionEnd ?? bulkInput.length;
    const nextRaw = bulkInput.slice(0, start) + pasted + bulkInput.slice(end);
    const parsed = parseBulkSecretsInput(nextRaw, 'auto');
    if (parsed.ok && parsed.entries.length > 0) {
      e.preventDefault();
      if (bulkFormatMode !== 'auto' && bulkFormatMode !== parsed.format) {
        setBulkFormatMode(parsed.format);
      }
      setBulkInput(parsed.formatted);
      setError('');
      setBulkNotice(
        `Beillesztve és automatikusan formázva (${parsed.format === 'json' ? 'JSON' : '.env'}, ${parsed.entries.length} db).`,
      );
    }
  };

  const handleAdd = (e: React.FormEvent) => {
    e.preventDefault();
    if (entryMode === 'single') {
      const result = validateEnvVarKey(keyInput);
      if (!result.ok) {
        setError(result.error);
        keyInputRef.current?.focus();
        return;
      }
      onSaveSecret(result.key, valInput, isConfig);
      setKeyInput('');
      setValInput('');
      setError('');
      return;
    }

    if (!bulkInput.trim()) {
      setError('Illessz be JSON vagy .env formátumú változókat a tömeges mentéshez.');
      bulkTextareaRef.current?.focus();
      return;
    }
    if (!bulkParse.ok) {
      setError(bulkParse.error);
      bulkTextareaRef.current?.focus();
      return;
    }
    if (bulkParse.entries.length === 0) {
      setError('Nem található érvényes kulcs-érték pár.');
      bulkTextareaRef.current?.focus();
      return;
    }

    setBulkInput(bulkParse.formatted);
    if (onSaveSecretsBulk) {
      onSaveSecretsBulk(bulkParse.entries, isConfig);
    } else {
      for (const item of bulkParse.entries) {
        onSaveSecret(item.key, item.value, isConfig);
      }
    }
    setBulkNotice(`${bulkParse.entries.length} változó mentve (${bulkParse.format === 'json' ? 'JSON' : '.env'}).`);
    setBulkInput('');
    setError('');
  };

  const handleCopyAllAs = async (format: BulkSecretFormat) => {
    const formatted = formatBulkSecrets(
      secrets.map((s) => ({ key: s.key, value: s.value })),
      format,
    );
    try {
      await navigator.clipboard.writeText(formatted);
      announceCopy(
        `Összes változó (${secrets.length} db) másolva ${format === 'json' ? 'JSON' : '.env'} formátumban.`,
      );
    } catch {
      announceCopy('Nem sikerült másolni: a vágólap nem érhető el.', true);
    }
  };

  const handleLoadExistingIntoBulk = () => {
    const targetFormat: BulkSecretFormat = bulkFormatMode === 'json' ? 'json' : 'env';
    const formatted = formatBulkSecrets(
      secrets.map((s) => ({ key: s.key, value: s.value })),
      targetFormat,
    );
    setEntryMode('bulk');
    setBulkInput(formatted);
    setError('');
    setBulkNotice(`Betöltve ${secrets.length} meglévő változó ${targetFormat === 'json' ? 'JSON' : '.env'} formátumban.`);
  };

  return (
    <div className="flex h-full w-full flex-col overflow-y-auto bg-[var(--ide-bg-primary)] p-4 text-[var(--ide-text-primary)] space-y-5">
      <div>
        <h2 className="text-base font-semibold">Titkok és környezeti változók</h2>
        <p className="mt-1 text-xs leading-relaxed text-[var(--ide-text-muted)]">
          Az itt tárolt változók helyben mentésre kerülnek a munkaterület környezetéhez és a terminálhoz.
        </p>
      </div>

      <form
        onSubmit={handleAdd}
        noValidate
        className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-3.5 space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div
            role="group"
            aria-label="Beviteli mód"
            className="flex items-center gap-1 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] p-0.5"
          >
            <button
              type="button"
              aria-pressed={entryMode === 'single'}
              onClick={() => {
                setEntryMode('single');
                setError('');
                setBulkNotice('');
              }}
              className={`rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer ${
                entryMode === 'single'
                  ? 'bg-[var(--ide-accent)] text-white'
                  : 'text-[var(--ide-text-muted)] hover:text-[var(--ide-text-primary)]'
              }`}
            >
              Egyesével
            </button>
            <button
              type="button"
              aria-pressed={entryMode === 'bulk'}
              onClick={() => {
                setEntryMode('bulk');
                setError('');
              }}
              className={`rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer ${
                entryMode === 'bulk'
                  ? 'bg-[var(--ide-accent)] text-white'
                  : 'text-[var(--ide-text-muted)] hover:text-[var(--ide-text-primary)]'
              }`}
            >
              Tömeges (JSON / .env)
            </button>
          </div>

          <div
            role="group"
            aria-label="Változó típusa"
            className="flex items-center gap-1 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] p-0.5"
          >
            <button
              type="button"
              aria-pressed={!isConfig}
              onClick={() => setIsConfig(false)}
              className={`rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer ${
                !isConfig
                  ? 'bg-[var(--ide-accent)] text-white'
                  : 'text-[var(--ide-text-muted)] hover:text-[var(--ide-text-primary)]'
              }`}
            >
              Titok
            </button>
            <button
              type="button"
              aria-pressed={isConfig}
              onClick={() => setIsConfig(true)}
              className={`rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer ${
                isConfig
                  ? 'bg-[var(--ide-accent)] text-white'
                  : 'text-[var(--ide-text-muted)] hover:text-[var(--ide-text-primary)]'
              }`}
            >
              Konfig
            </button>
          </div>
        </div>

        {entryMode === 'single' ? (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div>
              <label htmlFor="secret-key-input" className="block text-[11px] font-medium text-[var(--ide-text-secondary)] mb-1">
                Változó kulcsa
              </label>
              <input
                ref={keyInputRef}
                id="secret-key-input"
                type="text"
                value={keyInput}
                onChange={(e) => {
                  setKeyInput(e.target.value);
                  setError('');
                }}
                placeholder="KULCS_NEVE"
                required
                aria-invalid={Boolean(error)}
                aria-describedby={error ? 'secret-form-error' : undefined}
                className="h-9 w-full rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 font-mono text-xs text-[var(--ide-text-primary)] placeholder:text-[var(--ide-text-muted)]"
              />
            </div>
            <div>
              <label htmlFor="secret-value-input" className="block text-[11px] font-medium text-[var(--ide-text-secondary)] mb-1">
                Változó értéke
              </label>
              <input
                id="secret-value-input"
                type={isConfig ? 'text' : 'password'}
                value={valInput}
                onChange={(e) => {
                  setValInput(e.target.value);
                  setError('');
                }}
                placeholder={isConfig ? 'Érték (üres is lehet)' : 'Titkos érték'}
                className="h-9 w-full rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 font-mono text-xs text-[var(--ide-text-primary)] placeholder:text-[var(--ide-text-muted)]"
              />
            </div>
          </div>
        ) : (
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div
                role="group"
                aria-label="Tömeges formátum"
                className="flex items-center gap-1 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] p-0.5"
              >
                {(['auto', 'env', 'json'] as const).map((fmt) => (
                  <button
                    key={fmt}
                    type="button"
                    aria-pressed={bulkFormatMode === fmt}
                    onClick={() => handleSwitchBulkFormat(fmt)}
                    className={`rounded-md px-2 py-1 text-[11px] font-medium cursor-pointer ${
                      bulkFormatMode === fmt
                        ? 'bg-[var(--ide-surface-active)] text-[var(--ide-text-primary)]'
                        : 'text-[var(--ide-text-muted)] hover:text-[var(--ide-text-primary)]'
                    }`}
                  >
                    {fmt === 'auto' ? 'Automatikus' : fmt === 'json' ? 'JSON' : '.env'}
                  </button>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <input
                  ref={bulkFileInputRef}
                  type="file"
                  accept=".env,.env.*,.json,.txt,text/plain,application/json"
                  onChange={async (e) => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    try {
                      if (file.size > 512 * 1024) {
                        throw new Error('A fájl túl nagy (max 512 KB).');
                      }
                      const rawText = await file.text();
                      const hint: 'auto' | BulkSecretFormat = file.name.toLowerCase().endsWith('.json')
                        ? 'json'
                        : file.name.toLowerCase().includes('.env')
                          ? 'env'
                          : 'auto';
                      const parsed = parseBulkSecretsInput(rawText, hint);
                      if (!parsed.ok) {
                        setBulkInput(rawText);
                        setError(parsed.error);
                        setBulkNotice('');
                      } else {
                        setBulkFormatMode(parsed.format);
                        setBulkInput(parsed.formatted);
                        setError('');
                        setBulkNotice(
                          `${file.name} betöltve és formázva (${parsed.entries.length} változó).`,
                        );
                      }
                    } catch (err) {
                      setError(err instanceof Error ? err.message : 'Fájlbeolvasási hiba.');
                    } finally {
                      e.target.value = '';
                    }
                  }}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => bulkFileInputRef.current?.click()}
                  className="h-7 rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2 text-[11px] font-medium text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)] cursor-pointer"
                >
                  Fájl (.env / .json)
                </button>
                {secrets.length > 0 && (
                  <button
                    type="button"
                    onClick={handleLoadExistingIntoBulk}
                    className="h-7 rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2 text-[11px] font-medium text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)] cursor-pointer"
                  >
                    Jelenlegiek betöltése
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleBulkFormatNow}
                  disabled={!bulkInput.trim()}
                  className="h-7 rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2 text-[11px] font-medium text-[var(--ide-accent)] hover:bg-[var(--ide-surface-hover)] disabled:opacity-50 cursor-pointer"
                >
                  Formázás
                </button>
              </div>
            </div>

            <div>
              <label htmlFor="secret-bulk-input" className="sr-only">
                Tömeges titkok JSON vagy .env formátumban
              </label>
              <textarea
                ref={bulkTextareaRef}
                id="secret-bulk-input"
                rows={7}
                spellCheck={false}
                value={bulkInput}
                onChange={(e) => {
                  setBulkInput(e.target.value);
                  setError('');
                  setBulkNotice('');
                }}
                onPaste={handleBulkPaste}
                onBlur={() => {
                  if (!bulkInput.trim()) return;
                  if (bulkParse.ok && bulkParse.formatted !== bulkInput) {
                    setBulkInput(bulkParse.formatted);
                    setError('');
                  }
                }}
                placeholder={
                  bulkFormatMode === 'json'
                    ? '{\n  "API_KEY": "sk-...",\n  "DATABASE_URL": "postgres://..."\n}'
                    : 'API_KEY=sk-...\nDATABASE_URL="postgres://..."\n\nvagy JSON:\n{"API_KEY": "sk-..."}'
                }
                aria-invalid={Boolean(error) || (!bulkParse.ok && Boolean(bulkInput.trim()))}
                aria-describedby={error ? 'secret-form-error' : undefined}
                className="w-full rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-editor)] p-2.5 font-mono text-xs leading-relaxed text-[var(--ide-text-primary)] placeholder:text-[var(--ide-text-muted)]"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
              {bulkInput.trim() ? (
                bulkParse.ok ? (
                  <span className="text-[var(--ide-green)] font-medium">
                    Felismerve: {bulkParse.entries.length} változó ({bulkParse.format === 'json' ? 'JSON' : '.env'})
                  </span>
                ) : (
                  <span className="text-[var(--ide-red)]">{bulkParse.error}</span>
                )
              ) : (
                <span className="text-[var(--ide-text-muted)]">
                  Beillesztéskor és fókuszvesztéskor automatikusan formázza a kulcsokat és értékeket.
                </span>
              )}
              {bulkNotice && (
                <span className="text-[var(--ide-text-secondary)]">{bulkNotice}</span>
              )}
            </div>
          </div>
        )}

        {error && (
          <p id="secret-form-error" role="alert" className="text-xs text-[var(--ide-red)]">
            {error}
          </p>
        )}

        <button
          type="submit"
          className="flex h-9 w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--ide-accent)] px-3 text-xs font-semibold text-white hover:bg-[var(--ide-accent-hover)] cursor-pointer whitespace-nowrap"
        >
          <SvgIcon d={ICONS.plus} size={14} />
          <span>
            {entryMode === 'single'
              ? isConfig
                ? 'Konfig mentése'
                : 'Titok mentése'
              : `${isConfig ? 'Konfigok mentése tömegesen' : 'Titkok mentése tömegesen'}${
                  bulkParse.ok && bulkParse.entries.length > 0 ? ` (${bulkParse.entries.length} db)` : ''
                }`}
          </span>
        </button>
      </form>

      <div role="status" aria-live="polite" className="sr-only">
        {copyAnnouncement}
      </div>
      {copyError && (
        <p role="alert" className="text-xs text-[var(--ide-red)]">
          {copyError}
        </p>
      )}

      {secrets.length > 0 ? (
        <EnvironmentVariables
          showValues={showAllValues}
          onShowValuesChange={setShowAllValues}
          className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)]"
        >
          <EnvironmentVariablesHeader className="flex-wrap gap-2 border-[var(--ide-border)] px-3.5 py-2.5">
            <EnvironmentVariablesTitle className="text-xs font-semibold uppercase tracking-wider text-[var(--ide-text-muted)]">
              Tárolt változók ({secrets.length})
            </EnvironmentVariablesTitle>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void handleCopyAllAs('env')}
                className="h-7 rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2 text-[11px] font-medium text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)] cursor-pointer"
              >
                Másolás .env
              </button>
              <button
                type="button"
                onClick={() => void handleCopyAllAs('json')}
                className="h-7 rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2 text-[11px] font-medium text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)] cursor-pointer"
              >
                Másolás JSON
              </button>
              <EnvironmentVariablesToggle aria-label="Titkos értékek megjelenítése vagy elrejtése" />
            </div>
          </EnvironmentVariablesHeader>
          <EnvironmentVariablesContent className="divide-[var(--ide-border-subtle)]">
            {secrets.map((item) => (
              <EnvironmentVariable
                key={item.id}
                name={item.key}
                value={item.value}
                className="flex-wrap gap-2 px-3.5 py-2.5"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <EnvironmentVariableGroup className="min-w-0">
                    <EnvironmentVariableName className="truncate text-xs font-semibold text-[var(--ide-text-primary)]" />
                    <Badge
                      variant="secondary"
                      className="shrink-0 px-1.5 py-0 text-[10px] font-medium"
                    >
                      {item.isConfig ? 'Konfig' : 'Titok'}
                    </Badge>
                  </EnvironmentVariableGroup>
                  <EnvironmentVariableValue className="block truncate text-xs text-[var(--ide-text-secondary)]">
                    {item.isConfig ? (
                      item.value === '' ? (
                        <span className="italic text-[var(--ide-text-muted)]">(üres)</span>
                      ) : (
                        item.value
                      )
                    ) : item.value === '' ? (
                      <span className="italic text-[var(--ide-text-muted)]">(üres)</span>
                    ) : undefined}
                  </EnvironmentVariableValue>
                </div>

                <EnvironmentVariableGroup className="shrink-0 gap-1">
                  <EnvironmentVariableCopyButton
                    aria-label={`${item.key} másolása`}
                    title={`${item.key} másolása`}
                    className="size-8 cursor-pointer text-[var(--ide-text-muted)] hover:bg-[var(--ide-surface-hover)] hover:text-[var(--ide-text-primary)]"
                    onCopy={() => announceCopy(`${item.key} másolva a vágólapra.`)}
                    onError={() =>
                      announceCopy(
                        `Nem sikerült másolni (${item.key}): a vágólap nem érhető el.`,
                        true,
                      )
                    }
                  />
                  <button
                    type="button"
                    aria-label={`${item.key} törlése`}
                    onClick={() => onDeleteSecret(item.id)}
                    className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--ide-text-muted)] hover:bg-[var(--ide-red-soft)] hover:text-[var(--ide-red)] cursor-pointer"
                  >
                    <SvgIcon d={ICONS.trash} size={14} />
                  </button>
                </EnvironmentVariableGroup>
              </EnvironmentVariable>
            ))}
          </EnvironmentVariablesContent>
        </EnvironmentVariables>
      ) : (
        <p className="rounded-xl border border-dashed border-[var(--ide-border)] p-4 text-center text-xs text-[var(--ide-text-muted)]">
          Még nincsenek hozzáadott titkok vagy konfigurációs változók.
        </p>
      )}
    </div>
  );
}


interface ShellPaneProps {
  lines: string[];
  onExecute: (cmd: string) => void;
  onClear: () => void;
  workspaceId?: string | null;
  workspaceStatus?: string;
  theme?: 'Dark' | 'Light';
  ptyReconnectNonce?: number;
  preferredCloudTab?: 'terminal' | 'console';
  cloudTabNonce?: number;
  onConnectWorkspace?: () => void;
  onSyncWorkspaceFiles?: () => void;
  onSessionInvalid?: () => void;
  isSyncingFiles?: boolean;
}

export function ShellPane({
  lines,
  onExecute,
  onClear,
  workspaceId = null,
  workspaceStatus = 'idle',
  theme = 'Dark',
  ptyReconnectNonce = 0,
  preferredCloudTab,
  cloudTabNonce = 0,
  onConnectWorkspace,
  onSyncWorkspaceFiles,
  onSessionInvalid,
  isSyncingFiles = false,
}: ShellPaneProps) {
  const [command, setCommand] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [histCursor, setHistCursor] = useState(-1);
  const [cloudTab, setCloudTab] = useState<'terminal' | 'console'>(preferredCloudTab ?? 'terminal');

  useEffect(() => {
    if (cloudTabNonce > 0 && preferredCloudTab) {
      setCloudTab(preferredCloudTab);
    }
  }, [cloudTabNonce, preferredCloudTab]);

  const draftRef = useRef<string>('');
  const terminalOutput = useMemo(() => lines.join('\n'), [lines]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = command.trim();
    if (!trimmed) return;
    setHistory((prev) => (prev[0] === trimmed ? prev : [trimmed, ...prev].slice(0, 50)));
    setHistCursor(-1);
    draftRef.current = '';
    setCommand('');
    onExecute(trimmed);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (history.length === 0) return;
      if (histCursor === -1) {
        draftRef.current = command;
      }
      const next = Math.min(histCursor + 1, history.length - 1);
      setHistCursor(next);
      setCommand(history[next] ?? '');
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (histCursor <= -1) {
        return;
      }
      const next = histCursor - 1;
      if (next < 0) {
        setHistCursor(-1);
        setCommand(draftRef.current);
      } else {
        setHistCursor(next);
        setCommand(history[next] ?? '');
      }
    }
  };

  if (workspaceId) {
    return (
      <div className="flex h-full w-full flex-col bg-[var(--ide-terminal-bg)] text-[var(--ide-terminal-fg)]">
        <div className="flex items-center justify-between gap-2 border-b border-[var(--ide-border)] px-3 py-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <SvgIcon d={ICONS.shell} size={14} className="text-[var(--ide-terminal-green)] shrink-0" />
            <span className="truncate font-mono text-xs font-semibold">
              workspace:{workspaceId.slice(0, 8)}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {onSyncWorkspaceFiles && (
              <button
                type="button"
                onClick={onSyncWorkspaceFiles}
                disabled={isSyncingFiles}
                aria-label="Fájlok szinkronizálása"
                className="h-7 rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-2 text-[11px] font-medium text-[var(--ide-text-secondary)] hover:bg-[var(--ide-surface-hover)] hover:text-[var(--ide-text-primary)] disabled:opacity-50 cursor-pointer whitespace-nowrap"
              >
                {isSyncingFiles ? 'Szinkron...' : 'Fájlok frissítése'}
              </button>
            )}
            <div className="flex items-center rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setCloudTab('terminal')}
                className={`rounded px-2 py-0.5 font-medium cursor-pointer ${
                  cloudTab === 'terminal'
                    ? 'bg-[var(--ide-accent)] text-white'
                    : 'text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)]'
                }`}
              >
                Terminál
              </button>
              <button
                type="button"
                onClick={() => setCloudTab('console')}
                className={`rounded px-2 py-0.5 font-medium cursor-pointer ${
                  cloudTab === 'console'
                    ? 'bg-[var(--ide-accent)] text-white'
                    : 'text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)]'
                }`}
              >
                Konzol ({lines.length})
              </button>
            </div>
          </div>
        </div>

        <div className={`flex-1 min-h-0 ${cloudTab === 'terminal' ? 'block' : 'hidden'}`}>
          {workspaceStatus === 'ready' ? (
            <PtyTerminal
              workspaceId={workspaceId}
              theme={theme}
              reconnectNonce={ptyReconnectNonce}
              onWorkspaceActivity={onSyncWorkspaceFiles}
              onSessionInvalid={onSessionInvalid}
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center p-4 text-xs text-[var(--ide-text-muted)] font-mono">
              Terminál előkészítése...
            </div>
          )}
        </div>
        {cloudTab === 'console' && (
          <Terminal
            output={terminalOutput}
            onClear={onClear}
            className="flex-1 min-h-0 rounded-none border-0 bg-[var(--ide-terminal-bg)] text-[var(--ide-terminal-fg)]"
          >
            <TerminalHeader className="border-[var(--ide-border)] px-3 py-1.5">
              <TerminalTitle className="font-mono text-xs text-[var(--ide-text-secondary)]">
                Konzol kimenet ({lines.length})
              </TerminalTitle>
              <TerminalActions>
                <TerminalCopyButton
                  aria-label="Konzol kimenet másolása"
                  className="text-[var(--ide-text-muted)] hover:bg-[var(--ide-surface-hover)] hover:text-[var(--ide-text-primary)]"
                />
                <TerminalClearButton
                  aria-label="Konzol kimenet törlése"
                  className="text-[var(--ide-text-muted)] hover:bg-[var(--ide-surface-hover)] hover:text-[var(--ide-text-primary)]"
                />
              </TerminalActions>
            </TerminalHeader>
            <TerminalContent className="flex-1 max-h-none p-3 font-mono text-xs leading-relaxed" />
          </Terminal>
        )}
      </div>
    );
  }

  return (
    <div className="flex h-full w-full flex-col bg-[var(--ide-terminal-bg)] text-[var(--ide-terminal-fg)]">
      <Terminal
        output={terminalOutput}
        onClear={onClear}
        className="flex-1 min-h-0 rounded-none border-0 bg-[var(--ide-terminal-bg)] text-[var(--ide-terminal-fg)]"
      >
        <TerminalHeader className="flex-wrap gap-2 border-[var(--ide-border)] px-3 py-2 shrink-0">
          <TerminalTitle className="font-mono text-xs font-semibold text-[var(--ide-terminal-fg)]">
            <span className="text-[var(--ide-terminal-green)]">workspace:~$</span>
          </TerminalTitle>

          <TerminalActions className="flex-wrap gap-1.5">
            {onConnectWorkspace && (
              <button
                type="button"
                onClick={onConnectWorkspace}
                className="h-7 rounded-md bg-[var(--ide-accent)] px-2.5 text-xs font-medium text-white hover:opacity-90 cursor-pointer whitespace-nowrap"
              >
                Munkaterület csatlakoztatása
              </button>
            )}
            <button
              type="button"
              onClick={() => onExecute('help')}
              className="h-7 rounded-md border border-[var(--ide-border)] px-2 text-xs text-[var(--ide-text-secondary)] hover:bg-[var(--ide-surface-hover)] hover:text-[var(--ide-text-primary)] cursor-pointer whitespace-nowrap"
            >
              Súgó
            </button>
            <TerminalCopyButton
              aria-label="Terminál kimenet másolása"
              className="text-[var(--ide-text-muted)] hover:bg-[var(--ide-surface-hover)] hover:text-[var(--ide-text-primary)]"
            />
            <TerminalClearButton
              aria-label="Terminál kimenet törlése"
              className="text-[var(--ide-text-muted)] hover:bg-[var(--ide-surface-hover)] hover:text-[var(--ide-text-primary)]"
            />
          </TerminalActions>
        </TerminalHeader>
        <TerminalContent className="flex-1 max-h-none p-3 font-mono text-xs leading-relaxed" />
      </Terminal>

      <form
        onSubmit={handleSubmit}
        className="flex items-center gap-2 border-t border-[var(--ide-border)] bg-[var(--ide-terminal-panel)] px-3 py-2 shrink-0"
      >
        <span className="font-mono text-xs font-semibold text-[var(--ide-terminal-green)] shrink-0">$</span>
        <input
          type="text"
          value={command}
          onChange={(e) => {
            const val = e.target.value;
            setCommand(val);
            setHistCursor(-1);
            draftRef.current = val;
          }}
          onKeyDown={handleKeyDown}
          placeholder="Írj be egy parancsot (ls, cat README.md, grep, run, help)..."
          aria-label="Terminál parancs mező"
          className="borderless-focus flex-1 bg-transparent font-mono text-xs text-[var(--ide-terminal-fg)] placeholder:text-[var(--ide-text-muted)]"
        />
        <button
          type="submit"
          className="h-7 rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-2.5 text-xs font-medium text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer whitespace-nowrap shrink-0"
        >
          Futtatás
        </button>
      </form>
    </div>
  );
}


interface PublishingPaneProps {
  workspaceId: string | null;
  secrets: SecretEntry[];
  deployments: DeploymentRecord[];
  onPublish: (payload: {
    domain: string;
    deploymentType: 'Autoscale' | 'Reserved VM' | 'Static';
    buildCommand: string;
    runCommand: string;
    portMapping: string;
  }) => Promise<{ ok: boolean; error?: string; deployment?: DeploymentRecord }>;
  onStopDeployment: (deployId: string) => Promise<void>;
  onFetchLogs: (
    deployId: string,
  ) => Promise<{ status: string; buildLog: string; runtimeLog: string }>;
  onRefreshDeployments: () => Promise<void>;
}

export function PublishingPane({
  workspaceId,
  secrets,
  deployments,
  onPublish,
  onStopDeployment,
  onFetchLogs,
  onRefreshDeployments,
}: PublishingPaneProps) {
  const [domain, setDomain] = useState('');
  const [domainError, setDomainError] = useState('');
  const [deploymentType, setDeploymentType] =
    useState<'Autoscale' | 'Reserved VM' | 'Static'>('Autoscale');
  const [buildCommand, setBuildCommand] = useState('');
  const [runCommand, setRunCommand] = useState('python3 -m http.server $PORT');
  const [portConfig, setPortConfig] = useState('3000 -> 80');
  const [showAdvanced, setShowAdvanced] = useState(true);
  const [publishing, setPublishing] = useState(false);
  const [publishNotice, setPublishNotice] = useState('');
  const [publishError, setPublishError] = useState('');
  const [expandedLogsId, setExpandedLogsId] = useState<string | null>(null);
  const [logsById, setLogsById] = useState<
    Record<string, { status: string; buildLog: string; runtimeLog: string }>
  >({});

  const domainInputRef = useRef<HTMLInputElement>(null);

  const handlePublish = async (e: React.FormEvent) => {
    e.preventDefault();
    const validation = normalizeAndValidatePublishDomain(domain);
    if (!validation.ok) {
      setDomainError(validation.error);
      setPublishNotice('');
      setPublishError('');
      domainInputRef.current?.focus();
      return;
    }

    setDomainError('');
    setPublishError('');
    setPublishNotice('');
    setDomain(validation.host);
    setPublishing(true);
    try {
      const res = await onPublish({
        domain: validation.host,
        deploymentType,
        buildCommand,
        runCommand,
        portMapping: portConfig.trim() || '3000 -> 80',
      });
      if (res.ok && res.deployment) {
        setPublishNotice(`Az alkalmazás élőben elérhető: ${res.deployment.url}`);
        setExpandedLogsId(res.deployment.id);
      } else {
        setPublishError(res.error || 'A publikálás sikertelen. Ellenőrizd az alábbi naplókat.');
        if (res.deployment) {
          setExpandedLogsId(res.deployment.id);
        }
      }
    } catch (err) {
      setPublishError(
        err instanceof Error ? err.message : 'Nem sikerült publikálni az alkalmazást.',
      );
    } finally {
      setPublishing(false);
    }
  };

  const handleToggleLogs = async (deployId: string) => {
    if (expandedLogsId === deployId) {
      setExpandedLogsId(null);
      return;
    }
    setExpandedLogsId(deployId);
    if (workspaceId) {
      try {
        const data = await onFetchLogs(deployId);
        setLogsById((prev) => ({ ...prev, [deployId]: data }));
      } catch {
      }
    }
  };

  const deployTypeLabels: Record<'Autoscale' | 'Reserved VM' | 'Static', string> = {
    Autoscale: 'Autoscale',
    'Reserved VM': 'Dedikált VM',
    Static: 'Statikus',
  };

  const statusLabels: Record<string, string> = {
    Live: 'Élő',
    Failed: 'Sikertelen',
    Stopped: 'Leállítva',
  };

  return (
    <div className="flex h-full w-full flex-col overflow-y-auto bg-[var(--ide-bg-primary)] p-4 text-[var(--ide-text-primary)] space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold">Alkalmazás publikálása</h2>
          <p className="mt-1 text-xs text-[var(--ide-text-muted)]">
            Alkalmazás buildelése és élő végpont indítása.
          </p>
        </div>
        {workspaceId && (
          <button
            type="button"
            onClick={() => void onRefreshDeployments()}
            className="h-8 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-3 text-xs font-medium hover:bg-[var(--ide-surface-hover)] cursor-pointer"
          >
            Állapot frissítése
          </button>
        )}
      </div>

      <form
        onSubmit={(e) => void handlePublish(e)}
        noValidate
        className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-4 space-y-4"
      >
        <div>
          <label
            htmlFor="publish-domain"
            className="block text-xs font-medium text-[var(--ide-text-secondary)] mb-1"
          >
            App azonosító vagy elsődleges domain
          </label>
          <input
            ref={domainInputRef}
            id="publish-domain"
            type="text"
            value={domain}
            onChange={(e) => {
              setDomain(e.target.value);
              setDomainError('');
            }}
            placeholder="sajat-app"
            required
            aria-invalid={Boolean(domainError)}
            aria-describedby={domainError ? 'publish-domain-error' : undefined}
            className="h-9 w-full rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-3 font-mono text-xs text-[var(--ide-text-primary)] placeholder:text-[var(--ide-text-muted)]"
          />
          {domainError && (
            <p id="publish-domain-error" role="alert" className="mt-1.5 text-xs text-[var(--ide-red)]">
              {domainError}
            </p>
          )}
        </div>

        <button
          type="button"
          aria-expanded={showAdvanced}
          aria-controls="publish-advanced-settings"
          onClick={() => setShowAdvanced((v) => !v)}
          className="flex w-full items-center justify-between rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-3 py-2 text-xs font-medium text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)] cursor-pointer"
        >
          <span>Build és futtatási beállítások</span>
          <SvgIcon d={showAdvanced ? ICONS.chevronUp : ICONS.chevronDown} size={14} />
        </button>

        {showAdvanced && (
          <div
            id="publish-advanced-settings"
            className="space-y-3 border-t border-[var(--ide-border-subtle)] pt-3"
          >
            <div>
              <span id="publish-deployment-type-label" className="block text-xs font-medium mb-1">
                Telepítés típusa
              </span>
              <div
                role="group"
                aria-labelledby="publish-deployment-type-label"
                className="grid grid-cols-3 gap-1.5"
              >
                {(['Autoscale', 'Reserved VM', 'Static'] as const).map((t) => (
                  <button
                    key={t}
                    type="button"
                    aria-pressed={deploymentType === t}
                    onClick={() => setDeploymentType(t)}
                    className={`h-8 rounded-lg border text-xs font-medium cursor-pointer ${
                      deploymentType === t
                        ? 'border-[var(--ide-accent)] bg-[var(--ide-surface-active)] text-[var(--ide-text-primary)]'
                        : 'border-[var(--ide-border)] bg-[var(--ide-bg-primary)] text-[var(--ide-text-secondary)]'
                    }`}
                  >
                    {deployTypeLabels[t]}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div>
                <label htmlFor="publish-build-cmd" className="block text-xs font-medium mb-1">
                  Build parancs (opcionális)
                </label>
                <input
                  id="publish-build-cmd"
                  type="text"
                  value={buildCommand}
                  onChange={(e) => setBuildCommand(e.target.value)}
                  placeholder="pl. npm run build"
                  className="h-9 w-full rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 font-mono text-xs"
                />
              </div>
              <div>
                <label htmlFor="publish-run-cmd" className="block text-xs font-medium mb-1">
                  Futtatási parancs
                </label>
                <input
                  id="publish-run-cmd"
                  type="text"
                  value={runCommand}
                  onChange={(e) => setRunCommand(e.target.value)}
                  placeholder="uvicorn main:app --host 0.0.0.0 --port $PORT"
                  className="h-9 w-full rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 font-mono text-xs"
                />
              </div>
            </div>

            <div>
              <label htmlFor="publish-port-mapping" className="block text-xs font-medium mb-1">
                Port-leképezés
              </label>
              <input
                id="publish-port-mapping"
                type="text"
                value={portConfig}
                onChange={(e) => setPortConfig(e.target.value)}
                className="h-9 w-full rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 font-mono text-xs"
              />
            </div>

            <div className="rounded-lg border border-[var(--ide-border-subtle)] bg-[var(--ide-bg-primary)] p-2.5">
              <p className="text-[11px] font-medium text-[var(--ide-text-muted)]">
                Szinkronizált munkaterület-változók ({secrets.length}):{' '}
                <span className="font-mono text-[var(--ide-text-secondary)]">
                  {secrets.map((s) => s.key).join(', ') || 'Nincs'}
                </span>
              </p>
            </div>
          </div>
        )}

        <button
          type="submit"
          disabled={publishing}
          className="flex h-10 w-full items-center justify-center gap-2 rounded-lg bg-[var(--ide-accent)] px-4 text-xs font-semibold text-white hover:bg-[var(--ide-accent-hover)] cursor-pointer whitespace-nowrap disabled:opacity-60"
        >
          <SvgIcon d={ICONS.publish} size={15} />
          <span>{publishing ? 'Buildelés és indítás...' : 'Publikálás indítása'}</span>
        </button>

        {publishNotice && (
          <p role="status" className="text-xs font-medium text-[var(--ide-green)]">
            {publishNotice}
          </p>
        )}
        {publishError && (
          <p role="alert" className="text-xs font-medium text-[var(--ide-red)]">
            {publishError}
          </p>
        )}
      </form>

      <div className="space-y-2">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--ide-text-muted)]">
          Telepítések ({deployments.length})
        </h3>
        {deployments.map((d) => {
          const statusLabel = d.status ?? 'Live';
          const logData = logsById[d.id];
          const isExpanded = expandedLogsId === d.id;
          return (
            <div
              key={d.id}
              className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-3.5 space-y-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <a
                      href={d.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="truncate font-mono text-xs font-semibold text-[var(--ide-accent)] hover:underline"
                    >
                      {d.url}
                    </a>
                    {d.directUrl && (
                      <a
                        href={d.directUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="rounded border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2 py-0.5 font-mono text-[10px] text-[var(--ide-text-secondary)] hover:border-[var(--ide-accent)]"
                      >
                        Közvetlen URL
                      </a>
                    )}
                  </div>
                  <p className="text-[11px] text-[var(--ide-text-muted)]">
                    {deployTypeLabels[d.deploymentType] ?? d.deploymentType}
                    {d.portMapping ? ` · ${d.portMapping}` : ''} ·{' '}
                    {new Date(d.publishedAt).toLocaleString('hu-HU')}
                  </p>
                </div>

                <div className="flex items-center gap-1.5">
                  <span
                    className={`rounded px-2 py-0.5 text-[11px] font-semibold ${
                      statusLabel === 'Live'
                        ? 'bg-[var(--ide-green-soft)] text-[var(--ide-green)]'
                        : statusLabel === 'Failed'
                          ? 'bg-[var(--ide-red-soft)] text-[var(--ide-red)]'
                          : 'bg-[var(--ide-bg-primary)] text-[var(--ide-text-muted)]'
                    }`}
                  >
                    {statusLabels[statusLabel] ?? statusLabel}
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleToggleLogs(d.id)}
                    className="rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2 py-1 text-[11px] hover:border-[var(--ide-accent)] cursor-pointer"
                  >
                    {isExpanded ? 'Naplók elrejtése' : 'Naplók'}
                  </button>
                  {statusLabel === 'Live' && workspaceId && (
                    <button
                      type="button"
                      onClick={() => void onStopDeployment(d.id)}
                      className="rounded-md border border-[var(--ide-red-border)] bg-[var(--ide-red-soft)] px-2 py-1 text-[11px] text-[var(--ide-red)] hover:bg-[var(--ide-red-soft-strong)] cursor-pointer"
                    >
                      Leállítás
                    </button>
                  )}
                </div>
              </div>

              {isExpanded && (
                <Terminal
                  autoScroll={false}
                  output={
                    [
                      logData?.buildLog || d.buildLog,
                      logData?.runtimeLog ? `=== Élő futási napló ===\n${logData.runtimeLog}` : '',
                    ]
                      .filter(Boolean)
                      .join('\n\n') || 'Nem készült telepítési kimenet.'
                  }
                  className="border-[var(--ide-border)]"
                >
                  <TerminalHeader className="px-3 py-1.5">
                    <TerminalTitle className="text-xs">Telepítési napló</TerminalTitle>
                    <TerminalActions>
                      <TerminalCopyButton aria-label="Napló másolása" />
                    </TerminalActions>
                  </TerminalHeader>
                  <TerminalContent className="max-h-56 p-2.5 text-[11px]" />
                </Terminal>
              )}
            </div>
          );
        })}
        {deployments.length === 0 && (
          <p className="text-xs text-[var(--ide-text-muted)]">Még nincs publikált telepítés.</p>
        )}
      </div>
    </div>
  );
}


interface WorkflowsPaneProps {
  workflows: WorkflowItem[];
  workspaceId?: string | null;
  files?: Record<string, WorkspaceFile>;
  onCreateWorkflow: (name: string, command: string, description: string) => void;
  onRunWorkflow: (id: string) => void;
  onOpenFile?: (fileName: string) => void;
  shortcutRefreshNonce?: number;
}

const DEVICE_BRIDGE_SNIPPETS: Array<{ label: string; summary: string; code: string }> = [
  {
    label: 'Vágólap + Értesítés + Dialógus',
    summary: 'Olvasás/írás a vágólapra, megerősítés kérése, natív értesítés küldése',
    code: `import device_bridge\n\nclip = device_bridge.clipboard.get()\nif device_bridge.dialogs.confirm("Feldolgozás", f"Vágólap: {clip}"):\n    device_bridge.clipboard.set(str(clip).upper())\n    device_bridge.notifications.send("Kész", "A vágólap tartalma frissítve.")\n`,
  },
  {
    label: 'Fotó / Névjegy / Megosztás',
    summary: 'Média- és névjegy-választó megnyitása, majd megosztási lap indítása',
    code: `import device_bridge\n\nfoto = device_bridge.photos.pick(multiple=False)\nif isinstance(foto, dict) and foto.get("dataUrl"):\n    device_bridge.preview.image(foto["dataUrl"], title=foto.get("name", "Kiválasztott kép"))\n    device_bridge.share.text("Feldolgozva a munkaterületről", title=foto.get("name", "Kép"))\n`,
  },
  {
    label: 'GPS + Mozgás + Eszközadatok',
    summary: 'Helyzet, gyorsulásmérő és böngésző eszközinformációk lekérése',
    code: `import json\nimport device_bridge\n\ninfo = device_bridge.device.info()\npos = device_bridge.location.get()\nmotion = device_bridge.motion.sample(duration_ms=400)\nprint(json.dumps({"info": info, "location": pos, "motion": motion}, indent=2))\n`,
  },
  {
    label: 'Shortcuts argumentumok és fájlok',
    summary: 'Apple Shortcuts-ból átadott paraméterek és csatolt fájlok beolvasása',
    code: `import json\nimport device_bridge\n\nargs = device_bridge.shortcut.args()\nin_files = device_bridge.shortcut.input_files()\nprint(json.dumps({"args": args, "files": in_files}, ensure_ascii=False))\n`,
  },
];

function readDeviceUploadFile(file: File): Promise<ShortcutInputFilePayload> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      const base64 = commaIdx >= 0 ? result.slice(commaIdx + 1) : '';
      resolve({
        name: file.name,
        content: base64,
        encoding: 'base64',
      });
    };
    reader.onerror = () => reject(new Error(`Nem sikerült beolvasni: ${file.name}`));
    reader.readAsDataURL(file);
  });
}

export function WorkflowsPane({
  workflows,
  workspaceId = null,
  files = {},
  onCreateWorkflow,
  onRunWorkflow,
  onOpenFile,
  shortcutRefreshNonce = 0,
}: WorkflowsPaneProps) {
  const [search, setSearch] = useState('');
  const [showNew, setShowNew] = useState(false);
  const [name, setName] = useState('');
  const [command, setCommand] = useState('');
  const [description, setDescription] = useState('');
  const [formError, setFormError] = useState<{
    field: 'name' | 'command';
    message: string;
  } | null>(null);

  const pythonFiles = useMemo(
    () =>
      Object.keys(files)
        .filter((f) => f.toLowerCase().endsWith('.py'))
        .sort((a, b) => a.localeCompare(b)),
    [files],
  );

  const [shortcutMode, setShortcutMode] = useState<'script' | 'code'>('script');
  const [shortcutScript, setShortcutScript] = useState<string>(() => pythonFiles[0] || 'main.py');
  const [shortcutCode, setShortcutCode] = useState<string>(
    'import device_bridge\nprint("Shortcuts kimenet:", device_bridge.shortcut.args())',
  );
  const [shortcutArgsText, setShortcutArgsText] = useState<string>('');
  const [shortcutInputFiles, setShortcutInputFiles] = useState<ShortcutInputFilePayload[]>([]);
  const [shortcutBackground, setShortcutBackground] = useState<boolean>(false);
  const [shortcutRunning, setShortcutRunning] = useState<boolean>(false);
  const [shortcutError, setShortcutError] = useState<string>('');
  const [shortcutJobs, setShortcutJobs] = useState<ShortcutJobEntry[]>([]);
  const [copiedKey, setCopiedKey] = useState<string>('');

  const nameInputRef = useRef<HTMLInputElement>(null);
  const commandInputRef = useRef<HTMLInputElement>(null);
  const shortcutFileInputRef = useRef<HTMLInputElement>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (pythonFiles.length > 0 && !pythonFiles.includes(shortcutScript)) {
      setShortcutScript(pythonFiles[0]!);
    }
  }, [pythonFiles, shortcutScript]);

  const hasRunningShortcutJob = shortcutJobs.some((j) => j.status === 'running');

  useEffect(() => {
    if (!workspaceId) {
      setShortcutJobs([]);
      return;
    }
    let cancelled = false;
    const loadJobs = async () => {
      try {
        const res = await fetchShortcutJobsRemote(workspaceId);
        if (!cancelled) {
          setShortcutJobs(res.jobs);
        }
      } catch {
      }
    };
    void loadJobs();
    const timer = window.setInterval(
      () => void loadJobs(),
      hasRunningShortcutJob ? 2000 : 10_000,
    );
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [workspaceId, shortcutRefreshNonce, hasRunningShortcutJob]);

  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const shortcutEndpointUrl = workspaceId
    ? `${origin}/api/workspaces/${encodeURIComponent(workspaceId)}/shortcuts/run`
    : `${origin}/api/shortcuts/run`;
  const parsedArgsList = shortcutArgsText
    .split(/\r?\n|,/)
    .map((s) => s.trim())
    .filter(Boolean);
  const siriOpenUrl = `${origin}/?shortcut=run&${
    workspaceId ? `workspaceId=${encodeURIComponent(workspaceId)}&` : ''
  }${
    shortcutMode === 'script'
      ? `script=${encodeURIComponent(shortcutScript || 'main.py')}`
      : `code=${encodeURIComponent(shortcutCode)}`
  }${parsedArgsList.length > 0 ? `&args=${encodeURIComponent(JSON.stringify(parsedArgsList))}` : ''}${
    shortcutBackground ? '&background=1' : ''
  }`;
  const sampleJsonPayload = JSON.stringify(
    shortcutMode === 'script'
      ? {
          script: shortcutScript || 'main.py',
          args: parsedArgsList.length > 0 ? parsedArgsList : ['pelda_arg'],
          background: shortcutBackground,
        }
      : {
          code: shortcutCode,
          args: parsedArgsList,
          background: shortcutBackground,
        },
    null,
    2,
  );

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? '' : prev));
        copyTimerRef.current = null;
      }, 2000);
    } catch {
    }
  };

  const handleRunShortcut = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!workspaceId) {
      setShortcutError('Nincs aktív munkaterület.');
      return;
    }
    setShortcutError('');
    setShortcutRunning(true);
    try {
      const job = await runWorkspaceShortcutRemote(workspaceId, {
        script: shortcutMode === 'script' ? shortcutScript : undefined,
        code: shortcutMode === 'code' ? shortcutCode : undefined,
        args: parsedArgsList,
        files: shortcutInputFiles,
        background: shortcutBackground,
      });
      setShortcutJobs((prev) => [job, ...prev.filter((j) => j.jobId !== job.jobId)]);
    } catch (err) {
      setShortcutError(
        err instanceof Error ? err.message : 'Nem sikerült elindítani a Shortcuts futtatást.',
      );
    } finally {
      setShortcutRunning(false);
    }
  };

  const handleCancelJob = async (jobId: string) => {
    if (!workspaceId) return;
    try {
      const updated = await cancelShortcutJobRemote(workspaceId, jobId);
      setShortcutJobs((prev) => prev.map((j) => (j.jobId === jobId ? updated : j)));
    } catch (err) {
      setShortcutError(err instanceof Error ? err.message : 'Nem sikerült leállítani a feladatot.');
    }
  };

  const filtered = workflows.filter(
    (w) =>
      w.name.toLowerCase().includes(search.toLowerCase()) ||
      w.command.toLowerCase().includes(search.toLowerCase()),
  );

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setFormError({ field: 'name', message: 'Adj meg egy munkafolyamat-nevet.' });
      nameInputRef.current?.focus();
      return;
    }
    if (!command.trim()) {
      setFormError({ field: 'command', message: 'Adj meg egy futtatandó terminálparancsot.' });
      commandInputRef.current?.focus();
      return;
    }

    onCreateWorkflow(
      name.trim(),
      command.trim(),
      description.trim() || `Futtatja: "${command.trim()}"`,
    );
    setName('');
    setCommand('');
    setDescription('');
    setFormError(null);
    setShowNew(false);
  };

  return (
    <div className="flex h-full w-full flex-col overflow-y-auto bg-[var(--ide-bg-primary)] p-4 text-[var(--ide-text-primary)] space-y-5">
      <section className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-4 space-y-3.5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold">Apple Shortcuts, Siri és Háttérfuttatás</h2>
            <p className="text-xs text-[var(--ide-text-muted)]">
              Indíts .py szkripteket vagy Python kódot URL-ből vagy az „URL tartalmának lekérése” (POST JSON) művelettel argumentumokkal és fájlokkal, visszaadva a kimenetet a következő Shortcut lépésnek.
            </p>
          </div>
          {shortcutScript && pythonFiles.includes(shortcutScript) && onOpenFile && (
            <button
              type="button"
              onClick={() => onOpenFile(shortcutScript)}
              className="h-8 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 text-xs font-medium hover:bg-[var(--ide-surface-hover)] cursor-pointer shrink-0"
            >
              {shortcutScript} szerkesztése
            </button>
          )}
        </div>

        <div className="grid gap-2.5 sm:grid-cols-2">
          <div className="rounded-lg border border-[var(--ide-border-subtle)] bg-[var(--ide-bg-primary)] p-2.5 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-[var(--ide-text-secondary)]">
                Shortcuts HTTP végpont (POST / GET)
              </span>
              <button
                type="button"
                onClick={() => void copyText('endpoint', shortcutEndpointUrl)}
                className="text-[11px] font-medium text-[var(--ide-accent)] hover:underline cursor-pointer"
              >
                {copiedKey === 'endpoint' ? 'Másolva' : 'Másolás'}
              </button>
            </div>
            <p className="break-all font-mono text-[11px] text-[var(--ide-text-muted)]">
              {shortcutEndpointUrl}
            </p>
          </div>

          <div className="rounded-lg border border-[var(--ide-border-subtle)] bg-[var(--ide-bg-primary)] p-2.5 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-[var(--ide-text-secondary)]">
                Siri / Open URL parancslink
              </span>
              <button
                type="button"
                onClick={() => void copyText('siri', siriOpenUrl)}
                className="text-[11px] font-medium text-[var(--ide-accent)] hover:underline cursor-pointer"
              >
                {copiedKey === 'siri' ? 'Másolva' : 'Másolás'}
              </button>
            </div>
            <p className="break-all font-mono text-[11px] text-[var(--ide-text-muted)]">
              {siriOpenUrl}
            </p>
          </div>
        </div>

        <div className="rounded-lg border border-[var(--ide-border-subtle)] bg-[var(--ide-bg-editor)] p-2.5 space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-[var(--ide-text-secondary)]">
              JSON törzs az Apple Shortcuts „Get Contents of URL” művelethez
            </span>
            <button
              type="button"
              onClick={() => void copyText('payload', sampleJsonPayload)}
              className="text-[11px] font-medium text-[var(--ide-accent)] hover:underline cursor-pointer"
            >
              {copiedKey === 'payload' ? 'Másolva' : 'JSON másolása'}
            </button>
          </div>
          <pre className="overflow-x-auto font-mono text-[11px] text-[var(--ide-text-secondary)]">
            {sampleJsonPayload}
          </pre>
        </div>

        <form onSubmit={handleRunShortcut} className="space-y-2.5 border-t border-[var(--ide-border-subtle)] pt-3">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setShortcutMode('script')}
              className={`h-8 rounded-lg px-3 text-xs font-medium cursor-pointer ${
                shortcutMode === 'script'
                  ? 'bg-[var(--ide-accent)] text-white'
                  : 'border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] text-[var(--ide-text-secondary)]'
              }`}
            >
              .py fájl futtatása
            </button>
            <button
              type="button"
              onClick={() => setShortcutMode('code')}
              className={`h-8 rounded-lg px-3 text-xs font-medium cursor-pointer ${
                shortcutMode === 'code'
                  ? 'bg-[var(--ide-accent)] text-white'
                  : 'border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] text-[var(--ide-text-secondary)]'
              }`}
            >
              Inline Python kód
            </button>
          </div>

          {shortcutMode === 'script' ? (
            <div className="flex flex-wrap items-center gap-2">
              {pythonFiles.length > 0 ? (
                <select
                  value={shortcutScript}
                  onChange={(e) => setShortcutScript(e.target.value)}
                  aria-label="Futtatandó Python szkript"
                  className="h-9 flex-1 min-w-[180px] rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 text-xs font-mono"
                >
                  {pythonFiles.map((file) => (
                    <option key={file} value={file}>
                      {file}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  value={shortcutScript}
                  onChange={(e) => setShortcutScript(e.target.value)}
                  placeholder="main.py"
                  className="h-9 flex-1 min-w-[180px] rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 text-xs font-mono"
                />
              )}
            </div>
          ) : (
            <textarea
              value={shortcutCode}
              onChange={(e) => setShortcutCode(e.target.value)}
              rows={4}
              spellCheck={false}
              aria-label="Inline Python kód Shortcuts futtatáshoz"
              className="w-full rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-editor)] p-2.5 font-mono text-xs text-[var(--ide-text-primary)]"
            />
          )}

          <div className="grid gap-2 sm:grid-cols-2">
            <input
              type="text"
              value={shortcutArgsText}
              onChange={(e) => setShortcutArgsText(e.target.value)}
              placeholder="Argumentumok (vesszővel elválasztva, pl. foo, bar)"
              aria-label="Shortcut argumentumok"
              className="h-9 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 text-xs"
            />
            <div className="flex items-center gap-2">
              <input
                ref={shortcutFileInputRef}
                type="file"
                multiple
                onChange={async (e) => {
                  const selected = e.target.files;
                  if (!selected || selected.length === 0) return;
                  try {
                    const loaded = await Promise.all(
                      Array.from(selected)
                        .slice(0, 10)
                        .map((f) => readDeviceUploadFile(f)),
                    );
                    setShortcutInputFiles(loaded);
                  } catch (err) {
                    setShortcutError(
                      err instanceof Error ? err.message : 'Fájlcsatolási hiba.',
                    );
                  } finally {
                    e.target.value = '';
                  }
                }}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => shortcutFileInputRef.current?.click()}
                className="h-9 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-3 text-xs font-medium hover:bg-[var(--ide-surface-hover)] cursor-pointer whitespace-nowrap"
              >
                {shortcutInputFiles.length > 0
                  ? `${shortcutInputFiles.length} bemeneti fájl csatolva`
                  : 'Bemeneti fájlok csatolása'}
              </button>
              {shortcutInputFiles.length > 0 && (
                <button
                  type="button"
                  onClick={() => setShortcutInputFiles([])}
                  className="text-xs text-[var(--ide-text-muted)] hover:text-[var(--ide-text-primary)] cursor-pointer"
                >
                  Ürítés
                </button>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="flex items-center gap-2 text-xs text-[var(--ide-text-secondary)] cursor-pointer">
              <input
                type="checkbox"
                checked={shortcutBackground}
                onChange={(e) => setShortcutBackground(e.target.checked)}
                className="h-4 w-4 rounded border-[var(--ide-border)] accent-[var(--ide-accent)]"
              />
              <span>Hosszú futtatás a háttérben (nem blokkoló)</span>
            </label>

            <button
              type="submit"
              disabled={shortcutRunning || !workspaceId}
              className="flex h-9 items-center gap-1.5 rounded-lg bg-[var(--ide-green)] px-3.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50 cursor-pointer"
            >
              <SvgIcon d={ICONS.playSmall} size={11} />
              <span>{shortcutRunning ? 'Futtatás...' : 'Teszt indítása'}</span>
            </button>
          </div>

          {shortcutError && (
            <p role="alert" className="text-xs text-[var(--ide-red)]">
              {shortcutError}
            </p>
          )}
        </form>

        {shortcutJobs.length > 0 && (
          <div className="space-y-2 border-t border-[var(--ide-border-subtle)] pt-3">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ide-text-muted)]">
              Shortcuts futtatások ({shortcutJobs.length})
            </p>
            {shortcutJobs.slice(0, 8).map((job) => (
              <div
                key={job.jobId}
                className="rounded-lg border border-[var(--ide-border-subtle)] bg-[var(--ide-bg-primary)] p-2.5 space-y-1.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                        job.status === 'completed'
                          ? 'bg-[var(--ide-green-soft)] text-[var(--ide-green)]'
                          : job.status === 'running'
                            ? 'bg-[var(--ide-amber-soft)] text-[var(--ide-amber)]'
                            : 'bg-[var(--ide-red-soft)] text-[var(--ide-red)]'
                      }`}
                    >
                      {job.status === 'completed'
                        ? 'Kész'
                        : job.status === 'running'
                          ? 'Háttérben fut'
                          : job.status === 'cancelled'
                            ? 'Leállítva'
                            : 'Hiba'}
                    </span>
                    <span className="truncate font-mono text-xs font-medium">
                      {job.script ?? 'inline Python'}
                    </span>
                    {job.exitCode !== null && (
                      <span className="text-[11px] text-[var(--ide-text-muted)] tabular-nums">
                        kilépési kód: {job.exitCode}
                      </span>
                    )}
                  </div>
                  {job.status === 'running' && (
                    <button
                      type="button"
                      onClick={() => void handleCancelJob(job.jobId)}
                      className="h-7 rounded-md border border-[var(--ide-red)] px-2 text-[11px] font-medium text-[var(--ide-red)] cursor-pointer"
                    >
                      Leállítás
                    </button>
                  )}
                </div>
                {(job.output || job.stdout || job.stderr) && (
                  <pre className="max-h-40 overflow-auto rounded border border-[var(--ide-border-subtle)] bg-[var(--ide-bg-editor)] p-2 font-mono text-[11px] text-[var(--ide-text-secondary)]">
                    {(job.output || job.stdout || job.stderr).trim()}
                  </pre>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-4 space-y-3">
        <div>
          <h2 className="text-sm font-semibold">Python Eszköz-híd (device_bridge)</h2>
          <p className="text-xs text-[var(--ide-text-muted)]">
            A felhő Python szkriptek WebSocketen keresztül kommunikálnak a nyitott böngésző/iPhone eszköz Web API-jaival (vágólap, GPS, mozgásérzékelők, névjegyek, fotók/videók, hang/beszéd, értesítések, megosztási lap, Bluetooth, dialógusok, teljes képernyős előnézetek).
          </p>
        </div>

        <div className="grid gap-2 sm:grid-cols-2">
          {DEVICE_BRIDGE_SNIPPETS.map((snippet) => (
            <div
              key={snippet.label}
              className="rounded-lg border border-[var(--ide-border-subtle)] bg-[var(--ide-bg-primary)] p-3 flex flex-col justify-between gap-2"
            >
              <div>
                <p className="text-xs font-semibold">{snippet.label}</p>
                <p className="mt-0.5 text-[11px] text-[var(--ide-text-muted)]">
                  {snippet.summary}
                </p>
              </div>
              <button
                type="button"
                onClick={() => void copyText(`snip-${snippet.label}`, snippet.code)}
                className="self-start rounded-md border border-[var(--ide-border)] px-2.5 py-1 text-[11px] font-medium hover:bg-[var(--ide-surface-hover)] cursor-pointer"
              >
                {copiedKey === `snip-${snippet.label}` ? 'Kód másolva' : 'Példakód másolása'}
              </button>
            </div>
          ))}
        </div>

        <div className="rounded-lg border border-[var(--ide-amber-border)] bg-[var(--ide-amber-soft)] p-2.5 text-[11px] leading-relaxed text-[var(--ide-text-secondary)]">
          Valós webes korlát: ebben a böngésző + Linux futtatókörnyezetben a natív iOS rendszer-binárisokhoz kötött API-k (iOS Keychain, EventKit Emlékeztetők, Objective-C / UIKit / Foundation híd és offline Swift AppIntents) nem érhetők el. A vágólap, helymeghatározás, mozgásérzékelők, fotók/média előnézet, hang, értesítések, megosztás, Fájlok import/export és az IndexedDB külső mappa-könyvjelzők valódi böngésző Web API-kon futnak.
        </div>
      </section>

      <div className="flex items-center justify-between gap-2 pt-1">
        <div>
          <h2 className="text-base font-semibold">Munkafolyamatok</h2>
          <p className="text-xs text-[var(--ide-text-muted)]">
            Automatizáld az előnézeti futtatásokat és terminálfeladatokat.
          </p>
        </div>
        <button
          type="button"
          aria-expanded={showNew}
          aria-controls="new-workflow-form"
          onClick={() => {
            setShowNew((v) => !v);
            setFormError(null);
          }}
          className="flex h-9 items-center gap-1.5 rounded-lg bg-[var(--ide-accent)] px-3 text-xs font-semibold text-white hover:bg-[var(--ide-accent-hover)] cursor-pointer whitespace-nowrap shrink-0"
        >
          <SvgIcon d={ICONS.plus} size={14} />
          <span>Új munkafolyamat</span>
        </button>
      </div>

      {showNew && (
        <form
          id="new-workflow-form"
          onSubmit={handleSubmit}
          noValidate
          className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-3.5 space-y-2.5"
        >
          <div>
            <label htmlFor="wf-name" className="block text-[11px] font-medium text-[var(--ide-text-secondary)] mb-1">
              Munkafolyamat neve
            </label>
            <input
              ref={nameInputRef}
              id="wf-name"
              type="text"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (formError?.field === 'name') setFormError(null);
              }}
              placeholder="Munkafolyamat neve (pl. HTML ellenőrzés)"
              required
              aria-invalid={formError?.field === 'name'}
              aria-describedby={formError?.field === 'name' ? 'workflow-form-error' : undefined}
              className="h-9 w-full rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 text-xs"
            />
          </div>
          <div>
            <label htmlFor="wf-command" className="block text-[11px] font-medium text-[var(--ide-text-secondary)] mb-1">
              Parancs
            </label>
            <input
              ref={commandInputRef}
              id="wf-command"
              type="text"
              value={command}
              onChange={(e) => {
                setCommand(e.target.value);
                if (formError?.field === 'command') setFormError(null);
              }}
              placeholder="Parancs (pl. ls -l, grep main, run)"
              required
              aria-invalid={formError?.field === 'command'}
              aria-describedby={formError?.field === 'command' ? 'workflow-form-error' : undefined}
              className="h-9 w-full rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 font-mono text-xs"
            />
          </div>
          <div>
            <label htmlFor="wf-description" className="block text-[11px] font-medium text-[var(--ide-text-secondary)] mb-1">
              Leírás (opcionális)
            </label>
            <input
              id="wf-description"
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Rövid leírás (opcionális)"
              className="h-9 w-full rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 text-xs"
            />
          </div>

          {formError && (
            <p id="workflow-form-error" role="alert" className="text-xs text-[var(--ide-red)]">
              {formError.message}
            </p>
          )}

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                setShowNew(false);
                setFormError(null);
              }}
              className="h-8 rounded-lg border border-[var(--ide-border)] px-3 text-xs cursor-pointer"
            >
              Mégse
            </button>
            <button
              type="submit"
              className="h-8 rounded-lg bg-[var(--ide-accent)] px-3 text-xs font-semibold text-white cursor-pointer"
            >
              Munkafolyamat mentése
            </button>
          </div>
        </form>
      )}

      <div className="flex items-center gap-2 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-3 h-9 focus-within:border-[var(--ide-accent)]">
        <SvgIcon d={ICONS.search} size={14} className="text-[var(--ide-text-muted)]" />
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Munkafolyamatok keresése..."
          aria-label="Munkafolyamatok keresése"
          className="borderless-focus w-full bg-transparent text-xs"
        />
      </div>

      <div className="space-y-2.5">
        {filtered.map((wf) => {
          const status = wf.lastStatus ?? 'idle';
          const statusBadge =
            status === 'success'
              ? { label: 'Sikeres', cls: 'text-[var(--ide-green)] bg-[var(--ide-green-soft)]' }
              : status === 'error'
                ? { label: 'Hiba', cls: 'text-[var(--ide-red)] bg-[var(--ide-red-soft)]' }
                : status === 'running'
                  ? { label: 'Fut', cls: 'text-[var(--ide-amber)] bg-[var(--ide-amber-soft)]' }
                  : null;
          return (
            <div
              key={wf.id}
              className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-3.5 space-y-2"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <p className="truncate text-sm font-semibold">{wf.name}</p>
                    {statusBadge && (
                      <span
                        className={`rounded-md px-1.5 py-0.5 text-[10px] font-semibold shrink-0 ${statusBadge.cls}`}
                      >
                        {statusBadge.label}
                      </span>
                    )}
                  </div>
                  <p className="font-mono text-xs text-[var(--ide-text-muted)]">$ {wf.command}</p>
                </div>
                <button
                  type="button"
                  onClick={() => onRunWorkflow(wf.id)}
                  className="flex h-8 items-center gap-1.5 rounded-lg bg-[var(--ide-green)] px-3 text-xs font-semibold text-white hover:opacity-90 cursor-pointer whitespace-nowrap shrink-0"
                >
                  <SvgIcon d={ICONS.playSmall} size={11} />
                  <span>Futtatás</span>
                </button>
              </div>
              <p className="text-xs text-[var(--ide-text-secondary)]">{wf.description}</p>
              {wf.lastOutput && (
                <pre className="overflow-x-auto rounded-lg border border-[var(--ide-border-subtle)] bg-[var(--ide-bg-editor)] p-2 font-mono text-[11px] text-[var(--ide-text-secondary)]">
                  {wf.lastOutput}
                </pre>
              )}
            </div>
          );
        })}
        {workflows.length === 0 ? (
          <p className="rounded-xl border border-dashed border-[var(--ide-border)] p-4 text-center text-xs text-[var(--ide-text-muted)]">
            Még nincsenek munkafolyamatok. Hozz létre egyet a parancsok automatizálásához.
          </p>
        ) : filtered.length === 0 ? (
          <p className="rounded-xl border border-dashed border-[var(--ide-border)] p-4 text-center text-xs text-[var(--ide-text-muted)]">
            Nincs &quot;{search}&quot; kifejezésre illeszkedő munkafolyamat.
          </p>
        ) : null}
      </div>
    </div>
  );
}


interface UserSettingsPaneProps {
  settings: UserSettingsState;
  onUpdate: <K extends keyof UserSettingsState>(key: K, val: UserSettingsState[K]) => void;
}

const THEME_LABELS: Record<'Dark' | 'Light', string> = {
  Dark: 'Sötét',
  Light: 'Világos',
};

export function UserSettingsPane({ settings, onUpdate }: UserSettingsPaneProps) {
  return (
    <div className="flex h-full w-full flex-col overflow-y-auto bg-[var(--ide-bg-primary)] p-4 text-[var(--ide-text-primary)] space-y-5">
      <div>
        <h2 className="text-base font-semibold">Munkaterület és szerkesztő beállításai</h2>
        <p className="mt-1 text-xs text-[var(--ide-text-muted)]">
          A módosítások azonnal érvénybe lépnek és megmaradnak újratöltés után is.
        </p>
      </div>

      <div className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-4 space-y-3">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--ide-text-muted)]">
          Megjelenés és elrendezés
        </h3>

        <div className="flex items-center justify-between gap-3">
          <div>
            <p id="settings-theme-label" className="text-xs font-semibold">
              Téma
            </p>
            <p className="text-[11px] text-[var(--ide-text-muted)]">
              Munkaterület felületi témájának váltása.
            </p>
          </div>
          <div
            role="group"
            aria-labelledby="settings-theme-label"
            className="flex items-center gap-1 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] p-0.5"
          >
            {(['Dark', 'Light'] as const).map((t) => (
              <button
                key={t}
                type="button"
                aria-pressed={settings.theme === t}
                onClick={() => onUpdate('theme', t)}
                className={`flex items-center gap-1 rounded-md px-3 py-1 text-xs font-medium cursor-pointer ${
                  settings.theme === t
                    ? 'bg-[var(--ide-accent)] text-white'
                    : 'text-[var(--ide-text-muted)] hover:text-[var(--ide-text-primary)]'
                }`}
              >
                <SvgIcon d={t === 'Dark' ? ICONS.moon : ICONS.sun} size={13} />
                <span>{THEME_LABELS[t]}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-[var(--ide-border-subtle)] pt-3">
          <div>
            <p id="settings-agentpos-label" className="text-xs font-semibold">
              Ügynök oldalsáv (asztali nézet)
            </p>
            <p className="text-[11px] text-[var(--ide-text-muted)]">
              Az Ügynök panel rögzített oldala osztott asztali elrendezésben.
            </p>
          </div>
          <div
            role="group"
            aria-labelledby="settings-agentpos-label"
            className="flex items-center gap-1 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] p-0.5"
          >
            {(
              [
                { id: 'leftSidebar', label: 'Balra' },
                { id: 'rightSidebar', label: 'Jobbra' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                aria-pressed={settings.agentPosition === opt.id}
                onClick={() => onUpdate('agentPosition', opt.id)}
                className={`rounded-md px-3 py-1 text-xs font-medium cursor-pointer ${
                  settings.agentPosition === opt.id
                    ? 'bg-[var(--ide-accent)] text-white'
                    : 'text-[var(--ide-text-muted)] hover:text-[var(--ide-text-primary)]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

      </div>

      <div className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-4 space-y-3">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--ide-text-muted)]">
          Kódszerkesztő
        </h3>

        <div className="flex items-center justify-between gap-3">
          <span id="settings-fontsize-label" className="text-xs font-semibold">
            Betűméret
          </span>
          <div role="group" aria-labelledby="settings-fontsize-label" className="flex items-center gap-1">
            {([12, 13, 14, 16] as const).map((sz) => (
              <button
                key={sz}
                type="button"
                aria-pressed={settings.fontSize === sz}
                onClick={() => onUpdate('fontSize', sz)}
                className={`h-8 rounded-lg border px-2.5 text-xs font-medium tabular-nums cursor-pointer ${
                  settings.fontSize === sz
                    ? 'border-[var(--ide-accent)] bg-[var(--ide-surface-active)] text-[var(--ide-text-primary)]'
                    : 'border-[var(--ide-border)] bg-[var(--ide-bg-primary)] text-[var(--ide-text-muted)]'
                }`}
              >
                {sz}px
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-[var(--ide-border-subtle)] pt-3">
          <span id="settings-indent-label" className="text-xs font-semibold">
            Behúzás mérete
          </span>
          <div role="group" aria-labelledby="settings-indent-label" className="flex items-center gap-1">
            {([2, 4] as const).map((spaces) => (
              <button
                key={spaces}
                type="button"
                aria-pressed={settings.indentSize === spaces}
                onClick={() => onUpdate('indentSize', spaces)}
                className={`h-8 rounded-lg border px-2.5 text-xs font-medium tabular-nums cursor-pointer ${
                  settings.indentSize === spaces
                    ? 'border-[var(--ide-accent)] bg-[var(--ide-surface-active)] text-[var(--ide-text-primary)]'
                    : 'border-[var(--ide-border)] bg-[var(--ide-bg-primary)] text-[var(--ide-text-muted)]'
                }`}
              >
                {spaces} szóköz
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center justify-between border-t border-[var(--ide-border-subtle)] pt-3">
          <span className="text-xs font-semibold">Sortörés</span>
          <Toggle
            isOn={settings.wordWrap}
            onToggle={() => onUpdate('wordWrap', !settings.wordWrap)}
            ariaLabel="Sortörés"
          />
        </div>
      </div>

      <div className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-4 space-y-3">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--ide-text-muted)]">
          Futás és értesítések
        </h3>

        <div className="flex items-center justify-between">
          <div>
            <p className="text-xs font-semibold">Automatikus előnézet</p>
            <p className="text-[11px] text-[var(--ide-text-muted)]">
              Az élő előnézet automatikus frissítése HTML, CSS vagy JS módosításakor.
            </p>
          </div>
          <Toggle
            isOn={settings.autoPreview}
            onToggle={() => onUpdate('autoPreview', !settings.autoPreview)}
            ariaLabel="Automatikus előnézet"
          />
        </div>

        <div className="flex items-center justify-between border-t border-[var(--ide-border-subtle)] pt-3">
          <span className="text-xs font-semibold">Ügynök hangértesítés</span>
          <Toggle
            isOn={settings.agentAudio}
            onToggle={() => onUpdate('agentAudio', !settings.agentAudio)}
            ariaLabel="Ügynök hangértesítés"
          />
        </div>

        <div className="flex items-center justify-between border-t border-[var(--ide-border-subtle)] pt-3">
          <span className="text-xs font-semibold">Ügynök push értesítés</span>
          <Toggle
            isOn={settings.agentPush}
            onToggle={() => onUpdate('agentPush', !settings.agentPush)}
            ariaLabel="Ügynök push értesítés"
          />
        </div>

        <div className="border-t border-[var(--ide-border-subtle)] pt-3">
          <label htmlFor="settings-forward-ports" className="block text-xs font-semibold mb-1">
            Megnyitott portok továbbítása
          </label>
          <select
            id="settings-forward-ports"
            value={
              settings.forwardPorts === 'automatic' ||
              settings.forwardPorts === 'manual' ||
              settings.forwardPorts === 'off' ||
              settings.forwardPorts === 'disabled'
                ? settings.forwardPorts
                : 'automatic'
            }
            onChange={(e) => {
              const val = e.target.value;
              if (
                val === 'automatic' ||
                val === 'manual' ||
                val === 'off' ||
                val === 'disabled'
              ) {
                onUpdate('forwardPorts', val);
              }
            }}
            className="h-9 w-full rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 text-xs"
          >
            <option value="automatic">Automatikus (automatic)</option>
            <option value="manual">Kézi (manual)</option>
            <option value="off">Kikapcsolva (off)</option>
            <option value="disabled">Letiltva (disabled)</option>
          </select>
        </div>
      </div>
    </div>
  );
}


type DevSection = 'overview' | 'dependencies' | 'networking' | 'nix' | 'ssh';

const DEV_TABS: { id: DevSection; label: string; icon: string }[] = [
  { id: 'overview', label: 'Erőforrások', icon: ICONS.cube },
  { id: 'dependencies', label: 'Függőségek', icon: ICONS.plus },
  { id: 'networking', label: 'Hálózat', icon: ICONS.networking },
  { id: 'nix', label: 'Rendszer (Nix)', icon: ICONS.cube },
  { id: 'ssh', label: 'SSH kulcsok', icon: ICONS.key },
];

interface DeveloperPaneProps {
  files: Record<string, WorkspaceFile>;
  forwardPorts: string;
  sshKeys: SshKeyRecord[];
  workspaceId?: string | null;
  workspaceStatus?: string;
  sandboxId?: string | null;
  e2bConfigured?: boolean | null;
  workspaceError?: string;
  openPorts?: number[];
  previewPort?: number;
  runtimes?: WorkspaceRuntimeEntry[];
  runtimesLoading?: boolean;
  uvInstalled?: boolean;
  nixInstalled?: boolean;
  pythonVersions?: string[];
  nixPackages?: string[];
  onRefreshRuntimes?: () => void;
  onInstallRuntime?: (
    runtimeId: string,
  ) => Promise<{ stdout: string; stderr: string; exit_code: number }>;
  onInstallPackages?: (
    manager: PackageManagerId,
    packages: string[],
  ) => Promise<{ stdout: string; stderr: string; exit_code: number }>;
  onInstallPythonVersion?: (
    version: string,
  ) => Promise<WorkspacePythonInstallResponse>;
  onInstallNixPackages?: (
    packages: string[],
  ) => Promise<WorkspaceNixInstallResponse>;
  onSearchNixPackages?: (
    query: string,
  ) => Promise<{ query: string; results: NixSearchResult[] }>;
  onOpenAgent?: () => void;
  onConnectWorkspace?: (existingId?: string) => void;
  onNewWorkspace?: () => void;
  onPauseWorkspace?: () => Promise<void> | void;
  onTerminateWorkspace?: () => void;
  savedPackageManifest?: {
    pip: string[];
    uv: string[];
    npm: string[];
    cargo: string[];
    go: string[];
    nix: string[];
    pythonVersions: string[];
    runtimes: string[];
    updatedAt: number;
  } | null;
  onSnapshotPackages?: () => Promise<{ totalCount: number }>;
  onRestorePackages?: () => Promise<{
    restored: Record<string, number>;
    errors: string[];
  }>;
  onSelectPreviewPort?: (port: number) => void;
  onScanPorts?: () => void;
  onCompileTarget?: (
    targetFile: string,
    backendType: 'c' | 'multicore',
  ) => Promise<{ stdout: string; stderr: string; exit_code: number }>;
  onAddSshKey: (key: SshKeyRecord) => void;
  onDeleteSshKey: (id: string) => void;
  onOpenFile: (fileName: string) => void;
  onRunCommand: (cmd: string) => void;
}

const PYTHON_VERSION_PRESETS = ['3.13', '3.12', '3.11', '3.10', '3.9', 'pypy3.10'];
const NIX_LANGUAGE_PRESETS = [
  'ruby',
  'bun',
  'deno',
  'elixir',
  'ghc',
  'jdk21',
  'php',
  'julia',
  'lua',
  'ocaml',
  'nim',
  'postgresql',
  'ffmpeg',
  'ripgrep',
];

function splitPackageList(raw: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let bracketDepth = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '[') bracketDepth += 1;
    else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
    if (bracketDepth === 0 && /[\s,]/.test(ch)) {
      if (current.trim()) tokens.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) tokens.push(current.trim());
  return tokens;
}

export function DeveloperPane({
  files,
  forwardPorts,
  sshKeys,
  workspaceId = null,
  workspaceStatus = 'unconfigured',
  sandboxId = null,
  e2bConfigured = null,
  workspaceError = '',
  openPorts = [],
  previewPort = 3000,
  runtimes = [],
  runtimesLoading = false,
  uvInstalled = false,
  nixInstalled = false,
  pythonVersions = [],
  nixPackages = [],
  onRefreshRuntimes,
  onInstallRuntime,
  onInstallPackages,
  onInstallPythonVersion,
  onInstallNixPackages,
  onSearchNixPackages,
  onOpenAgent,
  onConnectWorkspace,
  onNewWorkspace,
  onPauseWorkspace,
  onTerminateWorkspace,
  savedPackageManifest = null,
  onSnapshotPackages,
  onRestorePackages,
  onSelectPreviewPort,
  onScanPorts,
  onCompileTarget,
  onAddSshKey,
  onDeleteSshKey,
  onOpenFile,
  onRunCommand,
}: DeveloperPaneProps) {
  const [section, setSection] = useState<DevSection>('overview');
  const [installingRuntimeId, setInstallingRuntimeId] = useState<string | null>(null);
  const [runtimeActionLog, setRuntimeActionLog] = useState<{
    title: string;
    stdout: string;
    stderr: string;
    exit_code: number;
  } | null>(null);
  const [runtimeActionError, setRuntimeActionError] = useState('');
  const [pyVersionInput, setPyVersionInput] = useState('');
  const [installingPythonVer, setInstallingPythonVer] = useState<string | null>(null);
  const [pyVerResult, setPyVerResult] = useState<{
    stdout: string;
    stderr: string;
    exit_code: number;
  } | null>(null);
  const [pyVerError, setPyVerError] = useState('');
  const [nixPkgInput, setNixPkgInput] = useState('');
  const [installingNix, setInstallingNix] = useState(false);
  const [nixInstallResult, setNixInstallResult] = useState<{
    stdout: string;
    stderr: string;
    exit_code: number;
  } | null>(null);
  const [nixInstallError, setNixInstallError] = useState('');
  const [nixSearchQuery, setNixSearchQuery] = useState('');
  const [searchingNix, setSearchingNix] = useState(false);
  const [nixSearchResults, setNixSearchResults] = useState<NixSearchResult[]>([]);
  const [nixSearchError, setNixSearchError] = useState('');
  const [pkgManager, setPkgManager] = useState<PackageManagerId>('pip');
  const [pkgInput, setPkgInput] = useState('');
  const [installingPackages, setInstallingPackages] = useState(false);
  const [pkgResult, setPkgResult] = useState<{
    stdout: string;
    stderr: string;
    exit_code: number;
  } | null>(null);
  const [pkgError, setPkgError] = useState('');
  const [sshKeyName, setSshKeyName] = useState('');
  const [sshError, setSshError] = useState('');
  const [isGenerating, setIsGenerating] = useState(false);
  const [copiedKeyId, setCopiedKeyId] = useState<string | null>(null);
  const [sshStatusMsg, setSshStatusMsg] = useState('');
  const [attachIdInput, setAttachIdInput] = useState('');
  const [copiedWsId, setCopiedWsId] = useState(false);
  const [compileFile, setCompileFile] = useState('main.zig');
  const [futharkBackend, setFutharkBackend] = useState<'multicore' | 'c'>('multicore');
  const [compiling, setCompiling] = useState(false);
  const [compileResult, setCompileResult] = useState<{
    stdout: string;
    stderr: string;
    exit_code: number;
  } | null>(null);
  const [compileError, setCompileError] = useState('');
  const [pkgSnapBusy, setPkgSnapBusy] = useState<'save' | 'restore' | 'pause' | null>(null);
  const [pkgSnapMsg, setPkgSnapMsg] = useState('');

  const copyTimerRef = useRef<number | null>(null);
  const copyWsTimerRef = useRef<number | null>(null);
  const tabRefs = useRef<Partial<Record<DevSection, HTMLButtonElement | null>>>({});
  const refreshRuntimesRef = useRef(onRefreshRuntimes);
  refreshRuntimesRef.current = onRefreshRuntimes;

  useEffect(() => {
    if (section === 'dependencies' && workspaceId) {
      refreshRuntimesRef.current?.();
    }
  }, [section, workspaceId]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      if (copyWsTimerRef.current !== null) {
        window.clearTimeout(copyWsTimerRef.current);
      }
    };
  }, []);

  const metrics = useMemo(() => computeWorkspaceMetrics(files), [files]);
  const nixFiles = useMemo(() => getNixConfigFileNames(files), [files]);
  const compilableFiles = useMemo(
    () =>
      Object.keys(files).filter((name) => {
        const lower = name.toLowerCase();
        return lower.endsWith('.zig') || lower.endsWith('.fut') || lower === 'build.zig';
      }),
    [files],
  );

  useEffect(() => {
    if (compilableFiles.length > 0 && !compilableFiles.includes(compileFile)) {
      setCompileFile(compilableFiles[0]!);
    }
  }, [compilableFiles, compileFile]);

  const handleCopyWorkspaceId = async () => {
    if (!workspaceId || typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      return;
    }
    try {
      await navigator.clipboard.writeText(workspaceId);
      setCopiedWsId(true);
      if (copyWsTimerRef.current !== null) {
        window.clearTimeout(copyWsTimerRef.current);
      }
      copyWsTimerRef.current = window.setTimeout(() => {
        setCopiedWsId(false);
        copyWsTimerRef.current = null;
      }, 1500);
    } catch {
    }
  };

  const handleRunCompile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onCompileTarget || !compileFile.trim()) return;
    setCompiling(true);
    setCompileError('');
    try {
      const res = await onCompileTarget(compileFile.trim(), futharkBackend);
      setCompileResult(res);
    } catch (err) {
      setCompileError(err instanceof Error ? err.message : 'A fordítás sikertelen.');
    } finally {
      setCompiling(false);
    }
  };

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const idx = DEV_TABS.findIndex((t) => t.id === section);
    if (idx === -1) return;
    let targetTab: (typeof DEV_TABS)[number] | undefined;
    if (e.key === 'ArrowRight') {
      targetTab = DEV_TABS[(idx + 1) % DEV_TABS.length];
    } else if (e.key === 'ArrowLeft') {
      targetTab = DEV_TABS[(idx - 1 + DEV_TABS.length) % DEV_TABS.length];
    } else if (e.key === 'Home') {
      targetTab = DEV_TABS[0];
    } else if (e.key === 'End') {
      targetTab = DEV_TABS[DEV_TABS.length - 1];
    }
    if (targetTab) {
      e.preventDefault();
      setSection(targetTab.id);
      tabRefs.current[targetTab.id]?.focus();
    }
  };

  const handleGenerateKey = async () => {
    setSshError('');
    setSshStatusMsg('');
    if (typeof window === 'undefined' || !window.crypto?.subtle) {
      setSshError('A Web Crypto API nem érhető el ebben a környezetben.');
      return;
    }

    setIsGenerating(true);
    try {
      const kp = (await window.crypto.subtle.generateKey(
        { name: 'Ed25519' },
        true,
        ['sign', 'verify'],
      )) as CryptoKeyPair;

      const rawPubBuffer = await window.crypto.subtle.exportKey('raw', kp.publicKey);
      const pkcs8PrivBuffer = await window.crypto.subtle.exportKey('pkcs8', kp.privateKey);

      const label = sshKeyName.trim() || 'workspace-ed25519';
      const publicKey = encodeOpenSshEd25519PublicKey(new Uint8Array(rawPubBuffer), label);
      const privateKeyPem = encodePkcs8PrivateKeyPem(new Uint8Array(pkcs8PrivBuffer));

      const record: SshKeyRecord = {
        id: `ssh-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        label,
        publicKey,
        privateKeyPem,
        createdAt: Date.now(),
      };
      onAddSshKey(record);
      setSshStatusMsg(`Ed25519 SSH kulcspár létrehozva: "${label}".`);
    } catch {
      setSshError('Az Ed25519 kulcsgenerálás nem támogatott ebben a böngészőben.');
    } finally {
      setIsGenerating(false);
    }
  };

  const handleCopyPublicKey = async (record: SshKeyRecord) => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setSshError('');
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      setSshError('A vágólap-hozzáférés nem érhető el.');
      return;
    }
    try {
      await navigator.clipboard.writeText(record.publicKey);
      setCopiedKeyId(record.id);
      setSshStatusMsg(`Nyilvános kulcs másolva: ${record.label}.`);
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedKeyId(null);
        copyTimerRef.current = null;
      }, 1500);
    } catch {
      setSshError('Nem sikerült a nyilvános kulcs másolása a vágólapra.');
    }
  };

  const handleDownloadPrivateKey = (record: SshKeyRecord) => {
    const safeSlug = record.label.replace(/[^a-zA-Z0-9._-]+/g, '_') || 'id_ed25519';
    const blob = new Blob([record.privateKeyPem + '\n'], { type: 'application/x-pem-file' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${safeSlug}.pem`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    setSshStatusMsg(`Privát PEM kulcs letöltve: ${record.label}.`);
  };

  return (
    <div className="flex h-full w-full flex-col overflow-y-auto bg-[var(--ide-bg-primary)] p-4 text-[var(--ide-text-primary)] space-y-4">
      <div>
        <h2 className="text-base font-semibold">Fejlesztői eszközök és környezet</h2>
        <p className="mt-1 text-xs text-[var(--ide-text-muted)]">
          Futtatókörnyezet kezelése, nyelvek és csomagok telepítése, nyitott portok és SSH-kulcsok.
        </p>
      </div>

      <div
        role="tablist"
        aria-label="Fejlesztői szekciók"
        onKeyDown={handleTabKeyDown}
        className="grid grid-cols-2 gap-2 sm:grid-cols-5"
      >
        {DEV_TABS.map((tab) => {
          const isSelected = section === tab.id;
          return (
            <button
              key={tab.id}
              ref={(el) => {
                tabRefs.current[tab.id] = el;
              }}
              id={`dev-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={isSelected}
              aria-controls={`dev-panel-${tab.id}`}
              tabIndex={isSelected ? 0 : -1}
              onClick={() => setSection(tab.id)}
              className={`flex h-9 items-center justify-center gap-1.5 rounded-lg border text-xs font-medium cursor-pointer ${
                isSelected
                  ? 'border-[var(--ide-accent)] bg-[var(--ide-surface-active)]'
                  : 'border-[var(--ide-border)] bg-[var(--ide-bg-secondary)]'
              }`}
            >
              {tab.id === 'nix' ? (
                <NixFlakeIcon size={14} />
              ) : (
                <SvgIcon d={tab.icon} size={14} />
              )}
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      <div
        role="tabpanel"
        id={`dev-panel-${section}`}
        aria-labelledby={`dev-tab-${section}`}
      >
        {section === 'overview' && (
          <div className="space-y-4">
            <div className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <p className="text-xs font-semibold">Felhős futtatókörnyezet</p>
                    <span className="rounded bg-[var(--ide-green-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--ide-green)]">
                      Alapértelmezett Python
                    </span>
                  </div>
                  <p className="text-[11px] text-[var(--ide-text-muted)]">
                    Automatikusan menti és visszaállítja a `/home/user/workspace` munkamenetet.
                  </p>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setSection('dependencies')}
                    className="rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2 py-0.5 text-[11px] font-medium hover:bg-[var(--ide-surface-hover)] cursor-pointer"
                  >
                    Nyelvek és csomagok
                  </button>
                  <span className="rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2 py-0.5 font-mono text-[11px] uppercase">
                    {workspaceStatus}
                  </span>
                </div>
              </div>

              {e2bConfigured === false && (
                <p className="rounded-lg border border-[var(--ide-amber-border)] bg-[var(--ide-amber-soft)] p-2.5 text-xs text-[var(--ide-amber)]">
                  Add meg az <code>E2B_API_KEY</code> kulcsot a távoli futtatáshoz és terminálhoz.
                </p>
              )}

              {workspaceError && (
                <p role="alert" className="rounded-lg border border-[var(--ide-red-border)] bg-[var(--ide-red-soft)] p-2.5 text-xs text-[var(--ide-red)]">
                  {workspaceError}
                </p>
              )}

              {workspaceId && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--ide-border-subtle)] bg-[var(--ide-bg-primary)] px-3 py-2">
                  <div className="min-w-0">
                    <p className="text-[10px] uppercase text-[var(--ide-text-muted)]">Munkaterület azonosító</p>
                    <p className="truncate font-mono text-xs text-[var(--ide-text-primary)]">
                      {workspaceId}
                    </p>
                    {sandboxId && (
                      <p className="truncate font-mono text-[10px] text-[var(--ide-text-muted)]">
                        Munkamenet: {sandboxId}
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCopyWorkspaceId()}
                    className="h-7 rounded-md border border-[var(--ide-border)] px-2.5 text-[11px] font-medium hover:bg-[var(--ide-surface-hover)] cursor-pointer"
                  >
                    {copiedWsId ? 'Másolva' : 'ID másolása'}
                  </button>
                </div>
              )}

              <div className="flex flex-wrap gap-2">
                {onConnectWorkspace && (
                  <button
                    type="button"
                    onClick={() => onConnectWorkspace()}
                    className="h-8 rounded-lg bg-[var(--ide-accent)] px-3 text-xs font-semibold text-white hover:opacity-90 cursor-pointer"
                  >
                    {workspaceId ? 'Frissítés / Folytatás' : 'Környezet indítása'}
                  </button>
                )}
                {onNewWorkspace && (
                  <button
                    type="button"
                    onClick={onNewWorkspace}
                    className="h-8 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-3 text-xs font-medium hover:bg-[var(--ide-surface-hover)] cursor-pointer"
                  >
                    Új munkamenet
                  </button>
                )}
                {workspaceId && onPauseWorkspace && (
                  <button
                    type="button"
                    disabled={pkgSnapBusy !== null}
                    onClick={() => {
                      setPkgSnapBusy('pause');
                      setPkgSnapMsg('');
                      Promise.resolve(onPauseWorkspace())
                        .then(() =>
                          setPkgSnapMsg(
                            'Munkaterület elmentve és szüneteltetve. Visszatéréskor pontosan innen folytatódik minden csomaggal.',
                          ),
                        )
                        .catch((err: unknown) =>
                          setPkgSnapMsg(
                            err instanceof Error
                              ? err.message
                              : 'Nem sikerült szüneteltetni a munkaterületet.',
                          ),
                        )
                        .finally(() => setPkgSnapBusy(null));
                    }}
                    className="h-8 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-3 text-xs font-medium hover:bg-[var(--ide-surface-hover)] cursor-pointer disabled:opacity-50"
                  >
                    {pkgSnapBusy === 'pause' ? 'Mentés...' : 'Mentés és szüneteltetés'}
                  </button>
                )}
                {workspaceId && onTerminateWorkspace && (
                  <button
                    type="button"
                    onClick={onTerminateWorkspace}
                    className="h-8 rounded-lg border border-[var(--ide-red-border)] px-3 text-xs font-medium text-[var(--ide-red)] hover:bg-[var(--ide-red-soft)] cursor-pointer"
                  >
                    Leállítás
                  </button>
                )}
              </div>

              {workspaceId && (onSnapshotPackages || onRestorePackages) && (
                <div className="space-y-2 border-t border-[var(--ide-border-subtle)] pt-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-xs font-semibold text-[var(--ide-text-primary)]">
                      Telepített csomagok mentése
                    </div>
                    {savedPackageManifest && (
                      <span className="text-[11px] font-mono text-[var(--ide-text-muted)]">
                        {savedPackageManifest.pip.length +
                          savedPackageManifest.uv.length +
                          savedPackageManifest.npm.length +
                          savedPackageManifest.cargo.length +
                          savedPackageManifest.go.length +
                          savedPackageManifest.nix.length +
                          savedPackageManifest.pythonVersions.length}{' '}
                        csomag ·{' '}
                        {new Date(savedPackageManifest.updatedAt).toLocaleString('hu-HU')}
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-[var(--ide-text-muted)]">
                    Minden telepített pip, uv, npm, cargo, go és Nix csomag automatikusan feljegyzésre kerül, így nem kell őket újra shellből telepíteni.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {onSnapshotPackages && (
                      <button
                        type="button"
                        disabled={pkgSnapBusy !== null}
                        onClick={() => {
                          setPkgSnapBusy('save');
                          setPkgSnapMsg('');
                          void onSnapshotPackages()
                            .then((res) =>
                              setPkgSnapMsg(
                                `Csomaglista elmentve (${res.totalCount} csomag rögzítve).`,
                              ),
                            )
                            .catch((err: unknown) =>
                              setPkgSnapMsg(
                                err instanceof Error
                                  ? err.message
                                  : 'A csomaglista mentése sikertelen.',
                              ),
                            )
                            .finally(() => setPkgSnapBusy(null));
                        }}
                        className="h-7 rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 text-[11px] font-medium hover:bg-[var(--ide-surface-hover)] cursor-pointer disabled:opacity-50"
                      >
                        {pkgSnapBusy === 'save' ? 'Szkennelés...' : 'Csomaglista mentése'}
                      </button>
                    )}
                    {onRestorePackages && (
                      <button
                        type="button"
                        disabled={pkgSnapBusy !== null}
                        onClick={() => {
                          setPkgSnapBusy('restore');
                          setPkgSnapMsg('');
                          void onRestorePackages()
                            .then((res) => {
                              const count = Object.values(res.restored).reduce(
                                (sum, n) => sum + n,
                                0,
                              );
                              setPkgSnapMsg(
                                res.errors.length > 0
                                  ? `Visszaállítva (${count} csomag), néhány figyelmeztetéssel: ${res.errors[0]}`
                                  : `Csomagok visszaállítva (${count} elem).`,
                              );
                            })
                            .catch((err: unknown) =>
                              setPkgSnapMsg(
                                err instanceof Error
                                  ? err.message
                                  : 'A visszaállítás sikertelen.',
                              ),
                            )
                            .finally(() => setPkgSnapBusy(null));
                        }}
                        className="h-7 rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 text-[11px] font-medium hover:bg-[var(--ide-surface-hover)] cursor-pointer disabled:opacity-50"
                      >
                        {pkgSnapBusy === 'restore'
                          ? 'Visszaállítás...'
                          : 'Csomaglista visszaállítása'}
                      </button>
                    )}
                  </div>
                  {pkgSnapMsg && (
                    <div className="text-[11px] text-[var(--ide-text-secondary)]">
                      {pkgSnapMsg}
                    </div>
                  )}
                </div>
              )}

              {onConnectWorkspace && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const trimmed = attachIdInput.trim();
                    if (trimmed) {
                      onConnectWorkspace(trimmed);
                      setAttachIdInput('');
                    }
                  }}
                  className="flex flex-col gap-2 border-t border-[var(--ide-border-subtle)] pt-3 sm:flex-row"
                >
                  <input
                    type="text"
                    value={attachIdInput}
                    onChange={(e) => setAttachIdInput(e.target.value)}
                    placeholder="Illeszd be a mentett munkaterület-azonosítót a folytatáshoz..."
                    aria-label="Folytatandó munkaterület azonosítója"
                    className="h-8 flex-1 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 font-mono text-xs"
                  />
                  <button
                    type="submit"
                    className="h-8 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-3 text-xs font-medium hover:bg-[var(--ide-surface-hover)] cursor-pointer whitespace-nowrap"
                  >
                    ID csatolása
                  </button>
                </form>
              )}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-3.5">
                <p className="text-[11px] uppercase text-[var(--ide-text-muted)]">Munkaterület fájljai</p>
                <p className="mt-1 text-xl font-semibold tabular-nums">{metrics.fileCount}</p>
              </div>
              <div className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-3.5">
                <p className="text-[11px] uppercase text-[var(--ide-text-muted)]">Összes sor</p>
                <p className="mt-1 text-xl font-semibold tabular-nums">{metrics.totalLines}</p>
              </div>
              <div className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-3.5">
                <p className="text-[11px] uppercase text-[var(--ide-text-muted)]">Forráskód mérete</p>
                <p className="mt-1 text-xl font-semibold tabular-nums">
                  {metrics.formattedSize}
                </p>
              </div>
            </div>

            {workspaceId && onCompileTarget && (
              <form
                onSubmit={(e) => void handleRunCompile(e)}
                className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-4 space-y-3"
              >
                <div>
                  <p className="text-xs font-semibold">Zig és Futhark fordító-futtató</p>
                  <p className="text-[11px] text-[var(--ide-text-muted)]">
                    Fordíts és futtass <code>.zig</code>, <code>build.zig</code> vagy <code>.fut</code> fájlokat.
                  </p>
                </div>

                <div className="flex flex-col gap-2 sm:flex-row">
                  <input
                    type="text"
                    value={compileFile}
                    onChange={(e) => setCompileFile(e.target.value)}
                    placeholder="main.zig vagy kernel.fut"
                    aria-label="Fordítandó célfájl"
                    className="h-8 flex-1 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 font-mono text-xs"
                  />
                  <select
                    value={futharkBackend}
                    onChange={(e) => setFutharkBackend(e.target.value === 'c' ? 'c' : 'multicore')}
                    aria-label="Futhark backend"
                    className="h-8 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2 text-xs"
                  >
                    <option value="multicore">Futhark Multicore</option>
                    <option value="c">Futhark C</option>
                  </select>
                  <button
                    type="submit"
                    disabled={compiling}
                    className="h-8 rounded-lg bg-[var(--ide-green)] px-3 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                  >
                    {compiling ? 'Fordítás...' : 'Fordítás és futtatás'}
                  </button>
                </div>

                {compileError && (
                  <p role="alert" className="text-xs text-[var(--ide-red)]">
                    {compileError}
                  </p>
                )}

                {compileResult && (
                  <div className="rounded-lg border border-[var(--ide-border-subtle)] bg-[var(--ide-bg-editor)] p-2.5 font-mono text-[11px] space-y-1">
                    <p className={compileResult.exit_code === 0 ? 'text-[var(--ide-green)]' : 'text-[var(--ide-red)]'}>
                      Kilépési kód: {compileResult.exit_code}
                    </p>
                    {compileResult.stdout && (
                      <pre className="whitespace-pre-wrap text-[var(--ide-text-primary)]">{compileResult.stdout}</pre>
                    )}
                    {compileResult.stderr && (
                      <pre className="whitespace-pre-wrap text-[var(--ide-red)]">{compileResult.stderr}</pre>
                    )}
                  </div>
                )}
              </form>
            )}
          </div>
        )}

        {section === 'dependencies' && (
          <div className="space-y-4">
            <div className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <p className="text-xs font-semibold">Nyelvek és futtatókörnyezetek</p>
                    <span className="rounded-md border border-[var(--ide-green-border)] bg-[var(--ide-green-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--ide-green)]">
                      Alapértelmezett: Python
                    </span>
                  </div>
                  <p className="mt-1 text-[11px] text-[var(--ide-text-muted)]">
                    Minden új projekt kész Python környezettel indul. További nyelveket itt, a Terminálból vagy az Ügynöktől kérve adhatsz hozzá.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {onRefreshRuntimes && workspaceId && (
                    <button
                      type="button"
                      disabled={runtimesLoading}
                      onClick={onRefreshRuntimes}
                      className="h-8 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 text-xs font-medium hover:bg-[var(--ide-surface-hover)] disabled:opacity-50 cursor-pointer"
                    >
                      {runtimesLoading ? 'Ellenőrzés...' : 'Frissítés'}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onRunCommand('python3 --version')}
                    className="h-8 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 text-xs font-medium hover:bg-[var(--ide-surface-hover)] cursor-pointer"
                  >
                    Terminál megnyitása
                  </button>
                  {onOpenAgent && (
                    <button
                      type="button"
                      onClick={onOpenAgent}
                      className="h-8 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 text-xs font-medium hover:bg-[var(--ide-surface-hover)] cursor-pointer"
                    >
                      Ügynök megkérdezése
                    </button>
                  )}
                </div>
              </div>

              {!workspaceId ? (
                <div className="rounded-lg border border-dashed border-[var(--ide-border)] p-4 text-center space-y-2">
                  <p className="text-xs text-[var(--ide-text-muted)]">
                    Csatlakozz a nyelvek és csomagok észleléséhez és telepítéséhez.
                  </p>
                  {onConnectWorkspace && e2bConfigured !== false && (
                    <button
                      type="button"
                      onClick={() => onConnectWorkspace()}
                      className="h-8 rounded-lg bg-[var(--ide-accent)] px-3 text-xs font-semibold text-white hover:opacity-90 cursor-pointer"
                    >
                      Környezet indítása
                    </button>
                  )}
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  {runtimes.map((rt) => {
                    const isBusy = installingRuntimeId === rt.id;
                    return (
                      <div
                        key={rt.id}
                        className="flex items-center justify-between gap-3 rounded-lg border border-[var(--ide-border-subtle)] bg-[var(--ide-bg-primary)] p-3"
                      >
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-xs font-semibold text-[var(--ide-text-primary)]">
                              {rt.label}
                            </span>
                            {rt.isDefault && (
                              <span className="rounded bg-[var(--ide-surface-active)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--ide-accent)]">
                                Alapértelmezett
                              </span>
                            )}
                            <span
                              className={`text-[10px] font-medium ${
                                rt.installed ? 'text-[var(--ide-green)]' : 'text-[var(--ide-text-muted)]'
                              }`}
                            >
                              {rt.installed ? 'Telepítve' : 'Elérhető'}
                            </span>
                          </div>
                          <p className="mt-0.5 truncate font-mono text-[11px] text-[var(--ide-text-secondary)]">
                            {rt.version || rt.description}
                          </p>
                        </div>

                        {onInstallRuntime && (
                          <button
                            type="button"
                            disabled={Boolean(installingRuntimeId)}
                            onClick={async () => {
                              setInstallingRuntimeId(rt.id);
                              setRuntimeActionError('');
                              try {
                                const res = await onInstallRuntime(rt.id);
                                setRuntimeActionLog({
                                  title: `${rt.label} telepítése`,
                                  stdout: res.stdout,
                                  stderr: res.stderr,
                                  exit_code: res.exit_code,
                                });
                              } catch (err) {
                                setRuntimeActionError(
                                  err instanceof Error
                                    ? err.message
                                    : `Nem sikerült telepíteni: ${rt.label}.`,
                                );
                              } finally {
                                setInstallingRuntimeId(null);
                              }
                            }}
                            className={`h-8 shrink-0 rounded-lg px-2.5 text-xs font-medium cursor-pointer disabled:opacity-50 ${
                              rt.installed
                                ? 'border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)]'
                                : 'bg-[var(--ide-accent)] text-white hover:opacity-90'
                            }`}
                          >
                            {isBusy ? 'Telepítés...' : rt.installed ? 'Újratelepítés' : 'Telepítés'}
                          </button>
                        )}
                      </div>
                    );
                  })}
                  {runtimes.length === 0 && (
                    <p className="col-span-full text-xs text-[var(--ide-text-muted)]">
                      {runtimesLoading ? 'Telepített futtatókörnyezetek keresése...' : 'Kattints a Frissítésre a környezet lekérdezéséhez.'}
                    </p>
                  )}
                </div>
              )}

              {runtimeActionError && (
                <p role="alert" className="text-xs text-[var(--ide-red)]">
                  {runtimeActionError}
                </p>
              )}

              {runtimeActionLog && (
                <div className="rounded-lg border border-[var(--ide-border-subtle)] bg-[var(--ide-bg-editor)] p-2.5 font-mono text-[11px] space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className={runtimeActionLog.exit_code === 0 ? 'text-[var(--ide-green)]' : 'text-[var(--ide-red)]'}>
                      {runtimeActionLog.title} · kilépés: {runtimeActionLog.exit_code}
                    </span>
                    <button
                      type="button"
                      onClick={() => setRuntimeActionLog(null)}
                      className="text-[10px] text-[var(--ide-text-muted)] hover:text-[var(--ide-text-primary)] cursor-pointer"
                    >
                      Elrejtés
                    </button>
                  </div>
                  {runtimeActionLog.stdout && (
                    <pre className="max-h-40 overflow-auto whitespace-pre-wrap text-[var(--ide-text-primary)]">
                      {stripAnsiOutput(runtimeActionLog.stdout)}
                    </pre>
                  )}
                  {runtimeActionLog.stderr && (
                    <pre className="max-h-40 overflow-auto whitespace-pre-wrap text-[var(--ide-amber)]">
                      {stripAnsiOutput(runtimeActionLog.stderr)}
                    </pre>
                  )}
                </div>
              )}
            </div>

            {workspaceId && onInstallPythonVersion && (
              <div className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-xs font-semibold">Tetszőleges Python verzió (uv)</p>
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                          uvInstalled
                            ? 'bg-[var(--ide-green-soft)] text-[var(--ide-green)]'
                            : 'bg-[var(--ide-bg-primary)] text-[var(--ide-text-muted)]'
                        }`}
                      >
                        {uvInstalled ? 'uv kész' : 'uv automatikus telepítése'}
                      </span>
                    </div>
                    <p className="mt-0.5 text-[11px] text-[var(--ide-text-muted)]">
                      Telepíts és válts azonnal bármilyen Python verzióra (pl. 3.13, 3.12, 3.11, 3.10, 3.9, pypy3.10).
                    </p>
                  </div>
                </div>

                {pythonVersions.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] text-[var(--ide-text-muted)]">Telepítve:</span>
                    {pythonVersions.map((ver) => (
                      <span
                        key={ver}
                        className="rounded border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2 py-0.5 font-mono text-[11px] text-[var(--ide-green)]"
                      >
                        {ver}
                      </span>
                    ))}
                  </div>
                )}

                <div className="flex flex-wrap gap-1.5">
                  {PYTHON_VERSION_PRESETS.map((ver) => (
                    <button
                      key={ver}
                      type="button"
                      disabled={Boolean(installingPythonVer)}
                      onClick={async () => {
                        setInstallingPythonVer(ver);
                        setPyVerError('');
                        try {
                          const res = await onInstallPythonVersion(ver);
                          setPyVerResult(res);
                        } catch (err) {
                          setPyVerError(
                            err instanceof Error
                              ? err.message
                              : `Nem sikerült telepíteni: Python ${ver}.`,
                          );
                        } finally {
                          setInstallingPythonVer(null);
                        }
                      }}
                      className="h-7 rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 font-mono text-[11px] hover:border-[var(--ide-accent)] disabled:opacity-50 cursor-pointer"
                    >
                      {installingPythonVer === ver ? `${ver} telepítése...` : `Python ${ver}`}
                    </button>
                  ))}
                </div>

                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const trimmed = pyVersionInput.trim();
                    if (!trimmed) {
                      setPyVerError('Adj meg egy Python verziót (pl. 3.12 vagy 3.13.1).');
                      return;
                    }
                    setInstallingPythonVer(trimmed);
                    setPyVerError('');
                    try {
                      const res = await onInstallPythonVersion(trimmed);
                      setPyVerResult(res);
                      if (res.exit_code === 0) setPyVersionInput('');
                    } catch (err) {
                      setPyVerError(
                        err instanceof Error
                          ? err.message
                          : 'Nem sikerült telepíteni a Python verziót.',
                      );
                    } finally {
                      setInstallingPythonVer(null);
                    }
                  }}
                  className="flex flex-col gap-2 sm:flex-row"
                >
                  <input
                    type="text"
                    value={pyVersionInput}
                    onChange={(e) => {
                      setPyVersionInput(e.target.value);
                      setPyVerError('');
                    }}
                    placeholder="Egyéni verzió: 3.13, 3.12.7, 3.8, pypy3.10..."
                    aria-label="Egyéni Python verzió"
                    className="h-9 flex-1 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 font-mono text-xs"
                  />
                  <button
                    type="submit"
                    disabled={Boolean(installingPythonVer)}
                    className="h-9 rounded-lg bg-[var(--ide-accent)] px-3.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                  >
                    {installingPythonVer ? 'Telepítés...' : 'Telepítés és aktiválás'}
                  </button>
                </form>

                {pyVerError && (
                  <p role="alert" className="text-xs text-[var(--ide-red)]">
                    {pyVerError}
                  </p>
                )}

                {pyVerResult && (
                  <div className="rounded-lg border border-[var(--ide-border-subtle)] bg-[var(--ide-bg-editor)] p-2.5 font-mono text-[11px] space-y-1">
                    <p className={pyVerResult.exit_code === 0 ? 'text-[var(--ide-green)]' : 'text-[var(--ide-red)]'}>
                      Kilépési kód: {pyVerResult.exit_code}
                    </p>
                    {pyVerResult.stdout && (
                      <pre className="max-h-36 overflow-auto whitespace-pre-wrap text-[var(--ide-text-primary)]">
                        {stripAnsiOutput(pyVerResult.stdout)}
                      </pre>
                    )}
                    {pyVerResult.stderr && (
                      <pre className="max-h-36 overflow-auto whitespace-pre-wrap text-[var(--ide-amber)]">
                        {stripAnsiOutput(pyVerResult.stderr)}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            )}

            {workspaceId && onInstallPackages && (
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  const pkgs = splitPackageList(pkgInput);
                  if (pkgs.length === 0) {
                    setPkgError('Adj meg legalább egy csomagnevet.');
                    return;
                  }
                  setInstallingPackages(true);
                  setPkgError('');
                  try {
                    const res = await onInstallPackages(pkgManager, pkgs);
                    setPkgResult(res);
                    if (res.exit_code === 0) {
                      setPkgInput('');
                    }
                  } catch (err) {
                    setPkgError(
                      err instanceof Error ? err.message : 'A csomagok telepítése sikertelen.',
                    );
                  } finally {
                    setInstallingPackages(false);
                  }
                }}
                className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-4 space-y-3"
              >
                <div>
                  <p className="text-xs font-semibold">Csomagtelepítő</p>
                  <p className="mt-0.5 text-[11px] text-[var(--ide-text-muted)]">
                    Telepíts csomagokat a pip, uv (gyors Python), npm, cargo, go vagy nix (Nixpkgs) segítségével.
                  </p>
                </div>

                <div className="flex flex-col gap-2 sm:flex-row">
                  <select
                    value={pkgManager}
                    onChange={(e) => setPkgManager(e.target.value as PackageManagerId)}
                    aria-label="Csomagkezelő"
                    className="h-9 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 text-xs font-medium"
                  >
                    <option value="pip">pip (Python)</option>
                    <option value="uv">uv (gyors Python)</option>
                    <option value="nix">nix (Nixpkgs)</option>
                    <option value="npm">npm (Node.js)</option>
                    <option value="cargo">cargo (Rust)</option>
                    <option value="go">go get (Go)</option>
                  </select>
                  <input
                    type="text"
                    value={pkgInput}
                    onChange={(e) => {
                      setPkgInput(e.target.value);
                      setPkgError('');
                    }}
                    placeholder={
                      pkgManager === 'pip' || pkgManager === 'uv'
                        ? 'fastapi[standard] uvicorn requests torch'
                        : pkgManager === 'nix'
                          ? 'ruby bun deno elixir postgresql ffmpeg'
                          : pkgManager === 'npm'
                            ? 'express zod'
                            : pkgManager === 'cargo'
                              ? 'serde tokio'
                              : 'github.com/gin-gonic/gin'
                    }
                    aria-label="Csomagnevek"
                    className="h-9 flex-1 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 font-mono text-xs"
                  />
                  <button
                    type="submit"
                    disabled={installingPackages}
                    className="h-9 rounded-lg bg-[var(--ide-accent)] px-3.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                  >
                    {installingPackages ? 'Telepítés...' : 'Csomagok telepítése'}
                  </button>
                </div>

                {pkgError && (
                  <p role="alert" className="text-xs text-[var(--ide-red)]">
                    {pkgError}
                  </p>
                )}

                {pkgResult && (
                  <div className="rounded-lg border border-[var(--ide-border-subtle)] bg-[var(--ide-bg-editor)] p-2.5 font-mono text-[11px] space-y-1">
                    <p className={pkgResult.exit_code === 0 ? 'text-[var(--ide-green)]' : 'text-[var(--ide-red)]'}>
                      Kilépési kód: {pkgResult.exit_code}
                    </p>
                    {pkgResult.stdout && (
                      <pre className="max-h-40 overflow-auto whitespace-pre-wrap text-[var(--ide-text-primary)]">
                        {stripAnsiOutput(pkgResult.stdout)}
                      </pre>
                    )}
                    {pkgResult.stderr && (
                      <pre className="max-h-40 overflow-auto whitespace-pre-wrap text-[var(--ide-amber)]">
                        {stripAnsiOutput(pkgResult.stderr)}
                      </pre>
                    )}
                  </div>
                )}
              </form>
            )}

            {workspaceId && onInstallNixPackages && (
              <div className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-xs font-semibold">Tetszőleges Nix nyelv és Nixpkgs csomag</p>
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                          nixInstalled
                            ? 'bg-[var(--ide-green-soft)] text-[var(--ide-green)]'
                            : 'bg-[var(--ide-bg-primary)] text-[var(--ide-text-muted)]'
                        }`}
                      >
                        {nixInstalled ? 'Nix aktív' : 'Nix automatikus telepítése'}
                      </span>
                    </div>
                    <p className="mt-0.5 text-[11px] text-[var(--ide-text-muted)]">
                      Telepíts azonnal bármilyen nyelvet vagy eszközt több mint 100 000 Nixpkgs csomagból (pl. ruby, bun, deno, elixir, ghc, jdk21, php, ffmpeg, postgresql).
                    </p>
                  </div>
                </div>

                {nixPackages.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] text-[var(--ide-text-muted)]">Nix profil:</span>
                    {nixPackages.map((pkg) => (
                      <span
                        key={pkg}
                        className="rounded border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2 py-0.5 font-mono text-[11px] text-[var(--ide-green)]"
                      >
                        {pkg}
                      </span>
                    ))}
                  </div>
                )}

                <div className="flex flex-wrap gap-1.5">
                  {NIX_LANGUAGE_PRESETS.map((attr) => (
                    <button
                      key={attr}
                      type="button"
                      disabled={installingNix}
                      onClick={async () => {
                        setInstallingNix(true);
                        setNixInstallError('');
                        try {
                          const res = await onInstallNixPackages([attr]);
                          setNixInstallResult(res);
                        } catch (err) {
                          setNixInstallError(
                            err instanceof Error ? err.message : `Nem sikerült telepíteni: ${attr}.`,
                          );
                        } finally {
                          setInstallingNix(false);
                        }
                      }}
                      className="h-7 rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 font-mono text-[11px] hover:border-[var(--ide-accent)] disabled:opacity-50 cursor-pointer"
                    >
                      + {attr}
                    </button>
                  ))}
                </div>

                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const pkgs = splitPackageList(nixPkgInput);
                    if (pkgs.length === 0) {
                      setNixInstallError('Adj meg legalább egy Nixpkgs csomagnevet.');
                      return;
                    }
                    setInstallingNix(true);
                    setNixInstallError('');
                    try {
                      const res = await onInstallNixPackages(pkgs);
                      setNixInstallResult(res);
                      if (res.exit_code === 0) setNixPkgInput('');
                    } catch (err) {
                      setNixInstallError(
                        err instanceof Error ? err.message : 'A Nix telepítés sikertelen.',
                      );
                    } finally {
                      setInstallingNix(false);
                    }
                  }}
                  className="flex flex-col gap-2 sm:flex-row"
                >
                  <input
                    type="text"
                    value={nixPkgInput}
                    onChange={(e) => {
                      setNixPkgInput(e.target.value);
                      setNixInstallError('');
                    }}
                    placeholder="Bármely nixpkgs csomag: ruby jdk21 elixir sqlite ffmpeg..."
                    aria-label="Nixpkgs csomagnevek"
                    className="h-9 flex-1 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 font-mono text-xs"
                  />
                  <button
                    type="submit"
                    disabled={installingNix}
                    className="h-9 rounded-lg bg-[var(--ide-accent)] px-3.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                  >
                    {installingNix ? 'Telepítés Nix-szel...' : 'Telepítés Nix-szel'}
                  </button>
                </form>

                {onSearchNixPackages && (
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      const q = nixSearchQuery.trim();
                      if (!q) return;
                      setSearchingNix(true);
                      setNixSearchError('');
                      try {
                        const res = await onSearchNixPackages(q);
                        setNixSearchResults(res.results);
                        if (res.results.length === 0) {
                          setNixSearchError(`Nincs Nixpkgs találat a következőre: "${q}".`);
                        }
                      } catch (err) {
                        setNixSearchError(
                          err instanceof Error ? err.message : 'A Nixpkgs keresés sikertelen.',
                        );
                      } finally {
                        setSearchingNix(false);
                      }
                    }}
                    className="flex flex-col gap-2 border-t border-[var(--ide-border-subtle)] pt-3 sm:flex-row"
                  >
                    <input
                      type="text"
                      value={nixSearchQuery}
                      onChange={(e) => {
                        setNixSearchQuery(e.target.value);
                        setNixSearchError('');
                      }}
                      placeholder="Keresés a Nixpkgs katalógusban (pl. haskell, erlang, redis, neovim)..."
                      aria-label="Keresés a Nixpkgs katalógusban"
                      className="h-8 flex-1 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 text-xs"
                    />
                    <button
                      type="submit"
                      disabled={searchingNix}
                      className="h-8 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-3 text-xs font-medium hover:bg-[var(--ide-surface-hover)] disabled:opacity-50 cursor-pointer whitespace-nowrap"
                    >
                      {searchingNix ? 'Keresés...' : 'Nixpkgs keresése'}
                    </button>
                  </form>
                )}

                {nixSearchError && (
                  <p role="alert" className="text-xs text-[var(--ide-amber)]">
                    {nixSearchError}
                  </p>
                )}

                {nixSearchResults.length > 0 && (
                  <div className="max-h-56 space-y-1.5 overflow-y-auto rounded-lg border border-[var(--ide-border-subtle)] bg-[var(--ide-bg-primary)] p-2">
                    {nixSearchResults.map((item) => (
                      <div
                        key={item.attr}
                        className="flex items-center justify-between gap-2 rounded-md border border-[var(--ide-border-subtle)] px-2.5 py-1.5"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="truncate font-mono text-xs font-semibold text-[var(--ide-text-primary)]">
                              {item.attr}
                            </span>
                            {item.version && (
                              <span className="text-[10px] text-[var(--ide-text-muted)]">
                                {item.version}
                              </span>
                            )}
                          </div>
                          {item.description && (
                            <p className="truncate text-[11px] text-[var(--ide-text-secondary)]">
                              {item.description}
                            </p>
                          )}
                        </div>
                        <button
                          type="button"
                          disabled={installingNix}
                          onClick={async () => {
                            setInstallingNix(true);
                            setNixInstallError('');
                            try {
                              const res = await onInstallNixPackages([item.attr]);
                              setNixInstallResult(res);
                            } catch (err) {
                              setNixInstallError(
                                err instanceof Error
                                  ? err.message
                                  : `Nem sikerült telepíteni: ${item.attr}.`,
                              );
                            } finally {
                              setInstallingNix(false);
                            }
                          }}
                          className="h-7 shrink-0 rounded bg-[var(--ide-accent)] px-2.5 text-[11px] font-semibold text-white hover:opacity-90 disabled:opacity-50 cursor-pointer"
                        >
                          Telepítés
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {nixInstallError && (
                  <p role="alert" className="text-xs text-[var(--ide-red)]">
                    {nixInstallError}
                  </p>
                )}

                {nixInstallResult && (
                  <div className="rounded-lg border border-[var(--ide-border-subtle)] bg-[var(--ide-bg-editor)] p-2.5 font-mono text-[11px] space-y-1">
                    <p className={nixInstallResult.exit_code === 0 ? 'text-[var(--ide-green)]' : 'text-[var(--ide-red)]'}>
                      Nix telepítés · kilépési kód: {nixInstallResult.exit_code}
                    </p>
                    {nixInstallResult.stdout && (
                      <pre className="max-h-40 overflow-auto whitespace-pre-wrap text-[var(--ide-text-primary)]">
                        {stripAnsiOutput(nixInstallResult.stdout)}
                      </pre>
                    )}
                    {nixInstallResult.stderr && (
                      <pre className="max-h-40 overflow-auto whitespace-pre-wrap text-[var(--ide-amber)]">
                        {stripAnsiOutput(nixInstallResult.stderr)}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {section === 'networking' && (
          <div className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-semibold">Aktív portok</p>
              {onScanPorts && workspaceId && (
                <button
                  type="button"
                  onClick={onScanPorts}
                  className="h-7 rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 text-[11px] font-medium hover:bg-[var(--ide-surface-hover)] cursor-pointer"
                >
                  Nyitott portok keresése
                </button>
              )}
            </div>
            <p className="font-mono text-xs text-[var(--ide-text-secondary)]">
              Aktív előnézeti port: {previewPort} (Mód: {forwardPorts})
            </p>
            {openPorts.length > 0 ? (
              <div className="flex flex-wrap gap-2">
                {openPorts.map((port) => (
                  <button
                    key={port}
                    type="button"
                    onClick={() => onSelectPreviewPort?.(port)}
                    className={`h-8 rounded-lg border px-3 font-mono text-xs cursor-pointer ${
                      previewPort === port
                        ? 'border-[var(--ide-accent)] bg-[var(--ide-surface-active)]'
                        : 'border-[var(--ide-border)] bg-[var(--ide-bg-primary)] hover:border-[var(--ide-accent)]'
                    }`}
                  >
                    :{port} megnyitása az Előnézetben
                  </button>
                ))}
              </div>
            ) : (
              <p className="text-xs text-[var(--ide-text-muted)]">
                Még nincs észlelt figyelő TCP port. Indíts egy fejlesztői szervert (pl. Vite az 5173-as vagy Next.js a 3000-es porton) a Terminálban.
              </p>
            )}
            <button
              type="button"
              onClick={() => onRunCommand('env')}
              className="mt-2 h-8 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-3 text-xs font-medium cursor-pointer"
            >
              Terminál megnyitása
            </button>
          </div>
        )}

        {section === 'nix' && (
          <div className="space-y-4">
            <div className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-4 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-semibold">Csomagkezelő és futtatási fájlok</p>
                <button
                  type="button"
                  onClick={() => setSection('dependencies')}
                  className="h-7 rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 text-[11px] font-medium hover:bg-[var(--ide-surface-hover)] cursor-pointer"
                >
                  Függőségek és Nixpkgs megnyitása
                </button>
              </div>
              {nixFiles.length > 0 ? (
                <div className="flex flex-wrap gap-2">
                  {nixFiles.map((name) => (
                    <button
                      key={name}
                      type="button"
                      onClick={() => onOpenFile(name)}
                      className="h-8 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-3 font-mono text-xs hover:border-[var(--ide-accent)] cursor-pointer"
                    >
                      {name}
                    </button>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-[var(--ide-text-muted)]">
                  Nem található Nix vagy konténer konfigurációs fájl (flake.nix, replit.nix, Dockerfile).
                </p>
              )}
            </div>

            {workspaceId && onInstallNixPackages && (
              <div className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-4 space-y-3">
                <p className="text-xs font-semibold">Gyors Nixpkgs telepítés</p>
                <p className="text-[11px] text-[var(--ide-text-muted)]">
                  Telepíts bármilyen Nix nyelvet vagy csomagot a munkaterületre, vagy válts a Függőségek fülre a teljes Nixpkgs katalógus kereséséhez.
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {NIX_LANGUAGE_PRESETS.slice(0, 10).map((attr) => (
                    <button
                      key={`nixtab-${attr}`}
                      type="button"
                      disabled={installingNix}
                      onClick={async () => {
                        setInstallingNix(true);
                        setNixInstallError('');
                        try {
                          const res = await onInstallNixPackages([attr]);
                          setNixInstallResult(res);
                        } catch (err) {
                          setNixInstallError(
                            err instanceof Error ? err.message : `Nem sikerült telepíteni: ${attr}.`,
                          );
                        } finally {
                          setInstallingNix(false);
                        }
                      }}
                      className="h-7 rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 font-mono text-[11px] hover:border-[var(--ide-accent)] disabled:opacity-50 cursor-pointer"
                    >
                      + {attr}
                    </button>
                  ))}
                </div>

                {nixInstallError && (
                  <p role="alert" className="text-xs text-[var(--ide-red)]">
                    {nixInstallError}
                  </p>
                )}

                {nixInstallResult && (
                  <div className="rounded-lg border border-[var(--ide-border-subtle)] bg-[var(--ide-bg-editor)] p-2.5 font-mono text-[11px] space-y-1">
                    <p className={nixInstallResult.exit_code === 0 ? 'text-[var(--ide-green)]' : 'text-[var(--ide-red)]'}>
                      Nix telepítés · kilépési kód: {nixInstallResult.exit_code}
                    </p>
                    {nixInstallResult.stdout && (
                      <pre className="max-h-40 overflow-auto whitespace-pre-wrap text-[var(--ide-text-primary)]">
                        {stripAnsiOutput(nixInstallResult.stdout)}
                      </pre>
                    )}
                    {nixInstallResult.stderr && (
                      <pre className="max-h-40 overflow-auto whitespace-pre-wrap text-[var(--ide-amber)]">
                        {stripAnsiOutput(nixInstallResult.stderr)}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {section === 'ssh' && (
          <div className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-4 space-y-3">
            <div>
              <p className="text-xs font-semibold">SSH kulcsok (Ed25519)</p>
              <p className="mt-0.5 text-[11px] text-[var(--ide-text-muted)]">
                Generálj kriptográfiai Ed25519 kulcspárokat Web Crypto használatával és töltsd le a privát PEM kulcsot.
              </p>
            </div>

            <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
              <div className="flex-1">
                <label htmlFor="dev-ssh-label" className="block text-[11px] font-medium text-[var(--ide-text-secondary)] mb-1">
                  Kulcs megnevezése
                </label>
                <input
                  id="dev-ssh-label"
                  type="text"
                  value={sshKeyName}
                  onChange={(e) => setSshKeyName(e.target.value)}
                  placeholder="workspace-ed25519"
                  className="h-9 w-full rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 text-xs"
                />
              </div>
              <button
                type="button"
                disabled={isGenerating}
                onClick={() => void handleGenerateKey()}
                className="h-9 rounded-lg bg-[var(--ide-accent)] px-3 text-xs font-semibold text-white hover:bg-[var(--ide-accent-hover)] disabled:opacity-60 cursor-pointer whitespace-nowrap"
              >
                {isGenerating ? 'Generálás...' : 'Kulcs generálása'}
              </button>
            </div>

            <div role="status" aria-live="polite" className="sr-only">
              {sshStatusMsg}
            </div>
            {sshError && (
              <p role="alert" className="text-xs text-[var(--ide-red)]">
                {sshError}
              </p>
            )}

            <div className="space-y-2">
              {sshKeys.map((k) => {
                const isCopied = copiedKeyId === k.id;
                return (
                  <div
                    key={k.id}
                    className="rounded-lg border border-[var(--ide-border-subtle)] bg-[var(--ide-bg-primary)] p-2.5 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-[var(--ide-text-primary)]">
                        {k.label}
                      </span>
                      <span className="text-[11px] text-[var(--ide-text-muted)]">
                        {new Date(k.createdAt).toLocaleDateString('hu-HU')}
                      </span>
                    </div>
                    <p className="truncate font-mono text-[11px] text-[var(--ide-text-secondary)]">
                      {k.publicKey}
                    </p>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleCopyPublicKey(k)}
                        aria-label={isCopied ? `Nyilvános kulcs másolva: ${k.label}` : `Nyilvános kulcs másolása: ${k.label}`}
                        className="h-7 rounded-md border border-[var(--ide-border)] px-2.5 text-[11px] font-medium hover:bg-[var(--ide-surface-hover)] cursor-pointer"
                      >
                        {isCopied ? 'Másolva' : 'Nyilvános kulcs másolása'}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDownloadPrivateKey(k)}
                        className="h-7 rounded-md border border-[var(--ide-border)] px-2.5 text-[11px] font-medium hover:bg-[var(--ide-surface-hover)] cursor-pointer"
                      >
                        Privát PEM letöltése
                      </button>
                      <button
                        type="button"
                        aria-label={`SSH kulcs törlése: ${k.label}`}
                        onClick={() => onDeleteSshKey(k.id)}
                        className="h-7 rounded-md border border-[var(--ide-border)] px-2.5 text-[11px] font-medium text-[var(--ide-red)] hover:bg-[var(--ide-red-soft)] cursor-pointer"
                      >
                        Törlés
                      </button>
                    </div>
                  </div>
                );
              })}

              {sshKeys.length === 0 && (
                <p className="rounded-lg border border-dashed border-[var(--ide-border)] p-3 text-center text-xs text-[var(--ide-text-muted)]">
                  Még nincsenek generált SSH kulcsok. Kattints a Kulcs generálása gombra egy Ed25519 kulcspár létrehozásához.
                </p>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}


interface ReadmePaneProps {
  readmeContent: string | null;
  onEditReadme: () => void;
}

export function ReadmePane({ readmeContent, onEditReadme }: ReadmePaneProps) {
  return (
    <div className="flex h-full w-full flex-col overflow-y-auto bg-[var(--ide-bg-primary)] p-4 text-[var(--ide-text-primary)] space-y-4">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--ide-border)] pb-3">
        <div className="flex items-center gap-2">
          <SvgIcon d={ICONS.readme} size={18} className="text-[var(--ide-text-muted)]" />
          <span className="font-mono text-sm font-semibold">README.md</span>
        </div>
        <button
          type="button"
          onClick={onEditReadme}
          className="h-8 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-3 text-xs font-medium hover:bg-[var(--ide-surface-hover)] cursor-pointer whitespace-nowrap"
        >
          {readmeContent === null ? 'README.md létrehozása' : 'Szerkesztés kódszerkesztőben'}
        </button>
      </div>

      {readmeContent === null ? (
        <div className="rounded-xl border border-dashed border-[var(--ide-border)] p-6 text-center text-xs text-[var(--ide-text-muted)]">
          Még nincs README.md fájl ebben a munkaterületben.
        </div>
      ) : (
      <article className="space-y-3 text-xs leading-relaxed text-[var(--ide-text-secondary)]">
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          components={{
            h1: ({ children }) => (
              <h1 className="text-xl font-bold tracking-tight text-[var(--ide-text-primary)]">
                {children}
              </h1>
            ),
            h2: ({ children }) => (
              <h2 className="pt-2 text-base font-semibold text-[var(--ide-text-primary)]">
                {children}
              </h2>
            ),
            h3: ({ children }) => (
              <h3 className="pt-1.5 text-sm font-semibold text-[var(--ide-text-primary)]">
                {children}
              </h3>
            ),
            h4: ({ children }) => (
              <h4 className="pt-1 text-xs font-semibold uppercase tracking-wide text-[var(--ide-text-primary)]">
                {children}
              </h4>
            ),
            h5: ({ children }) => (
              <h5 className="text-xs font-semibold text-[var(--ide-text-primary)]">
                {children}
              </h5>
            ),
            h6: ({ children }) => (
              <h6 className="text-xs font-medium text-[var(--ide-text-muted)]">
                {children}
              </h6>
            ),
            p: ({ children }) => (
              <p className="text-xs leading-relaxed text-[var(--ide-text-secondary)]">
                {children}
              </p>
            ),
            ul: ({ children }) => (
              <ul className="list-disc pl-5 space-y-1 text-xs text-[var(--ide-text-secondary)]">
                {children}
              </ul>
            ),
            ol: ({ children }) => (
              <ol className="list-decimal pl-5 space-y-1 text-xs text-[var(--ide-text-secondary)]">
                {children}
              </ol>
            ),
            li: ({ children }) => <li className="leading-relaxed">{children}</li>,
            blockquote: ({ children }) => (
              <blockquote className="border-l-2 border-[var(--ide-accent)] pl-3 italic text-[var(--ide-text-muted)]">
                {children}
              </blockquote>
            ),
            hr: () => <hr className="border-[var(--ide-border)] my-3" />,
            a: ({ href, children }) => (
              <a
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                className="text-[var(--ide-accent)] underline hover:opacity-80"
              >
                {children}
              </a>
            ),
            pre: ({ children }) => (
              <pre className="overflow-x-auto rounded-lg border border-[var(--ide-border-subtle)] bg-[var(--ide-bg-editor)] p-3 font-mono text-[11px] text-[var(--ide-text-primary)] [&_code]:bg-transparent [&_code]:p-0 [&_code]:rounded-none">
                {children}
              </pre>
            ),
            img: ({ src, alt }) => (
              <img
                src={src}
                alt={alt ?? ''}
                className="max-w-full rounded-lg border border-[var(--ide-border)]"
              />
            ),
            code: ({ className, children, ...props }) => {
              const isBlock = Boolean(className?.includes('language-'));
              if (isBlock) {
                return (
                  <code className={`font-mono text-[11px] ${className ?? ''}`} {...props}>
                    {children}
                  </code>
                );
              }
              return (
                <code
                  className="rounded bg-[var(--ide-bg-secondary)] px-1 py-0.5 font-mono text-[11px] text-[var(--ide-text-primary)]"
                  {...props}
                >
                  {children}
                </code>
              );
            },
            table: ({ children }) => (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse border border-[var(--ide-border)] text-left text-xs">
                  {children}
                </table>
              </div>
            ),
            th: ({ children }) => (
              <th className="border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-2.5 py-1.5 font-semibold text-[var(--ide-text-primary)]">
                {children}
              </th>
            ),
            td: ({ children }) => (
              <td className="border border-[var(--ide-border)] px-2.5 py-1.5">
                {children}
              </td>
            ),
          }}
        >
          {readmeContent}
        </ReactMarkdown>
      </article>
      )}
    </div>
  );
}
