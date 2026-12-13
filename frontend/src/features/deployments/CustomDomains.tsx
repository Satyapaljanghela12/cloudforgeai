import { useEffect, useState } from 'react';
import api from '../../services/api';

interface Domain {
  id: string;
  hostname: string;
  token: string;
  originalVm: boolean;
  status: 'pending' | 'provisioning' | 'active';
}
interface DomainList { domains: Domain[]; address: string | null; cname: string | null; managed?: boolean }

export default function CustomDomains({ projectId, productionId }: { projectId: string; productionId?: string }) {
  const endpoint = `/projects/${projectId}/domains`;
  const [data, setData] = useState<DomainList | null>(null);
  const [hostname, setHostname] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true;
    api.get<{ data: DomainList }>(endpoint)
      .then(r => { if (current) setData(r.data.data); })
      .catch(err => { if (current) setError(err.message); });
    return () => { current = false; };
  }, [endpoint, productionId, revision]);

  async function submit(action: string) {
    setError('');
    setBusy(action || 'add');
    try {
      await api.post(endpoint + action, action ? {} : { hostname });
      if (!action) setHostname('');
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(''); setRevision(n => n + 1); }
  }

  return <section className="space-y-4 rounded-xl border border-gray-800 bg-gray-900 p-5 text-sm text-gray-200">
    <h2 className="text-base font-semibold text-white">Custom domains</h2>
    {data?.address ? <form className="flex flex-wrap gap-2" onSubmit={e => { e.preventDefault(); void submit(''); }}>
      <input aria-label="Custom hostname" required value={hostname} onChange={e => setHostname(e.target.value)}
        placeholder="app.example.com" className="min-w-0 flex-1 rounded border border-gray-700 bg-gray-950 px-3 py-2" />
      <button disabled={!!busy || !hostname.trim()} className="rounded bg-indigo-600 px-4 py-2 text-white disabled:opacity-50">Add domain</button>
    </form> : data?.managed ? <p>This project is live on CloudOne hosting. Custom domains are only available for deployments on your own EC2 VM.</p>
      : data ? <p>Deploy this project to a connected VM to add a domain.</p> : !error && <p>Loading domains…</p>}
    {error && <p role="alert" className="text-red-300">{error}</p>}
    {data?.domains.map(d => <div key={d.id} className="space-y-3 border-t border-gray-800 pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {d.status === 'active' ? <a className="text-indigo-300 underline" href={`https://${d.hostname}`} target="_blank" rel="noreferrer">{d.hostname}</a> : <strong>{d.hostname}</strong>}
        <span className="text-xs text-gray-400">{d.status === 'active' ? 'HTTPS active' : d.status === 'pending' ? 'Awaiting DNS' : 'Awaiting HTTPS'}</span>
      </div>
      {!d.originalVm && <p>Reconnect the original VM to manage routing for this domain.</p>}
      {d.status !== 'active' && d.originalVm && <>
        <p>Add these records at your DNS provider. If it appends your zone automatically, enter only the relative name. Use @ for the root domain and select DNS-only routing.</p>
        <div className="overflow-x-auto"><table className="w-full text-left text-xs">
          <thead className="text-gray-400"><tr>{['Type', 'Full record name', 'Value'].map(t => <th className="p-1" key={t}>{t}</th>)}</tr></thead>
          <tbody className="select-all font-mono"><tr><td>A</td><td className="p-1">{d.hostname}</td><td>{data.address ?? 'Reconnect VM'}</td></tr>
            <tr><td>TXT</td><td className="p-1">_cloudforge.{d.hostname}</td><td>{d.token}</td></tr></tbody>
        </table></div>
        {data.cname && <p className="text-xs text-gray-400">For a subdomain, you can replace the A record with a CNAME pointing to <code>{data.cname}</code>. Keep the TXT record for verification.</p>}
        <button disabled={!!busy || !data.address} className="rounded bg-indigo-600 px-3 py-1.5 disabled:opacity-50"
          onClick={() => void submit('/' + d.id + '/verify')}>{busy === '/' + d.id + '/verify' ? 'Verifying DNS and setting up HTTPS…' : 'Verify DNS and enable HTTPS'}</button>
      </>}
      <button disabled={!!busy} className="ml-2 text-xs text-gray-400 underline" onClick={() => {
        if (window.confirm('Disconnect ' + d.hostname + ' from this project?')) void submit('/' + d.id + '/remove');
      }}>Remove domain</button>
    </div>)}
  </section>;
}
