/**
 * Zero-dependency config parsers for JSONC and TOML (Codex / OpenCode MCP configs).
 *
 * - `stripJsonc`: character-level state machine that strips `//` and `/* *\/` comments
 *   plus trailing commas while strictly preserving string literals (`"https://..."`).
 * - `parseTomlMcp`: lightweight TOML parser supporting `[mcp_servers.<name>]`,
 *   quoted table segments `[mcp_servers."a.b"]`, subtables (`.env`, `.http_headers`,
 *   `.env_http_headers`), inline tables `{ k = "v" }`, single-quoted Windows literal
 *   strings `'C:\path'`, multiline arrays, and `#` inside strings.
 *
 * @module @dsh-sora/dsh-session-import/core/parsers
 */

/** Strip UTF-8 BOM, JSONC comments, and trailing commas safely via character-level state machine. */
export function stripJsonc(raw: string): string {
  const src = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw

  // Pass 1: strip // and /* */ comments outside double-quoted strings.
  let noComments = ''
  let i = 0
  let inString = false
  while (i < src.length) {
    const ch = src[i]!
    const next = src[i + 1]
    if (inString) {
      noComments += ch
      if (ch === '\\' && i + 1 < src.length) {
        noComments += src[i + 1]!
        i += 2
        continue
      }
      if (ch === '"') {
        inString = false
      }
      i += 1
      continue
    }

    if (ch === '"') {
      inString = true
      noComments += ch
      i += 1
      continue
    }

    if (ch === '/' && next === '/') {
      i += 2
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') {
        i += 1
      }
      continue
    }

    if (ch === '/' && next === '*') {
      i += 2
      while (i < src.length) {
        if (src[i] === '*' && src[i + 1] === '/') {
          i += 2
          break
        }
        if (src[i] === '\n') noComments += '\n'
        i += 1
      }
      continue
    }

    noComments += ch
    i += 1
  }

  // Pass 2: strip trailing commas before `}` or `]` outside strings.
  let out = ''
  i = 0
  inString = false
  while (i < noComments.length) {
    const ch = noComments[i]!
    if (inString) {
      out += ch
      if (ch === '\\' && i + 1 < noComments.length) {
        out += noComments[i + 1]!
        i += 2
        continue
      }
      if (ch === '"') inString = false
      i += 1
      continue
    }

    if (ch === '"') {
      inString = true
      out += ch
      i += 1
      continue
    }

    if (ch === ',') {
      let j = i + 1
      while (j < noComments.length && /\s/.test(noComments[j]!)) {
        j += 1
      }
      if (noComments[j] === '}' || noComments[j] === ']') {
        i += 1
        continue
      }
    }

    out += ch
    i += 1
  }

  return out
}

/**
 * Format a JSON syntax error WITHOUT ever echoing raw input snippets from V8/Node
 * `SyntaxError.message`, preventing secrets inside malformed JSON from leaking into
 * API responses or scan warnings.
 */
export function formatSafeJsonParseError(err: unknown): string {
  if (err instanceof Error && typeof err.message === 'string') {
    const lineCol = /\bline\s+(\d+)\s+column\s+(\d+)\b/i.exec(err.message)
    if (lineCol) {
      return `Invalid JSON syntax (line ${lineCol[1]}, column ${lineCol[2]})`
    }
    const pos = /\bposition\s+(\d+)\b/i.exec(err.message)
    if (pos) {
      return `Invalid JSON syntax (position ${pos[1]})`
    }
  }
  return 'Invalid JSON syntax'
}

export function parseJsonc<T = unknown>(raw: string): T {
  try {
    return JSON.parse(stripJsonc(raw)) as T
  } catch (err) {
    throw new SyntaxError(formatSafeJsonParseError(err))
  }
}

// ── Lightweight TOML parser ───────────────────────────────────────────────────

function stripTomlComment(line: string): string {
  let inDouble = false
  let inSingle = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!
    if (inDouble) {
      if (ch === '\\' && i + 1 < line.length) {
        i += 1
        continue
      }
      if (ch === '"') inDouble = false
      continue
    }
    if (inSingle) {
      if (ch === "'") inSingle = false
      continue
    }
    if (ch === '"') {
      inDouble = true
    } else if (ch === "'") {
      inSingle = true
    } else if (ch === '#') {
      return line.slice(0, i)
    }
  }
  return line
}

