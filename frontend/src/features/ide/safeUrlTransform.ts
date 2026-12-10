import { defaultUrlTransform } from 'react-markdown';

const SAFE_SCHEME = /^(https?|mailto)$/i;

/**
 * URL transform for assistant Markdown.
 *
 * - Every `src` is blanked: images from model output are never loaded.
 * - Other URLs go through react-markdown's `defaultUrlTransform` first, then
 *   only `http`, `https`, `mailto` or scheme-less (relative, `#fragment`) URLs
 *   are kept. Anything else returns `''`.
 */
export function safeUrlTransform(url: string, key: string): string {
  if (key === 'src') return '';

  const value = defaultUrlTransform(url);
  if (!value) return '';

  const colon = value.indexOf(':');
  const slash = value.indexOf('/');
  const question = value.indexOf('?');
  const hash = value.indexOf('#');

  const isRelative =
    colon === -1 ||
    (slash !== -1 && colon > slash) ||
    (question !== -1 && colon > question) ||
    (hash !== -1 && colon > hash);
  if (isRelative) return value;

  return SAFE_SCHEME.test(value.slice(0, colon)) ? value : '';
}
