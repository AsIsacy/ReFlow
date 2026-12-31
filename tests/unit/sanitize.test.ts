import { describe, expect, it } from 'vitest'
import { sanitizeHtml } from '../../src/lib/sanitize'
import { safeEmphasizeWordInText } from '../../src/lib/utils'

describe('sanitizeHtml', () => {
  it('strips scripts, iframes, inline event handlers, and dangerous URLs', () => {
    const dirty = `
      <div class="def" onclick="alert(1)">
        <script>window.__xss = true</script>
        <iframe src="https://evil.example"></iframe>
        <img src="x" onerror="alert(2)">
        <a href="javascript:alert(3)" target="_blank">bad link</a>
        <a href="https://example.com/word" target="_blank">good link</a>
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
    expect(clean).toContain('href="https://example.com/word"')
    expect(clean).toContain('rel="noopener noreferrer"')
    expect(clean).toContain('data-href="https://www.collinsdictionary.com/dictionary/english/test"')
    expect(clean).toContain('data-src-mp3="https://audio.dict.cn/test.mp3"')
  })

  it('blocks svg data URIs while allowing safe raster image data URIs', () => {
    const dirty = `
      <img id="svg" src="data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+">
      <img id="png" src="data:image/png;base64,iVBORw0KGgo=">
    `
    const clean = sanitizeHtml(dirty)
    expect(clean).not.toContain('data:image/svg+xml')
    expect(clean).toContain('data:image/png;base64,iVBORw0KGgo=')
  })

  it('removes style tags by default and sanitizes them when allowStyles is true', () => {
    const input = `<style>@import url("https://evil.example/a.css"); .lr_container { color: red; width: expression(1); }</style><div class="lr_container">ok</div>`

    const withoutStyles = sanitizeHtml(input)
    expect(withoutStyles).not.toContain('<style')
    expect(withoutStyles).toContain('ok')

    const withStyles = sanitizeHtml(input, { allowStyles: true })
    expect(withStyles).toContain('<style>')
    expect(withStyles).toContain('.lr_container')
    expect(withStyles).not.toContain('@import')
    expect(withStyles).not.toContain('expression(')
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
