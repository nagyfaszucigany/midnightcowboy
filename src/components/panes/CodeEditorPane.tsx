import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { computeCursorPosition } from '../../lib/workspaceLogic';
import { useDismissOnOutsideClick } from '../../lib/useOutsideClick';
import type { UserSettingsState, WorkspaceFile } from '../../types/workspace';
import { FileTypeGlyph } from '../FileIcons';
import { ICONS, SvgIcon } from '../Icons';

interface CodeEditorPaneProps {
  file: WorkspaceFile;
  settings: UserSettingsState;
  onChangeContent: (fileName: string, newContent: string) => void;
  onDuplicateFile: (fileName: string) => void;
  onDeleteFile: (fileName: string) => void;
  onRevealInTree: () => void;
  onToggleWrap: () => void;
  onCloseTab: () => void;
  onBack?: () => void;
  initialViewState?: {
    cursor?: { start: number; end: number };
    scrollTop?: number;
  };
  onViewStateChange?: (
    fileName: string,
    state: { cursor: { start: number; end: number }; scrollTop: number },
  ) => void;
}

type EolKind = 'lf' | 'crlf' | 'cr';
type SelectionDir = 'forward' | 'backward' | 'none';

interface TextPatch {
  start: number;
  removed: string;
  inserted: string;
}

interface HistoryEntry {
  patchFromPrev: TextPatch | null;
  lineCount: number;
  selectionStart: number;
  selectionEnd: number;
  selectionDirection: SelectionDir;
  scrollTop: number;
  scrollLeft: number;
}

interface EditorHistoryState {
  fileName: string;
  eolKind: EolKind;
  currentContent: string;
  entries: HistoryEntry[];
  index: number;
  lastEditAt: number;
  lastEditKind: 'insert' | 'delete' | null;
  lastEditAnchor: number;
}

type HistoryAction =
  | {
      type: 'RESET_FOR_FILE';
      fileName: string;
      rawContent: string;
    }
  | {
      type: 'EXTERNAL_SYNC';
      rawContent: string;
    }
  | {
      type: 'COMMIT';
      nextContent: string;
      forceNewEntry: boolean;
      now: number;
      selectionStart: number;
      selectionEnd: number;
      selectionDirection: SelectionDir;
      scrollTop: number;
      scrollLeft: number;
    }
  | {
      type: 'STEP_HISTORY';
      targetIndex: number;
    };

interface PendingRestore {
  selectionStart: number;
  selectionEnd: number;
  selectionDirection: SelectionDir;
  scrollTop: number;
  scrollLeft: number;
  focusEditor?: boolean;
}

interface FindMatch {
  start: number;
  end: number;
}

const MAX_HISTORY_ENTRIES = 50;
const COALESCE_WINDOW_MS = 600;
const VIRTUALIZATION_LINE_THRESHOLD = 400;
const VIRTUAL_OVERSCAN_LINES = 15;

const DOWNLOAD_MIME_TYPES: Record<string, string> = {
  html: 'text/html;charset=utf-8',
  htm: 'text/html;charset=utf-8',
  css: 'text/css;charset=utf-8',
  js: 'text/javascript;charset=utf-8',
  mjs: 'text/javascript;charset=utf-8',
  cjs: 'text/javascript;charset=utf-8',
  ts: 'text/typescript;charset=utf-8',
  tsx: 'text/typescript;charset=utf-8',
  jsx: 'text/javascript;charset=utf-8',
  json: 'application/json;charset=utf-8',
  svg: 'image/svg+xml;charset=utf-8',
  xml: 'application/xml;charset=utf-8',
  csv: 'text/csv;charset=utf-8',
  md: 'text/markdown;charset=utf-8',
  markdown: 'text/markdown;charset=utf-8',
  yml: 'text/yaml;charset=utf-8',
  yaml: 'text/yaml;charset=utf-8',
};

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function detectEolKind(raw: string): EolKind {
  if (raw.includes('\r\n')) return 'crlf';
  if (raw.includes('\r')) return 'cr';
  return 'lf';
}

function normalizeLineEndings(raw: string): string {
  if (!raw.includes('\r')) return raw;
  return raw.replace(/\r\n|\r/g, '\n');
}

function restoreLineEndings(normalized: string, eolKind: EolKind): string {
  if (eolKind === 'crlf') return normalized.replace(/\n/g, '\r\n');
  if (eolKind === 'cr') return normalized.replace(/\n/g, '\r');
  return normalized;
}

function countNormalizedLines(text: string): number {
  let count = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      count += 1;
    }
  }
  return count;
}

function codePointCount(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      }
    }
    count += 1;
  }
  return count;
}

function computeDiffPatch(prevText: string, nextText: string): TextPatch {
  const prevLen = prevText.length;
  const nextLen = nextText.length;
  const minLen = Math.min(prevLen, nextLen);

  let prefix = 0;
  while (prefix < minLen && prevText.charCodeAt(prefix) === nextText.charCodeAt(prefix)) {
    prefix += 1;
  }
  if (
    prefix > 0 &&
    prevText.charCodeAt(prefix - 1) >= 0xd800 &&
    prevText.charCodeAt(prefix - 1) <= 0xdbff
  ) {
    prefix -= 1;
  }

  let suffix = 0;
  while (
    suffix < prevLen - prefix &&
    suffix < nextLen - prefix &&
    prevText.charCodeAt(prevLen - 1 - suffix) === nextText.charCodeAt(nextLen - 1 - suffix)
  ) {
    suffix += 1;
  }
  if (
    suffix > 0 &&
    prevText.charCodeAt(prevLen - suffix) >= 0xdc00 &&
    prevText.charCodeAt(prevLen - suffix) <= 0xdfff
  ) {
    suffix -= 1;
  }

  return {
    start: prefix,
    removed: prevText.slice(prefix, prevLen - suffix),
    inserted: nextText.slice(prefix, nextLen - suffix),
  };
}

function applyForwardPatch(text: string, patch: TextPatch): string {
  return (
    text.slice(0, patch.start) +
    patch.inserted +
    text.slice(patch.start + patch.removed.length)
  );
}

function applyInversePatch(text: string, patch: TextPatch): string {
  return (
    text.slice(0, patch.start) +
    patch.removed +
    text.slice(patch.start + patch.inserted.length)
  );
}

function reconstructContent(
  currentContent: string,
  entries: HistoryEntry[],
  fromIndex: number,
  targetIndex: number,
): string {
  let content = currentContent;
  if (targetIndex === fromIndex) return content;

  if (targetIndex > fromIndex) {
    for (let i = fromIndex + 1; i <= targetIndex; i += 1) {
      const patch = entries[i]?.patchFromPrev;
      if (patch) {
        content = applyForwardPatch(content, patch);
      }
    }
    return content;
  }

  for (let i = fromIndex; i > targetIndex; i -= 1) {
    const patch = entries[i]?.patchFromPrev;
    if (patch) {
      content = applyInversePatch(content, patch);
    }
  }
  return content;
}

