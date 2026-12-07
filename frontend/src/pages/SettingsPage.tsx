import { useState, useEffect } from 'react';
import type { FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { vmService } from '../services/vmService';
import type { VMConnection } from '../services/vmService';
import { githubService } from '../services/githubService';
import type { GitHubStatus } from '../services/githubService';
import AppShell from '../components/AppShell';
import { GitHubIcon } from '../features/projects/ImportRepoModal';

/**
 * Settings: GitHub account and AWS VM connection, in the dashboard's sidebar layout.
 */
export default function SettingsPage() {
  return (
    <AppShell title="Settings">
      <main className="max-w-3xl mx-auto px-6 py-8 space-y-6">
        <GitHubSection />
        <VmSection />
      </main>
    </AppShell>
  );
}

// ── Shared pieces ─────────────────────────────────────────────────────────────

function Section({ title, description, children, footer }: {
  title: string; description: string; children: React.ReactNode; footer?: React.ReactNode;
}) {
  return (
    <section className="border border-neutral-800 rounded-lg">
      <div className="px-5 py-4 border-b border-neutral-800">
        <h2 className="font-medium">{title}</h2>
        <p className="text-sm text-neutral-500 mt-1">{description}</p>
      </div>
      <div className="p-5">{children}</div>
      {footer && <div className="px-5 py-3 border-t border-neutral-800 bg-neutral-950 rounded-b-lg flex items-center justify-end gap-2">{footer}</div>}
    </section>
  );
}

function Message({ kind, text }: { kind: 'error' | 'ok'; text: string }) {
  if (!text) return null;
  return (
    <p className={`text-sm rounded-md px-3 py-2 border ${kind === 'error' ? 'text-red-400 border-red-900/60' : 'text-neutral-300 border-neutral-800'}`}>
      {text}
    </p>
  );
}

const inputCls = 'w-full h-9 bg-black border border-neutral-800 rounded-md px-3 text-sm text-white placeholder:text-neutral-600 focus:outline-none focus:border-neutral-500';
const btnPrimary = 'h-8 px-3 rounded-md bg-white text-black text-sm font-medium hover:bg-neutral-200 disabled:opacity-50';
const btnSecondary = 'h-8 px-3 rounded-md border border-neutral-800 text-sm text-neutral-200 hover:bg-neutral-900 disabled:opacity-50';
const btnDanger = 'h-8 px-3 rounded-md border border-neutral-800 text-sm text-red-400 hover:bg-red-950/40 hover:border-red-900 disabled:opacity-50';

// ── GitHub ────────────────────────────────────────────────────────────────────

function GitHubSection() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [status, setStatus] = useState<GitHubStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [ok, setOk] = useState('');

  useEffect(() => {
    githubService.getStatus().then(setStatus).catch(e => setError((e as Error).message));
  }, []);

  // Result of a connect/reconnect started from this page (GitHub redirects back here).
  useEffect(() => {
    const connected = searchParams.get('github_connected') === '1';
    const err = searchParams.get('github_error');
    if (!connected && !err) return;
    setSearchParams({}, { replace: true });
    queueMicrotask(() => {
      if (connected) setOk('GitHub connected.');
      else setError(`GitHub connection failed: ${err}`);
    });
  }, [searchParams, setSearchParams]);

  async function disconnect() {
    if (!confirm('Disconnect GitHub? Imported projects stay, but you can\'t deploy them or import new repos until you reconnect.')) return;
    setBusy(true); setError('');
    try {
      await githubService.disconnect();
      setStatus({ connected: false, login: null, avatarUrl: null });
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  return (
    <Section
      title="GitHub"
      description="Used to import repositories and deploy them."
      footer={status?.connected ? (
        <>
          <button onClick={disconnect} disabled={busy} className={btnDanger}>{busy ? 'Disconnecting…' : 'Disconnect'}</button>
          <button onClick={() => githubService.startOAuth({ switchAccount: true })} className={btnSecondary}>Reconnect</button>
        </>
      ) : status ? (
        <button onClick={() => githubService.startOAuth()} className={`${btnPrimary} inline-flex items-center gap-2`}>
          <GitHubIcon size={14} /> Connect GitHub
        </button>
      ) : null}
    >
      <div className="space-y-3">
      <Message kind="error" text={error} />
      <Message kind="ok" text={ok} />
      {!status && !error && <p className="text-sm text-neutral-500">Loading…</p>}
      {status?.connected && (
        <div className="flex items-center gap-3">
          {status.avatarUrl
            ? <img src={status.avatarUrl} alt="" className="w-9 h-9 rounded-full" />
            : <span className="w-9 h-9 rounded-full bg-neutral-900 flex items-center justify-center"><GitHubIcon size={16} /></span>}
          <div className="min-w-0">
            <p className="text-sm font-medium truncate">{status.login}</p>
            <p className="text-xs text-neutral-500 flex items-center gap-1.5"><span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />Connected</p>
          </div>
        </div>
      )}
      {status && !status.connected && (
        <p className="text-sm text-neutral-400">No GitHub account connected.</p>
      )}
      </div>
    </Section>
  );
}

// ── VM ────────────────────────────────────────────────────────────────────────

function VmSection() {
  const [vm, setVm] = useState<VMConnection | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState('');
  const [ok, setOk] = useState('');
  const [showGuide, setShowGuide] = useState(false);

  const [host, setHost] = useState('');
  const [port, setPort] = useState('22');
  const [username, setUsername] = useState('ubuntu');
  const [privateKey, setPrivateKey] = useState('');

  useEffect(() => {
    vmService.getStatus()
      .then(v => {
        setVm(v);
        if (v) { setHost(v.host); setPort(String(v.port)); setUsername(v.username); }
      })
      .catch(() => {})
      .finally(() => setLoaded(true));
  }, []);

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    setSaving(true); setError(''); setOk('');
    try {
      await vmService.connect({ host, port: parseInt(port, 10) || 22, username, privateKey });
      setPrivateKey('');
      const result = await vmService.test();
      setVm(result.vm);
      if (result.connected) setOk('Connected. You can deploy projects now.');
      else setError('Saved, but the connection test failed. Check the IP, username and key, and that port 22 is open.');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function handleTest() {
    setTesting(true); setError(''); setOk('');
    try {
      const result = await vmService.test();
      setVm(result.vm);
      if (result.connected) setOk('Connection works.');
      else setError('Connection failed. Make sure the VM is running and the key is correct.');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setTesting(false);
    }
  }

  async function handleDisconnect() {
    if (!confirm('Disconnect this VM? Running apps keep running on it, but you can\'t deploy until you connect a VM again.')) return;
    await vmService.disconnect();
    setVm(null); setHost(''); setPort('22'); setUsername('ubuntu'); setPrivateKey('');
    setOk('VM disconnected.');
  }

  const statusDot = vm?.status === 'connected' ? 'bg-emerald-500' : vm?.status === 'failed' ? 'bg-red-500' : 'bg-amber-400';
  const statusText = vm?.status === 'connected' ? 'Connected' : vm?.status === 'failed' ? 'Connection failed' : 'Not tested';

  return (
    <Section
      title="AWS VM"
      description="The EC2 server your projects deploy to. CloudOne connects over SSH and installs Docker and Nginx on it."
    >
      <div className="space-y-5">
        {vm && (
          <div className="flex items-center justify-between gap-4 border border-neutral-800 rounded-md px-4 py-3">
            <div className="min-w-0">
              <p className="text-sm font-medium font-mono truncate">{vm.username}@{vm.host}:{vm.port}</p>
              <p className="text-xs text-neutral-500 flex items-center gap-1.5 mt-0.5">
                <span className={`w-1.5 h-1.5 rounded-full ${statusDot}`} />
                {statusText}
                {vm.lastChecked && <span>· checked {new Date(vm.lastChecked).toLocaleTimeString()}</span>}
              </p>
            </div>
            <div className="flex gap-2 flex-shrink-0">
              <button onClick={handleTest} disabled={testing} className={btnSecondary}>{testing ? 'Testing…' : 'Test'}</button>
              <button onClick={handleDisconnect} className={btnDanger}>Disconnect</button>
            </div>
          </div>
        )}

        <Message kind="error" text={error} />
        <Message kind="ok" text={ok} />

        {loaded && (
          <form onSubmit={handleSave} className="space-y-4">
            <p className="text-sm text-neutral-300">{vm ? 'Update connection' : 'Connect a VM'}</p>
            <div className="grid grid-cols-[1fr_6rem] gap-3">
              <Field label="Public IP address">
                <input value={host} onChange={e => setHost(e.target.value)} required placeholder="54.123.45.67" className={`${inputCls} font-mono`} />
              </Field>
              <Field label="SSH port">
                <input value={port} onChange={e => setPort(e.target.value)} inputMode="numeric" className={`${inputCls} font-mono`} />
              </Field>
            </div>
            <Field label="Username" hint="ubuntu for Ubuntu images, ec2-user for Amazon Linux">
              <input value={username} onChange={e => setUsername(e.target.value)} required placeholder="ubuntu" className={`${inputCls} font-mono`} />
            </Field>
            <Field label="Private key (.pem)" hint={vm ? 'Leave empty to keep the saved key.' : 'Open the .pem file in a text editor and paste everything.'}>
              <textarea
                value={privateKey}
                onChange={e => setPrivateKey(e.target.value)}
                required={!vm}
                rows={6}
                spellCheck={false}
                placeholder={vm ? '' : '-----BEGIN RSA PRIVATE KEY-----\n…\n-----END RSA PRIVATE KEY-----'}
                className="w-full bg-black border border-neutral-800 rounded-md px-3 py-2 text-xs text-neutral-200 placeholder:text-neutral-700 focus:outline-none focus:border-neutral-500 font-mono resize-none"
              />
            </Field>
            <div className="flex justify-end">
              <button type="submit" disabled={saving} className={btnPrimary}>
                {saving ? 'Connecting…' : vm ? 'Save and test' : 'Connect'}
              </button>
            </div>
          </form>
        )}

        <div className="border-t border-neutral-800 pt-4">
          <button onClick={() => setShowGuide(v => !v)} className="text-sm text-neutral-400 hover:text-white">
            {showGuide ? 'Hide' : 'Show'} how to create an EC2 instance
          </button>
          {showGuide && (
            <ol className="mt-3 text-sm text-neutral-400 space-y-1.5 list-decimal list-inside leading-relaxed">
              <li>In the AWS console, open EC2 and click Launch instance.</li>
              <li>Choose Ubuntu Server 22.04 LTS or newer.</li>
              <li>Instance type: t3.small or larger. A 1 GB instance (t2/t3.micro) can't build most React or Next.js apps.</li>
              <li>Create a key pair and download the <code className="text-neutral-200">.pem</code> file.</li>
              <li>Security group: allow SSH (22), HTTP (80) and Custom TCP 4000–4100 from anywhere.</li>
              <li>Launch it, copy the Public IPv4 address, and paste it above with the key.</li>
            </ol>
          )}
        </div>
      </div>
    </Section>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <label className="text-xs text-neutral-400">{label}</label>
      {children}
      {hint && <p className="text-xs text-neutral-600">{hint}</p>}
    </div>
  );
}
