export interface DeviceRpcRequest {
  requestId: string;
  module: string;
  method: string;
  args: Record<string, unknown>;
}

export interface DeviceOverlayTask {
  requestId: string;
  kind:
    | 'alert'
    | 'confirm'
    | 'prompt'
    | 'picker'
    | 'preview_image'
    | 'preview_video'
    | 'preview_web'
    | 'photos_pick'
    | 'contacts_pick'
    | 'bluetooth_pick'
    | 'share_action'
    | 'motion_permission';
  title: string;
  message?: string;
  defaultValue?: string;
  options?: string[];
  src?: string;
  accept?: string;
  multiple?: boolean;
  sharePayload?: { title?: string; text?: string; url?: string };
  bluetoothOptions?: Record<string, unknown>;
  durationMs?: number;
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
}

const activeUtterances = new Set<SpeechSynthesisUtterance>();

export async function sampleBrowserMotion(durationMs: number): Promise<Record<string, unknown>> {
  const clamped = Math.min(Math.max(Number.isFinite(durationMs) ? durationMs : 500, 100), 10_000);
  const MotionCtor = window.DeviceMotionEvent as
    | (typeof DeviceMotionEvent & { requestPermission?: () => Promise<string> })
    | undefined;
  if (!MotionCtor) {
    throw new Error('A mozgásérzékelő (DeviceMotionEvent) nem támogatott ebben a böngészőben.');
  }
  if (typeof MotionCtor.requestPermission === 'function') {
    const perm = await MotionCtor.requestPermission();
    if (perm !== 'granted') {
      throw new Error('A mozgásérzékelő engedély elutasítva.');
    }
  }
  const OrientCtor = window.DeviceOrientationEvent as
    | (typeof DeviceOrientationEvent & { requestPermission?: () => Promise<string> })
    | undefined;
  if (OrientCtor && typeof OrientCtor.requestPermission === 'function') {
    try {
      await OrientCtor.requestPermission();
    } catch {
    }
  }

  return new Promise<Record<string, unknown>>((resolve) => {
    let lastAccel: Record<string, number | null> | null = null;
    let lastAccelG: Record<string, number | null> | null = null;
    let lastRot: Record<string, number | null> | null = null;
    let lastOrient: Record<string, number | null> | null = null;
    let eventCount = 0;

    const onMotion = (e: DeviceMotionEvent) => {
      eventCount += 1;
      if (e.acceleration) {
        lastAccel = {
          x: e.acceleration.x,
          y: e.acceleration.y,
          z: e.acceleration.z,
        };
      }
      if (e.accelerationIncludingGravity) {
        lastAccelG = {
          x: e.accelerationIncludingGravity.x,
          y: e.accelerationIncludingGravity.y,
          z: e.accelerationIncludingGravity.z,
        };
      }
      if (e.rotationRate) {
        lastRot = {
          alpha: e.rotationRate.alpha,
          beta: e.rotationRate.beta,
          gamma: e.rotationRate.gamma,
        };
      }
    };

    const onOrientation = (e: DeviceOrientationEvent) => {
      lastOrient = {
        alpha: e.alpha,
        beta: e.beta,
        gamma: e.gamma,
      };
    };

    window.addEventListener('devicemotion', onMotion);
    window.addEventListener('deviceorientation', onOrientation);

    window.setTimeout(() => {
      window.removeEventListener('devicemotion', onMotion);
      window.removeEventListener('deviceorientation', onOrientation);
      resolve({
        events: eventCount,
        acceleration: lastAccel,
        accelerationIncludingGravity: lastAccelG,
        rotationRate: lastRot,
        orientation: lastOrient,
      });
    }, clamped);
  });
}

function playWebBeep(frequency: number, durationMs: number): Promise<{ played: boolean }> {
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    throw new Error('A Web Audio API nem támogatott ebben a böngészőben.');
  }
  const freq = Math.min(Math.max(Number.isFinite(frequency) ? frequency : 880, 40), 12_000);
  const dur = Math.min(Math.max(Number.isFinite(durationMs) ? durationMs : 180, 20), 5_000);
  return new Promise((resolve, reject) => {
    try {
      const ctx = new AudioCtx();
      const startOsc = () => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, ctx.currentTime);
        gain.gain.setValueAtTime(0.15, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + dur / 1000);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + dur / 1000);
        osc.onended = () => {
          void ctx.close().catch(() => undefined);
          resolve({ played: true });
        };
      };
      if (ctx.state === 'suspended') {
        void ctx.resume().then(startOsc).catch(reject);
      } else {
        startOsc();
      }
    } catch (err) {
      reject(err instanceof Error ? err : new Error('Hang lejátszása sikertelen.'));
    }
  });
}

