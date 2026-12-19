import { useState, type FormEvent } from 'react';
import { Lock, Server, ShieldCheck } from 'lucide-react';
import { apiFetch } from '../api';

interface LoginViewProps {
  onSuccess: (username: string) => void;
  dryRun?: boolean;
}

export function LoginView({ onSuccess, dryRun }: LoginViewProps) {
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await apiFetch<{ ok: boolean; username: string }>('/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      });
      onSuccess(res.username);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error al iniciar sesion');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="login-page">
      <form className="login-card stack" onSubmit={handleSubmit}>
        <div className="flex-row" style={{ gap: 12, marginBottom: 4 }}>
          <div className="brand-icon">
            <Server size={18} />
          </div>
          <div>
            <div style={{ fontWeight: 700, fontSize: 18 }}>CraftOps Panel</div>
            <div className="dim">Administracion Minecraft Cross-Play · systemd</div>
          </div>
        </div>

        {dryRun && (
          <div className="banner banner-warn" style={{ fontSize: 12 }}>
            <span>Modo <strong>DRY-RUN</strong> activo: todas las acciones destructivas se simulan en sandbox seguro.</span>
          </div>
        )}

        {error && (
          <div className="banner banner-err" style={{ fontSize: 12.5 }}>
            <span>{error}</span>
          </div>
        )}

        <div className="stack-sm">
          <label className="dim" htmlFor="login-user">Usuario</label>
          <input
            id="login-user"
            className="input"
            type="text"
            autoComplete="username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            required
          />
        </div>

        <div className="stack-sm">
          <label className="dim" htmlFor="login-pass">Contrasena</label>
          <input
            id="login-pass"
            className="input"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </div>

        <button className="btn btn-primary" type="submit" disabled={loading} style={{ width: '100%', padding: '10px 14px' }}>
          <Lock size={15} />
          {loading ? 'Verificando...' : 'Entrar al panel'}
        </button>

        <div className="dim flex-row" style={{ justifyContent: 'center', fontSize: 11.5, paddingTop: 4 }}>
          <ShieldCheck size={13} color="#34d399" />
          <span>Sesion HttpOnly + rate limiting + allowlist execFile</span>
        </div>
      </form>
    </div>
  );
}
