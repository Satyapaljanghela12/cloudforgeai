import { useEffect, useState } from 'react';

const modes = ['Editor', 'AI assistant', 'Deployment', 'Logs'] as const;
type Mode = typeof modes[number];
const stages = ['Read project files', 'Build Docker image', 'Start container', 'Check application health'];
const originalTitle = 'Hello, cloud.';
const revisedTitle = 'Field notes.';

export default function WorkspacePreview() {
  const [mode, setMode] = useState<Mode>('Editor');
  const [edited, setEdited] = useState(false);
  const [step, setStep] = useState(0);
  const [building, setBuilding] = useState(false);
  const [release, setRelease] = useState<{ version: number; title: string } | null>(null);
  const [buildTitle, setBuildTitle] = useState(originalTitle);
  const heading = edited ? revisedTitle : originalTitle;

  useEffect(() => {
    if (!building) return;
    const timer = window.setTimeout(() => {
      const next = step + 1;
      setStep(next);
      if (next === stages.length) {
        setRelease(previous => ({ version: (previous?.version ?? 0) + 1, title: buildTitle }));
        setBuilding(false);
      }
    }, 420);
    return () => window.clearTimeout(timer);
  }, [building, step, buildTitle]);

  function startBuild() {
    setBuildTitle(heading);
    setStep(0);
    setBuilding(true);
  }

  const fileLines = [
    'export default function App() {',
    '  return (',
    '    <main>',
    '      <h1>' + heading + '</h1>',
    '    </main>',
    '  );',
    '}',
  ];

  return (
    <section id="workspace" className="cf-container cf-workspace">
      <div className="cf-section-copy">
        <h2>Inside the <br/><em>workspace.</em></h2>
        <p>Try a sample project. Apply an AI edit, run a deployment, and follow the build in the logs.</p>
        <div className="cf-picker" role="group" aria-label="Workspace preview">
          {modes.map(item => (
            <button key={item} type="button" aria-controls="sample-workspace"
              aria-pressed={mode === item} onClick={() => setMode(item)}>{item}</button>
          ))}
        </div>
      </div>
      <div id="sample-workspace" className="cf-preview" role="region" aria-label={mode + ' preview'}>
        <div className="cf-window">
          <div aria-hidden="true"><i/><i/><i/></div>
          <span>hello-cloud</span><span className="cf-branch">⑂ main</span>
        </div>
        {mode === 'Editor' && <div className="cf-demo-body">
          <div className="cf-demo-file"><span>src /</span> App.tsx</div>
          <div className="cf-code">{fileLines.map((line, i) => (
            <div key={i}><small>{String(i + 1).padStart(2, '0')}</small><code>{line}</code></div>
          ))}</div>
          <div className="cf-output"><span>Rendered output</span><strong>{heading}</strong></div>
        </div>}
        {mode === 'AI assistant' && <div className="cf-demo-body cf-demo-pane">
          <div className="cf-demo-file"><span>Change request /</span> App.tsx</div>
          <p className="cf-request">Rename the page heading to “Field notes.”</p>
          <div className="cf-diff"><code>− &lt;h1&gt;{originalTitle}&lt;/h1&gt;</code><code>+ &lt;h1&gt;{revisedTitle}&lt;/h1&gt;</code></div>
          <button className="cf-preview-action" onClick={() => { setEdited(!edited); setMode('Editor'); }}>
            {edited ? 'Undo sample edit' : 'Apply sample edit'} <span aria-hidden="true">↗</span>
          </button>
        </div>}
        {mode === 'Deployment' && <div className="cf-demo-body cf-demo-pane">
          <div className="cf-demo-file"><span>Deployment /</span> Production</div>
          <ol className="cf-stages">{stages.map((label, i) => (
            <li key={label} data-state={i < step ? 'complete' : building && i === step ? 'active' : 'waiting'}>
              <span aria-hidden="true">{i < step ? '✓' : building && i === step ? '›' : '·'}</span>
              {label}<small>{i < step ? 'Done' : building && i === step ? 'Running' : 'Queued'}</small>
            </li>
          ))}</ol>
          <button className="cf-preview-action" disabled={building} onClick={startBuild}>
            {building ? 'Deploying…' : 'Run sample deploy'} <span aria-hidden="true">↗</span>
          </button>
        </div>}
        {mode === 'Logs' && <div className="cf-demo-body cf-demo-pane">
          <div className="cf-demo-file"><span>Output /</span> Deployment log</div>
          <div className="cf-log-lines">
            {step === 0 && !building ? <p>Run a sample deploy to see its output.</p> :
              <><p>$ deploy hello-cloud</p>{stages.slice(0, step).map(stage => <p key={stage}><b>✓</b> {stage}</p>)}
                {building && <p>Running {stages[step].toLowerCase()}…</p>}
                {!building && release && <p>Serving “{release.title}”</p>}</>}
          </div>
          <button className="cf-preview-action" onClick={() => setMode('Deployment')}>Open deployment <span aria-hidden="true">→</span></button>
        </div>}
        <div className="cf-status"><span><i/>Sample workspace</span><span role="status">{building ? 'Building…' : release ? 'Deployed · v' + release.version : 'Local preview'}</span></div>
      </div>
    </section>
  );
}
