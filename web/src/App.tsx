import { AuthProvider } from './auth';
import { AuthPage } from './pages/AuthPage';
import { Home } from './pages/Home';
import { MatchCentre } from './pages/MatchCentre';
import { Link, usePath } from './router';
import { Empty } from './components/States';

function Routes() {
  const path = usePath().split('?')[0] ?? '/';
  const match = path.match(/^\/match\/([\w-]+)\/?$/);
  if (match) return <MatchCentre key={match[1]} matchId={match[1]!} />;
  if (path === '/login') return <AuthPage mode="login" />;
  if (path === '/signup') return <AuthPage mode="signup" />;
  if (path === '/' || path === '') return <Home />;
  return (
    <main id="main" className="container">
      <Empty title="Page not found" icon="🧭">
        <Link href="/">Go to the live matches</Link>
      </Empty>
    </main>
  );
}

export function App() {
  return (
    <AuthProvider>
      <a href="#main" className="skip-link">
        Skip to content
      </a>
      <Routes />
    </AuthProvider>
  );
}
