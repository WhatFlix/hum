// What browsers may do on the pages this node serves. Memos, mottoes, names and peers come from strangers: even if one
// slipped past escaping, it could neither run nor send anything anywhere.
import { createHash } from 'node:crypto';

/** The policy for a page: only this node's own script files run, and the inline scripts given here, word for word. */
export function pagePolicy(...inline: string[]): string {
  const allowed = ["'self'", ...inline.map((s) => `'sha256-${createHash('sha256').update(s).digest('base64')}'`)].join(' ');
  return `default-src 'none'; script-src ${allowed}; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
}

/**
 * A page file, ready to send, and its policy. Only for files that come with Groat: never for a page with anything
 * filled in, or a script that got into it would be allowed too.
 */
export function pageFile(raw: string): { html: string; policy: string } {
  const html = raw.replace(/\r\n?/g, '\n'); // browsers do this before they compare a script with the policy
  return { html, policy: pagePolicy(...[...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])) };
}
