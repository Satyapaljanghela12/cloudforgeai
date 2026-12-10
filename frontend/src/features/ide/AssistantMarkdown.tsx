import { memo } from 'react';
import Markdown from 'react-markdown';
import type { Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { safeUrlTransform } from './safeUrlTransform';
import './aiMarkdown.css';

/**
 * Renders assistant chat content as GitHub-flavoured Markdown.
 *
 * Safety: no rehype-raw / allowDangerousHtml, so raw HTML in model output is
 * shown as inert text. Unsafe link targets are blanked by `safeUrlTransform`
 * and rendered as plain text; images are rendered as their alt text only.
 */

const remarkPlugins = [remarkGfm];

const components: Components = {
  a({ href, children }) {
    if (!href) {
      return <span className="ai-md-link-blocked">{children}</span>;
    }
    return (
      <a href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  },
  img({ alt }) {
    return <span>{alt}</span>;
  },
  table({ children }) {
    return (
      <div className="ai-md-table-wrap">
        <table>{children}</table>
      </div>
    );
  },
};

function AssistantMarkdownInner({ content }: { content: string }) {
  return (
    <div className="ai-markdown">
      <Markdown remarkPlugins={remarkPlugins} urlTransform={safeUrlTransform} components={components}>
        {content}
      </Markdown>
    </div>
  );
}

export const AssistantMarkdown = memo(AssistantMarkdownInner);
