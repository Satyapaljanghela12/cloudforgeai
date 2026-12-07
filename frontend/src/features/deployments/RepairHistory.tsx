interface Entry {
  attempt: number;
  phase: string;
  detail: string;
}

export default function RepairHistory({ logs }: { logs: string[] }) {
  const entries: Entry[] = [];
  for (const line of logs) {
    if (!line.startsWith('[repair] ')) continue;
    try {
      const e = JSON.parse(line.slice(9));
      if (Number.isInteger(e.attempt) && typeof e.phase === 'string' && typeof e.detail === 'string')
        entries.push(e);
    } catch {
      /* Older log records are plain text. */
    }
  }
  if (!entries.length) return null;
  const groups = new Map<number, Entry[]>();
  for (const e of entries) {
    const group = groups.get(e.attempt) ?? [];
    group.push(e);
    groups.set(e.attempt, group);
  }
  return (
    <section
      aria-label="Deployment repair history"
      className="rounded-lg border border-gray-800 bg-gray-950 p-4 text-sm"
    >
      <h2 className="font-semibold text-gray-100">Deployment repair</h2>
      {Array.from(groups, ([n, group]) => (
        <div key={n} className="mt-3 border-t border-gray-800 pt-3">
          <h3 className="mb-2 font-medium text-gray-300">{n ? 'Attempt ' + n + ' of 5' : 'Deployment status'}</h3>
          <dl className="space-y-2">
            {group.map((e, i) => (
              <div key={i} className="grid gap-1 sm:grid-cols-[9rem_1fr]">
                <dt
                  className={e.phase === 'Verified' || e.phase === 'Passed' ? 'text-green-400' : 'text-gray-400'}
                >
                  {e.phase}
                </dt>
                <dd className="whitespace-pre-wrap break-words text-gray-200">
                  {e.phase === 'Verified' && /^https?:\/\//.test(e.detail) ? (
                    <a href={e.detail} target="_blank" rel="noreferrer" className="underline">
                      {e.detail}
                    </a>
                  ) : (
                    e.detail
                  )}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      ))}
    </section>
  );
}
