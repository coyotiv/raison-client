import { isRow, type Row, type Source } from './archive'

export class NeedsManualFix extends Error {}

interface Block {
  text: string
  format: unknown
  declared: Set<string>
}

function readBlocks(template: Row, message: Row, notes: string[]): Block[] {
  const nested = isRow(message.prompt) ? message.prompt : {}
  const content = nested.template ?? message.template ?? message.content
  function buildBlock(text: string, part: Row): Block {
    const levels = [template, message, nested, part]
    const declared = levels.flatMap((level) =>
      Array.isArray(level.input_variables) ? level.input_variables.map(String) : [],
    )
    const format = levels
      .map((level) => level.template_format)
      .filter(Boolean)
      .at(-1)
    return { text, format, declared: new Set(declared) }
  }
  if (content == null) return []
  if (typeof content === 'string') return [buildBlock(content, {})]
  if (!Array.isArray(content)) throw new TypeError('expected message content')
  const blocks: Block[] = []
  for (const part of content) {
    if (isRow(part) && typeof part.text === 'string') blocks.push(buildBlock(part.text, part))
    else notes.push('images and other files are not imported')
  }
  return blocks
}

// The empty role identifies a completion. Repeated chat roles keep their occurrence number.
export function readMessages(template: unknown, notes: string[]) {
  if (!isRow(template)) throw new TypeError('expected a prompt template')
  const messages = new Map<string, Block[]>()
  if (template.type !== 'chat' && !('messages' in template)) {
    messages.set('', readBlocks(template, template, notes))
    return messages
  }
  if (!Array.isArray(template.messages)) throw new TypeError('expected chat messages')
  const counts = new Map<string, number>()
  for (const message of template.messages) {
    if (!isRow(message) || typeof message.role !== 'string') throw new TypeError('expected a message role')
    const role = message.role
    if (role === 'placeholder') {
      notes.push('a placeholder for a list of messages is not imported. Add those messages in your app')
      continue
    }
    const tool = role === 'tool' || role === 'function'
    if (tool || message.tool_calls || message.function_call) notes.push('tool calls and tool results are not imported')
    if (tool) continue
    const count = (counts.get(role) ?? 0) + 1
    counts.set(role, count)
    const blocks = readBlocks(template, message, notes)
    if (blocks.some((b) => b.text.trim())) messages.set(count === 1 ? role : `${role} ${count}`, blocks)
  }
  return messages
}

const snippet = /@@@(?<snippet>[^@\n]+?)(?:@(?<pin>version_number|label):(?<target>[^@\n]+))?@@@/
const fstring = new RegExp(
  `${snippet.source}|${/\{\{(?<doubled>[^{}\n]+)\}\}|\{\{|\}\}|\{(?<name>[^{}\n]+)\}/.source}`,
  'g',
)
const jinja = new RegExp(`${snippet.source}|${/\{\{\s*(?<name>[A-Za-z_][\w.]*)\s*\}\}|\{\{|\{%|\{#/.source}`, 'g')
const helpers = new Set(['if', 'each', 'with', 'unless', 'log', 'lookup', 'else'])
const literals = new Set(['this', 'true', 'false', 'null', 'undefined'])
type Part = string | { variable: string }

function convertField(name: string, token: string, { format, declared }: Block, notes: string[]): Part {
  if (!/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(name) && !(declared.has(name) && /^[A-Za-z_][\w-]*$/.test(name))) {
    if (format === 'jinja2')
      throw new NeedsManualFix(`it uses the Jinja2 expression ${token}. Rewrite it with Handlebars`)
    if (declared.has(name) || /^[A-Za-z_][\w.]*[[:!]\S/.test(name))
      notes.push(`${token} stays as text, because Handlebars has no equivalent`)
    return token
  }
  if (literals.has(name.split('.')[0])) {
    notes.push(`${token} stays as text, because the name is reserved in Handlebars. Rename the variable`)
    return token
  }
  return { variable: helpers.has(name) ? `this.${name}` : name }
}

// Escape after joining adjacent text, since braces can cross block and snippet boundaries.
function render(parts: Part[], notes: string[]) {
  let output = ''
  let text = ''
  function flush(beforeVariable: boolean) {
    if (!text) return
    if (text.includes('\\{{')) throw new NeedsManualFix('Handlebars cannot write a backslash before {{')
    const left = output && text.startsWith('}')
    const right = beforeVariable && text.endsWith('{')
    if (left || right) notes.push('a space was added between a variable and a brace, because Handlebars needs it')
    if (beforeVariable && text.endsWith('\\')) text += '\\'
    output += (left ? ' ' : '') + text.replaceAll('{{', '\\{{') + (right ? ' ' : '')
    text = ''
  }
  for (const part of parts) {
    if (typeof part === 'string') text += part
    else {
      flush(true)
      output += `{{${part.variable}}}`
    }
  }
  flush(false)
  return output
}

export class Converter {
  readonly used = new Set<Source>()
  private readonly byName = new Map<string, Source | null>()

  constructor(sources: Source[]) {
    for (const source of sources) {
      for (const key of new Set([source.name, source.path])) {
        this.byName.set(key, this.byName.has(key) ? null : source)
      }
    }
  }

  convert(blocks: Block[], notes: string[]) {
    const parts: Part[] = []
    this.parse(blocks, notes, [], parts)
    return render(parts, notes)
  }

  private parse(blocks: Block[], notes: string[], stack: Source[], parts: Part[]) {
    for (const block of blocks) {
      let position = 0
      let escaped = 0
      for (const match of block.text.matchAll(block.format === 'jinja2' ? jinja : fstring)) {
        const token = match[0]
        const { snippet, pin, target, doubled, name } = match.groups ?? {}
        parts.push(block.text.slice(position, match.index))
        position = match.index + token.length
        if (snippet) {
          const source = this.byName.get(snippet.trim())
          if (!source) throw new NeedsManualFix(`snippet ${token} was not found in the export`)
          if (stack.includes(source)) throw new NeedsManualFix(`snippet '${source.name}' includes itself`)
          const version = source.versions
            .filter((v) => {
              if (pin === 'version_number') return String(v.number) === target.trim()
              if (pin === 'label' && target.trim() !== 'latest') return v.labels.includes(target.trim())
              return !v.archived
            })
            .at(-1)
          if (!version) throw new NeedsManualFix(`snippet ${token} was not found in the export`)
          const messages = readMessages(version.template, notes)
          const nested = messages.get('')
          if (!nested || messages.size !== 1) throw new NeedsManualFix(`snippet ${token} is a chat prompt`)
          this.used.add(source)
          this.parse(nested, notes, [...stack, source], parts)
        } else if (name) {
          parts.push(convertField(name.trim(), token, block, notes))
        } else if (block.format === 'jinja2') {
          throw new NeedsManualFix('it uses Jinja2 logic. Rewrite it with Handlebars')
        } else if (doubled) {
          // An f-string writes a literal brace as {{. Only a template with no stated format can mean a variable.
          parts.push(
            block.format !== 'f-string' && block.declared.has(doubled.trim())
              ? convertField(doubled.trim(), token, block, notes)
              : token.slice(1, -1),
          )
        } else if (token === '{{') {
          escaped++
          parts.push('{')
        } else if (escaped) {
          escaped--
          parts.push('}')
        } else parts.push(token)
      }
      parts.push(block.text.slice(position))
    }
  }
}
