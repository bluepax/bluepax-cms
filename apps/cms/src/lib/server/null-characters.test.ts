import { describe, expect, it } from 'vitest';
import { contentInput } from './modules/pages/forms.ts';
import { postInput } from './modules/posts/forms.ts';
import { itemInput } from './modules/catalog/forms.ts';
import { guardBody, nullCharacterStatus, parseJson } from './null-characters.ts';

const refuse = (): never => {
  throw new Error('refused');
};

function post(body: BodyInit): Request {
  const request = new Request('https://cms.example.com/x', { method: 'POST', body });
  guardBody(request, refuse);
  return request;
}

function form(fields: [string, string | File][]): FormData {
  const data = new FormData();
  for (const [name, value] of fields) data.append(name, value);
  return data;
}

describe('U+0000 in admin requests', () => {
  it('refuses addresses (404) and parameters (400), not the text "%00"', () => {
    const status = (path: string) => nullCharacterStatus(new URL(path, 'https://cms.example.com'));
    expect(status('/pages/%00')).toBe(404);
    expect(status('/pages/a%00b?q=%00')).toBe(404);
    expect(status('/pages?q=a%00b')).toBe(400);
    expect(status('/pages?q=ok&%00=1')).toBe(400);
    expect(status('/pages?q=ok')).toBeNull();
    expect(status('/pages/%2500?q=%2500')).toBeNull();
    expect(status('/login?next=%2Fpages%3Fq%3D%2500')).toBeNull();
  });

  it('refuses form fields by value and by name, and passes everything else on', async () => {
    await expect(post(form([['title', 'a\0b']])).formData()).rejects.toThrow('refused');
    await expect(post(form([['ti\0tle', 'a']])).formData()).rejects.toThrow('refused');
    await expect(post(new URLSearchParams({ email: '\0' })).formData()).rejects.toThrow('refused');
    const file = new File([new Uint8Array([0, 1, 0])], 'a.bin');
    const read = await post(
      form([
        ['code', String.raw`"\u0000"`],
        ['tag', 'a'],
        ['tag', 'b'],
        ['file', file],
      ]),
    ).formData();
    // The escape as text is an ordinary value, e.g. in the tracking module's custom code.
    expect(read.get('code')).toBe(String.raw`"\u0000"`);
    expect(read.getAll('tag')).toEqual(['a', 'b']);
    expect([...new Uint8Array(await (read.get('file') as File).arrayBuffer())]).toEqual([0, 1, 0]);
  });

  it('refuses the escape in JSON, in values and in keys', async () => {
    expect(() => parseJson('{"a":["\\u0000"]}')).toThrow(SyntaxError);
    expect(() => parseJson('{"\\u0000":1}')).toThrow(SyntaxError);
    expect(parseJson('{"a":["\\\\u0000",1,null]}')).toEqual({ a: ['\\u0000', 1, null] });
    await expect(post('{"locale":"\\u0000"}').json()).rejects.toThrow(SyntaxError);
    expect(await post('{"locale":"en"}').json()).toEqual({ locale: 'en' });
  });

  it('names the JSON field of an editor that has it', () => {
    const bad = JSON.stringify([{ text: '\0' }]);
    const invalid = (name: string) =>
      expect.objectContaining({ code: 'invalid', details: { fields: [name] } });
    expect(() => contentInput(form([['blocks', bad]]))).toThrow(invalid('blocks'));
    expect(() => postInput(form([['body', bad]]))).toThrow(invalid('body'));
    expect(() => postInput(form([['shared', bad]]))).toThrow(invalid('shared'));
    expect(() => itemInput(form([['description', bad]]))).toThrow(invalid('description'));
    expect(() => itemInput(form([['shared', bad]]))).toThrow(invalid('shared'));
  });
});
