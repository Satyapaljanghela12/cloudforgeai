import { Link } from 'react-router-dom';
import { useAuth } from '../features/auth/AuthContext';
import WorkspacePreview from './WorkspacePreview';
import './LandingPage.css';

function Brand() {
  return (
    <Link to="/" className="cf-brand" aria-label="CloudOne home">
      <span className="cf-mark" aria-hidden="true"><i/><i/><i/></span>
      CloudOne
    </Link>
  );
}

function Arrow({ diagonal = false }: { diagonal?: boolean }) {
  return <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    <path d={diagonal ? 'M6 18 18 6M7 6h11v11' : 'M4 12h15m-6-6 6 6-6 6'} />
  </svg>;
}

const workflow = [
  { title: 'Bring your code', body: 'Import a GitHub repository or start fresh in the browser editor.',
    icon: <><circle cx="7" cy="5" r="2"/><circle cx="17" cy="7" r="2"/><circle cx="7" cy="19" r="2"/><path d="M7 7v10m10-8c0 5-10 3-10 8"/></> },
  { title: 'Build on your VM', body: 'Connect your server and follow the Docker build from the deployment log.',
    icon: <><rect x="2" y="4" width="20" height="16" rx="3"/><path d="m6 9 3 3-3 3m6 0h5"/></> },
  { title: 'Publish your app', body: 'Share an HTTPS link, connect your domain, or roll back to an earlier version.',
    icon: <><circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18"/></> },
];

export default function LandingPage() {
  const { user } = useAuth();
  const to = user ? '/dashboard' : '/register';
  return (
    <div className="cf-home">
      <header className="cf-header">
        <div className="cf-container cf-nav">
          <Brand />
          <nav aria-label="Landing page">
            <a href="#workspace">Workspace</a>
            <a href="#workflow">Workflow</a>
          </nav>
          <div className="cf-actions">
            {!user && <Link to="/login">Log in</Link>}
            <Link to={to} className="cf-button cf-small">{user ? 'Dashboard' : 'Get started'} <Arrow /></Link>
          </div>
        </div>
      </header>
      <main>
        <section className="cf-hero-stage">
          <div className="cf-container cf-hero">
            <div className="cf-hero-copy">
              <h1>Build it here.<br/><em>Ship it live.</em></h1>
              <p>Code with AI in your browser, then deploy to your own server in one click.</p>
              <div className="cf-hero-actions">
                <Link className="cf-button" to={to}>{user ? 'Open dashboard' : 'Start building'} <Arrow diagonal /></Link>
                <a href="#workspace" className="cf-demo-link">
                  <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" fill="none">
                    <circle cx="10" cy="10" r="8.2" stroke="currentColor" strokeWidth="1.3"/>
                    <path d="m8.5 6.8 4.7 3.2-4.7 3.2z" fill="currentColor"/>
                  </svg>
                  Try the demo
                </a>
              </div>
            </div>
            <div className="cf-art">
              <img width="1152" height="1152" alt="" fetchPriority="high"
                src="/cloudforge-sculpture-1152.jpg"
                srcSet="/cloudforge-sculpture-640.jpg 640w, /cloudforge-sculpture-1152.jpg 1152w"
                sizes="(max-width: 700px) 92vw, (max-width: 1200px) 52vw, 620px" />
            </div>
          </div>
        </section>
        <div className="cf-stack">
          <div className="cf-container">
            <span className="cf-stack-label">Build with</span>
            {['React', 'Next.js', 'Node.js', 'Python', 'Docker'].map(stack => <span key={stack}>{stack}</span>)}
          </div>
        </div>
        <WorkspacePreview />
        <section className="cf-flow" id="workflow">
          <div className="cf-container">
            <div className="cf-flow-heading">
              <h2>Your deployment <em>workflow.</em></h2>
              <Link to={to} className="cf-button">{user ? 'Open dashboard' : 'Create a workspace'} <Arrow diagonal /></Link>
            </div>
            <div className="cf-flow-grid">
              {workflow.map(({ title, body, icon }) => <article key={title}>
                <svg aria-hidden="true" width="27" height="27" viewBox="0 0 24 24" fill="none"
                  stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">{icon}</svg>
                <h3>{title}</h3><p>{body}</p>
              </article>)}
            </div>
          </div>
        </section>
      </main>
      <footer className="cf-container cf-footer"><Brand/><span>© {new Date().getFullYear()} CloudOne</span></footer>
    </div>
  );
}
