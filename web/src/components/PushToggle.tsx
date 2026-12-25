import { useEffect, useState } from 'react';
import { api } from '../api';

type PushState = 'unsupported' | 'loading' | 'off' | 'on' | 'denied' | 'busy';

function urlBase64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

/** Web Push wicket alerts (bonus). On iPhone this works once the app is added to the home screen. */
export function PushToggle({ matchId }: { matchId: string }) {
  const [state, setState] = useState<PushState>(supported() ? 'loading' : 'unsupported');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!supported()) return;
    if (Notification.permission === 'denied') {
      setState('denied');
      return;
    }
    navigator.serviceWorker.ready
      .then((reg) => reg.pushManager.getSubscription())
      .then((sub) => setState(sub ? 'on' : 'off'))
      .catch(() => setState('off'));
  }, []);

  async function toggle() {
    setError(null);
    setState('busy');
    try {
      const reg = await navigator.serviceWorker.ready;
      const existing = await reg.pushManager.getSubscription();
      if (existing) {
        await api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: existing.endpoint } }).catch(() => undefined);
        await existing.unsubscribe();
        setState('off');
        return;
      }
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        setState(permission === 'denied' ? 'denied' : 'off');
        return;
      }
      const { publicKey } = await api<{ publicKey: string }>('/api/push/public-key');
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(publicKey) });
      await api('/api/push/subscribe', { method: 'POST', body: { matchId, subscription: sub.toJSON() } });
      setState('on');
    } catch (err) {
      setError((err as Error).message);
      setState('off');
    }
  }

  if (state === 'unsupported') return null;
  return (
    <div className="push-toggle">
      <button
        type="button"
        className={`btn btn-small${state === 'on' ? ' is-on' : ''}`}
        onClick={() => void toggle()}
        disabled={state === 'busy' || state === 'loading' || state === 'denied'}
        aria-pressed={state === 'on'}
      >
        <span aria-hidden="true">{state === 'on' ? '🔔' : '🔕'} </span>
        {state === 'denied' ? 'Alerts blocked in browser' : state === 'on' ? 'Wicket alerts on' : 'Wicket alerts'}
      </button>
      {error && (
        <span className="form-msg is-error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
