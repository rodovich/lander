import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { Markdown } from './markdown'
import { safeHref } from './markdownLinks'

const render = (text: string) => renderToStaticMarkup(<Markdown text={text} />)

const externalLink = (href: string, label: string) =>
  `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`

describe('safeHref', () => {
  it('allows http(s) and mailto, case-insensitively', () => {
    expect(safeHref('https://x.com')).toBe('https://x.com')
    expect(safeHref('http://x.com')).toBe('http://x.com')
    expect(safeHref('mailto:a@b.com')).toBe('mailto:a@b.com')
    expect(safeHref('HtTpS://x.com')).toBe('HtTpS://x.com')
  })

  it('allows root-relative and fragment links', () => {
    expect(safeHref('/path')).toBe('/path')
    expect(safeHref('#anchor')).toBe('#anchor')
  })

  it('rejects javascript:, data:, vbscript:, file: and unknown schemes', () => {
    expect(safeHref('javascript:alert(1)')).toBeUndefined()
    expect(safeHref('data:text/html,<script>')).toBeUndefined()
    expect(safeHref('vbscript:msgbox')).toBeUndefined()
    expect(safeHref('file:///etc/passwd')).toBeUndefined()
    expect(safeHref('tel:+1')).toBeUndefined()
  })

  it('trims surrounding whitespace before testing', () => {
    expect(safeHref('  https://x.com  ')).toBe('https://x.com')
    expect(safeHref('  javascript:alert(1)')).toBeUndefined()
  })

  it('does not let embedded whitespace smuggle a scheme past the allowlist', () => {
    expect(safeHref('java\tscript:alert(1)')).toBeUndefined()
    expect(safeHref(' Java Script:alert(1)')).toBeUndefined()
  })

  it('treats a scheme-relative // URL as root-relative (documented behavior)', () => {
    expect(safeHref('//evil.com')).toBe('//evil.com')
  })
})

