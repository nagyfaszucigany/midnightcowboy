interface ToggleProps {
  isOn: boolean;
  onToggle: () => void;
  ariaLabel?: string;
}

export function Toggle({ isOn, onToggle, ariaLabel }: ToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={isOn}
      aria-label={ariaLabel}
      onClick={onToggle}
      className={`relative inline-flex h-7 w-12 shrink-0 cursor-pointer items-center rounded-full border transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ide-accent)] ${
        isOn
          ? 'border-transparent bg-[var(--ide-green)]'
          : 'border-[var(--ide-border)] bg-[var(--ide-bg-tertiary)]'
      }`}
    >
      <span
        className={`pointer-events-none inline-block h-5.5 w-5.5 rounded-full bg-white shadow-[0_2px_6px_rgba(0,0,0,0.35)] transition-transform duration-200 ${
          isOn ? 'translate-x-[22px]' : 'translate-x-[2px]'
        }`}
      />
    </button>
  );
}
