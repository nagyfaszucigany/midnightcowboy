import { useCallback, useEffect, useRef, useState } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal, type ITheme } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { copyTextToClipboard } from '../lib/clipboard';
import { buildWorkspaceWsUrl } from '../lib/workspaceApi';
import { ICONS, SvgIcon } from './Icons';

interface PtyTerminalProps {
  workspaceId: string;
  theme: 'Dark' | 'Light';
  fontSize?: number;
  reconnectNonce?: number;
  onWorkspaceActivity?: () => void;
  onSessionInvalid?: () => void;
}

const DARK_TERMINAL_THEME: ITheme = {
  background: '#000000',
  foreground: '#f5f5f7',
  cursor: '#0a84ff',
  cursorAccent: '#000000',
  selectionBackground: 'rgba(10, 132, 255, 0.35)',
  black: '#1c1c1e',
  red: '#ff453a',
  green: '#30d158',
  yellow: '#ffd60a',
  blue: '#0a84ff',
  magenta: '#bf5af2',
  cyan: '#64d2ff',
  white: '#f5f5f7',
  brightBlack: '#8e8e93',
  brightRed: '#ff6961',
  brightGreen: '#4cd964',
  brightYellow: '#ffe620',
  brightBlue: '#409cff',
  brightMagenta: '#da8fff',
  brightCyan: '#70d7ff',
  brightWhite: '#ffffff',
};

const LIGHT_TERMINAL_THEME: ITheme = {
  background: '#ffffff',
  foreground: '#1c1c1e',
  cursor: '#0a84ff',
  cursorAccent: '#ffffff',
  selectionBackground: 'rgba(10, 132, 255, 0.25)',
  black: '#1c1c1e',
  red: '#ff3b30',
  green: '#34c759',
  yellow: '#ffcc00',
  blue: '#007aff',
  magenta: '#af52de',
  cyan: '#32ade6',
  white: '#8e8e93',
  brightBlack: '#636366',
  brightRed: '#ff453a',
  brightGreen: '#30d158',
  brightYellow: '#ffd60a',
  brightBlue: '#0a84ff',
  brightMagenta: '#bf5af2',
  brightCyan: '#64d2ff',
  brightWhite: '#1c1c1e',
};