describe('Markdown rendering', () => {
  it('puts a copy button in the corner of a fenced code block', () => {
    expect(render('```\nnpm test\n```').replace(/<svg.*<\/svg>/, '')).toBe(
      '<pre class="code-block"><button type="button" class="icon-button compact block-copy" title="Copy code" aria-label="Copy code">' +
        '</button><code>npm test</code></pre>',
    )
  })

  it('renders bold, italic and inline code', () => {
    expect(render('**b**')).toContain('<strong>b</strong>')
    expect(render('*i*')).toContain('<em>i</em>')
    expect(render('`c`')).toContain('<code>c</code>')
  })

  it('renders strikethrough, and nests emphasis inside it', () => {
    expect(render('~~gone~~')).toContain('<del>gone</del>')
    expect(render('~~a **b** c~~')).toContain(
      '<del>a <strong>b</strong> c</del>',
    )
    expect(render('**a ~~b~~ c**')).toContain(
      '<strong>a <del>b</del> c</strong>',
    )
  })

  it('leaves single tildes and home paths alone', () => {
    // A lone "~" must not open a strikethrough, or a message naming two home
    // paths would strike out everything between them.
    const paths = render('~/code/lander and ~/code/easel')
    expect(paths).not.toContain('<del>')
    expect(paths).toContain('~/code/lander and ~/code/easel')
    expect(render('~x~')).not.toContain('<del>')
    // An opening pair with no closer stays literal.
    expect(render('~~a')).not.toContain('<del>')
  })

  it('renders a safe markdown link with security attributes', () => {
    const html = render('[hi](https://example.com)')
    expect(html).toContain('href="https://example.com"')
    expect(html).toContain('rel="noopener noreferrer"')
    expect(html).toContain('>hi</a>')
  })

  it('renders only the label of a link with an unsafe scheme, never an anchor', () => {
    expect(render('[x](javascript:void)')).toBe('<p>x</p>')
    expect(render('see [agy.ts](file:///a/agy.ts#L1-L2).')).toBe(
      '<p>see agy.ts.</p>',
    )
  })

  it('renders inline formatting in a link label, with or without an anchor', () => {
    const label = '<code>c</code> <strong>b</strong> <em>i</em>'
    expect(render('[`c` **b** _i_](https://x.com)')).toBe(
      `<p>${externalLink('https://x.com', label)}</p>`,
    )
    expect(render('[`c` **b** _i_](file:///x)')).toBe(`<p>${label}</p>`)
  })

  it('autolinks a bare URL and excludes trailing punctuation', () => {
    const html = render('see https://ex.com.')
    expect(html).toContain('href="https://ex.com"')
    expect(html).toContain('>https://ex.com</a>')
    // The sentence-final period stays outside the link.
    expect(html).not.toContain('href="https://ex.com."')
  })

  it('leaves www. domains and email addresses as text', () => {
    expect(render('www.ex.com')).toBe('<p>www.ex.com</p>')
    expect(render('drop www. links')).toBe('<p>drop www. links</p>')
    expect(render('log in as fablab@example.com')).toBe(
      '<p>log in as fablab@example.com</p>',
    )
  })

  it('does not infer links from decoded or bracketed text', () => {
    expect(render('https&#58;//ex.com')).toBe('<p>https://ex.com</p>')
    expect(render('https\\://ex.com')).toBe('<p>https://ex.com</p>')
    expect(render('me&#64;ex.com and www&#46;ex.com')).toBe(
      '<p>me@ex.com and www.ex.com</p>',
    )
    expect(render('[https://ex.com]')).toBe('<p>[https://ex.com]</p>')
  })

  it('keeps percent-encoded URLs clickable', () => {
    const url = 'https://ex.com/a%20b?q=x%2Fy'
    expect(render(url)).toBe(`<p>${externalLink(url, url)}</p>`)
    expect(render(`[open](${url})`)).toBe(`<p>${externalLink(url, 'open')}</p>`)
  })

  it('keeps an email or www. link the author wrote', () => {
    const mail = `<p>${externalLink('mailto:me@x.com', 'me@x.com')}</p>`
    expect(render('[me@x.com](mailto:me@x.com)')).toBe(mail)
    expect(render('<me@x.com>')).toBe(mail)
    expect(render('[www.x.com](https://www.x.com)')).toBe(
      `<p>${externalLink('https://www.x.com', 'www.x.com')}</p>`,
    )
  })

  it('escapes raw HTML instead of emitting markup (XSS defense)', () => {
    const html = render('<script>alert(1)</script>')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
  })

  it('keeps an unquoted placeholder that parses as an HTML tag', () => {
    expect(render('lander artifact put <path> --name <name.png>')).toBe(
      '<p>lander artifact put &lt;path&gt; --name &lt;name.png&gt;</p>',
    )
  })

  it('renders an image as a link to it, never an <img>', () => {
    expect(render('![a cat](https://x.com/cat.png)')).toBe(
      `<p>${externalLink('https://x.com/cat.png', 'a cat')}</p>`,
    )
    expect(render('![a cat](file:///cat.png)')).toBe('<p>a cat</p>')
    // With no alt text, the URL is the label, so the link stays visible.
    expect(render('![](https://x.com/cat.png)')).toBe(
      `<p>${externalLink('https://x.com/cat.png', 'https://x.com/cat.png')}</p>`,
    )
  })

  // Drops each quote's copy button, leaving the quote's structure.
  const renderQuotes = (text: string) =>
    render(text).replace(/<blockquote class="quote-block"><button .*?<\/button>/g, '<blockquote>')

  it('renders block elements inside a blockquote', () => {
    expect(renderQuotes('> #### What\n>\n> one\n> two\n>\n> ----\n>\n> - a\n> - b')).toBe(
      '<blockquote>\n<h4>What</h4>\n<p>one\ntwo</p>\n<hr/>\n<ul>\n<li>a</li>\n<li>b</li>\n</ul>\n</blockquote>',
    )
  })

  it('ends a blockquote when the next line lacks a matching > marker', () => {
    expect(renderQuotes('> a quoted line\nfollowed by a reply')).toBe(
      '<blockquote>\n<p>a quoted line</p>\n</blockquote>\n<p>followed by a reply</p>',
    )
    expect(renderQuotes('> q1\nr1\n> q2\nr2')).toBe(
      '<blockquote>\n<p>q1</p>\n</blockquote>\n<p>r1</p>\n<blockquote>\n<p>q2</p>\n</blockquote>\n<p>r2</p>',
    )
    expect(renderQuotes('>> a\n> b\nc')).toBe(
      '<blockquote>\n<blockquote>\n<p>a</p>\n</blockquote>\n<p>b</p>\n</blockquote>\n<p>c</p>',
    )
    expect(renderQuotes('- > quoted\n  reply')).toBe(
      '<ul>\n<li>\n<blockquote>\n<p>quoted</p>\n</blockquote>\nreply</li>\n</ul>',
    )
  })

  it('does not strike out text between single tildes in prompts, amounts or file names', () => {
    for (const s of [
      'ubuntu@web2:~$ free -m\nubuntu@web2:~$ uptime',
      'W is 6–12 runs (~$40–80); E is 6 runs (~$40)',
      'bridge-cafe~wrenched and bridge-cafe~ending',
    ]) {
      expect(render(s)).not.toContain('<del>')
    }
  })

  it('renders a table with per-column alignment styles', () => {
    const html = render('| a | b |\n|:--|--:|\n| 1 | 2 |')
    expect(html).toContain('<table>')
    expect(html).toContain('text-align:left')
    expect(html).toContain('text-align:right')
    expect(html).toContain('>1</td>')
  })

  it('renders GFM task lists and footnotes', () => {
    const tasks = render('- [x] done\n- [ ] todo')
    expect(tasks).toContain('type="checkbox" disabled="" checked=""')
    expect(tasks).toContain('type="checkbox" disabled=""/> todo')
    const footnote = render('text[^note]\n\n[^note]: explanation')
    expect(footnote).toContain('href="#user-content-fn-note"')
    expect(footnote).toContain('explanation')
  })

  it('renders a ~260KB pasted log without changing its text', () => {
    const line =
      'at resolveBaseSync (file:///Users/x/node_modules/tsx/register.mjs:2:8745)'
    const text = Array.from({ length: 3500 }, () => line).join('\n')
    expect(text.length).toBeGreaterThan(250_000)
    const html = renderToStaticMarkup(<Markdown text={text} linkTask={() => undefined} />)
    expect(html).toBe(`<p>${text}</p>`)
  })
})

