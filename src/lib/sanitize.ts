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

const SVG_TAGS = new Set([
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

const ALLOWED_HTML_TAGS = new Set([
  'DIV',
  'SPAN',
  'P',
  'A',
  'B',
  'BDO',
  'FONT',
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
  'G-IMG'
])

const COMMON_HTML_ATTRS = new Set([
  'class',
  'title',
  'dir',
  'lang',
  'role',
  'data-src-mp3',
  'data-type-block',
  'data-dobid',
  'jsname',
  'jsslot'
])

const TAG_HTML_ATTRS: Record<string, Set<string>> = {
  A: new Set(['href', 'data-href', 'target', 'rel']),
  IMG: new Set(['src', 'alt', 'width', 'height', 'loading']),
  TD: new Set(['colspan', 'rowspan']),
  TH: new Set(['colspan', 'rowspan']),
  OL: new Set(['start'])
}

const SVG_ATTRS = new Set([
  'class',
  'xmlns',
  'viewbox',
  'width',
  'height',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'd',
  'fill',
  'fill-opacity',
  'stroke',
  'stroke-width',
  'stroke-linecap',
  'stroke-linejoin',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'points',
  'transform',
  'font-size',
  'text-anchor'
])

const SAFE_IMAGE_DATA_URL = /^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i
const SAFE_HTTP_URL = /^https?:\/\//i
const CONTROL_CHARS = /[\u0000-\u001F\u007F\s]+/g
const SAFE_SVG_PAINT = /^(?:none|currentColor|transparent|#[0-9a-f]{3,8}|(?:rgb|rgba|hsl|hsla)\([0-9.,%\s]+\)|var\(--[a-z0-9-]+\)|[a-z]+)$/i
const SAFE_SVG_TRANSFORM = /^[a-z0-9.,\s()+-]+$/i
const SAFE_DIMENSION = /^\d+(?:\.\d+)?(?:px|%)?$/i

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

/**
 * Strip remote CSS fetches, at-rules, host/card selectors, and scope all remaining
 * rules strictly inside `.__dict_container` via CSS nesting.
 */
function sanitizeScopedStyleSheet(css: string): string {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '')
  // Reject any CSS containing @import, @font-face, url(), expression(), javascript:, etc.
  const strippedAtRules = withoutComments
    .replace(/@(?:import|charset|namespace)[^;]*;?/gi, '')
    .replace(/@(?:font-face|keyframes|-webkit-keyframes)[^{]*\{[\s\S]*?\}\s*/gi, '')

  const safeBlocks: string[] = []
  const ruleRegex = /([^{}@]+)\{([^{}]*)\}/g
  let match: RegExpExecArray | null

  while ((match = ruleRegex.exec(strippedAtRules))) {
    const rawSelectors = match[1].trim()
    const rawBody = match[2].trim()
    if (!rawSelectors || !rawBody) continue

    // Filter selectors so they cannot escape into host/card chrome
    const safeSelectors = rawSelectors
      .split(',')
      .map(s => s.trim())
      .filter(
        s =>
          Boolean(s) &&
          !/(?::host|:root|html\b|body\b|wh-card|\.word_card|\.toolbar|\.tabs)/i.test(s) &&
          /^[a-z0-9_.#\s>~+:[\]='"-]+$/i.test(s)
      )

    if (safeSelectors.length === 0) continue

    // Filter declarations: forbid any url(), expression(), behavior, position:fixed, z-index abuse
    const safeDecls = rawBody
      .split(';')
      .map(d => d.trim())
      .filter(d => {
        if (!d || !d.includes(':')) return false
        const colonIdx = d.indexOf(':')
        const prop = d.slice(0, colonIdx).trim().toLowerCase()
        const val = d.slice(colonIdx + 1).trim()
        if (!/^[a-z-]+$/.test(prop) || !val) return false
        if (/(?:url\s*\(|expression\s*\(|javascript:|vbscript:|behavior|-moz-binding|@import)/i.test(val)) {
          return false
        }
        if (prop === 'position' && /\bfixed\b/i.test(val)) return false
        return true
      })

    if (safeDecls.length > 0) {
      safeBlocks.push(`${safeSelectors.join(', ')} { ${safeDecls.join('; ')}; }`)
    }
  }

  if (safeBlocks.length === 0) return ''
  return `.__dict_container {\n${safeBlocks.join('\n')}\n}`
}

function sanitizeSvgAttributes(el: Element) {
  for (const attr of Array.from(el.attributes)) {
    const name = attr.name.toLowerCase()
    const value = attr.value.trim()

    if (!SVG_ATTRS.has(name)) {
      el.removeAttribute(attr.name)
      continue
    }

    if ((name === 'fill' || name === 'stroke') && !SAFE_SVG_PAINT.test(value)) {
      el.removeAttribute(attr.name)
      continue
    }

    if (name === 'transform' && !SAFE_SVG_TRANSFORM.test(value)) {
      el.removeAttribute(attr.name)
      continue
    }

    if ((name === 'width' || name === 'height') && !SAFE_DIMENSION.test(value)) {
      el.removeAttribute(attr.name)
      continue
    }

    if (name === 'xmlns' && value !== 'http://www.w3.org/2000/svg') {
      el.removeAttribute(attr.name)
    }
  }
}

function sanitizeHtmlAttributes(el: Element, tag: string) {
  const tagSpecific = TAG_HTML_ATTRS[tag]

  for (const attr of Array.from(el.attributes)) {
    const name = attr.name.toLowerCase()
    const value = attr.value

    const allowed = COMMON_HTML_ATTRS.has(name) || Boolean(tagSpecific?.has(name))
    if (!allowed) {
      el.removeAttribute(attr.name)
      continue
    }

    if (name === 'href') {
      if (!isSafeHref(value)) el.removeAttribute(attr.name)
      continue
    }

    if (name === 'data-href') {
      if (!isSafeDataHref(value)) el.removeAttribute(attr.name)
      continue
    }

    if (name === 'src') {
      if (!isSafeSrc(value)) el.removeAttribute(attr.name)
      continue
    }

    if (name === 'data-src-mp3') {
      if (!isSafeAudioUrl(value)) el.removeAttribute(attr.name)
      continue
    }

    if (name === 'target' && value !== '_blank') {
      el.removeAttribute(attr.name)
      continue
    }

    if (name === 'loading' && value !== 'lazy' && value !== 'eager') {
      el.removeAttribute(attr.name)
      continue
    }

    if ((name === 'width' || name === 'height') && !SAFE_DIMENSION.test(value.trim())) {
      el.removeAttribute(attr.name)
    }
  }

  if (tag === 'A' && el.getAttribute('target') === '_blank') {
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
    const scoped = sanitizeScopedStyleSheet(el.textContent ?? '')
    if (!scoped) {
      el.remove()
      return
    }
    el.textContent = scoped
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

  if (SVG_TAGS.has(tag)) {
    sanitizeSvgAttributes(el)
    return
  }

  if (!ALLOWED_HTML_TAGS.has(tag)) {
    const parent = el.parentNode
    if (!parent) return
    while (el.firstChild) {
      parent.insertBefore(el.firstChild, el)
    }
    parent.removeChild(el)
    return
  }

  sanitizeHtmlAttributes(el, tag)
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
