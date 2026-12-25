import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError } from '../api';
import { useAuth } from '../auth';
import { Header } from '../components/Header';
import { Link, navigate } from '../router';

function safeNext(): string {
  const next = new URLSearchParams(location.search).get('next') ?? '/match/demo';
  // Only same-site relative paths: never redirect to another origin.
  return next.startsWith('/') && !next.startsWith('//') ? next : '/match/demo';
}

export function AuthPage({ mode }: { mode: 'login' | 'signup' }) {
  const { login, signup, user } = useAuth();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const next = safeNext();

  useEffect(() => {
    document.title = `${mode === 'login' ? 'Sign in' : 'Create account'} · Krikbuzz Live`;
    heading.current?.focus();
  }, [mode]);

  useEffect(() => {
    if (user) navigate(next, true);
  }, [user, next]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setFieldErrors({});
    try {
      if (mode === 'login') await login(email, password);
      else await signup(name, email, password);
    } catch (err) {
      const e2 = err as ApiError;
      const issues = (e2.body?.issues as Array<{ path: string; message: string }> | undefined) ?? [];
      if (issues.length) setFieldErrors(Object.fromEntries(issues.map((i) => [i.path, i.message])));
      setError(e2.status === 409 ? 'An account with that email already exists. Try signing in.' : issues.length ? 'Please fix the highlighted fields.' : e2.message);
    } finally {
      setBusy(false);
    }
  }

  const field = (id: string) => ({
    'aria-invalid': !!fieldErrors[id],
    'aria-describedby': fieldErrors[id] ? `${id}-error` : undefined,
  });

  return (
    <>
      <Header />
      <main id="main" className="container auth">
        <form className="card auth-card" onSubmit={submit} noValidate>
          <h1 ref={heading} tabIndex={-1}>
            {mode === 'login' ? 'Sign in' : 'Create your fan account'}
          </h1>
          <p className="muted">{mode === 'login' ? 'Welcome back. The game is still on.' : 'Predict overs, chat with fans and climb the leaderboard.'}</p>
          {mode === 'signup' && (
            <div className="field">
              <label htmlFor="name">Display name</label>
              <input id="name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="nickname" maxLength={40} required {...field('name')} />
              {fieldErrors.name && <p id="name-error" className="field-error">{fieldErrors.name}</p>}
            </div>
          )}
          <div className="field">
            <label htmlFor="email">Email</label>
            <input id="email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" required {...field('email')} />
            {fieldErrors.email && <p id="email-error" className="field-error">{fieldErrors.email}</p>}
          </div>
          <div className="field">
            <label htmlFor="password">Password</label>
            <input
              id="password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              minLength={mode === 'signup' ? 8 : undefined}
              required
              {...field('password')}
            />
            {mode === 'signup' && !fieldErrors.password && <p className="muted small">At least 8 characters.</p>}
            {fieldErrors.password && <p id="password-error" className="field-error">{fieldErrors.password}</p>}
          </div>
          {error && (
            <p className="form-msg is-error" role="alert">
              {error}
            </p>
          )}
          <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
            {busy ? 'Please wait…' : mode === 'login' ? 'Sign in' : 'Create account'}
          </button>
          <p className="muted small">
            {mode === 'login' ? (
              <>
                New here? <Link href={`/signup?next=${encodeURIComponent(next)}`}>Create an account</Link>
              </>
            ) : (
              <>
                Already have an account? <Link href={`/login?next=${encodeURIComponent(next)}`}>Sign in</Link>
              </>
            )}
          </p>
        </form>
      </main>
    </>
  );
}
