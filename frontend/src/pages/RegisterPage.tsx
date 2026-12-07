import { useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../features/auth/AuthContext';
import AuthLayout, { AuthField, AuthError, AuthSubmit, authInputCls } from '../features/auth/AuthLayout';

export default function RegisterPage() {
  const { register } = useAuth();
  const navigate = useNavigate();

  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      await register(name, email, password);
      navigate('/dashboard');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Registration failed');
    } finally {
      setLoading(false);
    }
  }

  return (
    <AuthLayout
      title="Create your account"
      subtitle="Build, run and deploy from your browser."
      footer={<>Already have an account? <Link to="/login" className="text-white hover:underline">Log in</Link></>}
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        <AuthError message={error} />
        <AuthField id="name" label="Name">
          <input id="name" type="text" value={name} onChange={(e) => setName(e.target.value)}
            required autoComplete="name" autoFocus placeholder="Your name" className={authInputCls} />
        </AuthField>
        <AuthField id="email" label="Email">
          <input id="email" type="email" value={email} onChange={(e) => setEmail(e.target.value)}
            required autoComplete="email" placeholder="you@example.com" className={authInputCls} />
        </AuthField>
        <AuthField id="password" label="Password">
          <input id="password" type="password" value={password} onChange={(e) => setPassword(e.target.value)}
            required autoComplete="new-password" minLength={8} placeholder="At least 8 characters" className={authInputCls} />
        </AuthField>
        <AuthSubmit loading={loading} label="Create account" loadingLabel="Creating account…" />
      </form>
    </AuthLayout>
  );
}