function createInitialHistoryState(fileName: string, rawContent: string): EditorHistoryState {
  const eolKind = detectEolKind(rawContent);
  const normalized = normalizeLineEndings(rawContent);
  return {
    fileName,
    eolKind,
    currentContent: normalized,
    entries: [
      {
        patchFromPrev: null,
        lineCount: countNormalizedLines(normalized),
        selectionStart: 0,
        selectionEnd: 0,
        selectionDirection: 'none',
        scrollTop: 0,
        scrollLeft: 0,
      },
    ],
    index: 0,
    lastEditAt: 0,
    lastEditKind: null,
    lastEditAnchor: 0,
  };
}

function trimHistoryEntries(entries: HistoryEntry[]): HistoryEntry[] {
  if (entries.length <= MAX_HISTORY_ENTRIES) return entries;
  const trimmed = entries.slice(entries.length - MAX_HISTORY_ENTRIES);
  const first = trimmed[0];
  if (first && first.patchFromPrev !== null) {
    trimmed[0] = { ...first, patchFromPrev: null };
  }
  return trimmed;
}

function historyReducer(state: EditorHistoryState, action: HistoryAction): EditorHistoryState {
  switch (action.type) {
    case 'RESET_FOR_FILE':
      return createInitialHistoryState(action.fileName, action.rawContent);

    case 'EXTERNAL_SYNC': {
      const eolKind = detectEolKind(action.rawContent);
      const normalized = normalizeLineEndings(action.rawContent);
      if (normalized === state.currentContent && eolKind === state.eolKind) {
        return state;
      }
      if (normalized === state.currentContent) {
        return { ...state, eolKind };
      }
      const patch = computeDiffPatch(state.currentContent, normalized);
      const base = state.entries.slice(0, state.index + 1);
      const entry: HistoryEntry = {
        patchFromPrev: patch,
        lineCount: countNormalizedLines(normalized),
        selectionStart: patch.start + patch.inserted.length,
        selectionEnd: patch.start + patch.inserted.length,
        selectionDirection: 'none',
        scrollTop: state.entries[state.index]?.scrollTop ?? 0,
        scrollLeft: state.entries[state.index]?.scrollLeft ?? 0,
      };
      const nextEntries = trimHistoryEntries([...base, entry]);
      return {
        ...state,
        eolKind,
        currentContent: normalized,
        entries: nextEntries,
        index: nextEntries.length - 1,
        lastEditAt: 0,
        lastEditKind: null,
        lastEditAnchor: 0,
      };
    }

    case 'COMMIT': {
      if (action.nextContent === state.currentContent) return state;

      const patch = computeDiffPatch(state.currentContent, action.nextContent);
      const isSingleCharInsert =
        patch.removed.length === 0 &&
        codePointCount(patch.inserted) === 1 &&
        patch.inserted !== '\n';
      const isSingleCharDelete =
        patch.inserted.length === 0 &&
        codePointCount(patch.removed) === 1 &&
        patch.removed !== '\n';

      const currentEntry = state.entries[state.index];
      const canCoalesce =
        !action.forceNewEntry &&
        state.index === state.entries.length - 1 &&
        state.index > 0 &&
        currentEntry?.patchFromPrev != null &&
        action.now - state.lastEditAt < COALESCE_WINDOW_MS &&
        ((isSingleCharInsert &&
          state.lastEditKind === 'insert' &&
          patch.start === state.lastEditAnchor) ||
          (isSingleCharDelete &&
            state.lastEditKind === 'delete' &&
            (patch.start + patch.removed.length === state.lastEditAnchor ||
              patch.start === state.lastEditAnchor)));

      if (canCoalesce && currentEntry?.patchFromPrev) {
        const prevContent = applyInversePatch(
          state.currentContent,
          currentEntry.patchFromPrev,
        );
        const mergedPatch = computeDiffPatch(prevContent, action.nextContent);
        const nextEntries = state.entries.slice();
        nextEntries[state.index] = {
          patchFromPrev: mergedPatch,
          lineCount: countNormalizedLines(action.nextContent),
          selectionStart: action.selectionStart,
          selectionEnd: action.selectionEnd,
          selectionDirection: action.selectionDirection,
          scrollTop: action.scrollTop,
          scrollLeft: action.scrollLeft,
        };
        return {
          ...state,
          currentContent: action.nextContent,
          entries: nextEntries,
          lastEditAt: action.now,
          lastEditAnchor: isSingleCharInsert
            ? patch.start + patch.inserted.length
            : patch.start,
        };
      }

      const base = state.entries.slice(0, state.index + 1);
      const nextEntry: HistoryEntry = {
        patchFromPrev: patch,
        lineCount: countNormalizedLines(action.nextContent),
        selectionStart: action.selectionStart,
        selectionEnd: action.selectionEnd,
        selectionDirection: action.selectionDirection,
        scrollTop: action.scrollTop,
        scrollLeft: action.scrollLeft,
      };
      const nextEntries = trimHistoryEntries([...base, nextEntry]);

      return {
        ...state,
        currentContent: action.nextContent,
        entries: nextEntries,
        index: nextEntries.length - 1,
        lastEditAt: isSingleCharInsert || isSingleCharDelete ? action.now : 0,
        lastEditKind: isSingleCharInsert ? 'insert' : isSingleCharDelete ? 'delete' : null,
        lastEditAnchor: isSingleCharInsert
          ? patch.start + patch.inserted.length
          : patch.start,
      };
    }

    case 'STEP_HISTORY': {
      const target = Math.max(0, Math.min(state.entries.length - 1, action.targetIndex));
      if (target === state.index) return state;
      const nextContent = reconstructContent(
        state.currentContent,
        state.entries,
        state.index,
        target,
      );
      return {
        ...state,
        currentContent: nextContent,
        index: target,
        lastEditAt: 0,
        lastEditKind: null,
        lastEditAnchor: 0,
      };
    }
  }
}

function getDownloadMimeType(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  if (dot <= 0) return 'text/plain;charset=utf-8';
  const ext = fileName.slice(dot + 1).toLowerCase();
  return DOWNLOAD_MIME_TYPES[ext] ?? 'text/plain;charset=utf-8';
}

function findNextMatchIndex(matches: FindMatch[], offset: number): number {
  let lo = 0;
  let hi = matches.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((matches[mid]?.start ?? 0) < offset) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo < matches.length ? lo : 0;
}

function findPrevMatchIndex(matches: FindMatch[], offset: number): number {
  let lo = 0;
  let hi = matches.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((matches[mid]?.start ?? 0) < offset) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo > 0 ? lo - 1 : matches.length - 1;
}

function getLineStartOffset(text: string, offset: number): number {
  if (offset <= 0) return 0;
  const idx = text.lastIndexOf('\n', offset - 1);
  return idx === -1 ? 0 : idx + 1;
}

function remapOffsetThroughLines(
  offset: number,
  origStarts: number[],
  origEnds: number[],
  newStarts: number[],
  removedPerLine: number[],
  addedPerLine: number[],
): number {
  for (let i = 0; i < origStarts.length; i += 1) {
    const oStart = origStarts[i]!;
    const oEnd = origEnds[i]!;
    if (offset >= oStart && offset <= oEnd) {
      const col = offset - oStart;
      const removed = removedPerLine[i] ?? 0;
      const added = addedPerLine[i] ?? 0;
      const nextCol = Math.max(0, col - removed + added);
      return (newStarts[i] ?? oStart) + nextCol;
    }
  }
  return offset;
}

