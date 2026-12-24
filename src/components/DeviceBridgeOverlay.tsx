import { useEffect, useRef, useState } from 'react';
import { sampleBrowserMotion, type DeviceOverlayTask } from '../lib/deviceBridgeClient';
import { ICONS, SvgIcon } from './Icons';

interface DeviceBridgeOverlayProps {
  task: DeviceOverlayTask | null;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(new Error(`Nem sikerült beolvasni a fájlt: ${file.name}`));
    reader.readAsDataURL(file);
  });
}

export function DeviceBridgeOverlay({ task }: DeviceBridgeOverlayProps) {
  const [promptValue, setPromptValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState('');
  const photoInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (photoInputRef.current) {
      photoInputRef.current.value = '';
    }
    if (!task) return;
    setPromptValue(task.defaultValue ?? '');
    setBusy(false);
    setLocalError('');
  }, [task]);

  if (!task) return null;

  const isFullscreenPreview =
    task.kind === 'preview_image' ||
    task.kind === 'preview_video' ||
    task.kind === 'preview_web';

  if (isFullscreenPreview) {
    return (
      <div
        role="dialog"
        aria-modal="true"
        aria-label={task.title}
        className="fixed inset-0 z-50 flex flex-col bg-black/95 text-white"
      >
        <div className="flex items-center justify-between border-b border-white/15 px-4 py-3 shrink-0">
          <h2 className="truncate text-sm font-semibold">{task.title}</h2>
          <button
            type="button"
            onClick={() => task.resolve({ closed: true })}
            className="flex h-8 items-center gap-1.5 rounded-lg bg-white/15 px-3 text-xs font-medium text-white hover:bg-white/25 cursor-pointer"
          >
            <SvgIcon d={ICONS.close} size={14} />
            <span>Bezárás</span>
          </button>
        </div>

        <div className="flex flex-1 min-h-0 items-center justify-center p-4 overflow-auto">
          {task.kind === 'preview_image' && task.src && (
            <img
              src={task.src}
              alt={task.title}
              className="max-h-full max-w-full rounded-lg object-contain"
            />
          )}
          {task.kind === 'preview_video' && task.src && (
            <video
              src={task.src}
              controls
              autoPlay
              playsInline
              className="max-h-full max-w-full rounded-lg"
            />
          )}
          {task.kind === 'preview_web' && task.src && (
            <iframe
              src={task.src}
              title={task.title}
              className="h-full w-full rounded-lg border border-white/20 bg-white"
            />
          )}
        </div>
      </div>
    );
  }

  const handlePhotoChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = e.target.files;
    if (!fileList || fileList.length === 0) {
      task.resolve(task.multiple ? [] : null);
      return;
    }
    setBusy(true);
    setLocalError('');
    try {
      const results = [];
      for (const file of Array.from(fileList).slice(0, 10)) {
        const dataUrl = await readFileAsDataUrl(file);
        results.push({
          name: file.name,
          type: file.type,
          size: file.size,
          dataUrl,
        });
      }
      task.resolve(task.multiple ? results : results[0] ?? null);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Fájlbeolvasási hiba.');
      setBusy(false);
    }
  };

  const handleMotionTrigger = async () => {
    setBusy(true);
    setLocalError('');
    try {
      const data = await sampleBrowserMotion(task.durationMs ?? 500);
      task.resolve(data);
    } catch (err) {
      task.reject(err instanceof Error ? err : new Error('Mozgásérzékelő hiba.'));
    }
  };

  const handleContactsTrigger = async () => {
    setBusy(true);
    setLocalError('');
    try {
      const nav = navigator as Navigator & {
        contacts?: {
          select: (properties: string[], options?: { multiple?: boolean }) => Promise<unknown[]>;
        };
      };
      if (!nav.contacts) {
        throw new Error('A Contact Picker API nem támogatott ebben a böngészőben.');
      }
      const selected = await nav.contacts.select(['name', 'email', 'tel'], {
        multiple: Boolean(task.multiple),
      });
      task.resolve(selected);
    } catch (err) {
      task.reject(err instanceof Error ? err : new Error('Névjegy-kiválasztás sikertelen.'));
    }
  };

  const handleBluetoothTrigger = async () => {
    setBusy(true);
    setLocalError('');
    try {
      const nav = navigator as Navigator & {
        bluetooth?: {
          requestDevice: (opts: Record<string, unknown>) => Promise<{ id: string; name?: string }>;
        };
      };
      if (!nav.bluetooth) {
        throw new Error('A Web Bluetooth API nem támogatott ebben a böngészőben.');
      }
      const opts = task.bluetoothOptions ?? {};
      const btReq: Record<string, unknown> = {};
      if (Array.isArray(opts.filters) && opts.filters.length > 0) {
        btReq.filters = opts.filters;
      } else {
        btReq.acceptAllDevices = true;
      }
      if (Array.isArray(opts.optionalServices) && opts.optionalServices.length > 0) {
        btReq.optionalServices = opts.optionalServices;
      }
      const dev = await nav.bluetooth.requestDevice(btReq);
      task.resolve({ id: dev.id, name: dev.name ?? null });
    } catch (err) {
      task.reject(err instanceof Error ? err : new Error('Bluetooth eszköz-kiválasztás megszakadt.'));
    }
  };

  const handleShareTrigger = async () => {
    setBusy(true);
    setLocalError('');
    try {
      await navigator.share(task.sharePayload ?? {});
      task.resolve({ shared: true });
    } catch (err) {
      task.reject(err instanceof Error ? err : new Error('A megosztás sikertelen.'));
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={task.title}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-[2px]"
    >
      <div className="w-full max-w-md rounded-2xl border border-[var(--ide-border)] bg-[var(--ide-bg-secondary)] p-5 text-[var(--ide-text-primary)] shadow-2xl space-y-4">
        <div className="flex items-start justify-between gap-2">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ide-accent)]">
              Python Eszköz-híd
            </p>
            <h2 className="mt-0.5 text-base font-semibold">{task.title}</h2>
          </div>
          <button
            type="button"
            aria-label="Mégse"
            onClick={() => {
              if (task.kind === 'alert') task.resolve(true);
              else if (task.kind === 'confirm') task.resolve(false);
              else if (task.kind === 'prompt' || task.kind === 'picker') task.resolve(null);
              else task.reject(new Error('A felhasználó megszakította a műveletet.'));
            }}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--ide-text-muted)] hover:bg-[var(--ide-surface-hover)] cursor-pointer"
          >
            <SvgIcon d={ICONS.close} size={15} />
          </button>
        </div>

        {task.message && (
          <p className="text-xs leading-relaxed text-[var(--ide-text-secondary)] whitespace-pre-wrap">
            {task.message}
          </p>
        )}

        {localError && (
          <p role="alert" className="text-xs text-[var(--ide-red)]">
            {localError}
          </p>
        )}

        {task.kind === 'prompt' && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              task.resolve(promptValue);
            }}
            className="space-y-3"
          >
            <input
              type="text"
              autoFocus
              value={promptValue}
              onChange={(e) => setPromptValue(e.target.value)}
              className="h-10 w-full rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-3 text-sm text-[var(--ide-text-primary)]"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => task.resolve(null)}
                className="h-9 rounded-lg border border-[var(--ide-border)] px-3 text-xs font-medium cursor-pointer"
              >
                Mégse
              </button>
              <button
                type="submit"
                className="h-9 rounded-lg bg-[var(--ide-accent)] px-4 text-xs font-semibold text-white cursor-pointer"
              >
                Küldés
              </button>
            </div>
          </form>
        )}

        {task.kind === 'picker' && (
          <div className="max-h-64 overflow-y-auto space-y-1.5">
            {(task.options ?? []).map((opt, idx) => (
              <button
                key={`${idx}-${opt}`}
                type="button"
                onClick={() => task.resolve(opt)}
                className="flex w-full items-center justify-between rounded-lg border border-[var(--ide-border)] bg-[var(--ide-bg-primary)] px-3 py-2.5 text-left text-xs font-medium hover:border-[var(--ide-accent)] hover:bg-[var(--ide-surface-hover)] cursor-pointer"
              >
                <span>{opt}</span>
                <SvgIcon d={ICONS.chevronRight} size={14} className="text-[var(--ide-text-muted)]" />
              </button>
            ))}
            <div className="pt-1 flex justify-end">
              <button
                type="button"
                onClick={() => task.resolve(null)}
                className="h-8 rounded-lg border border-[var(--ide-border)] px-3 text-xs cursor-pointer"
              >
                Mégse
              </button>
            </div>
          </div>
        )}

        {task.kind === 'alert' && (
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => task.resolve(true)}
              className="h-9 rounded-lg bg-[var(--ide-accent)] px-4 text-xs font-semibold text-white cursor-pointer"
            >
              Rendben
            </button>
          </div>
        )}

        {task.kind === 'confirm' && (
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => task.resolve(false)}
              className="h-9 rounded-lg border border-[var(--ide-border)] px-3 text-xs font-medium cursor-pointer"
            >
              Mégse
            </button>
            <button
              type="button"
              onClick={() => task.resolve(true)}
              className="h-9 rounded-lg bg-[var(--ide-accent)] px-4 text-xs font-semibold text-white cursor-pointer"
            >
              Megerősítés
            </button>
          </div>
        )}

        {task.kind === 'photos_pick' && (
          <div className="space-y-3">
            <input
              ref={photoInputRef}
              type="file"
              accept={task.accept || 'image/*,video/*'}
              multiple={Boolean(task.multiple)}
              onChange={(e) => void handlePhotoChange(e)}
              className="hidden"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => task.resolve(task.multiple ? [] : null)}
                className="h-9 rounded-lg border border-[var(--ide-border)] px-3 text-xs font-medium cursor-pointer"
              >
                Mégse
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => photoInputRef.current?.click()}
                className="h-9 rounded-lg bg-[var(--ide-accent)] px-4 text-xs font-semibold text-white cursor-pointer disabled:opacity-60"
              >
                {busy ? 'Feldolgozás...' : 'Fotó / Videó tallózása'}
              </button>
            </div>
          </div>
        )}

        {task.kind === 'motion_permission' && (
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => task.reject(new Error('Mozgásérzékelő hozzáférés megtagadva.'))}
              className="h-9 rounded-lg border border-[var(--ide-border)] px-3 text-xs font-medium cursor-pointer"
            >
              Elutasítás
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleMotionTrigger()}
              className="h-9 rounded-lg bg-[var(--ide-accent)] px-4 text-xs font-semibold text-white cursor-pointer disabled:opacity-60"
            >
              {busy ? 'Mintavételezés...' : 'Engedélyezés és mérés'}
            </button>
          </div>
        )}

        {task.kind === 'contacts_pick' && (
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => task.reject(new Error('Névjegy-kiválasztás megszakítva.'))}
              className="h-9 rounded-lg border border-[var(--ide-border)] px-3 text-xs font-medium cursor-pointer"
            >
              Mégse
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleContactsTrigger()}
              className="h-9 rounded-lg bg-[var(--ide-accent)] px-4 text-xs font-semibold text-white cursor-pointer disabled:opacity-60"
            >
              {busy ? 'Megnyitás...' : 'Névjegyek megnyitása'}
            </button>
          </div>
        )}

        {task.kind === 'bluetooth_pick' && (
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => task.reject(new Error('Bluetooth választás megszakítva.'))}
              className="h-9 rounded-lg border border-[var(--ide-border)] px-3 text-xs font-medium cursor-pointer"
            >
              Mégse
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleBluetoothTrigger()}
              className="h-9 rounded-lg bg-[var(--ide-accent)] px-4 text-xs font-semibold text-white cursor-pointer disabled:opacity-60"
            >
              {busy ? 'Keresés...' : 'Bluetooth eszköz keresése'}
            </button>
          </div>
        )}

        {task.kind === 'share_action' && (
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => task.reject(new Error('Megosztás megszakítva.'))}
              className="h-9 rounded-lg border border-[var(--ide-border)] px-3 text-xs font-medium cursor-pointer"
            >
              Mégse
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleShareTrigger()}
              className="h-9 rounded-lg bg-[var(--ide-accent)] px-4 text-xs font-semibold text-white cursor-pointer disabled:opacity-60"
            >
              {busy ? 'Megosztás...' : 'Megosztási lap megnyitása'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