export async function executeDeviceRpc(
  req: DeviceRpcRequest,
  openOverlay: (task: Omit<DeviceOverlayTask, 'resolve' | 'reject'>) => Promise<unknown>,
): Promise<unknown> {
  const args = req.args || {};

  if (req.module === 'device' && req.method === 'info') {
    const nav = navigator as Navigator & {
      deviceMemory?: number;
      connection?: { effectiveType?: string; downlink?: number };
    };
    return {
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      language: navigator.language,
      languages: Array.from(navigator.languages ?? []),
      hardwareConcurrency: navigator.hardwareConcurrency ?? null,
      deviceMemoryGb: nav.deviceMemory ?? null,
      maxTouchPoints: navigator.maxTouchPoints ?? 0,
      onLine: navigator.onLine,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      screen: {
        width: window.screen.width,
        height: window.screen.height,
        pixelRatio: window.devicePixelRatio || 1,
      },
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
      },
      network: nav.connection
        ? {
            effectiveType: nav.connection.effectiveType ?? null,
            downlinkMbps: nav.connection.downlink ?? null,
          }
        : null,
    };
  }

  if (req.module === 'clipboard') {
    if (!navigator.clipboard) {
      throw new Error('A böngésző vágólap API nem érhető el ezen a kontextuson.');
    }
    if (req.method === 'get') {
      if (!navigator.clipboard.readText) {
        throw new Error('A vágólap olvasása nem támogatott ebben a böngészőben.');
      }
      return await navigator.clipboard.readText();
    }
    if (req.method === 'set') {
      if (!navigator.clipboard.writeText) {
        throw new Error('A vágólap írása nem támogatott ebben a böngészőben.');
      }
      await navigator.clipboard.writeText(String(args.text ?? ''));
      return { copied: true };
    }
  }

  if (req.module === 'location' && req.method === 'get') {
    if (!navigator.geolocation) {
      throw new Error('A helymeghatározás (Geolocation API) nem támogatott.');
    }
    const enableHighAccuracy = args.enableHighAccuracy !== false;
    const timeoutMs =
      typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)
        ? Math.min(Math.max(args.timeoutMs, 1000), 60_000)
        : 10_000;
    return await new Promise((resolve, reject) => {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          resolve({
            latitude: pos.coords.latitude,
            longitude: pos.coords.longitude,
            accuracy: pos.coords.accuracy,
            altitude: pos.coords.altitude,
            altitudeAccuracy: pos.coords.altitudeAccuracy,
            heading: pos.coords.heading,
            speed: pos.coords.speed,
            timestamp: pos.timestamp,
          });
        },
        (err) => {
          reject(new Error(err.message || 'Helymeghatározási hiba.'));
        },
        { enableHighAccuracy, timeout: timeoutMs },
      );
    });
  }

  if (req.module === 'motion' && req.method === 'sample') {
    const durationMs =
      typeof args.durationMs === 'number' && Number.isFinite(args.durationMs)
        ? args.durationMs
        : 500;
    const MotionCtor = window.DeviceMotionEvent as
      | (typeof DeviceMotionEvent & { requestPermission?: () => Promise<string> })
      | undefined;
    if (MotionCtor && typeof MotionCtor.requestPermission === 'function') {
      return await openOverlay({
        requestId: req.requestId,
        kind: 'motion_permission',
        title: 'Mozgásérzékelő hozzáférés',
        message: 'A Python szkript mozgás- és tájolási adatokat szeretne olvasni az eszközről.',
        durationMs,
      });
    }
    return await sampleBrowserMotion(durationMs);
  }

  if (req.module === 'contacts' && req.method === 'pick') {
    const nav = navigator as Navigator & {
      contacts?: {
        select: (properties: string[], options?: { multiple?: boolean }) => Promise<unknown[]>;
      };
    };
    if (!nav.contacts || typeof nav.contacts.select !== 'function') {
      throw new Error(
        'A Contact Picker API nem támogatott ebben a böngészőben.',
      );
    }
    return await openOverlay({
      requestId: req.requestId,
      kind: 'contacts_pick',
      title: 'Névjegyek kiválasztása',
      message: 'Érintsd meg a gombot a böngésző névjegyválasztójának megnyitásához.',
      multiple: Boolean(args.multiple),
    });
  }

  if (req.module === 'photos' && req.method === 'pick') {
    return await openOverlay({
      requestId: req.requestId,
      kind: 'photos_pick',
      title: 'Fotó vagy videó kiválasztása',
      message: 'Válassz fájlt az eszköz fotókönyvtárából vagy kamerájából.',
      multiple: Boolean(args.multiple),
      accept: typeof args.accept === 'string' && args.accept ? args.accept : 'image/*,video/*',
    });
  }

  if (req.module === 'sound') {
    if (req.method === 'beep') {
      const freq = typeof args.frequency === 'number' ? args.frequency : 880;
      const dur = typeof args.durationMs === 'number' ? args.durationMs : 180;
      return await playWebBeep(freq, dur);
    }
    if (req.method === 'speak') {
      if (!('speechSynthesis' in window)) {
        throw new Error('A beszédszintetizátor (speechSynthesis) nem támogatott.');
      }
      const text = String(args.text ?? '');
      const lang = typeof args.lang === 'string' && args.lang ? args.lang : 'hu-HU';
      if (!text.trim()) {
        return { spoken: false };
      }
      return await new Promise((resolve) => {
        const utter = new SpeechSynthesisUtterance(text);
        utter.lang = lang;
        activeUtterances.add(utter);
        let settled = false;
        let fallbackTimer: number | null = null;
        const finish = (spoken: boolean) => {
          if (settled) return;
          settled = true;
          if (fallbackTimer !== null) {
            window.clearTimeout(fallbackTimer);
            fallbackTimer = null;
          }
          utter.onend = null;
          utter.onerror = null;
          activeUtterances.delete(utter);
          resolve({ spoken });
        };
        const timeoutMs = Math.min(60_000, Math.max(5_000, text.length * 200));
        fallbackTimer = window.setTimeout(() => finish(false), timeoutMs);
        utter.onend = () => finish(true);
        utter.onerror = () => finish(false);
        window.speechSynthesis.speak(utter);
      });
    }
  }

  if (req.module === 'notifications' && req.method === 'send') {
    if (typeof Notification === 'undefined') {
      throw new Error('A böngésző értesítések (Notification API) nem érhetők el.');
    }
    let perm = Notification.permission;
    if (perm === 'default') {
      perm = await Notification.requestPermission();
    }
    if (perm !== 'granted') {
      throw new Error('Az értesítési engedély nincs megadva.');
    }
    new Notification(String(args.title || 'Értesítés'), {
      body: typeof args.body === 'string' ? args.body : '',
    });
    return { sent: true };
  }

  if (req.module === 'share') {
    if (typeof navigator.share !== 'function') {
      throw new Error('A natív megosztási lap (navigator.share) nem támogatott ebben a böngészőben.');
    }
    const sharePayload = {
      title: typeof args.title === 'string' && args.title ? args.title : undefined,
      text: typeof args.text === 'string' && args.text ? args.text : undefined,
      url: typeof args.url === 'string' && args.url ? args.url : undefined,
    };
    try {
      await navigator.share(sharePayload);
      return { shared: true };
    } catch (err) {
      if (err instanceof DOMException && err.name === 'NotAllowedError') {
        return await openOverlay({
          requestId: req.requestId,
          kind: 'share_action',
          title: 'Megosztás az eszközön',
          message: 'Koppints a Megosztás gombra az eszköz megosztási menüjének megnyitásához.',
          sharePayload,
        });
      }
      throw err instanceof Error ? err : new Error('A megosztás megszakadt.');
    }
  }

  if (req.module === 'bluetooth' && req.method === 'request_device') {
    const nav = navigator as Navigator & {
      bluetooth?: {
        requestDevice: (opts: Record<string, unknown>) => Promise<{ id: string; name?: string }>;
      };
    };
    if (!nav.bluetooth || typeof nav.bluetooth.requestDevice !== 'function') {
      throw new Error('A Web Bluetooth API nem támogatott ebben a böngészőben.');
    }
    return await openOverlay({
      requestId: req.requestId,
      kind: 'bluetooth_pick',
      title: 'Bluetooth eszköz párosítása',
      message: 'Érintsd meg a Keresés gombot egy Bluetooth eszköz kiválasztásához.',
      bluetoothOptions: args,
    });
  }

  if (req.module === 'dialogs') {
    const title = String(args.title ?? 'Üzenet');
    const message = String(args.message ?? '');
    if (req.method === 'alert') {
      return await openOverlay({
        requestId: req.requestId,
        kind: 'alert',
        title,
        message,
      });
    }
    if (req.method === 'confirm') {
      return await openOverlay({
        requestId: req.requestId,
        kind: 'confirm',
        title,
        message,
      });
    }
    if (req.method === 'prompt') {
      return await openOverlay({
        requestId: req.requestId,
        kind: 'prompt',
        title,
        message,
        defaultValue: String(args.defaultValue ?? ''),
      });
    }
    if (req.method === 'picker') {
      const options = Array.isArray(args.options) ? args.options.map((x) => String(x)) : [];
      return await openOverlay({
        requestId: req.requestId,
        kind: 'picker',
        title,
        message,
        options,
      });
    }
  }

  if (req.module === 'preview') {
    const title = String(args.title ?? 'Előnézet');
    if (req.method === 'image') {
      return await openOverlay({
        requestId: req.requestId,
        kind: 'preview_image',
        title,
        src: String(args.src ?? ''),
      });
    }
    if (req.method === 'video') {
      return await openOverlay({
        requestId: req.requestId,
        kind: 'preview_video',
        title,
        src: String(args.src ?? ''),
      });
    }
    if (req.method === 'web') {
      return await openOverlay({
        requestId: req.requestId,
        kind: 'preview_web',
        title,
        src: String(args.url ?? ''),
      });
    }
  }

  throw new Error(`Ismeretlen eszköz-híd művelet: ${req.module}.${req.method}`);
}
