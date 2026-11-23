import type { Processor } from 'unified'
import type { Extension as FromMarkdownExtension, Token } from 'mdast-util-from-markdown'
import type {
  Code,
  Construct,
  Effects,
  Extension as MicromarkExtension,
  State,
  TokenizeContext,
  TokenType,
} from 'micromark-util-types'

type MathNode = {
  type: 'math' | 'inlineMath'
  value: string
  data: {
    hName: 'div' | 'span'
    hProperties: { className: string[] }
    hChildren: { type: 'text'; value: string }[]
  }
}

const isLineEnding = (code: Code) => code === -5 || code === -4 || code === -3
const isSpace = (code: Code) => code === 32 || code === -2 || code === -1
const isDigit = (code: Code) => code !== null && code >= 48 && code <= 57
const isWordChar = (code: Code) =>
  code !== null &&
  ((code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95)

const T_FLOW = 'mathFlow' as TokenType
const T_FLOW_FENCE = 'mathFlowFence' as TokenType
const T_FLOW_VALUE = 'mathFlowValue' as TokenType
const T_FLOW_EOL = 'mathFlowLineEnding' as TokenType
const T_TEXT = 'mathText' as TokenType
const T_TEXT_SEQ = 'mathTextSequence' as TokenType
const T_TEXT_DATA = 'mathTextData' as TokenType

function makeClosingLineConstruct(first: number, second: number, maxLeadingSpaces = 3): Construct {
  return {
    partial: true,
    tokenize(effects, ok, nok) {
      let spaces = 0
      const start: State = (code) => {
        effects.enter(T_FLOW_FENCE)
        return leading(code)
      }
      const leading: State = (code) => {
        if (isSpace(code) && spaces < maxLeadingSpaces) {
          spaces++
          effects.consume(code)
          return leading
        }
        if (code !== first) return nok(code)
        effects.consume(code)
        return atSecond
      }
      const atSecond: State = (code) => {
        if (code !== second) return nok(code)
        effects.consume(code)
        return trailing
      }
      const trailing: State = (code) => {
        if (isSpace(code)) {
          effects.consume(code)
          return trailing
        }
        if (code === null || isLineEnding(code)) {
          effects.exit(T_FLOW_FENCE)
          return ok(code)
        }
        return nok(code)
      }
      return start
    },
  }
}

const closeDollarLine = makeClosingLineConstruct(36, 36)
const closeDollarSameLine = makeClosingLineConstruct(36, 36, 0)
const closeBracketLine = makeClosingLineConstruct(92, 93)

const closeParen: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    const start: State = (code) => {
      if (code !== 92) return nok(code)
      effects.enter(T_TEXT_SEQ)
      effects.consume(code)
      return second
    }
    const second: State = (code) => {
      if (code !== 41) return nok(code)
      effects.consume(code)
      effects.exit(T_TEXT_SEQ)
      return ok
    }
    return start
  },
}

function tokenizeMultilineBody(
  self: TokenizeContext,
  effects: Effects,
  closeLine: Construct,
  ok: State,
  nok: State,
): State {
  let hasContent = false

  const consumeLineEnding = (code: Code): State => {
    effects.enter(T_FLOW_EOL)
    effects.consume(code)
    effects.exit(T_FLOW_EOL)
    return afterLineBreak
  }

  const afterLineBreak: State = (code) => {
    if (code === null || self.parser.lazy[self.now().line]) return nok(code)
    return effects.attempt(closeLine, finish, lineStart)(code)
  }

  const finish: State = (code) => {
    if (!hasContent) return nok(code)
    effects.exit(T_FLOW)
    return ok(code)
  }

  const lineStart: State = (code) => {
    if (isLineEnding(code)) return consumeLineEnding(code)
    hasContent = true
    effects.enter(T_FLOW_VALUE)
    return inLine(code)
  }

  const inLine: State = (code) => {
    if (code === null) return nok(code)
    if (isLineEnding(code)) {
      effects.exit(T_FLOW_VALUE)
      return consumeLineEnding(code)
    }
    effects.consume(code)
    return inLine
  }

  return afterLineBreak
}

