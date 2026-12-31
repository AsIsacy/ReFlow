const BLOCKED_TAGS = new Set([
  'SCRIPT',
  'IFRAME',
  'OBJECT',
  'EMBED',
  'APPLET',
  'FRAME',
  'FRAMESET',
  'FORM',
  'INPUT',
  'BUTTON',
  'TEXTAREA',
  'SELECT',
  'OPTION',
  'OPTGROUP',
  'META',
  'LINK',
  'BASE',
  'NOSCRIPT',
  'TEMPLATE',
  'DIALOG',
  'AUDIO',
  'VIDEO',
  'SOURCE',
  'TRACK',
  'CANVAS'
])

const ALLOWED_TAGS = new Set([
  'DIV',
  'SPAN',
  'P',
  'A',
  'B',
  'STRONG',
  'I',
  'EM',
  'U',
  'S',
  'DEL',
  'INS',
  'SMALL',
  'SUB',
  'SUP',
  'BR',
  'HR',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'UL',
  'OL',
  'LI',
  'DL',
  'DT',
  'DD',
  'SECTION',
  'ARTICLE',
  'HEADER',
  'FOOTER',
  'NAV',
  'MAIN',
  'ASIDE',
  'FIGURE',
  'FIGCAPTION',
  'BLOCKQUOTE',
  'Q',
  'CITE',
  'ABBR',
  'MARK',
  'RUBY',
  'RT',
  'RP',
  'PRE',
  'CODE',
  'TABLE',
  'THEAD',
  'TBODY',
  'TFOOT',
  'TR',
  'TH',
  'TD',
  'CAPTION',
  'COLGROUP',
  'COL',
  'IMG',
  'G-IMG',
  'SVG',
  'G',
  'CIRCLE',
  'PATH',
  'TEXT',
  'LINE',
  'POLYGON',
  'POLYLINE',
  'RECT',
  'ELLIPSE',
  'DEFS',
  'TITLE'
])

const SAFE_IMAGE_DATA_URL = /^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i
const SAFE_HTTP_URL = /^https?:\/\//i
const CONTROL_CHARS = /[\u0000-\u001F\u007F\s]+/g

function isSafeHref(raw: string): boolean {
  const normalized = raw.replace(CONTROL_CHARS, '')
  if (!normalized) return false
  if (normalized.startsWith('#') || normalized.startsWith('/')) return true
  return SAFE_HTTP_URL.test(normalized)
}

function isSafeDataHref(raw: string): boolean {
  const normalized = raw.replace(CONTROL_CHARS, '')
  if (!normalized) return false
  if (normalized.startsWith('#') || normalized.startsWith('/')) return true
  if (SAFE_HTTP_URL.test(normalized)) return true
  // Allow plain word/path tokens without URL schemes
  return !normalized.includes(':')
}

function isSafeSrc(raw: string): boolean {
  const trimmed = raw.trim()
  const normalized = trimmed.replace(CONTROL_CHARS, '')
  if (!normalized) return false
  if (normalized.startsWith('/')) return true
  if (SAFE_HTTP_URL.test(normalized)) return true
  return SAFE_IMAGE_DATA_URL.test(trimmed)
}

function isSafeAudioUrl(raw: string): boolean {
  const normalized = raw.replace(CONTROL_CHARS, '')
  return SAFE_HTTP_URL.test(normalized)
}

function sanitizeInlineStyle(raw: string): string {
  const normalized = raw.replace(/\/\*[\s\S]*?\*\//g, '')
  if (/(?:expression|javascript|vbscript|behavior|@import|-moz-binding|url\s*\()/i.test(normalized)) {
    return ''
  }
  return raw
}

function sanitizeStyleSheet(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/@import[^;]*;?/gi, '')
    .replace(/expression\s*\([^)]*\)/gi, '')
    .replace(/url\s*\(\s*(['"]?)\s*(?:javascript|vbscript|data):[^)]*\1\s*\)/gi, 'none')
}

function sanitizeElementAttributes(el: Element) {
  for (const attr of Array.from(el.attributes)) {
    const name = attr.name.toLowerCase()
    const value = attr.value

    if (name.startsWith('on') || name === 'srcdoc' || name === 'formaction' || name === 'xlink:href') {
      el.removeAttribute(attr.name)
      continue
    }

    if (name === 'href') {
      if (!isSafeHref(value)) {
        el.removeAttribute(attr.name)
      }
      continue
    }

    if (name === 'data-href') {
      if (!isSafeDataHref(value)) {
        el.removeAttribute(attr.name)
      }
      continue
    }

    if (name === 'src') {
      if (!isSafeSrc(value)) {
        el.removeAttribute(attr.name)
      }
      continue
    }

    if (name === 'data-src-mp3') {
      if (!isSafeAudioUrl(value)) {
        el.removeAttribute(attr.name)
      }
      continue
    }

    if (name === 'style') {
      const safe = sanitizeInlineStyle(value)
      if (!safe) {
        el.removeAttribute(attr.name)
      } else if (safe !== value) {
        el.setAttribute(attr.name, safe)
      }
    }
  }

  if (el.tagName.toUpperCase() === 'A' && el.getAttribute('target') === '_blank') {
    const existingRel = new Set((el.getAttribute('rel') ?? '').split(/\s+/).filter(Boolean))
    existingRel.add('noopener')
    existingRel.add('noreferrer')
    el.setAttribute('rel', Array.from(existingRel).join(' '))
  }
}

function sanitizeNode(node: Node, allowStyles: boolean) {
  if (node.nodeType === Node.COMMENT_NODE) {
    node.parentNode?.removeChild(node)
    return
  }

  if (node.nodeType !== Node.ELEMENT_NODE) {
    return
  }

  const el = node as Element
  const tag = el.tagName.toUpperCase()

  if (tag === 'STYLE') {
    if (!allowStyles) {
      el.remove()
      return
    }
    el.textContent = sanitizeStyleSheet(el.textContent ?? '')
    for (const attr of Array.from(el.attributes)) {
      el.removeAttribute(attr.name)
    }
    return
  }

  if (BLOCKED_TAGS.has(tag)) {
    el.remove()
    return
  }

  const children = Array.from(el.childNodes)
  for (const child of children) {
    sanitizeNode(child, allowStyles)
  }

  if (!ALLOWED_TAGS.has(tag)) {
    const parent = el.parentNode
    if (!parent) return
    while (el.firstChild) {
      parent.insertBefore(el.firstChild, el)
    }
    parent.removeChild(el)
    return
  }

  sanitizeElementAttributes(el)
}

export function sanitizeHtml(html: string, options: { allowStyles?: boolean } = {}): string {
  if (!html) return ''
  const allowStyles = options.allowStyles ?? false
  const template = document.createElement('template')
  template.innerHTML = html

  for (const child of Array.from(template.content.childNodes)) {
    sanitizeNode(child, allowStyles)
  }

  return template.innerHTML
}