function unescapeTomlDoubleString(rawInner: string): string {
  let out = ''
  for (let i = 0; i < rawInner.length; i += 1) {
    const ch = rawInner[i]!
    if (ch !== '\\' || i + 1 >= rawInner.length) {
      out += ch
      continue
    }
    const esc = rawInner[i + 1]!
    i += 1
    switch (esc) {
      case 'b': out += '\b'; break
      case 't': out += '\t'; break
      case 'n': out += '\n'; break
      case 'f': out += '\f'; break
      case 'r': out += '\r'; break
      case '"': out += '"'; break
      case '\\': out += '\\'; break
      case 'u': {
        const hex = rawInner.slice(i + 1, i + 5)
        if (/^[0-9A-Fa-f]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16))
          i += 4
        } else {
          out += '\\u'
        }
        break
      }
      case 'U': {
        const hex = rawInner.slice(i + 1, i + 9)
        if (/^[0-9A-Fa-f]{8}$/.test(hex)) {
          out += String.fromCodePoint(parseInt(hex, 16))
          i += 8
        } else {
          out += '\\U'
        }
        break
      }
      default:
        out += esc
    }
  }
  return out
}

function parseTomlKeyPath(raw: string): string[] {
  const parts: string[] = []
  let i = 0
  const s = raw.trim()
  while (i < s.length) {
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i += 1
    if (i >= s.length) break
    const ch = s[i]!
    if (ch === '"') {
      i += 1
      let buf = ''
      while (i < s.length && s[i] !== '"') {
        if (s[i] === '\\' && i + 1 < s.length) {
          buf += s[i]! + s[i + 1]!
          i += 2
        } else {
          buf += s[i]!
          i += 1
        }
      }
      if (s[i] === '"') i += 1
      parts.push(unescapeTomlDoubleString(buf))
    } else if (ch === "'") {
      i += 1
      let buf = ''
      while (i < s.length && s[i] !== "'") {
        buf += s[i]!
        i += 1
      }
      if (s[i] === "'") i += 1
      parts.push(buf)
    } else {
      let buf = ''
      while (i < s.length && s[i] !== '.' && s[i] !== ' ' && s[i] !== '\t') {
        buf += s[i]!
        i += 1
      }
      if (buf.length > 0) parts.push(buf)
    }
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i += 1
    if (s[i] === '.') i += 1
  }
  return parts
}

function findTopLevelChar(input: string, target: string): number {
  let inDouble = false
  let inSingle = false
  let braceDepth = 0
  let bracketDepth = 0
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!
    if (inDouble) {
      if (ch === '\\' && i + 1 < input.length) {
        i += 1
        continue
      }
      if (ch === '"') inDouble = false
      continue
    }
    if (inSingle) {
      if (ch === "'") inSingle = false
      continue
    }
    if (ch === '"') inDouble = true
    else if (ch === "'") inSingle = true
    else if (ch === '{') braceDepth += 1
    else if (ch === '}') braceDepth -= 1
    else if (ch === '[') bracketDepth += 1
    else if (ch === ']') bracketDepth -= 1
    else if (ch === target && braceDepth === 0 && bracketDepth === 0) return i
  }
  return -1
}

function splitTopLevelCommas(input: string): string[] {
  const items: string[] = []
  let start = 0
  let inDouble = false
  let inSingle = false
  let braceDepth = 0
  let bracketDepth = 0
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!
    if (inDouble) {
      if (ch === '\\' && i + 1 < input.length) {
        i += 1
        continue
      }
      if (ch === '"') inDouble = false
      continue
    }
    if (inSingle) {
      if (ch === "'") inSingle = false
      continue
    }
    if (ch === '"') inDouble = true
    else if (ch === "'") inSingle = true
    else if (ch === '{') braceDepth += 1
    else if (ch === '}') braceDepth -= 1
    else if (ch === '[') bracketDepth += 1
    else if (ch === ']') bracketDepth -= 1
    else if (ch === ',' && braceDepth === 0 && bracketDepth === 0) {
      const part = input.slice(start, i).trim()
      if (part.length > 0) items.push(part)
      start = i + 1
    }
  }
  const tail = input.slice(start).trim()
  if (tail.length > 0) items.push(tail)
  return items
}

function isBracketBalanced(input: string): boolean {
  let inDouble = false
  let inSingle = false
  let braceDepth = 0
  let bracketDepth = 0
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!
    if (inDouble) {
      if (ch === '\\' && i + 1 < input.length) {
        i += 1
        continue
      }
      if (ch === '"') inDouble = false
      continue
    }
    if (inSingle) {
      if (ch === "'") inSingle = false
      continue
    }
    if (ch === '"') inDouble = true
    else if (ch === "'") inSingle = true
    else if (ch === '{') braceDepth += 1
    else if (ch === '}') braceDepth -= 1
    else if (ch === '[') bracketDepth += 1
    else if (ch === ']') bracketDepth -= 1
  }
  return !inDouble && !inSingle && braceDepth <= 0 && bracketDepth <= 0
}