function makeFlowMathConstruct(
  name: string,
  openFirst: number,
  openSecond: number,
  closeLine: Construct,
  allowSingleLineDollar: boolean,
): Construct {
  return {
    name,
    concrete: true,
    tokenize(effects, ok, nok) {
      const self = this
      let hasInlineContent = false

      const start: State = (code) => {
        if (code !== openFirst) return nok(code)
        effects.enter(T_FLOW)
        effects.enter(T_FLOW_FENCE)
        effects.consume(code)
        return secondOpen
      }
      const secondOpen: State = (code) => {
        if (code !== openSecond) return nok(code)
        effects.consume(code)
        return afterOpen
      }
      const afterOpen: State = (code) => {
        if (isSpace(code)) {
          effects.consume(code)
          return afterOpen
        }
        effects.exit(T_FLOW_FENCE)
        if (isLineEnding(code)) {
          effects.enter('lineEnding')
          effects.consume(code)
          effects.exit('lineEnding')
          return tokenizeMultilineBody(self, effects, closeLine, ok, nok)
        }
        if (!allowSingleLineDollar || code === null) return nok(code)
        effects.enter(T_FLOW_VALUE)
        return singleLine(code)
      }
      const singleLine: State = (code) => {
        if (code === null || isLineEnding(code)) return nok(code)
        if (code === 92) {
          hasInlineContent = true
          effects.consume(code)
          return singleLineEscape
        }
        if (code === 36) {
          if (!hasInlineContent) return nok(code)
          effects.exit(T_FLOW_VALUE)
          return effects.attempt(closeDollarSameLine, finishSingleLine, resumeSingleLineDollar)(code)
        }
        hasInlineContent = true
        effects.consume(code)
        return singleLine
      }
      const singleLineEscape: State = (code) => {
        if (code === null || isLineEnding(code)) return nok(code)
        effects.consume(code)
        return singleLine
      }
      const resumeSingleLineDollar: State = (code) => {
        effects.enter(T_FLOW_VALUE)
        effects.consume(code)
        return singleLine
      }
      const finishSingleLine: State = (code) => {
        effects.exit(T_FLOW)
        return ok(code)
      }
      return start
    },
  }
}

const mathFlowDollar = makeFlowMathConstruct('mathFlowDollar', 36, 36, closeDollarLine, true)

// Flow construct for own-line `\[ ... \]` display blocks. Restricted to
// multi-line blocks so inline CommonMark-escaped brackets (`\[text\]`) stay
// literal brackets.
const mathFlowBracket = makeFlowMathConstruct('mathFlowBracket', 92, 91, closeBracketLine, false)

// Inline `$...$` with Pandoc/GitHub boundary rules plus a `${` guard so
// currency pairs (`$5 to $120`) and JS template literals (`${a}/${b}`) stay
// plain text. Never scans past an unescaped `$` or `` ` ``, keeping parsing
// linear and out of inline code spans.
const mathTextDollar: Construct = {
  name: 'mathTextDollar',
  tokenize(effects, ok, nok) {
    let prevCode: Code = null
    let prevWasEscape = false

    const start: State = (code) => {
      if (code !== 36) return nok(code)
      if (isWordChar(this.previous) || this.previous === 36) return nok(code)
      effects.enter(T_TEXT)
      effects.enter(T_TEXT_SEQ)
      effects.consume(code)
      effects.exit(T_TEXT_SEQ)
      return afterOpen
    }
    const afterOpen: State = (code) => {
      if (code === null || isLineEnding(code) || isSpace(code) || code === 36 || code === 123) {
        return nok(code)
      }
      effects.enter(T_TEXT_DATA)
      return inside(code)
    }
    const inside: State = (code) => {
      if (code === null || isLineEnding(code) || code === 96) return nok(code)
      if (code === 92) {
        effects.consume(code)
        return afterEscape
      }
      if (code === 36) {
        if (!prevWasEscape && isSpace(prevCode)) return nok(code)
        effects.exit(T_TEXT_DATA)
        effects.enter(T_TEXT_SEQ)
        effects.consume(code)
        effects.exit(T_TEXT_SEQ)
        return afterClose
      }
      prevCode = code
      prevWasEscape = false
      effects.consume(code)
      return inside
    }
    const afterEscape: State = (code) => {
      if (code === null || isLineEnding(code)) return nok(code)
      prevCode = code
      prevWasEscape = true
      effects.consume(code)
      return inside
    }
    const afterClose: State = (code) => {
      if (isDigit(code) || code === 36 || code === 123) return nok(code)
      effects.exit(T_TEXT)
      return ok(code)
    }
    return start
  },
}

