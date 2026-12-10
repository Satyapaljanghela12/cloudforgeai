/**
 * Preservation tests for the AI chat Markdown rendering fix.
 *
 * These tests describe behaviour of `MessageBubble` that must not change:
 * user bubbles, tool-call indicators and plain-text assistant replies. They
 * compare against `LegacyMessageBubble`, a verbatim copy of the unfixed
 * component, and must pass both before and after the fix.
 */
import { describe, it, expect } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import fc from 'fast-check';
import { MessageBubble } from './AIPanel';
import { LegacyMessageBubble } from '../../test/LegacyMessageBubble';
import type { ChatMessage } from '../../types/ai';

type ToolCall = NonNullable<ChatMessage['toolCalls']>[number];

// ── Helpers ───────────────────────────────────────────────────────────────────

/** The tool-call section: the `.space-y-1` direct child of the bubble root. */
function toolSection(container: HTMLElement): HTMLElement {
  const root = container.firstElementChild as HTMLElement;
  const section = Array.from(root.children).find((el) => el.classList.contains('space-y-1'));
  expect(section, 'tool-call section').toBeDefined();
  return section as HTMLElement;
}

function toggles(container: HTMLElement): HTMLButtonElement[] {
  return Array.from(toolSection(container).querySelectorAll('button'));
}

function words(text: string): string[] {
  return text.split(/\s+/).filter((w) => w.length > 0);
}

/**
 * Paragraph count of an assistant message. Accepts the fixed DOM (`p` elements
 * inside `.ai-markdown`) and the legacy DOM (one text node with blocks split by
 * blank lines).
 */
function paragraphCount(container: HTMLElement): number {
  const md = container.querySelector('.ai-markdown');
  if (md) return md.querySelectorAll('p').length;
  return (container.textContent ?? '')
    .split(/\n[ \t]*\n/)
    .filter((block) => block.trim().length > 0).length;
}

function streamingCursor(container: HTMLElement): Element | null {
  return container.querySelector('[data-testid="ai-streaming-cursor"]') ?? container.querySelector('span.animate-pulse');
}

// ── Generators ────────────────────────────────────────────────────────────────

const htmlish = fc.constantFrom(
  '<script>alert(1)</script>',
  '<img src=x onerror=alert(1)>',
  '<b>bold</b>',
  '&amp; &lt;tag&gt;',
);
const markdownish = fc.constantFrom(
  '**Project Overview**',
  '## Run\n- **a**: b',
  'Open `index.html`',
  '```js\nconst x = 1;\n```',
  '| File | Purpose |\n|------|---------|\n| a.js | entry |',
  '[docs](https://example.com)',
);

const userContentArb = fc.oneof(
  fc.constant(''),
  fc.string(),
  fc.string({ unit: 'grapheme' }),
  markdownish,
  htmlish,
  fc.array(fc.oneof(fc.string(), markdownish, htmlish), { maxLength: 4 }).map((p) => p.join('\n')),
);

const toolNameArb = fc.oneof(
  fc.constantFrom('read_file', 'write_file', 'create_file', 'delete_file', 'list_files', 'search_code'),
  fc.string({ minLength: 1, maxLength: 12 }),
);

const resultArb = fc.oneof(
  fc.string({ maxLength: 50 }),
  fc.string({ minLength: 490, maxLength: 520 }),
  fc.string({ minLength: 501, maxLength: 900 }),
  markdownish,
);

const toolCallArb: fc.Arbitrary<ToolCall> = fc
  .record(
    {
      name: toolNameArb,
      path: fc.oneof(fc.constant(''), fc.string({ maxLength: 30 }), fc.constant('src/index.ts')),
      result: resultArb,
    },
    { requiredKeys: ['name'] },
  )
  .map(({ name, path, result }) => {
    const call: ToolCall = { name, args: path === undefined ? {} : { path } };
    if (result !== undefined) call.result = result;
    return call;
  });

const toolCallsArb = fc.array(toolCallArb, { minLength: 1, maxLength: 5 });

/** Plain text that is NOT a bug condition: letter words, `,.?!`, spaces, newlines, blank lines. */
const plainWordArb = fc
  .tuple(fc.stringMatching(/^[a-zA-Z]{1,8}$/), fc.constantFrom('', '', '', ',', '.', '?', '!'))
  .filter(([w]) => w.toLowerCase() !== 'www')
  .map(([w, p]) => w + p);
const plainLineArb = fc.array(plainWordArb, { minLength: 1, maxLength: 6 }).map((ws) => ws.join(' '));
const plainBlockArb = fc.array(plainLineArb, { minLength: 1, maxLength: 3 }).map((ls) => ls.join('\n'));
const plainDocArb = fc
  .tuple(
    fc.array(plainBlockArb, { minLength: 1, maxLength: 4 }),
    fc.array(fc.constantFrom('\n\n', '\n\n\n'), { minLength: 4, maxLength: 4 }),
  )
  .map(([blocks, seps]) => ({
    content: blocks.reduce((acc, b, i) => (i === 0 ? b : acc + seps[i - 1] + b), ''),
    blocks,
  }));