describe('task-mention linking', () => {
  const FULL = 'abcd1234-5678-90ab-cdef-1234567890ab'
  // A resolver standing in for the app's: links the one known task, by full id
  // or by the 8-char hex prefix that prose from the uuid era abbreviates it to.
  const linkTask = (id: string) => {
    const needle = id.toLowerCase()
    if (FULL === needle || (needle.length === 8 && FULL.startsWith(needle)))
      return { href: `/proj/${FULL}`, title: 'Fix the parser', status: 'riding' }
    return undefined
  }
  const render = (text: string) =>
    renderToStaticMarkup(<Markdown text={text} linkTask={linkTask} />)

  it('links a full task id, using the title as the link text', () => {
    const html = render(`status of ${FULL}?`)
    expect(html).toContain(`href="/proj/${FULL}"`)
    expect(html).toContain('Fix the parser')
    expect(html).toContain('task-mention')
    // The raw id is not shown as the visible text (only as the title attr).
    expect(html).toContain('>Fix the parser</a>')
  })

  it('links a standalone 8-char short id', () => {
    const html = render('abcd1234 is wedged')
    expect(html).toContain(`href="/proj/${FULL}"`)
    expect(html).toContain('>Fix the parser</a>')
  })

  it('does not link a task id inside a markdown link label', () => {
    expect(render('[abcd1234](https://x.com)')).toBe(
      `<p>${externalLink('https://x.com', 'abcd1234')}</p>`,
    )
  })

  it('leaves an id that matches no task as literal text', () => {
    const html = render('deadbeef is unknown')
    expect(html).not.toContain('<a')
    expect(html).toContain('deadbeef')
  })

  it('does not link a hex run longer than a short id', () => {
    const html = render('abcd1234ef is not a short id')
    expect(html).not.toContain('<a')
    expect(html).toContain('abcd1234ef')
  })

  it('does not link ids when no resolver is supplied', () => {
    const html = renderToStaticMarkup(<Markdown text={`see ${FULL}`} />)
    expect(html).not.toContain('<a')
    expect(html).toContain(FULL)
  })

  it('links an id inside emphasis', () => {
    const html = render('*abcd1234*')
    expect(html).toContain('<em>')
    expect(html).toContain(`href="/proj/${FULL}"`)
  })

  it('links the one real id among many non-resolving candidates', () => {
    // Every word here is an 8–10 char id-shaped token that the resolver
    // rejects, except the real short id.
    const html = render('resolver modulepath defaults abcd1234 finalize nextStep')
    expect(html).toContain(`href="/proj/${FULL}"`)
    expect(html).toContain('>Fix the parser</a>')
    // The rejected tokens stay literal (no anchors for them).
    expect(html).toContain('<p>resolver modulepath defaults <a ')
    expect(html).toContain('</a> finalize nextStep</p>')
    expect((html.match(/<a /g) ?? []).length).toBe(1)
  })
})

