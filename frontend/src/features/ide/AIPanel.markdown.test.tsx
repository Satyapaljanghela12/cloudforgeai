/**
 * Bug condition exploration tests for the AI chat Markdown rendering bug.
 *
 * These tests encode the EXPECTED behaviour of `MessageBubble` for assistant
 * messages that contain Markdown. On the unfixed code they are expected to
 * fail (the Markdown source is printed verbatim), which confirms the bug.
 * After the fix they must pass.
 */
import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import fc from 'fast-check';
import { MessageBubble } from './AIPanel';
import type { ChatMessage } from '../../types/ai';

// ── Helpers ───────────────────────────────────────────────────────────────────

function assistant(content: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id: 'm1', role: 'assistant', content, ...extra };
}

function renderAssistant(content: string, extra: Partial<ChatMessage> = {}) {
  return render(<MessageBubble message={assistant(content, extra)} />);
}

/** Safe URL: http, https or mailto scheme, or no scheme at all (relative, #fragment). */
function isSafeUrl(raw: string): boolean {
  // Browsers ignore ASCII whitespace and control characters when reading the scheme.
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u0020\u007f]/g, '');
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(cleaned);
  if (!scheme) return true;
  return ['http', 'https', 'mailto'].includes(scheme[1].toLowerCase());
}

const FORBIDDEN_TAGS = ['script', 'iframe', 'object', 'embed', 'style', 'img', 'svg'];

/** Property 2 checks: no HTML-created elements, no on* attributes, only safe hrefs. */
function assertSafeDom(root: HTMLElement) {
  for (const tag of FORBIDDEN_TAGS) {
    expect(root.querySelector(tag), `unexpected <${tag}> element`).toBeNull();
  }
  for (const el of Array.from(root.querySelectorAll('*'))) {
    for (const attr of Array.from(el.attributes)) {
      expect(attr.name.toLowerCase().startsWith('on'), `unexpected ${attr.name} attribute`).toBe(false);
    }
  }
  for (const a of Array.from(root.querySelectorAll('a[href]'))) {
    const href = a.getAttribute('href') ?? '';
    expect(isSafeUrl(href), `unsafe href ${JSON.stringify(href)}`).toBe(true);
  }
}

function hasElementWithText(root: HTMLElement, selector: string, text: string): boolean {
  return Array.from(root.querySelectorAll(selector)).some(
    (el) => (el.textContent ?? '').trim() === text,
  );
}

// ── Concrete cases from the bug report ────────────────────────────────────────

describe('MessageBubble assistant Markdown (concrete cases)', () => {
  it('renders **bold** as <strong> without markers', () => {
    const { container } = renderAssistant('**Project Overview**');
    const strong = container.querySelector('strong');
    expect(strong).not.toBeNull();
    expect(strong?.textContent).toBe('Project Overview');
    expect(container.textContent).not.toContain('**');
  });

  it('renders a heading and a list with inline bold', () => {
    const { container } = renderAssistant('## Run\n- **a**: b');
    const h2 = container.querySelector('h2');
    expect(h2).not.toBeNull();
    expect(h2?.textContent).toBe('Run');
    const strong = container.querySelector('ul > li > strong');
    expect(strong).not.toBeNull();
    expect(strong?.textContent).toBe('a');
  });

  it('renders inline code as <code>', () => {
    const { container } = renderAssistant('Open `index.html`');
    const code = container.querySelector('code');
    expect(code).not.toBeNull();
    expect(code?.textContent).toBe('index.html');
    expect(container.textContent).not.toContain('`');
  });

  it('renders a fenced code block as <pre><code>', () => {
    const { container } = renderAssistant('```js\nconst x = 1;\n```');
    const code = container.querySelector('pre > code');
    expect(code).not.toBeNull();
    expect(code?.textContent?.trim()).toBe('const x = 1;');
    expect(container.textContent).not.toContain('```');
  });

  it('renders a GFM table inside .ai-md-table-wrap', () => {
    const { container } = renderAssistant('| File | Purpose |\n|------|---------|\n| a.js | entry |');
    const table = container.querySelector('.ai-md-table-wrap > table');
    expect(table).not.toBeNull();
    expect(hasElementWithText(container, 'th', 'File')).toBe(true);
    expect(hasElementWithText(container, 'td', 'entry')).toBe(true);
    expect(container.textContent).not.toContain('|');
  });

  it('renders a safe link with target and rel', () => {
    const { container } = renderAssistant('[docs](https://example.com)');
    const a = container.querySelector('a[href="https://example.com"][target="_blank"][rel="noopener noreferrer"]');
    expect(a).not.toBeNull();
    expect(a?.textContent).toBe('docs');
  });

  it('renders a javascript: link as text only, with no a[href]', () => {
    const { container } = renderAssistant('[click](javascript:alert(1))');
    expect(container.querySelector('a[href]')).toBeNull();
    expect(container.textContent).not.toContain('](');
    expect(hasElementWithText(container, '*', 'click')).toBe(true);
  });

  it('does not create an <img> from raw HTML', () => {
    const { container } = renderAssistant('<img src=x onerror=alert(1)>');
    expect(container.querySelector('img')).toBeNull();
    assertSafeDom(container);
  });

  it('does not create a <script> from raw HTML', () => {
    const { container } = renderAssistant('<script>alert(1)</script>');
    expect(container.querySelector('script')).toBeNull();
    assertSafeDom(container);
  });
});

