import { useAuth } from '../auth';
import type { ConnectionStatus } from '../live';
import { Link, navigate } from '../router';

const STATUS: Record<ConnectionStatus, { label: string; cls: string }> = {
  connecting: { label: 'Connecting…', cls: 'conn-wait' },
  live: { label: 'Live', cls: 'conn-live' },
  reconnecting: { label: 'Reconnecting…', cls: 'conn-wait' },
  offline: { label: 'Offline', cls: 'conn-off' },
};

export function Header({ connection, watching }: { connection?: ConnectionStatus; watching?: number }) {
  const { user, logout } = useAuth();
  const here = location.pathname;
  return (
    <header className="topbar">
      <Link href="/" className="brand" aria-label="Krikbuzz Live home">
        <span className="brand-ball" aria-hidden="true" />
        <span>
          Krikbuzz <span className="brand-live">Live</span>
        </span>
      </Link>
      <div className="topbar-right">
        {connection && (
          <span className={`conn ${STATUS[connection].cls}`} role="status" aria-live="polite">
            <span className="conn-dot" aria-hidden="true" />
            {STATUS[connection].label}
            {connection === 'live' && watching ? <span className="conn-watch"> · {watching.toLocaleString()} watching</span> : null}
          </span>
        )}
        {user ? (
          <span className="user">
            <span className="user-name" title={user.email}>
              {user.name}
              {user.role === 'admin' && <span className="pill">admin</span>}
            </span>
            <button
              type="button"
              className="btn btn-small btn-ghost"
              onClick={() => {
                logout();
                navigate(here);
              }}
            >
              Sign out
            </button>
          </span>
        ) : (
          <Link href={`/login?next=${encodeURIComponent(here)}`} className="btn btn-small">
            Sign in
          </Link>
        )}
      </div>
    </header>
  );
}
