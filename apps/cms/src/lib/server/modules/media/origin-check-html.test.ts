// The media addresses an origin check takes from a frontend page (docs/adr/0031).
import { describe, expect, it } from 'vitest';
import {
  decodeBody,
  isHtml,
  mediaAddresses,
  prefixedAddresses,
  srcsetUrls,
} from './origin-check-html.ts';

const CMS = 'https://cms.example.com/uploads/';
const R2 = 'https://media.example.com/';
const PAGE = 'https://www.example.com/en/about';

describe('srcsetUrls', () => {
  it('reads the candidates with and without descriptors', () => {
    expect(srcsetUrls('a.jpg 480w, b.jpg 960w')).toEqual(['a.jpg', 'b.jpg']);
    expect(srcsetUrls('  a.jpg, b.jpg 2x ,  c.jpg,,')).toEqual(['a.jpg', 'b.jpg', 'c.jpg']);
    // A comma inside a URL belongs to it (HTML's parser does the same).
    expect(srcsetUrls('a.jpg,b.jpg 2x')).toEqual(['a.jpg,b.jpg']);
    expect(srcsetUrls('a.jpg 1x (bogus, descriptor), b.jpg')).toEqual(['a.jpg', 'b.jpg']);
    expect(srcsetUrls('https://x.test/a,b.jpg 1x')).toEqual(['https://x.test/a,b.jpg']);
    expect(srcsetUrls('')).toEqual([]);
    expect(srcsetUrls(' , ,')).toEqual([]);
  });
});

describe('prefixedAddresses', () => {
  it('finds addresses that start with a prefix, up to a quote, space or bracket', () => {
    const text = `url(${CMS}a.png) "${R2}b/c.webp", ${CMS}d.pdf?x=1 nothing ${CMS}`;
    expect(prefixedAddresses(text, [CMS, R2])).toEqual([
      `${CMS}a.png`,
      `${CMS}d.pdf?x=1`,
      `${R2}b/c.webp`,
    ]);
  });

  it('stays linear on long values', () => {
    const value = `${CMS.repeat(2_000)}x`;
    const started = performance.now();
    expect(prefixedAddresses(value, [CMS])).toEqual([value]);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('mediaAddresses', () => {
  it('takes media from the usual places, wherever they point, place by place', () => {
    const html = `<!doctype html><html><head>
      <link rel="icon" href="/favicon.ico">
      <link rel="apple-touch-icon" href="${R2}apple.png">
      <link rel="preload" as="image" href="/hero.webp" imagesrcset="/hero-2x.webp 2x">
      <link rel="preload" as="font" href="/font.woff2">
      <link rel="stylesheet" href="/site.css">
      <meta property="og:image" content="${CMS}og.jpg">
      <meta name="twitter:image" content="https://cdn.example.net/tw.jpg">
      <meta name="description" content="${R2}not-media-but-prefixed.jpg">
    </head><body>
      <img src="photo.jpg#frag" srcset="photo-480.jpg 480w, photo-960.jpg 960w">
      <picture><source srcset="${R2}p.avif 1x" type="image/avif"><img src="/p.jpg"></picture>
      <video src="${CMS}clip.mp4" poster="${CMS}poster.jpg"></video>
      <audio src="/a.mp3"></audio>
      <input type="IMAGE" src="/button.png">
      <embed src="/doc.pdf"><object data="/obj.svg"></object>
      <img src="data:image/png;base64,AAAA"><img src="javascript:void(0)"><img src="">
      <a href="/en/contact">contact</a>
      <img src="photo.jpg">
    </body></html>`;
    expect(mediaAddresses(html, PAGE, [])).toEqual([
      'https://www.example.com/en/photo.jpg',
      'https://www.example.com/p.jpg',
      'https://www.example.com/en/photo-480.jpg',
      'https://www.example.com/en/photo-960.jpg',
      `${R2}p.avif`,
      `${CMS}clip.mp4`,
      `${CMS}poster.jpg`,
      'https://www.example.com/a.mp3',
      'https://www.example.com/button.png',
      'https://www.example.com/doc.pdf',
      'https://www.example.com/obj.svg',
      'https://www.example.com/favicon.ico',
      `${R2}apple.png`,
      'https://www.example.com/hero.webp',
      'https://www.example.com/hero-2x.webp',
      `${CMS}og.jpg`,
      'https://cdn.example.net/tw.jpg',
    ]);
  });

  it('also takes any attribute or JSON-LD string on the CMS or R2', () => {
    const html = `<html><body>
      <a href="${CMS}report.pdf">report</a>
      <div data-src="${R2}lazy.webp" style="background-image: url('${CMS}bg.png')"></div>
      <a href="https://elsewhere.example.org/x.pdf">elsewhere</a>
      <script type="application/ld+json">{"@type":"Article","image":["${R2}ld.jpg"],
        "publisher":{"logo":{"url":"${CMS}logo.png"}}}</script>
      <script type="application/ld+json">not json ${CMS}raw.png</script>
      <script>var x = "${CMS}script-only.png";</script>
    </body></html>`;
    expect(mediaAddresses(html, PAGE, [CMS, R2])).toEqual([
      `${CMS}report.pdf`,
      `${R2}lazy.webp`,
      `${CMS}bg.png`,
      `${R2}ld.jpg`,
      `${CMS}logo.png`,
      `${CMS}raw.png`,
    ]);
    // Without prefixes, only the media places count.
    expect(mediaAddresses(html, PAGE, [])).toEqual([]);
  });

  it('resolves against <base href> and never loads or runs anything', () => {
    const html = `<html><head><base href="https://static.example.com/assets/">
      <script>document.write('<img src="/injected.png">')</script></head>
      <body><img src="a.png" onerror="alert(1)"><iframe src="/frame"></iframe></body></html>`;
    expect(mediaAddresses(html, PAGE, [])).toEqual(['https://static.example.com/assets/a.png']);
  });
});

describe('page bodies', () => {
  it('decodes the charset the headers name, else UTF-8', () => {
    const latin1 = new Uint8Array([0x63, 0x61, 0x66, 0xe9]);
    expect(decodeBody(latin1, 'text/html; charset=ISO-8859-1')).toBe('café');
    expect(decodeBody(new TextEncoder().encode('café'), 'text/html')).toBe('café');
    expect(decodeBody(new TextEncoder().encode('café'), 'text/html; charset=bogus')).toBe('café');
  });

  it('knows HTML content types', () => {
    expect(isHtml('text/html; charset=utf-8')).toBe(true);
    expect(isHtml('application/xhtml+xml')).toBe(true);
    expect(isHtml('TEXT/HTML')).toBe(true);
    expect(isHtml('application/json')).toBe(false);
    expect(isHtml(null)).toBe(false);
  });
});
