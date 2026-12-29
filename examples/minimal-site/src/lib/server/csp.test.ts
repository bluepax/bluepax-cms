import { describe, expect, it } from 'vitest';
import { contentSecurityPolicy } from './csp.ts';

const base = { tracking: null, nonce: 'n0nce', turnstile: false };
const directives = (policy: string) =>
  Object.fromEntries(
    policy.split('; ').map((directive) => {
      const [name, ...sources] = directive.split(' ');
      return [name, sources.join(' ')];
    }),
  );

describe('contentSecurityPolicy', () => {
  it('allows the media prefixes `/site` names and nothing else, each once', () => {
    const policy = contentSecurityPolicy({
      ...base,
      mediaOrigins: [
        'https://media.example.com',
        'https://cms.example.com',
        'https://media.example.com',
      ],
    });
    const media = "'self' data: https://media.example.com https://cms.example.com";
    expect(directives(policy)).toMatchObject({ 'img-src': media, 'media-src': media });
  });

  it('allows no other host while the site could not be loaded', () => {
    expect(contentSecurityPolicy(base)).not.toMatch(/https?:/);
  });

  it('adds the listed hosts once to each kind of source', () => {
    const host = 'https://static.example.com';
    const csp = directives(
      contentSecurityPolicy({ ...base, tracking: { head: '', body: '', sources: [host] } }),
    );
    expect(csp).toMatchObject({
      'script-src': `'self' ${host}`,
      'img-src': `'self' data: ${host}`,
      'media-src': "'self' data:",
      'connect-src': `'self' ${host}`,
      'frame-src': host,
    });
  });
});