// ── Generators ────────────────────────────────────────────────────────────────

const word = fc.stringMatching(/^[a-zA-Z]{1,8}$/);

/** A generated Markdown block plus a check for the elements it must produce. */
interface Construct {
  md: string;
  kind: string;
  check: (root: HTMLElement) => void;
}

const boldArb: fc.Arbitrary<Construct> = word.map((w) => ({
  md: `**${w}**`,
  kind: 'bold',
  check: (root) => expect(hasElementWithText(root, 'strong', w), `<strong>${w}</strong>`).toBe(true),
}));

const italicArb: fc.Arbitrary<Construct> = word.map((w) => ({
  md: `*${w}*`,
  kind: 'italic',
  check: (root) => expect(hasElementWithText(root, 'em', w), `<em>${w}</em>`).toBe(true),
}));

const headingArb: fc.Arbitrary<Construct> = fc
  .tuple(fc.integer({ min: 1, max: 6 }), word)
  .map(([n, w]) => ({
    md: `${'#'.repeat(n)} ${w}`,
    kind: 'heading',
    check: (root) => expect(hasElementWithText(root, `h${n}`, w), `<h${n}>${w}</h${n}>`).toBe(true),
  }));

const bulletArb: fc.Arbitrary<Construct> = fc.array(word, { minLength: 1, maxLength: 3 }).map((ws) => ({
  md: ws.map((w) => `- ${w}`).join('\n'),
  kind: 'bullet list',
  check: (root) => {
    for (const w of ws) expect(hasElementWithText(root, 'ul > li', w), `<ul><li>${w}`).toBe(true);
  },
}));

const numberedArb: fc.Arbitrary<Construct> = fc.array(word, { minLength: 1, maxLength: 3 }).map((ws) => ({
  md: ws.map((w, i) => `${i + 1}. ${w}`).join('\n'),
  kind: 'numbered list',
  check: (root) => {
    for (const w of ws) expect(hasElementWithText(root, 'ol > li', w), `<ol><li>${w}`).toBe(true);
  },
}));

const inlineCodeArb: fc.Arbitrary<Construct> = word.map((w) => ({
  md: `\`${w}\``,
  kind: 'inline code',
  check: (root) => expect(hasElementWithText(root, ':not(pre) > code', w), `<code>${w}</code>`).toBe(true),
}));

const fencedArb: fc.Arbitrary<Construct> = fc
  .tuple(fc.constantFrom('', 'js', 'ts', 'bash'), word)
  .map(([lang, w]) => ({
    md: `\`\`\`${lang}\n${w}\n\`\`\``,
    kind: 'fenced code',
    check: (root) => expect(hasElementWithText(root, 'pre > code', w), `<pre><code>${w}`).toBe(true),
  }));

const tableArb: fc.Arbitrary<Construct> = fc.tuple(word, word, word, word).map(([h1, h2, c1, c2]) => ({
  md: `| ${h1} | ${h2} |\n|---|---|\n| ${c1} | ${c2} |`,
  kind: 'table',
  check: (root) => {
    expect(root.querySelector('.ai-md-table-wrap > table'), 'table in .ai-md-table-wrap').not.toBeNull();
    expect(hasElementWithText(root, 'th', h1), `<th>${h1}`).toBe(true);
    expect(hasElementWithText(root, 'th', h2), `<th>${h2}`).toBe(true);
    expect(hasElementWithText(root, 'td', c1), `<td>${c1}`).toBe(true);
    expect(hasElementWithText(root, 'td', c2), `<td>${c2}`).toBe(true);
  },
}));

const safeUrlArb = fc.tuple(fc.constantFrom('https://example.com/', 'http://example.org/', 'mailto:'), word).map(
  ([base, w]) => (base === 'mailto:' ? `mailto:${w}@example.com` : `${base}${w}`),
);

const linkArb: fc.Arbitrary<Construct> = fc.tuple(word, safeUrlArb).map(([w, url]) => ({
  md: `[${w}](${url})`,
  kind: 'link',
  check: (root) => {
    const match = Array.from(root.querySelectorAll('a')).find(
      (a) => a.getAttribute('href') === url && (a.textContent ?? '') === w,
    );
    expect(match, `<a href="${url}">${w}</a>`).toBeDefined();
  },
}));

const constructArb: fc.Arbitrary<Construct> = fc.oneof(
  boldArb,
  italicArb,
  headingArb,
  bulletArb,
  numberedArb,
  inlineCodeArb,
  fencedArb,
  tableArb,
  linkArb,
);

const documentArb = fc.array(constructArb, { minLength: 1, maxLength: 6 });