describe('task-mention linking — nanoid ids', () => {
  // Since bee1aab the server mints a 10-char token (mixed case, `_`/`-`) rather
  // than a hex uuid; the detector must linkify those too, plus the 8- and 9-char
  // abbreviations of one left in history by the old "print an unambiguous
  // prefix" guidance.
  const ID = 'gqc9qIVd_F'
  const linkTask = (id: string) => {
    const needle = id.toLowerCase()
    if (ID.toLowerCase().startsWith(needle))
      return { href: `/proj/${ID}`, title: 'Fix the parser', status: 'riding' }
    return undefined
  }
  const render = (text: string) =>
    renderToStaticMarkup(<Markdown text={text} linkTask={linkTask} />)

  it('links a whole 10-char id in a backlink prefix', () => {
    const html = render(`From ${ID}:\n\nhello`)
    expect(html).toContain(`href="/proj/${ID}"`)
    expect(html).toContain('>Fix the parser</a>')
  })

  it('links a 9-char legacy abbreviation of an id', () => {
    const html = render('gqc9qIVd_ pinged')
    expect(html).toContain(`href="/proj/${ID}"`)
  })

  it('leaves an unrelated 10-char token as literal text', () => {
    const html = render('Bra9gs7BFe acked')
    expect(html).not.toContain('<a')
    expect(html).toContain('Bra9gs7BFe')
  })

  it('links a standalone 8-char short id', () => {
    const html = render('gqc9qIVd is riding')
    expect(html).toContain(`href="/proj/${ID}"`)
  })

  // No id longer than 10 characters has ever been minted apart from the legacy
  // uuids, which the detector matches as their own whole shape. So a longer run
  // is prose and must never even be offered to the resolver. Asserted with a
  // resolver that links *anything* it is handed, so the length bound in the
  // detector is the only thing that can keep the token literal — with the real
  // resolver above, a too-long token is rejected on lookup and the test would
  // pass no matter what the bound said.
  it('never offers a token longer than any minted id to the resolver', () => {
    const linkAnything = (id: string) => ({
      href: `/proj/${id}`,
      title: 'Fix the parser',
      status: 'riding',
    })
    const html = renderToStaticMarkup(
      <Markdown text="gqc9qIVd_FI8nsAxwHwDk acked" linkTask={linkAnything} />,
    )
    expect(html).not.toContain('<a')
    expect(html).toContain('gqc9qIVd_FI8nsAxwHwDk')
    // Control: the same permissive resolver does link a whole 10-char id, so the
    // assertion above is about the length bound and not a broken fixture.
    const ok = renderToStaticMarkup(
      <Markdown text={`${ID} acked`} linkTask={linkAnything} />,
    )
    expect(ok).toContain(`href="/proj/${ID}"`)
  })

  it('leaves an ordinary same-length word as literal text', () => {
    const html = render('resolver and Background were updated')
    expect(html).not.toContain('<a')
    expect(html).toContain('resolver')
  })
})

