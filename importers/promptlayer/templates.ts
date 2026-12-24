import { isRow, type Row, type Source } from './archive'

export class NeedsManualFix extends Error {}

interface Block {
  text: string
  format: unknown
  declared: Set<string>
}

// 1. Find the text of the message. PromptLayer keeps it in one of three places.
// 2. Make one block for each text part, with its format and its declared variables.
// 3. Note the parts that are not text.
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

// 1. Read a completion as one message with an empty role.
// 2. Read each chat message. Note the placeholders and tool calls that are left out.
// Repeated chat roles keep their occurrence number.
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
const jinja = new RegExp(
  `${snippet.source}|${/\{\{\s*(?<name>[A-Za-z_][\w.]*)\s*\}\}|\{%\s*(?<statement>[^%\n]*?)\s*%\}|\{#(?<comment>[\s\S]*?)#\}|\{\{|\{%|\{#/.source}`,
  'g',
)
// A Jinja2 variable path. It can hold a list index: `user.name`, `items.0.title`.
const jinjaPath = /[A-Za-z_]\w*(?:\.\w+)*/.source
const jinjaField = new RegExp(`^${jinjaPath}$`)
// The Jinja2 statements that Handlebars can express: `if user.name`, `elif not admin`, `for item in order.items`.
const condition = new RegExp(`^(?<keyword>if|elif)\\s+(?<not>not\\s+)?(?<path>${jinjaPath})$`)
const loop = new RegExp(`^for\\s+(?<item>[A-Za-z_]\\w*)\\s+in\\s+(?<path>${jinjaPath})$`)
// A part of a path that Handlebars reads only in brackets: a list index, or a reserved word after a dot.
// `items.0.title` becomes `items.[0].title`, and `user.null` becomes `user.[null]`.
const bracketedPart = /\.(\d+|this|true|false|null|undefined)(?=\.|$)/g
// A comment that Handlebars cannot hold as it is: `{#- trims spaces -#}`, or one with `--}}` or `--~}}` in its text.
const unsafeComment = /^-|-$|--~?\}\}/
// A variable path in an f-string: `name`, `user.name`.
const fieldPath = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/
// A declared variable name can also hold a dash: `my-var`.
const declaredName = /^[A-Za-z_][\w-]*$/
// An f-string field with an index, a conversion or a format: `items[0]`, `name!r`, `price:.2f`.
const formattedField = /^[A-Za-z_][\w.]*[[:!]\S/
const helpers = new Set(['if', 'each', 'with', 'unless', 'log', 'lookup', 'else'])
const literals = new Set(['this', 'true', 'false', 'null', 'undefined'])
const jinjaConstants = new Set(['true', 'false', 'none', 'True', 'False', 'None'])
// Jinja2 or Handlebars reads these words as a value, not as a variable, so a block cannot use them.
const constants = new Set([...literals, ...jinjaConstants])
/** The text between `{{` and `}}` of a Handlebars tag. */
type Part = string | { expression: string }

/** A Handlebars block that is still open. `item` is the loop variable of an `each` block. */
interface OpenBlock {
  helper: 'if' | 'unless' | 'each'
  item?: string
}

// Inside {{#each}} the context is the item, so a name from outside the loop needs @root.
function resolvePath(jinjaName: string, open: OpenBlock[]) {
  const name = jinjaName.replace(bracketedPart, '.[$1]')
  const first = name.split('.')[0]
  const loops = open.flatMap((block) => block.item ?? [])

  if (loops.includes(first)) return name

  if (loops.length && first === 'loop')
    throw new NeedsManualFix('it uses the Jinja2 loop variable. Rewrite it with Handlebars')

  if (loops.length) return `@root.${name}`

  // Handlebars reads `else` as a keyword even at the start of a longer path.
  return helpers.has(name) || first === 'else' ? `this.${name}` : name
}

// Turn one Jinja2 statement into the text of a Handlebars tag:
// 1. `if` and `for` open a block. `elif` continues an open `if` block.
// 2. `else` continues the open block. `endif` and `endfor` close it.
// 3. Any other statement, or one with no matching open block, needs a manual fix.
function convertStatement(statement: string, token: string, open: OpenBlock[]) {
  const unsupported = new NeedsManualFix(`it uses the Jinja2 statement ${token}. Rewrite it with Handlebars`)
  const top = open.at(-1)
  const branch = condition.exec(statement)?.groups
  const each = loop.exec(statement)?.groups
  const path = branch?.path ?? each?.path

  if (path && constants.has(path.split('.')[0])) throw unsupported

  if (branch) {
    const helper = branch.not ? 'unless' : 'if'
    const tag = `${helper} ${resolvePath(branch.path, open)}`

    if (branch.keyword === 'if') {
      open.push({ helper })

      return `#${tag}`
    }

    if (!top || top.helper === 'each') throw unsupported

    return `else ${tag}`
  }

  if (each) {
    if (helpers.has(each.item) || constants.has(each.item)) throw unsupported

    const tag = `#each ${resolvePath(each.path, open)} as |${each.item}|`
    open.push({ helper: 'each', item: each.item })

    return tag
  }

  if (!top) throw unsupported

  if (statement === 'else') return 'else'

  if (statement !== (top.helper === 'each' ? 'endfor' : 'endif')) throw unsupported

  open.pop()

  return `/${top.helper}`
}

// 1. Keep a field that is not a variable as text. In Jinja2, it needs a manual fix, and so does a constant.
// 2. Keep a name that Handlebars reserves as text, with a note.
// 3. Turn any other field into a Handlebars expression.
function convertField(
  name: string,
  token: string,
  { format, declared }: Block,
  notes: string[],
  open: OpenBlock[],
): Part {
  const first = name.split('.')[0]
  const unsupported = new NeedsManualFix(`it uses the Jinja2 expression ${token}. Rewrite it with Handlebars`)
  if (format === 'jinja2' && jinjaConstants.has(first)) throw unsupported
  if (
    !fieldPath.test(name) &&
    !(format === 'jinja2' && jinjaField.test(name)) &&
    !(declared.has(name) && declaredName.test(name))
  ) {
    if (format === 'jinja2') throw unsupported
    if (declared.has(name) || formattedField.test(name))
      notes.push(`${token} stays as text, because Handlebars has no equivalent`)
    return token
  }
  if (literals.has(first)) {
    notes.push(`${token} stays as text, because the name is reserved in Handlebars. Rename the variable`)
    return token
  }
  return { expression: resolvePath(name, open) }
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
    output += (left ? ' ' : '') + text.replace(/\{\{/g, '\\{{') + (right ? ' ' : '')
    text = ''
  }
  for (const part of parts) {
    if (typeof part === 'string') text += part
    else {
      flush(true)
      output += `{{${part.expression}}}`
    }
  }
  flush(false)
  return output
}

// A snippet with an unknown shape needs a manual fix. It does not stop the prompt that uses it.
function readSnippet(template: unknown, token: string, notes: string[]) {
  try {
    return readMessages(template, notes)
  } catch (error) {
    if (!(error instanceof TypeError)) throw error

    throw new NeedsManualFix(`snippet ${token} has an unknown shape (${error.message})`)
  }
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
    const open: OpenBlock[] = []
    this.parse(blocks, notes, [], parts, open)

    if (open.length) throw new NeedsManualFix('a Jinja2 block is not closed. Rewrite it with Handlebars')

    const output = render(parts, notes)

    if (parts.some((part) => typeof part !== 'string' && part.expression.startsWith('#')))
      notes.push('Jinja2 if and for blocks were converted to Handlebars. Test the result')

    return output
  }

  // 1. Split the text into plain text and tokens: snippets, variables, statements, comments and braces.
  // 2. Replace a snippet with the parts of its own text.
  // 3. Convert the other tokens. Stop when one needs a manual fix.
  private parse(blocks: Block[], notes: string[], stack: Source[], parts: Part[], open: OpenBlock[]) {
    for (const block of blocks) {
      let position = 0
      let escaped = 0
      for (const match of block.text.matchAll(block.format === 'jinja2' ? jinja : fstring)) {
        const token = match[0]
        const { snippet, pin, target, doubled, name, statement, comment } = match.groups ?? {}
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
          this.used.add(source)
          const messages = readSnippet(version.template, token, notes)
          const nested = messages.get('')
          if (!nested || messages.size !== 1) throw new NeedsManualFix(`snippet ${token} is a chat prompt`)
          this.parse(nested, notes, [...stack, source], parts, open)
        } else if (name) {
          parts.push(convertField(name.trim(), token, block, notes, open))
        } else if (statement) {
          parts.push({ expression: convertStatement(statement, token, open) })
        } else if (comment !== undefined && !unsafeComment.test(comment)) {
          parts.push({ expression: `!--${comment}--` })
        } else if (block.format === 'jinja2') {
          throw new NeedsManualFix('it uses Jinja2 logic. Rewrite it with Handlebars')
        } else if (doubled) {
          // An f-string writes a literal brace as {{. Only a template with no stated format can mean a variable.
          parts.push(
            block.format !== 'f-string' && block.declared.has(doubled.trim())
              ? convertField(doubled.trim(), token, block, notes, open)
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
