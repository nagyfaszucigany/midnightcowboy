import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { hasOwnFile } from '../../lib/workspaceLogic';
import { useDismissOnOutsideClick } from '../../lib/useOutsideClick';
import type {
  AgentActionItem,
  AgentFileEdit,
  AgentMessage,
  ChatSession,
  WorkspaceFile,
} from '../../types/workspace';
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from '@/components/ai-elements/conversation';
import { Message, MessageContent } from '@/components/ai-elements/message';
import { Shimmer } from '@/components/ai-elements/shimmer';
import { AgentIcon, ICONS, SvgIcon } from '../Icons';

interface AgentPaneProps {
  files: Record<string, WorkspaceFile>;
  activeChat: ChatSession;
  allChatsCount: number;
  isSending: boolean;
  mode: 'Build' | 'Plan';
  fastMode: boolean;
  onModeChange: (mode: 'Build' | 'Plan') => void;
  onFastModeToggle: () => void;
  onSendMessage: (prompt: string) => Promise<boolean>;
  onCancelSend?: () => void;
  onNewChat: () => void;
  onOpenChatsDrawer: () => void;
  onApplyFileEdit: (messageId: string, edit: AgentFileEdit, editIndex: number) => void;
  onUndoFileEdit?: (messageId: string, edit: AgentFileEdit, editIndex: number) => void;
  onExecuteAgentAction?: (
    messageId: string,
    actionIndex: number,
    action: AgentActionItem,
  ) => void;
  onOpenFile?: (fileName: string) => void;
}

const VISIBLE_MESSAGE_BATCH = 60;

const MODE_LABELS: Record<'Build' | 'Plan', string> = {
  Build: 'Építés',
  Plan: 'Tervezés',
};

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

const MARKDOWN_COMPONENTS: Components = {
  h1: ({ children }) => (
    <h1 className="text-sm font-bold text-[var(--ide-text-primary)]">{children}</h1>
  ),
  h2: ({ children }) => (
    <h2 className="text-[13px] font-semibold text-[var(--ide-text-primary)]">
      {children}
    </h2>
  ),
  h3: ({ children }) => (
    <h3 className="text-xs font-semibold text-[var(--ide-text-primary)]">{children}</h3>
  ),
  p: ({ children }) => <p className="text-[13px] leading-relaxed">{children}</p>,
  ul: ({ className, children }) => (
    <ul
      className={`list-disc pl-4 space-y-1 text-[13px] ${className ?? ''}`.trim()}
    >
      {children}
    </ul>
  ),
  ol: ({ className, start, children }) => (
    <ol
      start={start}
      className={`list-decimal pl-4 space-y-1 text-[13px] ${className ?? ''}`.trim()}
    >
      {children}
    </ol>
  ),
  pre: ({ children }) => (
    <pre className="overflow-x-auto rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-editor)] p-2.5 font-mono text-[11px] [&_code]:block [&_code]:bg-transparent [&_code]:p-0 [&_code]:rounded-none">
      {children}
    </pre>
  ),
  code: ({ node, className, children, ...props }) => {
    const isMultiLineSpan = Boolean(
      node?.position && node.position.end.line > node.position.start.line,
    );
    const hasNewline = typeof children === 'string' && children.includes('\n');
    const isBlock =
      Boolean(className?.includes('language-')) || isMultiLineSpan || hasNewline;
    if (isBlock) {
      return (
        <code className={`font-mono text-[11px] ${className ?? ''}`.trim()} {...props}>
          {children}
        </code>
      );
    }
    return (
      <code
        className="rounded bg-[var(--ide-bg-primary)] px-1 py-0.5 font-mono text-[11px]"
        {...props}
      >
        {children}
      </code>
    );
  },
  a: ({ href, title, children }) => (
    <a
      href={href}
      title={title}
      target="_blank"
      rel="noopener noreferrer"
      className="text-[var(--ide-accent)] underline hover:opacity-80"
    >
      {children}
    </a>
  ),
  table: ({ children }) => (
    <div className="max-w-full overflow-x-auto rounded-lg border border-[var(--ide-border)]">
      <table className="w-full border-collapse text-left text-xs">{children}</table>
    </div>
  ),
  th: ({ children }) => (
    <th className="border-b border-r last:border-r-0 border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 py-1.5 font-semibold text-[var(--ide-text-primary)]">
      {children}
    </th>
  ),
  td: ({ children }) => (
    <td className="border-b border-r last:border-r-0 border-[var(--ide-border-subtle)] px-2.5 py-1.5">
      {children}
    </td>
  ),
};