function setNestedValue(
  root: Record<string, unknown>,
  path: readonly string[],
  value: unknown,
): void {
  if (path.length === 0) return
  let cursor = root
  for (let i = 0; i < path.length - 1; i += 1) {
    const key = path[i]!
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return
    const existing = cursor[key]
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
      const next: Record<string, unknown> = Object.create(null) as Record<string, unknown>
      cursor[key] = next
      cursor = next
    } else {
      cursor = existing as Record<string, unknown>
    }
  }
  const leaf = path[path.length - 1]!
  if (leaf === '__proto__' || leaf === 'constructor' || leaf === 'prototype') return
  cursor[leaf] = value
}

function ensureTable(root: Record<string, unknown>, path: readonly string[]): Record<string, unknown> {
  let cursor = root
  for (const key of path) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return Object.create(null) as Record<string, unknown>
    }
    const existing = cursor[key]
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
      const next: Record<string, unknown> = {}
      cursor[key] = next
      cursor = next
    } else {
      cursor = existing as Record<string, unknown>
    }
  }
  return cursor
}

function parseTomlValue(rawValue: string): unknown {
  const val = rawValue.trim()
  if (val.length === 0) return ''

  // Double-quoted basic string
  if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
    return unescapeTomlDoubleString(val.slice(1, -1))
  }
  // Single-quoted literal string (preserves Windows backslashes verbatim)
  if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
    return val.slice(1, -1)
  }
  // Booleans
  if (val === 'true') return true
  if (val === 'false') return false
  // Numbers (strip TOML numeric underscores)
  if (/^[+-]?(?:0|[1-9][0-9_]*)(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?$/.test(val)) {
    const num = Number(val.replace(/_/g, ''))
    if (Number.isFinite(num)) return num
  }
  // Array
  if (val.startsWith('[') && val.endsWith(']')) {
    const inner = val.slice(1, -1).trim()
    if (inner.length === 0) return []
    return splitTopLevelCommas(inner).map((item) => parseTomlValue(item))
  }
  // Inline table
  if (val.startsWith('{') && val.endsWith('}')) {
    const inner = val.slice(1, -1).trim()
    const obj: Record<string, unknown> = {}
    if (inner.length === 0) return obj
    for (const pair of splitTopLevelCommas(inner)) {
      const eq = findTopLevelChar(pair, '=')
      if (eq < 0) continue
      const keyPath = parseTomlKeyPath(pair.slice(0, eq))
      const parsedVal = parseTomlValue(pair.slice(eq + 1))
      setNestedValue(obj, keyPath, parsedVal)
    }
    return obj
  }
  return val
}

function toPlainObject(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(toPlainObject)
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = toPlainObject(v)
    }
    return out
  }
  return val
}

/**
 * Parse TOML configuration text (including Codex `[mcp_servers.*]` tables,
 * quoted names, `.env`/`.http_headers`/`.env_http_headers` subtables, inline
 * tables, multiline arrays, and single-quoted Windows paths).
 */
export function parseTomlMcp(raw: string): Record<string, unknown> {
  const src = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
  const root: Record<string, unknown> = {}
  let currentTable: Record<string, unknown> = root
  const lines = src.split(/\r?\n/)

  for (let i = 0; i < lines.length; i += 1) {
    const stripped = stripTomlComment(lines[i]!).trim()
    if (stripped.length === 0) continue

    // Array of tables `[[...]]`
    if (stripped.startsWith('[[') && stripped.endsWith(']]')) {
      const inner = stripped.slice(2, -2).trim()
      const path = parseTomlKeyPath(inner)
      if (path.length === 0) continue
      const parent = ensureTable(root, path.slice(0, -1))
      const leaf = path[path.length - 1]!
      if (leaf === '__proto__' || leaf === 'constructor' || leaf === 'prototype') continue
      const arr = Array.isArray(parent[leaf]) ? (parent[leaf] as unknown[]) : []
      const entry: Record<string, unknown> = {}
      arr.push(entry)
      parent[leaf] = arr
      currentTable = entry
      continue
    }

    // Standard table header `[...]`
    if (stripped.startsWith('[') && stripped.endsWith(']')) {
      const inner = stripped.slice(1, -1).trim()
      const path = parseTomlKeyPath(inner)
      if (path.length === 0) continue
      currentTable = ensureTable(root, path)
      continue
    }

    // Key = Value (may span multiple lines for arrays or inline tables)
    const eqIdx = findTopLevelChar(stripped, '=')
    if (eqIdx < 0) continue
    const keyPath = parseTomlKeyPath(stripped.slice(0, eqIdx))
    if (keyPath.length === 0) continue

    let valPart = stripped.slice(eqIdx + 1).trim()
    while (!isBracketBalanced(valPart) && i + 1 < lines.length) {
      i += 1
      const cont = stripTomlComment(lines[i]!).trim()
      if (cont.length > 0) {
        valPart = `${valPart} ${cont}`
      }
    }

    setNestedValue(currentTable, keyPath, parseTomlValue(valPart))
  }

  return toPlainObject(root) as Record<string, unknown>
}