function measureOffsetPosition(
  el: HTMLTextAreaElement,
  text: string,
  offset: number,
  wordWrap: boolean,
): { top: number; left: number; lineHeight: number } {
  const cs = window.getComputedStyle(el);
  const lineHeight = Number.parseFloat(cs.lineHeight) || 22;
  const mirror = document.createElement('div');

  try {
    mirror.style.position = 'fixed';
    mirror.style.top = '-9999px';
    mirror.style.left = '-9999px';
    mirror.style.visibility = 'hidden';
    mirror.style.pointerEvents = 'none';
    mirror.style.boxSizing = 'border-box';
    mirror.style.width = `${el.clientWidth}px`;
    mirror.style.paddingTop = cs.paddingTop;
    mirror.style.paddingRight = cs.paddingRight;
    mirror.style.paddingBottom = cs.paddingBottom;
    mirror.style.paddingLeft = cs.paddingLeft;
    mirror.style.border = '0';
    mirror.style.fontFamily = cs.fontFamily;
    mirror.style.fontSize = cs.fontSize;
    mirror.style.fontWeight = cs.fontWeight;
    mirror.style.letterSpacing = cs.letterSpacing;
    mirror.style.lineHeight = cs.lineHeight;
    mirror.style.tabSize = cs.tabSize;
    mirror.style.whiteSpace = wordWrap ? 'pre-wrap' : 'pre';
    mirror.style.overflowWrap = wordWrap ? 'break-word' : 'normal';
    mirror.style.wordBreak = cs.wordBreak;

    const before = text.slice(0, offset);
    mirror.appendChild(document.createTextNode(before));
    const marker = document.createElement('span');
    marker.textContent = text[offset] || ' ';
    mirror.appendChild(marker);
    document.body.appendChild(mirror);

    return {
      top: marker.offsetTop,
      left: marker.offsetLeft,
      lineHeight,
    };
  } finally {
    if (mirror.parentNode) {
      mirror.parentNode.removeChild(mirror);
    }
  }
}

