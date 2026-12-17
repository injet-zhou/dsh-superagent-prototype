import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const dir = join(process.cwd(), 'src/client')
const css = readFileSync(join(dir, 'client.css'), 'utf8')
const code = readdirSync(dir).filter(name => /\.tsx?$/.test(name)).map(name => readFileSync(join(dir, name), 'utf8')).join('\n')

it('styles only classes a component uses', () => {
  // Template literals like `dt-btn-${variant}` match any class with that prefix.
  const prefixes = [...code.matchAll(/(dt-[\w-]*-)\$\{/g)].map(match => match[1]!)
  const used = (name: string) => new RegExp(`(?<![\\w-])${name}(?![\\w-])`).test(code) || prefixes.some(prefix => name.startsWith(prefix))
  const classes = new Set([...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/\.(dt-[\w-]+)/g)].map(match => match[1]!))
  expect([...classes].filter(name => !used(name))).toEqual([])
})

it('writes one rule per line, each selector once within its block', () => {
  const blocks: string[][] = [[]]
  for (const line of css.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map(text => text.trim()).filter(Boolean)) {
    if (line === '}') { blocks.pop(); continue }
    if (/^@(media|container|supports)\b.*\{$/.test(line)) { blocks.push([]); continue }
    // A rule, or a keyframes rule with its steps, opens and closes on its line.
    expect(line).toMatch(/^[^{}]+\{[^{}]*\}$|^@keyframes [\w-]+ \{( [^{}]+ \{[^{}]*\})+ \}$/)
    if (line.startsWith('@')) continue
    const selector = line.slice(0, line.indexOf('{')).trim()
    expect(blocks.at(-1)).not.toContain(selector)
    blocks.at(-1)!.push(selector)
  }
})

it('reserves non-inset box-shadows strictly for elevated surfaces and segmented control thumbs', () => {
  const allowed = new Set(['.dt-modal', '.dt-toast', '.dt-search-results', ".dt-segment[aria-selected='true']"])
  const violations: string[] = []
  for (const line of css.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map(text => text.trim()).filter(Boolean)) {
    const shadow = /box-shadow\s*:\s*([^;]+)/.exec(line)
    if (!shadow || /^\s*inset\b/.test(shadow[1]!)) continue
    const selector = line.slice(0, line.indexOf('{')).trim()
    if (!allowed.has(selector)) violations.push(`${selector}: ${shadow[1]!.trim()}`)
  }
  expect(violations).toEqual([])
})

it('never nests .dt-card or .dt-block containers inside one another in JSX', () => {
  const violations: string[] = []
  const container = /(?<![\w-])(?:dt-card|dt-block)(?![\w-])/
  for (const name of readdirSync(dir).filter(file => file.endsWith('.tsx'))) {
    const source = readFileSync(join(dir, name), 'utf8')
    // Track open JSX tags carrying a card/block class and reject any nested card/block before the matching close tag.
    const stack: { tag: string; card: boolean }[] = []
    for (const match of source.matchAll(/<(\/?)([a-zA-Z][\w.]*)([^<>]*?)(\/?)>/g)) {
      const [, closing, tag, attrs, selfClosing] = match
      if (closing) {
        const at = stack.findLastIndex(item => item.tag === tag)
        if (at >= 0) stack.splice(at)
        continue
      }
      const isCard = /className\s*=\s*(?:"[^"]*"|'[^']*'|`[^`]*`)/.test(attrs!) && container.test(attrs!)
      if (isCard && stack.some(item => item.card)) violations.push(`${name}: nested card/block on <${tag}>`)
      if (!selfClosing) stack.push({ tag: tag!, card: isCard })
    }
  }
  expect(violations).toEqual([])
})

it('references only approved DSH/plugin CSS custom property prefixes', () => {
  const unknown = [...css.matchAll(/var\((--[a-zA-Z0-9-]+)/g)]
    .map(match => match[1]!)
    .filter(token => !/^--(dsw|dsh|ds|dt)-/.test(token))
  expect([...new Set(unknown)]).toEqual([])
})
