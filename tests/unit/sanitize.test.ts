import { describe, expect, it, vi } from 'vitest'

vi.mock('../../src/content/adapters/fetch', () => ({
  fetchText: vi.fn()
}))

import { sanitizeHtml } from '../../src/lib/sanitize'
import { safeEmphasizeWordInText } from '../../src/lib/utils'
import { CollinsDict } from '../../src/content/adapters/collins'
import { LongManDict } from '../../src/content/adapters/longman'
import { HaiCiDict } from '../../src/content/adapters/haici'

describe('sanitizeHtml', () => {
  it('strips scripts, iframes, event handlers, clobbering attrs, srcset, ping, style, and dangerous URLs', () => {
    const dirty = `
      <div id="toolbar" name="card" class="def" style="position:fixed;inset:0;background:url(https://evil.test/track)" onclick="alert(1)">
        <script>window.__xss = true</script>
        <iframe src="https://evil.example"></iframe>
        <img src="https://example.com/a.png" srcset="https://evil.example/leak.png 2x" onerror="alert(2)" alt="ok">
        <a href="javascript:alert(3)" ping="https://evil.example/ping" target="_blank">bad link</a>
        <a href="https://example.com/word" ping="https://evil.example/ping" target="_blank">good link</a>
        <a data-href="javascript:alert(4)">bad dict link</a>
        <a data-href="https://www.collinsdictionary.com/dictionary/english/test">good dict link</a>
        <span data-src-mp3="javascript:alert(5)">bad audio</span>
        <span data-src-mp3="https://audio.dict.cn/test.mp3">good audio</span>
      </div>
    `
    const clean = sanitizeHtml(dirty)

    expect(clean).not.toContain('<script')
    expect(clean).not.toContain('<iframe')
    expect(clean).not.toContain('onclick')
    expect(clean).not.toContain('onerror')
    expect(clean).not.toContain('javascript:')
    expect(clean).not.toContain('srcset')
    expect(clean).not.toContain('ping=')
    expect(clean).not.toContain('id="toolbar"')
    expect(clean).not.toContain('name="card"')
    expect(clean).not.toContain('style=')
    expect(clean).toContain('href="https://example.com/word"')
    expect(clean).toContain('rel="noopener noreferrer"')
    expect(clean).toContain('data-href="https://www.collinsdictionary.com/dictionary/english/test"')
    expect(clean).toContain('data-src-mp3="https://audio.dict.cn/test.mp3"')
  })

  it('blocks svg data URIs while allowing safe raster image data URIs', () => {
    const dirty = `
      <img src="data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+">
      <img src="data:image/png;base64,iVBORw0KGgo=">
    `
    const clean = sanitizeHtml(dirty)
    expect(clean).not.toContain('data:image/svg+xml')
    expect(clean).toContain('data:image/png;base64,iVBORw0KGgo=')
  })

  it('scopes allowed styles inside .__dict_container and strips remote CSS fetches & host selectors', () => {
    const input = `
      <style>
        @import url("https://evil.example/a.css");
        @font-face { font-family: evil; src: url("https://evil.example/f.woff2"); }
        :host { display: none; }
        .word_card .toolbar { display: none; }
        .lr_container { color: red; background: url("https://evil.example/bg.png"); position: fixed; width: expression(1); font-weight: bold; }
      </style>
      <div class="lr_container">ok</div>
    `

    const withoutStyles = sanitizeHtml(input)
    expect(withoutStyles).not.toContain('<style')
    expect(withoutStyles).toContain('ok')

    const withStyles = sanitizeHtml(input, { allowStyles: true })
    expect(withStyles).toContain('<style>')
    expect(withStyles).toContain('.__dict_container {')
    expect(withStyles).toContain('.lr_container')
    expect(withStyles).toContain('color: red')
    expect(withStyles).toContain('font-weight: bold')
    expect(withStyles).not.toContain('@import')
    expect(withStyles).not.toContain('@font-face')
    expect(withStyles).not.toContain('url(')
    expect(withStyles).not.toContain('expression(')
    expect(withStyles).not.toContain(':host')
    expect(withStyles).not.toContain('.word_card')
    expect(withStyles).not.toContain('position: fixed')
  })

  it('preserves safe SVG pie-chart attributes while stripping unsafe paint URLs and handlers', () => {
    const svg = `
      <svg width="100%" height="400" xmlns="http://www.w3.org/2000/svg" onload="alert(1)">
        <g transform="translate(200,200)">
          <path d="M 0 0 L 10 10 Z" fill="rgba(10,20,30,0.6)"></path>
          <path d="M 0 0 L 20 20 Z" fill="url(https://evil.example/f.svg#x)"></path>
          <line x1="0" y1="0" x2="10" y2="10" stroke="var(--txt-color)"></line>
        </g>
      </svg>
    `
    const clean = sanitizeHtml(svg)
    expect(clean).not.toContain('onload')
    expect(clean).not.toContain('url(https://evil.example')
    expect(clean).toContain('fill="rgba(10,20,30,0.6)"')
    expect(clean).toContain('stroke="var(--txt-color)"')
    expect(clean).toContain('transform="translate(200,200)"')
  })
})

describe('adapter getWordByHref safety', () => {
  it('validates hosts and gracefully returns empty string on malformed hrefs', () => {
    const collins = new CollinsDict()
    expect(collins.getWordByHref('https://www.collinsdictionary.com/dictionary/english/Resilient')).toBe('resilient')
    expect(collins.getWordByHref('https://evil.example/dictionary/english/resilient')).toBe('')
    expect(collins.getWordByHref('https://www.collinsdictionary.com/dictionary/english/%E0%A4%A')).toBe('')
    expect(collins.getWordByHref('not a valid :::// url')).toBe('')

    const longman = new LongManDict()
    expect(longman.getWordByHref('https://www.ldoceonline.com/dictionary/ephemeral')).toBe('ephemeral')
    expect(longman.getWordByHref('/search/english/direct/?q=Ephemeral')).toBe('ephemeral')
    expect(longman.getWordByHref('https://evil.example/dictionary/ephemeral')).toBe('')

    const haici = new HaiCiDict()
    expect(haici.getWordByHref('https://dict.cn/search?q=Mellifluous')).toBe('mellifluous')
    expect(haici.getWordByHref('https://dict.cn/%E0%A4%A')).toBe('')
    expect(haici.getWordByHref('https://evil.example/search?q=test')).toBe('')
  })
})

describe('safeEmphasizeWordInText', () => {
  it('escapes HTML and matches whole words without corrupting substrings or regex chars', () => {
    const result = safeEmphasizeWordInText('<b>cat</b> sat at the mat & rat.', 'at|sat')
    expect(result).toBe('&lt;b&gt;cat&lt;/b&gt; <b>sat</b> <b>at</b> the mat &amp; rat.')
  })

  it('handles special regex characters safely', () => {
    const result = safeEmphasizeWordInText('test (a+b) value', 'test|(a+b)')
    expect(result).toContain('<b>test</b>')
  })
})
