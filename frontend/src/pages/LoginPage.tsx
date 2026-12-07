import { useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../features/auth/AuthContext';
import AuthLayout, { AuthField, AuthError, AuthSubmit, authInputCls } from '../features/auth/AuthLayout';

export default function LoginPage() {
  const { login } = useAuth();
  const navigate = useNavigate();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      await login(email, password);
      navigate('/dashboard');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Login failed');
    } finally {
      setLoading(false);
    }
  }

  return (
    <AuthLayout
      title="Log in to CloudOne"
      subtitle="Welcome back."
      footer={<>Don't have an account? <Link to="/register" className="text-white hover:underline">Sign up</Link></>}
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        <AuthError message={error} />
        <AuthField id="email" label="Email">
          <input id="email" type="email" value={email} onChange={(e) => setEmail(e.target.value)}
            required autoComplete="email" autoFocus placeholder="you@example.com" className={authInputCls} />
        </AuthField>
        <AuthField id="password" label="Password">
          <input id="password" type="password" value={password} onChange={(e) => setPassword(e.target.value)}
            required autoComplete="current-password" className={authInputCls} />
        </AuthField>
        <AuthSubmit loading={loading} label="Log in" loadingLabel="Logging in…" />
      </form>
    </AuthLayout>
  );
}