// Inline `\(...\)` (single-line). Falls through to CommonMark characterEscape
// whenever there is no matching `\)` on the same line.
const mathTextParen: Construct = {
  name: 'mathTextParen',
  tokenize(effects, ok, nok) {
    let hasContent = false

    const start: State = (code) => {
      if (code !== 92) return nok(code)
      effects.enter(T_TEXT)
      effects.enter(T_TEXT_SEQ)
      effects.consume(code)
      return openParen
    }
    const openParen: State = (code) => {
      if (code !== 40) return nok(code)
      effects.consume(code)
      effects.exit(T_TEXT_SEQ)
      return afterOpen
    }
    const afterOpen: State = (code) => {
      if (code === null || isLineEnding(code)) return nok(code)
      effects.enter(T_TEXT_DATA)
      return inside(code)
    }
    const inside: State = (code) => {
      if (code === null || isLineEnding(code)) return nok(code)
      if (code === 92) {
        effects.exit(T_TEXT_DATA)
        return effects.attempt(closeParen, finish, consumeBackslash)(code)
      }
      hasContent = true
      effects.consume(code)
      return inside
    }
    const consumeBackslash: State = (code) => {
      hasContent = true
      effects.enter(T_TEXT_DATA)
      effects.consume(code)
      return afterBackslash
    }
    const afterBackslash: State = (code) => {
      if (code === null || isLineEnding(code)) return nok(code)
      effects.consume(code)
      return inside
    }
    const finish: State = (code) => {
      if (!hasContent) return nok(code)
      effects.exit(T_TEXT)
      return ok(code)
    }
    return start
  },
}

const mathSyntax: MicromarkExtension = {
  flow: {
    36: mathFlowDollar,
    92: mathFlowBracket,
  },
  text: {
    36: mathTextDollar,
    92: mathTextParen,
  },
}

function topNode(stack: unknown[]): MathNode {
  return stack[stack.length - 1] as MathNode
}

function enterMath(type: 'math' | 'inlineMath', hName: 'div' | 'span', className: string) {
  return function (this: { enter: (node: never, token: Token) => void }, token: Token) {
    this.enter(
      {
        type,
        value: '',
        data: { hName, hProperties: { className: [className] }, hChildren: [] },
      } as never,
      token,
    )
  }
}

function appendValue(
  this: { stack: unknown[]; sliceSerialize: (token: Token) => string },
  token: Token,
) {
  topNode(this.stack).value += this.sliceSerialize(token)
}

function exitMath(trim: boolean) {
  return function (this: { stack: unknown[]; exit: (token: Token) => void }, token: Token) {
    const node = topNode(this.stack)
    if (trim) node.value = node.value.trim()
    node.data.hChildren = [{ type: 'text', value: node.value }]
    this.exit(token)
  }
}

const mathFromMarkdown: FromMarkdownExtension = {
  enter: {
    [T_FLOW]: enterMath('math', 'div', 'math-display'),
    [T_TEXT]: enterMath('inlineMath', 'span', 'math-inline'),
  },
  exit: {
    [T_FLOW_VALUE]: appendValue,
    [T_TEXT_DATA]: appendValue,
    [T_FLOW_EOL]() {
      topNode(this.stack).value += '\n'
    },
    [T_FLOW]: exitMath(true),
    [T_TEXT]: exitMath(false),
  },
}

export function remarkMath(this: Processor) {
  const data = this.data()
  ;(data.micromarkExtensions ??= []).push(mathSyntax)
  ;(data.fromMarkdownExtensions ??= []).push(mathFromMarkdown)
}