// ── Observations on unfixed code ──────────────────────────────────────────────

describe('Preservation observations', () => {
  it('renders a user message as raw text in the right-aligned #0e639c bubble', () => {
    const content = '**bold** <b>x</b>\n- item';
    const { container } = render(<MessageBubble message={{ id: 'u', role: 'user', content }} />);
    const bubble = container.querySelector('.justify-end > div');
    expect(bubble).not.toBeNull();
    expect(bubble?.className).toContain('bg-[#0e639c]');
    expect(bubble?.className).toContain('whitespace-pre-wrap');
    expect(bubble?.textContent).toBe(content);
    expect(container.querySelector('strong, b, ul')).toBeNull();
  });

  it('shows a truncated tool result as plain monospace text on click', () => {
    const result = 'x'.repeat(600);
    const message: ChatMessage = {
      id: 'a',
      role: 'assistant',
      content: '',
      toolCalls: [{ name: 'read_file', args: { path: 'a.js' }, result }],
    };
    const { container } = render(<MessageBubble message={message} />);
    const button = toggles(container)[0];
    expect(button.textContent).toBe('📖read_filea.js✓');
    fireEvent.click(button);
    const panel = toolSection(container).querySelector('.font-mono.whitespace-pre-wrap');
    expect(panel?.textContent).toBe('x'.repeat(500) + '…');
  });

  it('shows only the cursor for an empty streaming assistant message', () => {
    const { container } = render(
      <MessageBubble message={{ id: 'a', role: 'assistant', content: '', streaming: true }} />,
    );
    expect(container.textContent).toBe('');
    expect(streamingCursor(container)).not.toBeNull();
    expect(container.querySelectorAll('span')).toHaveLength(1);
    expect(container.querySelector('p')).toBeNull();
  });
});

// ── Property 4 ────────────────────────────────────────────────────────────────

describe('Property 4: Preservation - User messages and tool calls are unchanged', () => {
  /** **Validates: Requirements 3.1, 3.10** */
  it('renders user messages with the same innerHTML as the legacy component', () => {
    fc.assert(
      fc.property(userContentArb, fc.boolean(), (content, streaming) => {
        const message: ChatMessage = { id: 'u', role: 'user', content, streaming };
        const current = render(<MessageBubble message={message} />);
        const legacy = render(<LegacyMessageBubble message={message} />);
        try {
          expect(current.container.innerHTML).toBe(legacy.container.innerHTML);
        } finally {
          current.unmount();
          legacy.unmount();
        }
      }),
      { numRuns: 30 },
    );
  });

  /** **Validates: Requirements 3.3, 3.10** */
  it('renders the tool-call section like the legacy component before and after each toggle', () => {
    fc.assert(
      fc.property(toolCallsArb, fc.boolean(), (toolCalls, streaming) => {
        const message: ChatMessage = { id: 'a', role: 'assistant', content: '', toolCalls, streaming };
        const current = render(<MessageBubble message={message} />);
        const legacy = render(<LegacyMessageBubble message={message} />);
        try {
          const same = () =>
            expect(toolSection(current.container).innerHTML).toBe(toolSection(legacy.container).innerHTML);
          same();
          // Expand each toggle in turn, then collapse each in turn.
          for (let pass = 0; pass < 2; pass++) {
            for (let i = 0; i < toolCalls.length; i++) {
              fireEvent.click(toggles(current.container)[i]);
              fireEvent.click(toggles(legacy.container)[i]);
              same();
            }
          }
        } finally {
          current.unmount();
          legacy.unmount();
        }
      }),
      { numRuns: 30 },
    );
  });
});

// ── Property 5 ────────────────────────────────────────────────────────────────

describe('Property 5: Preservation - Plain-text assistant replies keep their words and paragraphs', () => {
  /** **Validates: Requirements 3.2, 3.4** */
  it('renders the same words, one paragraph per block, and the cursor while streaming', () => {
    fc.assert(
      fc.property(plainDocArb, fc.boolean(), ({ content, blocks }, streaming) => {
        const message: ChatMessage = { id: 'a', role: 'assistant', content, streaming };
        const current = render(<MessageBubble message={message} />);
        const legacy = render(<LegacyMessageBubble message={message} />);
        try {
          const currentWords = words(current.container.textContent ?? '');
          const legacyWords = words(legacy.container.textContent ?? '');
          expect(currentWords).toEqual(legacyWords);
          expect(currentWords).toEqual(words(content));

          expect(paragraphCount(legacy.container)).toBe(blocks.length);
          expect(paragraphCount(current.container)).toBe(blocks.length);

          if (streaming) {
            expect(streamingCursor(current.container), 'streaming cursor').not.toBeNull();
          } else {
            expect(streamingCursor(current.container)).toBeNull();
          }
        } finally {
          current.unmount();
          legacy.unmount();
        }
      }),
      { numRuns: 30 },
    );
  });
});