export function PtyTerminal({
  workspaceId,
  theme,
  fontSize = 13,
  reconnectNonce = 0,
  onWorkspaceActivity,
  onSessionInvalid,
}: PtyTerminalProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const heartbeatTimerRef = useRef<number | null>(null);
  const activityTimerRef = useRef<number | null>(null);
  const activityTrailTimerRef = useRef<number | null>(null);
  const activityPollRef = useRef<number | null>(null);
  const pendingActivitySyncRef = useRef<boolean>(false);
  const onWorkspaceActivityRef = useRef<(() => void) | undefined>(onWorkspaceActivity);
  onWorkspaceActivityRef.current = onWorkspaceActivity;
  const onSessionInvalidRef = useRef<(() => void) | undefined>(onSessionInvalid);
  onSessionInvalidRef.current = onSessionInvalid;
  const attemptRef = useRef<number>(0);
  const disposedRef = useRef<boolean>(false);
  const copiedTimerRef = useRef<number | null>(null);
  const connectFnRef = useRef<(() => void) | null>(null);
  const [copiedNotice, setCopiedNotice] = useState<string>('');

  const clearActivityTimers = useCallback(() => {
    if (activityTimerRef.current !== null) {
      window.clearTimeout(activityTimerRef.current);
      activityTimerRef.current = null;
    }
    if (activityTrailTimerRef.current !== null) {
      window.clearTimeout(activityTrailTimerRef.current);
      activityTrailTimerRef.current = null;
    }
    if (activityPollRef.current !== null) {
      window.clearInterval(activityPollRef.current);
      activityPollRef.current = null;
    }
  }, []);

  const scheduleActivitySync = useCallback(
    (fromCommandSubmit: boolean) => {
      if (fromCommandSubmit) {
        pendingActivitySyncRef.current = true;
        if (activityPollRef.current === null) {
          activityPollRef.current = window.setInterval(() => {
            if (pendingActivitySyncRef.current) {
              onWorkspaceActivityRef.current?.();
            }
          }, 3000);
        }
      }
      if (!pendingActivitySyncRef.current) return;
      if (activityTimerRef.current !== null) {
        window.clearTimeout(activityTimerRef.current);
      }
      activityTimerRef.current = window.setTimeout(() => {
        activityTimerRef.current = null;
        if (!pendingActivitySyncRef.current) return;
        pendingActivitySyncRef.current = false;
        if (activityPollRef.current !== null) {
          window.clearInterval(activityPollRef.current);
          activityPollRef.current = null;
        }
        onWorkspaceActivityRef.current?.();
        if (activityTrailTimerRef.current !== null) {
          window.clearTimeout(activityTrailTimerRef.current);
        }
        activityTrailTimerRef.current = window.setTimeout(() => {
          activityTrailTimerRef.current = null;
          onWorkspaceActivityRef.current?.();
        }, 2500);
      }, 1200);
    },
    [],
  );

  const focusTerminal = useCallback(() => {
    terminalRef.current?.focus();
  }, []);

  const pasteText = useCallback((raw: string) => {
    const term = terminalRef.current;
    const ws = wsRef.current;
    if (!term || !ws || ws.readyState !== WebSocket.OPEN) return;
    const normalized = raw.replace(/\r?\n/g, '\r');
    const payload = term.modes.bracketedPasteMode
      ? `\x1b[200~${normalized}\x1b[201~`
      : normalized;
    ws.send(JSON.stringify({ type: 'input', data: payload }));
    if (normalized.includes('\r')) {
      scheduleActivitySync(true);
    }
    term.focus();
  }, [scheduleActivitySync]);

  const pasteFromClipboard = useCallback(async () => {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
        const text = await navigator.clipboard.readText();
        if (text) {
          pasteText(text);
          return;
        }
      }
      const term = terminalRef.current;
      term?.focus();
      document.execCommand('paste');
    } catch {
      terminalRef.current?.focus();
    }
  }, [pasteText]);

  const showCopiedNotice = useCallback((label: string) => {
    setCopiedNotice(label);
    if (copiedTimerRef.current !== null) {
      window.clearTimeout(copiedTimerRef.current);
    }
    copiedTimerRef.current = window.setTimeout(() => {
      setCopiedNotice('');
      copiedTimerRef.current = null;
    }, 1500);
  }, []);

  const extractBufferOutput = useCallback((term: Terminal, maxLines = 400): string => {
    const buffer = term.buffer?.active;
    if (!buffer || buffer.length <= 0) return '';
    const startRow = Math.max(0, buffer.length - maxLines);
    const lines: string[] = [];
    for (let i = startRow; i < buffer.length; i += 1) {
      const line = buffer.getLine(i);
      if (!line) continue;
      const text = line.translateToString(true);
      if (line.isWrapped && lines.length > 0) {
        lines[lines.length - 1] += text;
      } else {
        lines.push(text);
      }
    }
    while (lines.length > 0 && lines[0]!.trim() === '') {
      lines.shift();
    }
    while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') {
      lines.pop();
    }
    return lines.join('\n');
  }, []);

  const handleCopySelection = useCallback(async () => {
    const term = terminalRef.current;
    if (!term) return;
    const termSelection = term.getSelection();
    const domSelection =
      typeof window !== 'undefined' ? window.getSelection()?.toString() ?? '' : '';
    const hasSelection = termSelection.length > 0 || domSelection.length > 0;
    const textToCopy = termSelection || domSelection || extractBufferOutput(term);
    if (!textToCopy) {
      showCopiedNotice('Nincs másolható szöveg');
      return;
    }
    const ok = await copyTextToClipboard(textToCopy);
    if (ok) {
      showCopiedNotice(hasSelection ? 'Kijelölés másolva' : 'Kimenet másolva');
    } else {
      showCopiedNotice('Másolás sikertelen');
    }
  }, [extractBufferOutput, showCopiedNotice]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    disposedRef.current = false;

    const isDark = theme === 'Dark';
    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'bar',
      fontFamily: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
      fontSize,
      lineHeight: 1.32,
      letterSpacing: 0,
      scrollback: 5000,
      convertEol: false,
      allowTransparency: false,
      macOptionIsMeta: true,
      rightClickSelectsWord: true,
      theme: isDark ? DARK_TERMINAL_THEME : LIGHT_TERMINAL_THEME,
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(el);
    try {
      fitAddon.fit();
    } catch {
      term.resize(80, 24);
    }

    terminalRef.current = term;
    fitAddonRef.current = fitAddon;

    let activeWs: WebSocket | null = null;

    const sendResize = () => {
      if (el.clientWidth === 0 || el.clientHeight === 0) return;
      try {
        fitAddon.fit();
        if (activeWs && activeWs.readyState === WebSocket.OPEN && term.cols > 0 && term.rows > 0) {
          activeWs.send(
            JSON.stringify({
              type: 'resize',
              cols: term.cols,
              rows: term.rows,
            }),
          );
        }
      } catch {
        return;
      }
    };

    const clearReconnectTimer = () => {
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
    };

    const clearHeartbeat = () => {
      if (heartbeatTimerRef.current !== null) {
        window.clearInterval(heartbeatTimerRef.current);
        heartbeatTimerRef.current = null;
      }
    };

    let stopReconnect = false;

    const scheduleReconnect = () => {
      if (disposedRef.current || stopReconnect) return;
      clearReconnectTimer();
      const attempt = attemptRef.current;
      if (attempt >= 12) return;
      attemptRef.current = attempt + 1;
      const delay = Math.min(8000, 250 * 2 ** Math.min(attempt, 5));
      reconnectTimerRef.current = window.setTimeout(() => {
        reconnectTimerRef.current = null;
        if (!disposedRef.current && !stopReconnect) connect();
      }, delay);
    };

    const connect = () => {
      if (disposedRef.current || stopReconnect) return;
      clearReconnectTimer();
      const previous = activeWs;
      if (previous) {
        previous.onopen = null;
        previous.onmessage = null;
        previous.onclose = null;
        previous.onerror = null;
        if (
          previous.readyState === WebSocket.OPEN ||
          previous.readyState === WebSocket.CONNECTING
        ) {
          try {
            previous.close();
          } catch {
            activeWs = null;
          }
        }
      }
      let ws: WebSocket;
      try {
        ws = new WebSocket(buildWorkspaceWsUrl(workspaceId, 'terminal'));
      } catch {
        scheduleReconnect();
        return;
      }
      activeWs = ws;
      wsRef.current = ws;

      ws.onopen = () => {
        if (disposedRef.current || activeWs !== ws) return;
        attemptRef.current = 0;
        sendResize();
      };

      ws.onmessage = (event) => {
        if (activeWs !== ws) return;
        try {
          const msg = JSON.parse(String(event.data)) as { type?: string; data?: string };
          if (msg.type === 'session_invalid') {
            stopReconnect = true;
            clearReconnectTimer();
            try {
              ws.close(1000);
            } catch {
            }
            onSessionInvalidRef.current?.();
            return;
          }
          if (msg.type === 'output' && typeof msg.data === 'string') {
            term.write(msg.data);
            if (pendingActivitySyncRef.current) {
              scheduleActivitySync(false);
            }
          }
        } catch {
          return;
        }
      };

      ws.onclose = (event) => {
        if (activeWs !== ws) return;
        if (disposedRef.current || stopReconnect) return;
        if (event.code === 4404 || event.code === 1008) {
          stopReconnect = true;
          clearReconnectTimer();
          onSessionInvalidRef.current?.();
          return;
        }
        scheduleReconnect();
      };

      ws.onerror = () => {
        if (activeWs !== ws) return;
        try {
          ws.close();
        } catch {
          scheduleReconnect();
        }
      };
    };

    const dataDisposable = term.onData((data) => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'input', data }));
        if (data.includes('\r') || data.includes('\n')) {
          scheduleActivitySync(true);
        }
      }
    });

    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true;
      const key = event.key.toLowerCase();
      const mod = event.metaKey || event.ctrlKey;
      if (mod && !event.altKey && key === 'v') {
        event.preventDefault();
        void pasteFromClipboard();
        return false;
      }
      if (event.shiftKey && !mod && !event.altKey && key === 'insert') {
        event.preventDefault();
        void pasteFromClipboard();
        return false;
      }
      if (mod && !event.altKey && key === 'c') {
        if (term.hasSelection()) {
          event.preventDefault();
          void handleCopySelection();
          return false;
        }
        return true;
      }
      return true;
    });

    const handlePasteEvent = (event: ClipboardEvent) => {
      const text = event.clipboardData?.getData('text/plain');
      if (typeof text === 'string' && text.length > 0) {
        event.preventDefault();
        event.stopPropagation();
        pasteText(text);
      }
    };

    el.addEventListener('paste', handlePasteEvent, true);

    const handleContextMenu = (event: MouseEvent) => {
      event.preventDefault();
      if (term.hasSelection()) {
        void handleCopySelection();
        term.clearSelection();
      } else {
        void pasteFromClipboard();
      }
    };
    el.addEventListener('contextmenu', handleContextMenu);

    const ro =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            sendResize();
          })
        : null;
    ro?.observe(el);

    const onWindowResize = () => sendResize();
    window.addEventListener('resize', onWindowResize);
    window.visualViewport?.addEventListener('resize', onWindowResize);

    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        attemptRef.current = 0;
        connect();
      } else {
        sendResize();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pageshow', onVisibility);
    window.addEventListener('online', onVisibility);
    window.addEventListener('focus', onVisibility);

    heartbeatTimerRef.current = window.setInterval(() => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'ping' }));
      }
    }, 20_000);

    connectFnRef.current = connect;
    connect();

    return () => {
      disposedRef.current = true;
      connectFnRef.current = null;
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
      clearReconnectTimer();
      clearHeartbeat();
      pendingActivitySyncRef.current = false;
      clearActivityTimers();
      ro?.disconnect();
      window.removeEventListener('resize', onWindowResize);
      window.visualViewport?.removeEventListener('resize', onWindowResize);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pageshow', onVisibility);
      window.removeEventListener('online', onVisibility);
      window.removeEventListener('focus', onVisibility);
      el.removeEventListener('paste', handlePasteEvent, true);
      el.removeEventListener('contextmenu', handleContextMenu);
      dataDisposable.dispose();
      const ws = activeWs;
      if (ws) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onclose = null;
        ws.onerror = null;
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          try {
            ws.close();
          } catch {
            return;
          }
        }
      }
      wsRef.current = null;
      term.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
    };
  }, [workspaceId, fontSize, theme, pasteFromClipboard, handleCopySelection, pasteText, scheduleActivitySync, clearActivityTimers]);

  useEffect(() => {
    if (!reconnectNonce) return;
    attemptRef.current = 0;
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'resize', cols: terminalRef.current?.cols ?? 80, rows: terminalRef.current?.rows ?? 24 }));
    } else if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      connectFnRef.current?.();
    }
  }, [reconnectNonce]);

  return (
    <div className="relative flex h-full w-full flex-col bg-[var(--ide-terminal-bg)] text-[var(--ide-terminal-fg)]">
      <div
        ref={containerRef}
        onClick={focusTerminal}
        className="flex-1 min-h-0 w-full overflow-hidden px-1.5 pb-1.5 pt-1"
      />
      <div className="flex items-center justify-end gap-2 border-t border-[var(--ide-border)] bg-[var(--ide-terminal-panel)] px-3 py-1.5 shrink-0">
        {copiedNotice && (
          <span className="mr-auto text-[11px] font-medium text-[var(--ide-terminal-green)]">{copiedNotice}</span>
        )}
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => void handleCopySelection()}
          aria-label="Kijelölés vagy kimenet másolása a terminálból"
          className="flex h-8 items-center gap-1.5 rounded-full border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-3 text-[12px] font-medium text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer"
        >
          <SvgIcon d={ICONS.clipboard} size={13} />
          <span>Másolás</span>
        </button>
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => void pasteFromClipboard()}
          aria-label="Beillesztés a terminálba"
          className="flex h-8 items-center gap-1.5 rounded-full border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-3 text-[12px] font-medium text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer"
        >
          <SvgIcon d={ICONS.clipboard} size={13} />
          <span>Beillesztés</span>
        </button>
      </div>
    </div>
  );
}
