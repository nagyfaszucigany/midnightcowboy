import { useCallback, useEffect, useRef, useState } from "react";
import { copyTextToClipboard } from "./clipboard";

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
    try {
      const ok = await copyTextToClipboard(getText());
      if (!ok) {
        onError?.(new Error("Nem sikerült a vágólapra másolni."));
        return;
      }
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