const REMARK_PLUGINS = [remarkGfm];

interface MessageItemProps {
  msg: AgentMessage;
  files: Record<string, WorkspaceFile>;
  onApplyFileEdit: (messageId: string, edit: AgentFileEdit, editIndex: number) => void;
  onUndoFileEdit?: (messageId: string, edit: AgentFileEdit, editIndex: number) => void;
  onExecuteAgentAction?: (
    messageId: string,
    actionIndex: number,
    action: AgentActionItem,
  ) => void;
  onOpenFile?: (fileName: string) => void;
}

const MessageItem = memo(function MessageItem({
  msg,
  files,
  onApplyFileEdit,
  onUndoFileEdit,
  onExecuteAgentAction,
  onOpenFile,
}: MessageItemProps) {
  const isUser = msg.role === 'user';
  const isError = msg.role === 'error';

  return (
    <Message
      from={isUser ? 'user' : 'assistant'}
      role={isError ? 'alert' : undefined}
      className={isUser ? 'max-w-[92%] items-end' : 'max-w-[92%] items-start'}
    >
      <MessageContent
        className={`rounded-xl px-3.5 py-2.5 text-[13px] leading-relaxed ${
          isUser
            ? 'group-[.is-user]:rounded-xl group-[.is-user]:bg-[var(--ide-accent)] group-[.is-user]:px-3.5 group-[.is-user]:py-2.5 group-[.is-user]:text-white'
            : isError
              ? 'border border-[var(--ide-red-border)] bg-[var(--ide-red-soft)] text-[var(--ide-red)]'
              : 'border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] text-[var(--ide-text-primary)]'
        }`}
      >
        {msg.role === 'assistant' ? (
          <div className="space-y-2 break-words">
            <ReactMarkdown
              remarkPlugins={REMARK_PLUGINS}
              components={MARKDOWN_COMPONENTS}
            >
              {msg.text}
            </ReactMarkdown>
          </div>
        ) : (
          <div className="whitespace-pre-wrap break-words">{msg.text}</div>
        )}

        {msg.actions && msg.actions.length > 0 && (
          <div className="mt-3 space-y-2 border-t border-[var(--ide-border)] pt-2.5">
            {msg.actions.map((action, idx) => {
              const status = action.status ?? 'idle';
              const isRunningAction = status === 'running';
              const isSuccessAction = status === 'success';
              const isErrorAction = status === 'error';
              const btnLabel =
                isRunningAction
                  ? 'Futtatás...'
                  : isSuccessAction
                    ? 'Kész'
                    : isErrorAction
                      ? 'Újra'
                      : action.kind === 'runCommand'
                        ? 'Futtatás'
                        : 'Telepítés';
              return (
                <div
                  key={`${msg.id}-act-${idx}-${action.id}`}
                  className="rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 py-2 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <SvgIcon
                        d={action.kind === 'runCommand' ? ICONS.shell : ICONS.cube}
                        size={13}
                        className="shrink-0 text-[var(--ide-accent)]"
                      />
                      <span className="break-all font-mono text-xs font-medium text-[var(--ide-text-primary)]">
                        {action.label}
                      </span>
                    </div>

                    {onExecuteAgentAction && (
                      <button
                        type="button"
                        disabled={isRunningAction || isSuccessAction}
                        onClick={() => onExecuteAgentAction(msg.id, idx, action)}
                        className={`h-7 rounded-md px-2.5 text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer ${
                          isSuccessAction
                            ? 'bg-[var(--ide-green-soft)] text-[var(--ide-green)] cursor-default'
                            : isErrorAction
                              ? 'bg-[var(--ide-red-soft-strong)] text-[var(--ide-red)] hover:bg-[var(--ide-red-soft-strong)]'
                              : isRunningAction
                                ? 'bg-[var(--ide-bg-tertiary)] text-[var(--ide-text-muted)] cursor-wait'
                                : 'bg-[var(--ide-accent)] text-white hover:bg-[var(--ide-accent-hover)]'
                        }`}
                      >
                        {btnLabel}
                      </button>
                    )}
                  </div>

                  {action.output && (
                    <pre
                      className={`max-h-36 overflow-auto rounded border border-[var(--ide-border-subtle)] bg-[var(--ide-bg-editor)] p-2 font-mono text-[11px] whitespace-pre-wrap ${
                        isErrorAction ? 'text-[var(--ide-red)]' : 'text-[var(--ide-text-secondary)]'
                      }`}
                    >
                      {action.output}
                    </pre>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {msg.fileEdits && msg.fileEdits.length > 0 && (
          <div className="mt-3 space-y-2 border-t border-[var(--ide-border)] pt-2.5">
            {msg.fileEdits.map((edit, idx) => {
              const existsInWorkspace = hasOwnFile(files, edit.fileName);
              return (
                <div
                  key={`${msg.id}-${idx}-${edit.fileName}`}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 py-2"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    {existsInWorkspace && onOpenFile ? (
                      <button
                        type="button"
                        title={edit.fileName}
                        onClick={() => onOpenFile(edit.fileName)}
                        className="truncate font-mono text-xs font-medium text-[var(--ide-accent)] hover:underline cursor-pointer"
                      >
                        {edit.fileName}
                      </button>
                    ) : (
                      <span
                        title={edit.fileName}
                        className="truncate font-mono text-xs font-medium text-[var(--ide-text-primary)]"
                      >
                        {edit.fileName}{' '}
                        {!existsInWorkspace && (
                          <span className="font-sans text-[10px] text-[var(--ide-text-muted)]">
                            (új fájl)
                          </span>
                        )}
                      </span>
                    )}
                    {edit.partial && (
                      <span className="shrink-0 text-[10px] font-medium text-[var(--ide-amber)]">
                        (részleges)
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    {edit.applied &&
                      edit.previousContent !== undefined &&
                      onUndoFileEdit && (
                        <button
                          type="button"
                          onClick={() => onUndoFileEdit(msg.id, edit, idx)}
                          className="h-7 rounded-md border border-[var(--ide-border)] px-2 text-xs font-medium text-[var(--ide-text-secondary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer whitespace-nowrap"
                        >
                          Visszavonás
                        </button>
                      )}
                    <button
                      type="button"
                      disabled={edit.applied}
                      onClick={() => onApplyFileEdit(msg.id, edit, idx)}
                      className={`h-7 rounded-md px-2.5 text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer ${
                        edit.applied
                          ? 'bg-[var(--ide-green-soft)] text-[var(--ide-green)] cursor-default'
                          : 'bg-[var(--ide-accent)] text-white hover:bg-[var(--ide-accent-hover)]'
                      }`}
                    >
                      {edit.applied ? 'Alkalmazva' : 'Módosítás alkalmazása'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </MessageContent>
    </Message>
  );
});

export function AgentPane({
  files,
  activeChat,
  allChatsCount,
  isSending,
  mode,
  fastMode,
  onModeChange,
  onFastModeToggle,
  onSendMessage,
  onCancelSend,
  onNewChat,
  onOpenChatsDrawer,
  onApplyFileEdit,
  onUndoFileEdit,
  onExecuteAgentAction,
  onOpenFile,
}: AgentPaneProps) {
  const [draftsByChat, setDraftsByChat] = useState<
    Record<string, { text: string; revision: number }>
  >({});
  const [showModeMenu, setShowModeMenu] = useState(false);
  const [visibleLimit, setVisibleLimit] = useState(VISIBLE_MESSAGE_BATCH);
  const [requestMeta, setRequestMeta] = useState<{
    chatId: string;
    mode: 'Build' | 'Plan';
    fastMode: boolean;
  } | null>(null);

  const composerRef = useRef<HTMLTextAreaElement>(null);
  const modeTriggerRef = useRef<HTMLButtonElement>(null);
  const modeOptionRefs = useRef<Record<'Build' | 'Plan', HTMLButtonElement | null>>({
    Build: null,
    Plan: null,
  });

  const submittingChatIdsRef = useRef<Set<string>>(new Set());
  const draftsRef = useRef(draftsByChat);
  draftsRef.current = draftsByChat;
  const wasSendingRef = useRef(isSending);
  const prevActiveChatIdRef = useRef(activeChat.id);
  const cancelledChatIdsRef = useRef<Set<string>>(new Set());

  const currentDraft = draftsByChat[activeChat.id] ?? { text: '', revision: 0 };
  const inputValue = currentDraft.text;

  useEffect(() => {
    setVisibleLimit(VISIBLE_MESSAGE_BATCH);
  }, [activeChat.id]);

  useEffect(() => {
    const switchedChat = prevActiveChatIdRef.current !== activeChat.id;
    prevActiveChatIdRef.current = activeChat.id;
    if (switchedChat) {
      wasSendingRef.current = isSending;
      if (!isSending) {
        cancelledChatIdsRef.current.delete(activeChat.id);
      }
      return;
    }
    if (wasSendingRef.current && !isSending) {
      setRequestMeta((prev) => (prev?.chatId === activeChat.id ? null : prev));
      if (cancelledChatIdsRef.current.delete(activeChat.id)) {
        composerRef.current?.focus();
      }
    }
    wasSendingRef.current = isSending;
  }, [activeChat.id, isSending]);

  const closeModeMenu = useCallback((restoreFocus = false) => {
    setShowModeMenu(false);
    if (restoreFocus) {
      requestAnimationFrame(() => modeTriggerRef.current?.focus());
    }
  }, []);

  const dismissModeMenu = useCallback(() => setShowModeMenu(false), []);
  useDismissOnOutsideClick(showModeMenu, dismissModeMenu);

  useEffect(() => {
    if (!showModeMenu) return;
    modeOptionRefs.current[mode]?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeModeMenu(true);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [showModeMenu, mode, closeModeMenu]);

  const updateDraft = useCallback(
    (chatId: string, nextText: string) => {
      setDraftsByChat((prev) => {
        const existing = prev[chatId];
        return {
          ...prev,
          [chatId]: {
            text: nextText,
            revision: (existing?.revision ?? 0) + 1,
          },
        };
      });
    },
    [],
  );

  const submitPrompt = useCallback(
    async (rawPrompt: string, clearComposerOnSuccess: boolean) => {
      const trimmed = rawPrompt.trim();
      const targetChatId = activeChat.id;
      if (!trimmed || isSending || submittingChatIdsRef.current.has(targetChatId)) return;

      const submittedRevision = draftsRef.current[targetChatId]?.revision ?? 0;

      submittingChatIdsRef.current.add(targetChatId);
      setRequestMeta({ chatId: targetChatId, mode, fastMode });

      try {
        const sent = await onSendMessage(trimmed);
        if (sent && clearComposerOnSuccess) {
          setDraftsByChat((prev) => {
            const latest = prev[targetChatId];
            if (!latest || latest.revision !== submittedRevision) {
              return prev;
            }
            const next = { ...prev };
            delete next[targetChatId];
            return next;
          });
        }
      } catch {
      } finally {
        submittingChatIdsRef.current.delete(targetChatId);
      }
    },
    [activeChat.id, fastMode, isSending, mode, onSendMessage],
  );

  const handleSubmit = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    void submitPrompt(inputValue, true);
  };

  const handleCancelClick = () => {
    if (!onCancelSend) return;
    cancelledChatIdsRef.current.add(activeChat.id);
    onCancelSend();
  };

  const totalMessages = activeChat.messages.length;
  const hiddenCount = Math.max(0, totalMessages - visibleLimit);
  const visibleMessages = useMemo(
    () =>
      hiddenCount > 0
        ? activeChat.messages.slice(hiddenCount)
        : activeChat.messages,
    [activeChat.messages, hiddenCount],
  );

  const activeLoadingMeta =
    requestMeta && requestMeta.chatId === activeChat.id
      ? requestMeta
      : { mode, fastMode };

  return (
    <div className="flex h-full w-full flex-col bg-[var(--ide-bg-primary)] text-[var(--ide-text-primary)]">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--ide-border)] px-3 py-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <AgentIcon size={18} />
          <span className="truncate text-sm font-semibold">{activeChat.title}</span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          <button
            type="button"
            onClick={onOpenChatsDrawer}
            className="flex h-8 items-center gap-1.5 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-2.5 text-xs font-medium text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer whitespace-nowrap"
          >
            <SvgIcon d={ICONS.history} size={14} />
            <span>Csevegések ({allChatsCount})</span>
          </button>
          <button
            type="button"
            onClick={onNewChat}
            className="flex h-8 items-center gap-1.5 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-2.5 text-xs font-medium text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer whitespace-nowrap"
          >
            <SvgIcon d={ICONS.newChat} size={14} />
            <span>Új csevegés</span>
          </button>
        </div>
      </div>

      <Conversation
        aria-label="Ügynök beszélgetés"
        initial={prefersReducedMotion() ? 'instant' : 'smooth'}
        resize={prefersReducedMotion() ? 'instant' : 'smooth'}
        className="flex-1 overflow-y-hidden"
      >
        <ConversationContent className="min-h-full gap-4 px-3 py-4">
          {totalMessages === 0 && !isSending ? (
            <div className="flex flex-1 flex-col items-center justify-center text-center px-4">
              <div className="mb-3 inline-flex h-10 w-10 items-center justify-center rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)]">
                <AgentIcon size={22} />
              </div>
              <h2 className="text-lg font-semibold tracking-tight text-[var(--ide-text-primary)]">
                Mit szeretnél építeni vagy megvizsgálni?
              </h2>
              <p className="mt-1 max-w-sm text-xs leading-relaxed text-[var(--ide-text-muted)]">
                Az Ügynök beolvassa a munkaterület fájljait, és egy kattintással alkalmazható
                módosításokat vagy magyarázatot ad.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              {hiddenCount > 0 && (
                <div className="flex justify-center">
                  <button
                    type="button"
                    onClick={() =>
                      setVisibleLimit((prev) => prev + VISIBLE_MESSAGE_BATCH)
                    }
                    className="rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-3 py-1.5 text-xs font-medium text-[var(--ide-text-secondary)] hover:text-[var(--ide-text-primary)] cursor-pointer"
                  >
                    Korábbi üzenetek megjelenítése ({hiddenCount} rejtve)
                  </button>
                </div>
              )}

              {visibleMessages.map((msg) => (
                <MessageItem
                  key={msg.id}
                  msg={msg}
                  files={files}
                  onApplyFileEdit={onApplyFileEdit}
                  onUndoFileEdit={onUndoFileEdit}
                  onExecuteAgentAction={onExecuteAgentAction}
                  onOpenFile={onOpenFile}
                />
              ))}

              {isSending && (
                <div
                  role="status"
                  aria-live="polite"
                  className="flex flex-wrap items-center gap-2.5 rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-3.5 py-2.5 text-xs text-[var(--ide-text-secondary)] w-fit max-w-full"
                >
                  <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-[var(--ide-accent)] border-t-transparent shrink-0" />
                  <Shimmer as="span" className="text-xs font-medium">
                    {activeLoadingMeta.mode === 'Plan'
                      ? 'Az Ügynök tervez...'
                      : `Az Ügynök elemzi a munkaterületet (${activeLoadingMeta.fastMode ? 'Gyors' : 'Mély'})...`}
                  </Shimmer>
                  {onCancelSend && (
                    <button
                      type="button"
                      onClick={handleCancelClick}
                      className="ml-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-[var(--ide-red)] hover:bg-[var(--ide-red-soft)] cursor-pointer"
                    >
                      Mégse
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </ConversationContent>
        <ConversationScrollButton
          aria-label="Görgetés az aljára"
          className="border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] text-[var(--ide-text-primary)] shadow-md hover:bg-[var(--ide-surface-hover)]"
        />
      </Conversation>

      <form
        onSubmit={handleSubmit}
        className="border-t border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-3 shrink-0"
      >
        <div className="rounded-xl border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] p-2.5 focus-within:border-[var(--ide-accent)] transition-colors">
          <textarea
            ref={composerRef}
            value={inputValue}
            onChange={(e) => updateDraft(activeChat.id, e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                handleSubmit();
              }
            }}
            placeholder={
              mode === 'Build'
                ? 'Kérd meg az Ügynököt fájlok szerkesztésére, hibajavításra vagy kódmagyarázatra...'
                : 'Kérd meg az Ügynököt architektúra vagy lépésről lépésre szóló terv készítésére...'
            }
            rows={2}
            aria-label="Üzenet az Ügynöknek"
            className="borderless-focus w-full max-h-40 resize-none overflow-y-auto bg-transparent text-[13px] text-[var(--ide-text-primary)] placeholder:text-[var(--ide-text-muted)]"
          />

          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5 min-w-0">
              <div className="relative" onClick={(e) => e.stopPropagation()}>
                <button
                  ref={modeTriggerRef}
                  type="button"
                  aria-haspopup="menu"
                  aria-expanded={showModeMenu}
                  onClick={() => setShowModeMenu((v) => !v)}
                  className="flex h-8 items-center gap-1.5 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-2.5 text-xs font-medium text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer whitespace-nowrap"
                >
                  <span>{MODE_LABELS[mode]}</span>
                  <SvgIcon d={ICONS.chevronDown} size={13} className="text-[var(--ide-text-muted)]" />
                </button>
                {showModeMenu && (
                  <div
                    role="menu"
                    aria-label="Ügynök mód"
                    onKeyDown={(e) => {
                      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                        e.preventDefault();
                        const target =
                          document.activeElement === modeOptionRefs.current.Build
                            ? modeOptionRefs.current.Plan
                            : modeOptionRefs.current.Build;
                        target?.focus();
                      } else if (e.key === 'Tab') {
                        setShowModeMenu(false);
                      }
                    }}
                    className="menu-animate absolute bottom-9 left-0 z-30 w-44 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-1 shadow-xl"
                  >
                    {(['Build', 'Plan'] as const).map((opt) => (
                      <button
                        key={opt}
                        ref={(el) => {
                          modeOptionRefs.current[opt] = el;
                        }}
                        type="button"
                        role="menuitemradio"
                        aria-checked={mode === opt}
                        onClick={() => {
                          onModeChange(opt);
                          closeModeMenu(true);
                        }}
                        className={`flex w-full items-center justify-between rounded-md px-2.5 py-2 text-xs cursor-pointer ${
                          mode === opt
                            ? 'bg-[var(--ide-surface-active)] font-semibold text-[var(--ide-text-primary)]'
                            : 'text-[var(--ide-text-secondary)] hover:bg-[var(--ide-surface-hover)]'
                        }`}
                      >
                        <span>{MODE_LABELS[opt]}</span>
                        {mode === opt && (
                          <SvgIcon d={ICONS.check} size={14} className="text-[var(--ide-accent)]" />
                        )}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <button
                type="button"
                aria-pressed={fastMode}
                onClick={onFastModeToggle}
                className={`flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                  fastMode
                    ? 'border-[var(--ide-amber-border)] bg-[var(--ide-amber-soft)] text-[var(--ide-amber)]'
                    : 'border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] text-[var(--ide-text-muted)] hover:text-[var(--ide-text-primary)]'
                }`}
              >
                <SvgIcon d={ICONS.bolt} size={13} />
                <span>Gyors</span>
              </button>
            </div>

            {isSending && onCancelSend ? (
              <button
                type="button"
                onClick={handleCancelClick}
                aria-label="Ügynök kérés megszakítása"
                className="flex h-8 items-center justify-center rounded-lg bg-[var(--ide-red)] px-2.5 text-xs font-semibold text-white hover:opacity-90 cursor-pointer shrink-0"
              >
                Leállítás
              </button>
            ) : (
              <button
                type="submit"
                disabled={!inputValue.trim() || isSending}
                aria-label="Üzenet küldése az Ügynöknek"
                className={`flex h-8 w-8 items-center justify-center rounded-lg transition-colors shrink-0 ${
                  inputValue.trim() && !isSending
                    ? 'bg-[var(--ide-accent)] text-white hover:bg-[var(--ide-accent-hover)] cursor-pointer'
                    : 'bg-[var(--ide-bg-tertiary)] text-[var(--ide-text-muted)] cursor-not-allowed'
                }`}
              >
                <SvgIcon d={ICONS.arrowUp} size={16} />
              </button>
            )}
          </div>
        </div>
      </form>
    </div>
  );
}