const htmlPayloadArb = fc.constantFrom(
  '<script>alert(1)</script>',
  '<iframe src="https://evil.example"></iframe>',
  '<img src=x onerror=alert(1)>',
  '<a href="javascript:alert(1)">x</a>',
  '<svg onload=alert(1)></svg>',
  '<style>body{display:none}</style>',
  '<object data="x"></object>',
  '<embed src="x">',
  '<div onclick="alert(1)">hi</div>',
);

const unsafeSchemeArb = fc.constantFrom(
  'javascript:alert(1)',
  'JavaScript:alert(1)',
  'JAVASCRIPT:alert(1)',
  ' javascript:alert(1)',
  'java&#x09;script:alert(1)',
  '&#106;avascript:alert(1)',
  'javascript&#58;alert(1)',
  'vbscript:msgbox(1)',
  'VBScript:msgbox(1)',
  'data:text/html,<script>alert(1)</script>',
  'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
  'file:///etc/passwd',
);

const unsafeLinkArb = fc.tuple(word, unsafeSchemeArb, fc.constantFrom('link', 'autolink')).map(
  ([w, url, form]) => (form === 'link' ? `[${w}](${url})` : `<${url.trim().replace(/\s/g, '')}>`),
);

/** Markdown interleaved with raw HTML payloads and unsafe-scheme links. */
const untrustedDocumentArb = fc
  .array(
    fc.oneof(
      constructArb.map((c) => c.md),
      htmlPayloadArb,
      unsafeLinkArb,
      fc.tuple(word, htmlPayloadArb, word).map(([a, h, b]) => `${a} ${h} ${b}`),
    ),
    { minLength: 1, maxLength: 6 },
  )
  .map((blocks) => blocks.join('\n\n'));

// ── Property 1 ────────────────────────────────────────────────────────────────

describe('Property 1: Bug Condition - Assistant Markdown renders as formatted, safe output', () => {
  /** **Validates: Requirements 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7, 2.9** */
  it('renders matching elements for every generated construct, with no markers shown', () => {
    fc.assert(
      fc.property(documentArb, (constructs) => {
        const content = constructs.map((c) => c.md).join('\n\n');
        const { container, unmount } = renderAssistant(content);
        try {
          for (const c of constructs) c.check(container);

          const text = container.textContent ?? '';
          expect(text).not.toContain('**');
          expect(text).not.toContain('`');
          expect(text).not.toContain('|');
          expect(text).not.toContain('](');
          expect(text).not.toMatch(/(^|\n)#{1,6} /);

          for (const a of Array.from(container.querySelectorAll('a[href]'))) {
            expect(a.getAttribute('target')).toBe('_blank');
            expect(a.getAttribute('rel')).toBe('noopener noreferrer');
          }
        } finally {
          unmount();
        }
      }),
      { numRuns: 30 },
    );
  });
});

// ── Property 2 ────────────────────────────────────────────────────────────────

describe('Property 2: Bug Condition - Untrusted content cannot inject HTML or unsafe links', () => {
  /** **Validates: Requirements 2.7, 2.10** */
  it('creates no HTML elements, on* attributes or unsafe hrefs from untrusted content', () => {
    fc.assert(
      fc.property(untrustedDocumentArb, (content) => {
        const { container, unmount } = renderAssistant(content);
        try {
          assertSafeDom(container);
        } finally {
          unmount();
        }
      }),
      { numRuns: 30 },
    );
  });
});

// ── Property 3 ────────────────────────────────────────────────────────────────

describe('Property 3: Bug Condition - Streaming prefixes render without breaking', () => {
  /** **Validates: Requirements 2.8, 2.9, 2.10** */
  it('renders any streaming prefix without throwing, with the cursor last and safe DOM', () => {
    fc.assert(
      fc.property(untrustedDocumentArb, fc.nat(), (doc, cut) => {
        const prefix = doc.slice(0, cut % (doc.length + 1));
        const { container, unmount } = renderAssistant(prefix, { streaming: true });
        try {
          const root = container.firstElementChild as HTMLElement;
          expect(root).not.toBeNull();
          const cursor = root.querySelector('[data-testid="ai-streaming-cursor"]');
          expect(cursor, 'streaming cursor').not.toBeNull();
          const all = root.querySelectorAll('*');
          expect(all[all.length - 1]).toBe(cursor);
          assertSafeDom(container);
        } finally {
          unmount();
        }
      }),
      { numRuns: 30 },
    );
  });

  /** **Validates: Requirements 2.9** */
  it('renders a finished streamed message the same as a history message', () => {
    fc.assert(
      fc.property(documentArb, (constructs) => {
        const content = constructs.map((c) => c.md).join('\n\n');
        const streamed = render(<MessageBubble message={{ id: 'a', role: 'assistant', content, streaming: false }} />);
        const streamedHtml = streamed.container.innerHTML;
        streamed.unmount();
        const history = render(<MessageBubble message={{ id: 'history-0', role: 'assistant', content }} />);
        const historyHtml = history.container.innerHTML;
        history.unmount();
        expect(streamedHtml).toBe(historyHtml);
      }),
      { numRuns: 30 },
    );
  });
});
