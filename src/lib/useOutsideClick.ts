import { useEffect } from 'react';

export function useDismissOnOutsideClick(
  isOpen: boolean,
  onDismiss: () => void,
): void {
  useEffect(() => {
    if (!isOpen) return;
    const handleClick = () => onDismiss();
    document.addEventListener('click', handleClick);
    return () => document.removeEventListener('click', handleClick);
  }, [isOpen, onDismiss]);
}