describe('math rendering', () => {
  it('renders inline dollar math as MathML without mangling underscores or escapes', () => {
    const header = render('Median tok/s ($\\ge 500$ out)')
    expect(header).toContain('<math')
    expect(header).toContain('<mo>≥</mo><mn>500</mn>')
    expect(header).not.toContain('$\\ge 500$')

    const expr = render('$|x_a - x_b| \\ge 0$')
    expect(expr).toContain('<math')
    expect(expr).not.toContain('<em>')

    const escaped = render('$\\$5$')
    expect(escaped).toContain('<math')
    expect(escaped).toContain('<mi mathvariant="normal">$</mi><mn>5</mn>')
  })

  it('renders inline backslash-paren math and preserves lone escapes', () => {
    const html = render('For \\(n\\) vertices and \\(H_\\text{upper}\\subseteq H_\\text{lower}\\).')
    expect(html).toContain('<math')
    expect(html).toContain('<mi>n</mi>')
    expect(html).toContain('<mo>⊆</mo>')

    expect(render('a lone \\( stays escaped')).toBe('<p>a lone ( stays escaped</p>')
  })

  it('renders single-line and multi-line double-dollar display math', () => {
    const single = render('$$|\\delta_{\\text{plane}}| \\approx 2^{-53}$$')
    expect(single).toContain('display="block"')
    expect(single).toContain('<mo>≈</mo>')

    const multi = render('$$\nT \\approx \\sum_{i=1}^n x_i\n$$')
    expect(multi).toContain('display="block"')
    expect(multi).toContain('<mo>∑</mo>')

    const unclosed = render('$$\nnot closed')
    expect(unclosed).not.toContain('<math')
    expect(unclosed).toContain('$$')
  })

  it('renders own-line backslash-bracket display math while keeping inline escaped brackets literal', () => {
    const block = render('\\[\nT \\approx \\sum x_i\n\\]')
    expect(block).toContain('display="block"')
    expect(block).toContain('<mo>∑</mo>')

    expect(render('Pick \\[either in the first group or in the second\\].')).toBe(
      '<p>Pick [either in the first group or in the second].</p>',
    )
    expect(render('\\[Paste or link mockups, sketches, or wireframes \\- if applicable.\\]')).toBe(
      '<p>[Paste or link mockups, sketches, or wireframes - if applicable.]</p>',
    )
  })

  it('renders fenced math code blocks as display math', () => {
    const html = render('```math\nE = mc^2\n```')
    expect(html).toContain('display="block"')
    expect(html).not.toContain('code-block')
  })

  it('does not treat currency amounts or JS template literals as inline math', () => {
    for (const text of [
      'Monthly pricing ranges from $5 to $120 per month.',
      'Pro costs $300 per year compared to $60 per year for Starter.',
      'Totals drop to $48 for Starter, $240 for Pro, and $1,152 for Scale.',
      'Path is ${slug}/${id} and token is ${open.token}-${id}.',
      'Literal $ a$ and $a $ and foo$bar$ stay text.',
      'Escaped \\$5 and \\$10 stay text.',
    ]) {
      expect(render(text)).not.toContain('<math')
    }
  })

  it('does not let inline dollar math cross into backtick code spans', () => {
    const shell = render(
      'Cost is **$0.38/ride** when running `git status` or `echo "PATH=$PATH"` in a shell.',
    )
    expect(shell).not.toContain('<math')
    expect(shell).toContain('<strong>$0.38/ride</strong>')
    expect(shell).toContain('<code>echo &quot;PATH=$PATH&quot;</code>')

    const exitStatus = render('Done ($2.54). Hit denials (`sed`, `$?`).')
    expect(exitStatus).not.toContain('<math')
    expect(exitStatus).toContain('<code>$?</code>')

    const ordinal = render('The $n$th Fibonacci number and $\\`a$ stay math.')
    expect(ordinal).toContain('<mi>n</mi>')
    expect(ordinal).toContain('th Fibonacci')
    expect(ordinal).toContain('<mover')
  })

  it('renders math inside tables and blockquotes', () => {
    const table = render('| Metric | Value |\n| --- | --- |\n| Median ($\\ge 500$ out) | 69.1 ($n=33$) |')
    expect(table).toContain('<span class="math-glue">(<span class="katex">')
    expect(table).toContain('<mo>≥</mo><mn>500</mn>')
    expect(table).toContain('</span> out)')
    expect(table).toContain('<mi>n</mi><mo>=</mo><mn>33</mn>')
    expect(table).toContain('</span>)</span>')

    const quote = render('> $$\n> x^2 + y^2 = z^2\n> $$')
    expect(quote).toContain('<blockquote')
    expect(quote).toContain('display="block"')
  })

  it('glues adjacent brackets and punctuation onto inline math without wrapping bare math', () => {
    const bare = render('value $x = 1$ here')
    expect(bare).toContain('<math')
    expect(bare).not.toContain('math-glue')

    const adjacent = render('($a$)($b$).')
    expect(adjacent.match(/class="math-glue"/g)).toHaveLength(2)
    expect(adjacent).toContain('</span>).</span>')
  })

  it('does not crash on invalid LaTeX and does not link task ids inside math', () => {
    const invalid = render('$\\notacommand{$')
    expect(invalid).toContain('katex-error')

    const withId = renderToStaticMarkup(
      <Markdown
        text="$gqc9qIVd_F = 1$"
        linkTask={() => ({ href: '/proj/gqc9qIVd_F', title: 'Task', status: 'riding' })}
      />,
    )
    expect(withId).toContain('<math')
    expect(withId).not.toContain('<a ')
    expect(withId).not.toContain('href=')
  })
})
