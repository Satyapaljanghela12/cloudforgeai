import type { ProjectFile } from '../../types';

// Serialized into the opaque-origin preview. The private port belongs to this
// document and disappears if the preview navigates somewhere else.
function browserConsole() {
  const channel = new MessageChannel();
  const send = (text: string) => channel.port1.postMessage(text.slice(0, 16000));
  const format = (value: unknown): string => {
    if (value instanceof Error) return value.stack || value.message;
    if (typeof value === 'string') return value;
    try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
  };
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      original(...args);
      send('[' + level + '] ' + args.map(format).join(' '));
    };
  }
  window.addEventListener('error', e => send(e.message || 'Preview resource failed to load.'), true);
  window.addEventListener('unhandledrejection', e => send('Unhandled rejection: ' + format(e.reason)));
  channel.port1.onmessage = async ({ data }) => {
    if (typeof data !== 'string') return;
    try {
      // Only this sandboxed project window evaluates debug expressions.
      send(format(await window.eval(data)));
    } catch (error) { send(format(error)); }
  };
  parent.postMessage('cloudforge-debug-ready', '*', [channel.port2]);
}

export function makeDebugDocument(file: ProjectFile, files: ProjectFile[]) {
  const doc = new DOMParser().parseFromString(file.content, 'text/html');
  const base = new URL(file.path, 'https://project.invalid/');
  function localFile(spec: string) {
    const url = new URL(spec, base);
    return url.origin === base.origin ? files.find(f => !f.isDirectory && '/' + f.path === decodeURIComponent(url.pathname)) : undefined;
  }
  for (const script of doc.querySelectorAll('script[src]')) {
    const source = localFile(script.getAttribute('src')!);
    if (source) script.setAttribute('src', 'data:text/javascript;charset=utf-8,' + encodeURIComponent(source.content));
  }
  for (const link of doc.querySelectorAll('link[rel=stylesheet][href]')) {
    const css = localFile(link.getAttribute('href')!);
    if (css) link.setAttribute('href', 'data:text/css;charset=utf-8,' + encodeURIComponent(css.content));
  }
  const policy = doc.createElement('meta');
  policy.httpEquiv = 'Content-Security-Policy';
  policy.content = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' data: https:; style-src 'unsafe-inline' data: https:; img-src data: https:; font-src data: https:; form-action 'none'";
  const baseTag = doc.createElement('base');
  baseTag.href = base.href;
  const bridge = doc.createElement('script');
  bridge.textContent = '(' + browserConsole.toString() + ')()';
  doc.head.prepend(policy, baseTag, bridge);
  return '<!doctype html>' + doc.documentElement.outerHTML;
}

