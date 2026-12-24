import { useCallback, useEffect, useRef, useState } from "react";

export function useCopyFeedback(
  getText: () => string,
  options?: {
    timeout?: number;
    onCopy?: () => void;
    onError?: (error: Error) => void;
  }
) {
  const { timeout = 2000, onCopy, onError } = options ?? {};
  const [isCopied, setIsCopied] = useState(false);
  const timeoutRef = useRef<number>(0);

  const copyToClipboard = useCallback(async () => {
    if (typeof window === "undefined" || !navigator?.clipboard?.writeText) {
      onError?.(new Error("Clipboard API not available"));
      return;
    }

    try {
      await navigator.clipboard.writeText(getText());
      window.clearTimeout(timeoutRef.current);
      setIsCopied(true);
      onCopy?.();
      timeoutRef.current = window.setTimeout(() => setIsCopied(false), timeout);
    } catch (error) {
      onError?.(error as Error);
    }
  }, [getText, onCopy, onError, timeout]);

  useEffect(
    () => () => {
      window.clearTimeout(timeoutRef.current);
    },
    []
  );

  return { isCopied, copyToClipboard };
}
