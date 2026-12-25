import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, ApiError, setAuthToken } from './api';
import type { User } from './types';

interface AuthState {
  user: User | null;
  token: string | null;
  ready: boolean;
  login(email: string, password: string): Promise<void>;
  signup(name: string, email: string, password: string): Promise<void>;
  logout(): void;
}

const AuthContext = createContext<AuthState | null>(null);
const STORAGE_KEY = 'kb.auth';

function readStored(): { token: string; user: User } | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as { token: string; user: User }) : null;
  } catch {
    return null;
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const stored = readStored();
  const [token, setToken] = useState<string | null>(stored?.token ?? null);
  const [user, setUser] = useState<User | null>(stored?.user ?? null);
  const [ready, setReady] = useState(!stored);
  setAuthToken(token);

  const save = useCallback((t: string | null, u: User | null) => {
    setAuthToken(t);
    setToken(t);
    setUser(u);
    if (t && u) localStorage.setItem(STORAGE_KEY, JSON.stringify({ token: t, user: u }));
    else localStorage.removeItem(STORAGE_KEY);
  }, []);

  // Validate a stored session once; an expired token signs the fan out cleanly.
  useEffect(() => {
    if (!stored) return;
    api<{ user: User }>('/api/auth/me')
      .then((r) => save(stored.token, r.user))
      .catch((err) => {
        if (err instanceof ApiError && err.status === 401) save(null, null);
      })
      .finally(() => setReady(true));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const value = useMemo<AuthState>(
    () => ({
      user,
      token,
      ready,
      async login(email, password) {
        const r = await api<{ token: string; user: User }>('/api/auth/login', { method: 'POST', body: { email, password } });
        save(r.token, r.user);
      },
      async signup(name, email, password) {
        const r = await api<{ token: string; user: User }>('/api/auth/signup', { method: 'POST', body: { name, email, password } });
        save(r.token, r.user);
      },
      logout() {
        save(null, null);
      },
    }),
    [user, token, ready, save],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