export function CodeEditorPane({
  file,
  settings,
  onChangeContent,
  onDuplicateFile,
  onDeleteFile,
  onRevealInTree,
  onToggleWrap,
  onCloseTab,
  onBack,
  initialViewState,
  onViewStateChange,
}: CodeEditorPaneProps) {
  const initialViewStateRef = useRef(initialViewState);
  initialViewStateRef.current = initialViewState;
  const onViewStateChangeRef = useRef(onViewStateChange);
  onViewStateChangeRef.current = onViewStateChange;
  const safeFontSize = Number.isFinite(settings.fontSize)
    ? Math.min(32, Math.max(10, Math.round(settings.fontSize)))
    : 14;
  const safeIndentSize = Number.isFinite(settings.indentSize)
    ? Math.min(8, Math.max(1, Math.trunc(settings.indentSize)))
    : 2;
  const lineHeightPx = safeFontSize * 1.6;

  const [history, dispatchHistory] = useReducer(
    historyReducer,
    { fileName: file.name, rawContent: file.content },
    (init) => createInitialHistoryState(init.fileName, init.rawContent),
  );

  const latestFileContentRef = useRef(file.content);
  latestFileContentRef.current = file.content;
  const latestFileNameRef = useRef(file.name);
  latestFileNameRef.current = file.name;
  const [cursorPos, setCursorPos] = useState({ line: 1, col: 1 });
  const [showFind, setShowFind] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [activeMatchState, setActiveMatchState] = useState<{
    index: number;
    query: string;
    content: string;
  } | null>(null);
  const [showMenu, setShowMenu] = useState(false);
  const [showHistoryPopover, setShowHistoryPopover] = useState(false);
  const [copiedNotice, setCopiedNotice] = useState<{ text: string; isError?: boolean } | null>(null);
  const [gutterScrollTop, setGutterScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(600);
  const [scrollbarBottomPad, setScrollbarBottomPad] = useState(0);
  const [composingValue, setComposingValue] = useState<string | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const menuPopoverRef = useRef<HTMLDivElement>(null);
  const historyButtonRef = useRef<HTMLButtonElement>(null);
  const historyPopoverRef = useRef<HTMLDivElement>(null);

  const lastCommittedRawRef = useRef(file.content);
  const isComposingRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);
  const copyNonceRef = useRef(0);
  const downloadRevokeTimersRef = useRef<Map<string, number>>(new Map());
  const restoreRafRef = useRef<number | null>(null);
  const pendingRestoreRef = useRef<PendingRestore | null>(null);
  const lastGutterRangeRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 });
  const prevShowFindRef = useRef(false);
  const wasMenuOpenRef = useRef(false);
  const wasHistoryOpenRef = useRef(false);
  const isMountedRef = useRef(true);

  const cancelPendingRestore = useCallback(() => {
    if (restoreRafRef.current !== null) {
      cancelAnimationFrame(restoreRafRef.current);
      restoreRafRef.current = null;
    }
    pendingRestoreRef.current = null;
  }, []);

  useLayoutEffect(() => {
    const rawContent = latestFileContentRef.current;
    setCursorPos({ line: 1, col: 1 });
    setActiveMatchState(null);
    setShowMenu(false);
    setShowHistoryPopover(false);
    setCopiedNotice(null);
    setGutterScrollTop(0);
    setComposingValue(null);
    isComposingRef.current = false;
    lastGutterRangeRef.current = { start: 0, end: 0 };
    lastCommittedRawRef.current = rawContent;
    dispatchHistory({
      type: 'RESET_FOR_FILE',
      fileName: file.name,
      rawContent,
    });
  }, [file.name]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      cancelPendingRestore();
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      for (const [url, timerId] of downloadRevokeTimersRef.current.entries()) {
        window.clearTimeout(timerId);
        URL.revokeObjectURL(url);
      }
      downloadRevokeTimersRef.current.clear();
    };
  }, [cancelPendingRestore]);

  useEffect(() => {
    cancelPendingRestore();
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    copyNonceRef.current += 1;
    const saved = initialViewStateRef.current;
    const targetScroll = saved?.scrollTop ?? 0;
    if (textareaRef.current) {
      textareaRef.current.scrollTop = targetScroll;
      textareaRef.current.scrollLeft = 0;
      if (saved?.cursor) {
        const maxLen = textareaRef.current.value.length;
        const start = Math.max(0, Math.min(maxLen, saved.cursor.start));
        const end = Math.max(start, Math.min(maxLen, saved.cursor.end));
        try {
          textareaRef.current.setSelectionRange(start, end);
        } catch {
        }
      }
    }
    if (gutterRef.current) {
      gutterRef.current.scrollTop = targetScroll;
    }
    if (targetScroll > 0) {
      setGutterScrollTop(targetScroll);
    }
  }, [file.name, cancelPendingRestore]);

  useEffect(() => {
    if (file.name !== history.fileName) return;
    if (isComposingRef.current) return;
    if (file.content !== lastCommittedRawRef.current) {
      lastCommittedRawRef.current = file.content;
      setComposingValue(null);
      dispatchHistory({ type: 'EXTERNAL_SYNC', rawContent: file.content });
    }
  }, [file.name, file.content, history.fileName]);

  const displayContent = composingValue ?? history.currentContent;
  const totalLines = useMemo(() => countNormalizedLines(displayContent), [displayContent]);

  const useVirtualizedGutter = totalLines > VIRTUALIZATION_LINE_THRESHOLD;
  const startLineIdx = useVirtualizedGutter
    ? Math.max(0, Math.floor(gutterScrollTop / lineHeightPx) - VIRTUAL_OVERSCAN_LINES)
    : 0;
  const visibleLineCount = useVirtualizedGutter
    ? Math.ceil(viewportHeight / lineHeightPx) + VIRTUAL_OVERSCAN_LINES * 2
    : totalLines;
  const endLineIdx = Math.min(totalLines, startLineIdx + visibleLineCount);

  useLayoutEffect(() => {
    lastGutterRangeRef.current = { start: startLineIdx, end: endLineIdx };
  }, [startLineIdx, endLineIdx]);

  const syncGutterScroll = useCallback(
    (forceRangeCheck = true) => {
      const el = textareaRef.current;
      if (!el) return;
      const top = el.scrollTop;
      if (gutterRef.current) {
        gutterRef.current.scrollTop = top;
      }
      const nextScrollbarPad = Math.max(0, el.offsetHeight - el.clientHeight);
      setScrollbarBottomPad((prev) => (prev === nextScrollbarPad ? prev : nextScrollbarPad));
      onViewStateChangeRef.current?.(file.name, {
        cursor: {
          start: el.selectionStart ?? 0,
          end: el.selectionEnd ?? el.selectionStart ?? 0,
        },
        scrollTop: top,
      });

      if (totalLines > VIRTUALIZATION_LINE_THRESHOLD) {
        const nextStart = Math.max(
          0,
          Math.floor(top / lineHeightPx) - VIRTUAL_OVERSCAN_LINES,
        );
        const nextVisible =
          Math.ceil((el.clientHeight || viewportHeight) / lineHeightPx) +
          VIRTUAL_OVERSCAN_LINES * 2;
        const nextEnd = Math.min(totalLines, nextStart + nextVisible);

        if (
          !forceRangeCheck ||
          nextStart !== lastGutterRangeRef.current.start ||
          nextEnd !== lastGutterRangeRef.current.end
        ) {
          setGutterScrollTop(top);
        }
      }
    },
    [file.name, lineHeightPx, totalLines, viewportHeight],
  );

  useEffect(() => {
    const updateMetrics = () => {
      const el = textareaRef.current;
      if (!el) return;
      const nextHeight = el.clientHeight || 600;
      const nextScrollbarPad = Math.max(0, el.offsetHeight - el.clientHeight);
      setViewportHeight((prev) => (prev === nextHeight ? prev : nextHeight));
      setScrollbarBottomPad((prev) => (prev === nextScrollbarPad ? prev : nextScrollbarPad));
    };

    updateMetrics();

    if (typeof ResizeObserver !== 'undefined' && textareaRef.current) {
      const ro = new ResizeObserver(updateMetrics);
      ro.observe(textareaRef.current);
      return () => ro.disconnect();
    }

    window.addEventListener('resize', updateMetrics);
    return () => window.removeEventListener('resize', updateMetrics);
  }, []);

  useLayoutEffect(() => {
    if (!settings.wordWrap && textareaRef.current && gutterRef.current) {
      gutterRef.current.scrollTop = textareaRef.current.scrollTop;
      const pad = Math.max(
        0,
        textareaRef.current.offsetHeight - textareaRef.current.clientHeight,
      );
      setScrollbarBottomPad((prev) => (prev === pad ? prev : pad));
    }
  }, [settings.wordWrap, totalLines, safeFontSize]);

  const syncCursor = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    const activeOffset =
      el.selectionDirection === 'backward'
        ? (el.selectionStart ?? 0)
        : (el.selectionEnd ?? el.selectionStart ?? 0);
    const nextPos = computeCursorPosition(el.value, activeOffset);
    setCursorPos((prev) =>
      prev.line === nextPos.line && prev.col === nextPos.col ? prev : nextPos,
    );
    onViewStateChangeRef.current?.(file.name, {
      cursor: {
        start: el.selectionStart ?? 0,
        end: el.selectionEnd ?? el.selectionStart ?? 0,
      },
      scrollTop: el.scrollTop,
    });
  }, [file.name]);

  useEffect(() => {
    if (!pendingRestoreRef.current) {
      syncCursor();
    }
  }, [displayContent, syncCursor]);

  const scheduleRestore = useCallback(
    (restore: PendingRestore) => {
      cancelPendingRestore();
      pendingRestoreRef.current = restore;
      restoreRafRef.current = requestAnimationFrame(() => {
        restoreRafRef.current = null;
        const target = pendingRestoreRef.current;
        pendingRestoreRef.current = null;
        const el = textareaRef.current;
        if (!el || !target) return;

        if (target.focusEditor) {
          el.focus({ preventScroll: true });
        }

        const len = el.value.length;
        const start = Math.max(0, Math.min(len, target.selectionStart));
        const end = Math.max(0, Math.min(len, target.selectionEnd));
        el.setSelectionRange(start, end, target.selectionDirection);
        el.scrollTop = target.scrollTop;
        el.scrollLeft = target.scrollLeft;
        syncGutterScroll(false);
        syncCursor();
      });
    },
    [cancelPendingRestore, syncCursor, syncGutterScroll],
  );

  useEffect(() => {
    if (showFind && !prevShowFindRef.current) {
      const id = requestAnimationFrame(() => {
        findInputRef.current?.focus();
        findInputRef.current?.select();
      });
      prevShowFindRef.current = true;
      return () => cancelAnimationFrame(id);
    }
    prevShowFindRef.current = showFind;
    return undefined;
  }, [showFind]);

  useEffect(() => {
    if (showMenu && !wasMenuOpenRef.current) {
      wasMenuOpenRef.current = true;
      const firstItem = menuPopoverRef.current?.querySelector<HTMLButtonElement>(
        '[role="menuitem"]',
      );
      firstItem?.focus();
    } else if (!showMenu && wasMenuOpenRef.current) {
      wasMenuOpenRef.current = false;
      if (
        menuPopoverRef.current &&
        document.activeElement &&
        menuPopoverRef.current.contains(document.activeElement)
      ) {
        menuButtonRef.current?.focus();
      }
    }
  }, [showMenu]);

  useEffect(() => {
    if (showHistoryPopover && !wasHistoryOpenRef.current) {
      wasHistoryOpenRef.current = true;
      const currentItem =
        historyPopoverRef.current?.querySelector<HTMLButtonElement>('[aria-current="true"]') ??
        historyPopoverRef.current?.querySelector<HTMLButtonElement>('[role="option"]');
      currentItem?.focus();
    } else if (!showHistoryPopover && wasHistoryOpenRef.current) {
      wasHistoryOpenRef.current = false;
      if (
        historyPopoverRef.current &&
        document.activeElement &&
        historyPopoverRef.current.contains(document.activeElement)
      ) {
        historyButtonRef.current?.focus();
      }
    }
  }, [showHistoryPopover]);

  const dismissPopovers = useCallback(() => {
    setShowMenu(false);
    setShowHistoryPopover(false);
  }, []);
  useDismissOnOutsideClick(showMenu || showHistoryPopover, dismissPopovers);

  const commitChange = useCallback(
    (
      nextNormalizedContent: string,
      forceNewEntry: boolean,
      explicitSelection?: { start: number; end: number; direction?: SelectionDir },
    ) => {
      if (nextNormalizedContent === history.currentContent) return;

      const el = textareaRef.current;
      const selectionStart = explicitSelection?.start ?? el?.selectionStart ?? 0;
      const selectionEnd = explicitSelection?.end ?? el?.selectionEnd ?? selectionStart;
      const selectionDirection =
        explicitSelection?.direction ??
        ((el?.selectionDirection as SelectionDir | undefined) ?? 'none');
      const scrollTop = el?.scrollTop ?? 0;
      const scrollLeft = el?.scrollLeft ?? 0;

      const rawNext = restoreLineEndings(nextNormalizedContent, history.eolKind);
      lastCommittedRawRef.current = rawNext;

      dispatchHistory({
        type: 'COMMIT',
        nextContent: nextNormalizedContent,
        forceNewEntry,
        now: performance.now(),
        selectionStart,
        selectionEnd,
        selectionDirection,
        scrollTop,
        scrollLeft,
      });

      onChangeContent(file.name, rawNext);
    },
    [file.name, history.currentContent, history.eolKind, onChangeContent],
  );

  const canUndo = history.index > 0;
  const canRedo = history.index < history.entries.length - 1;

  const jumpToHistoryIndex = useCallback(
    (targetIndex: number) => {
      const clamped = Math.max(0, Math.min(history.entries.length - 1, targetIndex));
      if (clamped === history.index) return;

      const targetContent = reconstructContent(
        history.currentContent,
        history.entries,
        history.index,
        clamped,
      );
      const targetEntry = history.entries[clamped];
      const rawNext = restoreLineEndings(targetContent, history.eolKind);
      lastCommittedRawRef.current = rawNext;

      dispatchHistory({ type: 'STEP_HISTORY', targetIndex: clamped });
      onChangeContent(file.name, rawNext);

      const fallbackScrollTop = textareaRef.current?.scrollTop ?? 0;
      const fallbackScrollLeft = textareaRef.current?.scrollLeft ?? 0;
      scheduleRestore({
        selectionStart: targetEntry?.selectionStart ?? 0,
        selectionEnd: targetEntry?.selectionEnd ?? 0,
        selectionDirection: targetEntry?.selectionDirection ?? 'none',
        scrollTop: targetEntry?.scrollTop ?? fallbackScrollTop,
        scrollLeft: targetEntry?.scrollLeft ?? fallbackScrollLeft,
      });
    },
    [
      file.name,
      history.currentContent,
      history.entries,
      history.eolKind,
      history.index,
      onChangeContent,
      scheduleRestore,
    ],
  );

  const handleUndo = useCallback(() => {
    if (!canUndo) return;
    jumpToHistoryIndex(history.index - 1);
  }, [canUndo, history.index, jumpToHistoryIndex]);

  const handleRedo = useCallback(() => {
    if (!canRedo) return;
    jumpToHistoryIndex(history.index + 1);
  }, [canRedo, history.index, jumpToHistoryIndex]);

  const closeFindBar = useCallback((restoreEditorFocus = true) => {
    setShowFind(false);
    if (restoreEditorFocus) {
      requestAnimationFrame(() => {
        textareaRef.current?.focus({ preventScroll: true });
      });
    }
  }, []);

  const findMatches = useMemo(() => {
    if (!showFind || !findQuery) return [] as FindMatch[];
    const re = new RegExp(escapeRegExp(findQuery), 'giu');
    const results: FindMatch[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(displayContent)) !== null) {
      results.push({ start: m.index, end: m.index + m[0].length });
    }
    return results;
  }, [displayContent, findQuery, showFind]);

  const activeMatchNumber = useMemo(() => {
    if (!showFind || findMatches.length === 0 || !activeMatchState) return 0;
    if (
      activeMatchState.query !== findQuery ||
      activeMatchState.content !== displayContent
    ) {
      return 0;
    }
    if (activeMatchState.index < 0 || activeMatchState.index >= findMatches.length) {
      return 0;
    }
    return activeMatchState.index + 1;
  }, [activeMatchState, displayContent, findMatches.length, findQuery, showFind]);

  const navigateFindMatch = useCallback(
    (direction: 'next' | 'prev') => {
      const el = textareaRef.current;
      if (!el || findMatches.length === 0) {
        setActiveMatchState(null);
        return;
      }

      const targetIndex =
        direction === 'next'
          ? findNextMatchIndex(findMatches, el.selectionEnd ?? 0)
          : findPrevMatchIndex(findMatches, el.selectionStart ?? 0);

      const match = findMatches[targetIndex];
      if (!match) return;

      const measured = measureOffsetPosition(
        el,
        displayContent,
        match.start,
        settings.wordWrap,
      );
      const targetTop = Math.max(0, measured.top - el.clientHeight / 3);
      const targetLeft = settings.wordWrap
        ? 0
        : Math.max(0, measured.left - el.clientWidth / 2);

      el.focus({ preventScroll: true });
      el.setSelectionRange(match.start, match.end, 'forward');
      el.scrollTop = targetTop;
      el.scrollLeft = targetLeft;
      syncGutterScroll(false);

      setActiveMatchState({
        index: targetIndex,
        query: findQuery,
        content: displayContent,
      });

      const nextPos = computeCursorPosition(displayContent, match.end);
      setCursorPos(nextPos);
    },
    [displayContent, findMatches, findQuery, settings.wordWrap, syncGutterScroll],
  );

  const handleContainerKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.nativeEvent.isComposing || e.keyCode === 229 || isComposingRef.current) {
        return;
      }

      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setShowMenu(false);
        setShowHistoryPopover(false);
        if (showFind && document.activeElement !== findInputRef.current) {
          findInputRef.current?.focus();
          findInputRef.current?.select();
        } else {
          setShowFind((v) => !v);
        }
        return;
      }

      if (e.key === 'Escape') {
        if (showMenu) {
          e.preventDefault();
          setShowMenu(false);
          menuButtonRef.current?.focus();
          return;
        }
        if (showHistoryPopover) {
          e.preventDefault();
          setShowHistoryPopover(false);
          historyButtonRef.current?.focus();
          return;
        }
        if (showFind) {
          e.preventDefault();
          closeFindBar(true);
        }
      }
    },
    [closeFindBar, showFind, showHistoryPopover, showMenu],
  );

  const handleTextareaKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.nativeEvent.isComposing || e.keyCode === 229 || isComposingRef.current) {
        return;
      }

      const el = e.currentTarget;
      const start = el.selectionStart ?? 0;
      const end = el.selectionEnd ?? 0;
      const dir = (el.selectionDirection as SelectionDir | undefined) ?? 'none';
      const val = el.value;
      const savedScrollTop = el.scrollTop;
      const savedScrollLeft = el.scrollLeft;

      if (e.key === 'Escape') {
        if (!showMenu && !showHistoryPopover && !showFind) {
          e.preventDefault();
          el.blur();
        }
        return;
      }

      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }

      if (
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        !e.shiftKey &&
        e.key.toLowerCase() === 'y'
      ) {
        e.preventDefault();
        handleRedo();
        return;
      }

      if (e.key === 'Tab' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        cancelPendingRestore();
        const indent = ' '.repeat(safeIndentSize);
        const isMultiLine = val.slice(start, end).includes('\n');

        if (e.shiftKey || isMultiLine) {
          const lineStart = getLineStartOffset(val, start);
          const effectiveEnd = end > start && val[end - 1] === '\n' ? end - 1 : end;
          const lineEndRaw = val.indexOf('\n', effectiveEnd);
          const blockEnd = lineEndRaw === -1 ? val.length : lineEndRaw;
          const block = val.slice(lineStart, blockEnd);
          const blockLines = block.split('\n');

          const origStarts: number[] = [];
          const origEnds: number[] = [];
          const newStarts: number[] = [];
          const removedPerLine: number[] = [];
          const addedPerLine: number[] = [];

          let origCursor = lineStart;
          let newCursor = lineStart;

          const transformed = blockLines.map((ln) => {
            origStarts.push(origCursor);
            origEnds.push(origCursor + ln.length);
            newStarts.push(newCursor);

            let nextLine = ln;
            let removed = 0;
            let added = 0;

            if (e.shiftKey) {
              if (ln.startsWith('\t')) {
                removed = 1;
                nextLine = ln.slice(1);
              } else {
                let columnsRemoved = 0;
                let charIdx = 0;
                while (charIdx < ln.length && columnsRemoved < safeIndentSize) {
                  const ch = ln[charIdx];
                  if (ch === ' ') {
                    columnsRemoved += 1;
                    charIdx += 1;
                  } else if (ch === '\t' && charIdx === 0) {
                    charIdx += 1;
                    break;
                  } else {
                    break;
                  }
                }
                removed = charIdx;
                nextLine = ln.slice(removed);
              }
            } else {
              added = indent.length;
              nextLine = indent + ln;
            }

            removedPerLine.push(removed);
            addedPerLine.push(added);
            origCursor += ln.length + 1;
            newCursor += nextLine.length + 1;
            return nextLine;
          });

          const next = val.slice(0, lineStart) + transformed.join('\n') + val.slice(blockEnd);
          const nextStart = remapOffsetThroughLines(
            start,
            origStarts,
            origEnds,
            newStarts,
            removedPerLine,
            addedPerLine,
          );
          const nextEnd =
            end > start && val[end - 1] === '\n'
              ? remapOffsetThroughLines(
                  end - 1,
                  origStarts,
                  origEnds,
                  newStarts,
                  removedPerLine,
                  addedPerLine,
                ) + 1
              : remapOffsetThroughLines(
                  end,
                  origStarts,
                  origEnds,
                  newStarts,
                  removedPerLine,
                  addedPerLine,
                );

          const clampedEnd = Math.max(nextStart, nextEnd);
          commitChange(next, true, {
            start: nextStart,
            end: clampedEnd,
            direction: dir,
          });
          scheduleRestore({
            selectionStart: nextStart,
            selectionEnd: clampedEnd,
            selectionDirection: dir,
            scrollTop: savedScrollTop,
            scrollLeft: savedScrollLeft,
          });
          return;
        }

        const next = val.slice(0, start) + indent + val.slice(end);
        const nextPos = start + indent.length;
        commitChange(next, true, {
          start: nextPos,
          end: nextPos,
          direction: 'none',
        });
        scheduleRestore({
          selectionStart: nextPos,
          selectionEnd: nextPos,
          selectionDirection: 'none',
          scrollTop: savedScrollTop,
          scrollLeft: savedScrollLeft,
        });
        return;
      }

      if (
        e.key === 'Enter' &&
        !e.shiftKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey
      ) {
        e.preventDefault();
        cancelPendingRestore();
        const lineStart = getLineStartOffset(val, start);
        const currentLineBeforeCaret = val.slice(lineStart, start);
        const indentMatch = currentLineBeforeCaret.match(/^[ \t]*/);
        const leadingIndent = indentMatch ? indentMatch[0] : '';
        const next = val.slice(0, start) + '\n' + leadingIndent + val.slice(end);
        const nextPos = start + 1 + leadingIndent.length;

        commitChange(next, true, {
          start: nextPos,
          end: nextPos,
          direction: 'none',
        });
        scheduleRestore({
          selectionStart: nextPos,
          selectionEnd: nextPos,
          selectionDirection: 'none',
          scrollTop: savedScrollTop,
          scrollLeft: savedScrollLeft,
        });
      }
    },
    [
      cancelPendingRestore,
      commitChange,
      handleRedo,
      handleUndo,
      safeIndentSize,
      scheduleRestore,
      showFind,
      showHistoryPopover,
      showMenu,
    ],
  );

  const handleBeforeInput = useCallback(
    (e: React.FormEvent<HTMLTextAreaElement>) => {
      const nativeEvent = e.nativeEvent as InputEvent;
      if (nativeEvent.inputType === 'historyUndo') {
        e.preventDefault();
        handleUndo();
      } else if (nativeEvent.inputType === 'historyRedo') {
        e.preventDefault();
        handleRedo();
      }
    },
    [handleRedo, handleUndo],
  );

  const handleDownloadFile = useCallback(() => {
    const rawContent = restoreLineEndings(history.currentContent, history.eolKind);
    const blob = new Blob([rawContent], { type: getDownloadMimeType(file.name) });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = file.name;
    anchor.style.display = 'none';

    try {
      document.body.appendChild(anchor);
      anchor.click();
    } finally {
      if (anchor.parentNode) {
        anchor.parentNode.removeChild(anchor);
      }
      const timerId = window.setTimeout(() => {
        URL.revokeObjectURL(url);
        downloadRevokeTimersRef.current.delete(url);
      }, 1500);
      downloadRevokeTimersRef.current.set(url, timerId);
    }
  }, [file.name, history.currentContent, history.eolKind]);

  const showNotice = useCallback((text: string, isError = false) => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    setCopiedNotice({ text, isError });
    copyTimerRef.current = window.setTimeout(() => {
      if (isMountedRef.current) {
        setCopiedNotice(null);
      }
      copyTimerRef.current = null;
    }, 2000);
  }, []);

  const copyText = useCallback(
    async (text: string, label: string) => {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
        showNotice('A vágólap nem érhető el', true);
        return;
      }
      const requestNonce = ++copyNonceRef.current;
      const targetFile = file.name;
      try {
        await navigator.clipboard.writeText(text);
        if (
          !isMountedRef.current ||
          requestNonce !== copyNonceRef.current ||
          targetFile !== latestFileNameRef.current
        ) {
          return;
        }
        showNotice(label, false);
      } catch {
        if (
          !isMountedRef.current ||
          requestNonce !== copyNonceRef.current ||
          targetFile !== latestFileNameRef.current
        ) {
          return;
        }
        showNotice('A vágólapra másolás sikertelen', true);
      }
    },
    [file.name, showNotice],
  );

  const handlePopoverKeyDown = useCallback(
    (
      e: React.KeyboardEvent<HTMLDivElement>,
      itemSelector: string,
      onClose: () => void,
    ) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }

      const items = Array.from(
        e.currentTarget.querySelectorAll<HTMLButtonElement>(itemSelector),
      );
      if (items.length === 0) return;

      const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        const nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % items.length;
        items[nextIdx]?.focus();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        const prevIdx =
          currentIdx < 0 ? items.length - 1 : (currentIdx - 1 + items.length) % items.length;
        items[prevIdx]?.focus();
      } else if (e.key === 'Home') {
        e.preventDefault();
        items[0]?.focus();
      } else if (e.key === 'End') {
        e.preventDefault();
        items[items.length - 1]?.focus();
      }
    },
    [],
  );

  const findCount = findMatches.length;
  const gutterMinWidthCh = Math.max(3, String(totalLines).length + 1);
  const visibleLineCountActual = Math.max(0, endLineIdx - startLineIdx);

  return (
    <div
      ref={containerRef}
      onKeyDown={handleContainerKeyDown}
      className="flex h-full w-full flex-col bg-[var(--ide-bg-editor)] text-[var(--ide-text-primary)]"
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-3 py-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              aria-label="Vissza a szerkesztőből"
              className="flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer shrink-0"
            >
              <SvgIcon d={ICONS.chevronLeft} size={16} />
            </button>
          )}
          <FileTypeGlyph fileName={file.name} size={17} />
          <span className="truncate font-mono text-xs font-semibold" title={file.name}>
            {file.name}
          </span>
          {copiedNotice && (
            <span
              role="status"
              aria-live="polite"
              className={`text-[11px] font-medium whitespace-nowrap ${
                copiedNotice.isError ? 'text-[var(--ide-red)]' : 'text-[var(--ide-green)]'
              }`}
            >
              {copiedNotice.text}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={handleUndo}
            disabled={!canUndo}
            aria-label="Módosítás visszavonása"
            title="Visszavonás (Ctrl/Cmd+Z)"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--ide-text-secondary)] hover:bg-[var(--ide-surface-hover)] disabled:opacity-35 cursor-pointer disabled:cursor-not-allowed"
          >
            <SvgIcon d={ICONS.undo} size={16} />
          </button>
          <button
            type="button"
            onClick={handleRedo}
            disabled={!canRedo}
            aria-label="Módosítás visszaállítása"
            title="Újra (Ctrl/Cmd+Shift+Z)"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--ide-text-secondary)] hover:bg-[var(--ide-surface-hover)] disabled:opacity-35 cursor-pointer disabled:cursor-not-allowed"
          >
            <SvgIcon d={ICONS.redo} size={16} />
          </button>
          <button
            type="button"
            aria-pressed={showFind}
            onClick={() => {
              setShowMenu(false);
              setShowHistoryPopover(false);
              setShowFind((v) => !v);
            }}
            aria-label="Keresés a fájlban"
            title="Keresés a fájlban (Ctrl/Cmd+F)"
            className={`flex h-8 w-8 items-center justify-center rounded-lg cursor-pointer ${
              showFind
                ? 'bg-[var(--ide-surface-active)] text-[var(--ide-accent)]'
                : 'text-[var(--ide-text-secondary)] hover:bg-[var(--ide-surface-hover)]'
            }`}
          >
            <SvgIcon d={ICONS.search} size={16} />
          </button>

          <div className="relative" onClick={(e) => e.stopPropagation()}>
            <button
              ref={menuButtonRef}
              type="button"
              aria-haspopup="menu"
              aria-expanded={showMenu}
              onClick={() => {
                setShowHistoryPopover(false);
                setShowMenu((v) => !v);
              }}
              aria-label="Fájl menü"
              className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--ide-text-secondary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer"
            >
              <SvgIcon d={ICONS.moreVert} size={16} />
            </button>

            {showMenu && (
              <div
                ref={menuPopoverRef}
                role="menu"
                aria-label="Fájlműveletek"
                onKeyDown={(e) =>
                  handlePopoverKeyDown(e, '[role="menuitem"]', () => {
                    setShowMenu(false);
                    menuButtonRef.current?.focus();
                  })
                }
                className="menu-animate absolute right-0 top-9 z-30 w-52 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-1 shadow-xl"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setShowMenu(false);
                    void copyText(file.name, 'Fájlnév másolva');
                  }}
                  className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-xs text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer"
                >
                  <SvgIcon d={ICONS.clipboard} size={14} className="text-[var(--ide-text-muted)]" />
                  Fájlnév másolása
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setShowMenu(false);
                    onDuplicateFile(file.name);
                  }}
                  className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-xs text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer"
                >
                  <SvgIcon d={ICONS.duplicate} size={14} className="text-[var(--ide-text-muted)]" />
                  Fájl duplikálása
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setShowMenu(false);
                    handleDownloadFile();
                  }}
                  className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-xs text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer"
                >
                  <SvgIcon d={ICONS.download} size={14} className="text-[var(--ide-text-muted)]" />
                  Fájl letöltése
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setShowMenu(false);
                    onRevealInTree();
                  }}
                  className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-xs text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer"
                >
                  <SvgIcon d={ICONS.revealInTree} size={14} className="text-[var(--ide-text-muted)]" />
                  Megjelenítés a fájlokban
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setShowMenu(false);
                    onToggleWrap();
                  }}
                  className="flex w-full items-center justify-between rounded-md px-2.5 py-2 text-xs text-[var(--ide-text-primary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer"
                >
                  <span>Sortörés</span>
                  <span className="text-[var(--ide-text-muted)]">
                    {settings.wordWrap ? 'Be' : 'Ki'}
                  </span>
                </button>
                <div className="my-1 border-t border-[var(--ide-border-subtle)]" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setShowMenu(false);
                    onDeleteFile(file.name);
                  }}
                  className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-xs text-[var(--ide-red)] hover:bg-[var(--ide-red-soft)] cursor-pointer"
                >
                  <SvgIcon d={ICONS.trash} size={14} />
                  Fájl törlése
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setShowMenu(false);
                    onCloseTab();
                  }}
                  className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-xs text-[var(--ide-text-secondary)] hover:bg-[var(--ide-surface-hover)] cursor-pointer"
                >
                  <SvgIcon d={ICONS.close} size={14} />
                  Lap bezárása
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {showFind && (
        <div
          role="search"
          aria-label="Keresés a fájlban"
          className="flex flex-wrap items-center gap-2 border-b border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] px-3 py-2 shrink-0"
        >
          <input
            ref={findInputRef}
            type="text"
            value={findQuery}
            onChange={(e) => {
              setFindQuery(e.target.value);
              setActiveMatchState(null);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                navigateFindMatch(e.shiftKey ? 'prev' : 'next');
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                closeFindBar(true);
              }
            }}
            placeholder="Keresés a fájlban..."
            aria-label="Szöveg keresése a fájlban"
            className="h-8 flex-1 min-w-[140px] rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 text-xs text-[var(--ide-text-primary)]"
          />
          <span
            aria-live="polite"
            className="text-xs text-[var(--ide-text-muted)] tabular-nums whitespace-nowrap"
          >
            {activeMatchNumber > 0 && findCount > 0
              ? `${activeMatchNumber} / ${findCount}`
              : `${findCount} találat`}
          </span>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              disabled={findCount === 0}
              onClick={() => navigateFindMatch('prev')}
              aria-label="Előző találat"
              title="Előző találat (Shift+Enter)"
              className="h-8 rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2 text-xs font-medium hover:bg-[var(--ide-surface-hover)] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed whitespace-nowrap"
            >
              Előző
            </button>
            <button
              type="button"
              disabled={findCount === 0}
              onClick={() => navigateFindMatch('next')}
              aria-label="Következő találat"
              title="Következő találat (Enter)"
              className="h-8 rounded-md border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-2.5 text-xs font-medium hover:bg-[var(--ide-surface-hover)] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed whitespace-nowrap"
            >
              Következő
            </button>
            <button
              type="button"
              onClick={() => closeFindBar(true)}
              aria-label="Keresősáv bezárása"
              className="flex h-8 w-8 items-center justify-center rounded-md text-[var(--ide-text-muted)] hover:text-[var(--ide-text-primary)] cursor-pointer shrink-0"
            >
              <SvgIcon d={ICONS.close} size={14} />
            </button>
          </div>
        </div>
      )}

      <div className="relative flex flex-1 min-h-0 overflow-hidden">
        {!settings.wordWrap && (
          <div
            ref={gutterRef}
            aria-hidden="true"
            style={{
              fontSize: `${safeFontSize}px`,
              lineHeight: '1.6',
              minWidth: `${gutterMinWidthCh}ch`,
              paddingBottom: `${12 + scrollbarBottomPad}px`,
            }}
            className="w-auto px-2 shrink-0 overflow-hidden border-r border-[var(--ide-border-subtle)] bg-[var(--ide-bg-primary)] pt-3 text-right font-mono text-[var(--ide-text-muted)] select-none tabular-nums"
          >
            {useVirtualizedGutter && startLineIdx > 0 && (
              <div style={{ height: `${startLineIdx * lineHeightPx}px` }} />
            )}
            {Array.from({ length: visibleLineCountActual }, (_, offset) => {
              const lineNum = startLineIdx + offset + 1;
              return (
                <div
                  key={lineNum}
                  className={
                    cursorPos.line === lineNum
                      ? 'font-semibold text-[var(--ide-text-primary)]'
                      : undefined
                  }
                >
                  {lineNum}
                </div>
              );
            })}
            {useVirtualizedGutter && endLineIdx < totalLines && (
              <div style={{ height: `${(totalLines - endLineIdx) * lineHeightPx}px` }} />
            )}
          </div>
        )}

        <textarea
          ref={textareaRef}
          value={displayContent}
          onBeforeInput={handleBeforeInput}
          onCompositionStart={() => {
            isComposingRef.current = true;
            cancelPendingRestore();
          }}
          onCompositionEnd={(e) => {
            isComposingRef.current = false;
            const nextVal = e.currentTarget.value;
            setComposingValue(null);
            commitChange(nextVal, false);
            syncCursor();
          }}
          onChange={(e) => {
            cancelPendingRestore();
            const nextVal = e.target.value;
            if (isComposingRef.current) {
              setComposingValue(nextVal);
            } else {
              commitChange(nextVal, false);
            }
            syncCursor();
          }}
          onSelect={() => {
            if (!pendingRestoreRef.current) {
              syncCursor();
            }
          }}
          onClick={syncCursor}
          onKeyUp={syncCursor}
          onKeyDown={handleTextareaKeyDown}
          onScroll={() => syncGutterScroll(true)}
          spellCheck={false}
          wrap={settings.wordWrap ? 'soft' : 'off'}
          aria-label={`Kódszerkesztő: ${file.name}. Nyomd meg az Escape billentyűt a fókusz elhagyásához.`}
          style={{
            fontSize: `${safeFontSize}px`,
            lineHeight: '1.6',
            tabSize: safeIndentSize,
          }}
          className={`borderless-focus code-editor-textarea flex-1 h-full w-full overflow-auto bg-transparent p-3 font-mono text-[var(--ide-text-primary)] ${
            settings.wordWrap ? 'whitespace-pre-wrap' : 'whitespace-pre'
          }`}
        />
      </div>

      <div className="relative flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-3 py-1.5 text-[11px] text-[var(--ide-text-muted)] shrink-0">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 min-w-0 tabular-nums">
          <span
            className="max-w-[140px] truncate font-medium text-[var(--ide-text-secondary)]"
            title={file.language}
          >
            {file.language}
          </span>
          <span className="whitespace-nowrap">
            Sor {cursorPos.line}, Oszlop {cursorPos.col}
          </span>
          <span className="whitespace-nowrap">Szóköz: {safeIndentSize}</span>
          <button
            type="button"
            onClick={onToggleWrap}
            className="hover:text-[var(--ide-text-primary)] cursor-pointer whitespace-nowrap"
          >
            Sortörés: {settings.wordWrap ? 'Be' : 'Ki'}
          </button>
        </div>

        <div className="relative shrink-0" onClick={(e) => e.stopPropagation()}>
          <button
            ref={historyButtonRef}
            type="button"
            aria-haspopup="listbox"
            aria-expanded={showHistoryPopover}
            onClick={() => {
              setShowMenu(false);
              setShowHistoryPopover((v) => !v);
            }}
            className="flex items-center gap-1 hover:text-[var(--ide-text-primary)] cursor-pointer whitespace-nowrap tabular-nums"
          >
            <SvgIcon d={ICONS.history} size={12} />
            <span>Előzmények ({history.entries.length})</span>
          </button>

          {showHistoryPopover && (
            <div
              ref={historyPopoverRef}
              role="listbox"
              aria-label="Munkamenet-pillanatképek"
              onKeyDown={(e) =>
                handlePopoverKeyDown(e, '[role="option"]', () => {
                  setShowHistoryPopover(false);
                  historyButtonRef.current?.focus();
                })
              }
              className="menu-animate absolute bottom-7 right-0 z-30 w-56 rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-2 shadow-xl"
            >
              <p className="px-2 py-1 text-[11px] font-semibold text-[var(--ide-text-primary)]">
                Munkamenet-pillanatképek
              </p>
              <div className="max-h-40 overflow-y-auto space-y-1 mt-1">
                {history.entries.map((entry, idx) => {
                  const isCurrent = idx === history.index;
                  return (
                    <button
                      key={idx}
                      type="button"
                      role="option"
                      aria-selected={isCurrent}
                      aria-current={isCurrent ? 'true' : undefined}
                      onClick={() => {
                        setShowHistoryPopover(false);
                        if (!isCurrent) {
                          jumpToHistoryIndex(idx);
                        }
                      }}
                      className={`flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-xs cursor-pointer ${
                        isCurrent
                          ? 'bg-[var(--ide-surface-active)] text-[var(--ide-text-primary)] font-medium'
                          : 'text-[var(--ide-text-secondary)] hover:bg-[var(--ide-surface-hover)]'
                      }`}
                    >
                      <span>Állapot #{idx + 1}</span>
                      <span className="tabular-nums text-[10px] text-[var(--ide-text-muted)]">
                        {entry.lineCount} sor
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
