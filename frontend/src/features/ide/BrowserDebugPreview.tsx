import { useEffect, useRef } from 'react';

export default function BrowserDebugPreview({ html, onLine, portRef }: {
  html: string; onLine: (text: string) => void; portRef: { current: MessagePort | null };
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    function ready(e: MessageEvent) {
      if (e.source !== frame.current?.contentWindow || e.origin !== 'null' || e.data !== 'cloudforge-debug-ready' || !e.ports[0]) return;
      portRef.current?.close();
      const port = e.ports[0];
      portRef.current = port;
      port.onmessage = msg => { if (typeof msg.data === 'string') onLine(msg.data); };
      onLine('Browser debugger attached. Enter a JavaScript expression below.');
    }
    window.addEventListener('message', ready);
    // Install the receiver before executing any project code.
    if (frame.current) frame.current.srcdoc = html;
    return () => { window.removeEventListener('message', ready); portRef.current?.close(); portRef.current = null; };
  }, [html, onLine, portRef]);
  return <iframe ref={frame} sandbox="allow-scripts" referrerPolicy="no-referrer" title="Isolated HTML debug preview"
    style={{ width: '38%', borderLeft: '1px solid #444', background: 'white' }} />;
}
