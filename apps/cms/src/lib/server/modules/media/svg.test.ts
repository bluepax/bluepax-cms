// sanitizeSvg when DOMPurify gives up: since DOMPurify 3.5.1 `RETURN_DOM` is typed `Element | null`
// (null when it cannot parse the markup). Real SVG strings that pass the XML checks do not get
// there, so DOMPurify is replaced here to return null.
import { describe, expect, it, vi } from 'vitest';
import { MediaError } from './errors.ts';
import { sanitizeSvg } from './files.ts';

const sanitize = vi.fn((): Element | null => null);
vi.mock('dompurify', () => ({ default: () => ({ sanitize, addHook: vi.fn() }) }));

describe('sanitizeSvg without a DOM from DOMPurify', () => {
  it('refuses the file as invalid', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>';
    let error: unknown;
    try {
      sanitizeSvg(new TextEncoder().encode(svg));
    } catch (e) {
      error = e;
    }
    expect(sanitize).toHaveBeenCalledOnce();
    expect(error).toBeInstanceOf(MediaError);
    expect((error as MediaError).code).toBe('invalid_file');
  });
});
