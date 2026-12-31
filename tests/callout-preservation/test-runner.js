/**
 * AsciiDoc callout markers must stay on the line they were written on.
 *
 * 17-bloblang-yaml.js re-renders YAML scalars that hold Bloblang, rebuilding
 * each token from its textContent and assigning innerHTML. That destroys any
 * <i class="conum"> inside the token, and the restoration observer in
 * 11-editable-placeholders.js used to re-home the orphans with appendChild -
 * so a callout written inside a "mapping: |" block scalar moved to the end of
 * the code block. The Helm chart quickstart rendered its markers as "4 1 3".
 *
 * This runs the real scripts in a real browser, because the bug only appears
 * once Prism, keep-markup and the Bloblang pass have all run over the same
 * block. Server HTML and a cold DOM both look correct.
 *
 * Block A is the regression. Block B is the negative control: it must still be
 * Bloblang-highlighted, or the fix has simply switched the feature off.
 *
 * Block G uses the markup Asciidoctor emits with the icons attribute unset.
 * When the scripts can't handle it, they loop and the page never loads.
 */
const puppeteer = require('puppeteer')
const express = require('express')
const path = require('path')

const ROOT = path.resolve(__dirname, '../..')

const failures = []
function check (name, ok, detail) {
  if (ok) {
    console.log(`  PASS  ${name}`)
  } else {
    console.log(`  FAIL  ${name}${detail ? ' -> ' + detail : ''}`)
    failures.push(name)
  }
}

async function main () {
  const app = express()
  app.use('/src', express.static(path.join(ROOT, 'src')))
  app.use('/', express.static(__dirname))
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s))
  })
  const port = server.address().port

  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  })

  try {
    const page = await browser.newPage()
    await page.setViewport({ width: 900, height: 800 })
    const pageErrors = []
    page.on('pageerror', (e) => pageErrors.push(String(e)))
    try {
      await page.goto(`http://127.0.0.1:${port}/fixture.html`, { waitUntil: 'load', timeout: 20000 })
    } catch (e) {
      throw new Error(`the fixture never finished loading; a script is probably looping on a callout (${e.message})`)
    }

    // Prism highlights near-viewport blocks on DOMContentLoaded; the Bloblang
    // pass runs in a requestIdleCallback after Prism's "complete" hook. Scroll
    // every block into view so the lazy highlighter reaches it, then settle.
    await page.evaluate(async () => {
      for (const el of document.querySelectorAll('pre > code')) {
        el.scrollIntoView()
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
      await new Promise((resolve) => setTimeout(resolve, 600))
    })

    const result = await page.evaluate(() => {
      const read = (id) => {
        const code = document.querySelector(`#${id} code`)
        const visible = [...code.querySelectorAll('i.conum')].filter(
          (n) => n.getBoundingClientRect().width > 1
        )
        const lines = {}
        visible.forEach((n) => {
          const y = Math.round(n.getBoundingClientRect().top)
          ;(lines[y] = lines[y] || []).push(Number(n.dataset.value))
        })
        return {
          highlighted: !!code.querySelector('.token'),
          bloblang: !!code.querySelector('.bloblang-embedded'),
          domOrder: visible.map((n) => Number(n.dataset.value)),
          totalConums: code.querySelectorAll('i.conum').length,
          byLine: Object.keys(lines)
            .sort((a, b) => a - b)
            .map((y) => lines[y]),
          text: code.textContent,
        }
      }
      return {
        a: read('block-a'),
        b: read('block-b'),
        c: read('block-c'),
        d: read('block-d'),
        e: read('block-e'),
        f: read('block-f'),
        g: read('block-g'),
      }
    })

    check('no uncaught page errors', pageErrors.length === 0, pageErrors.join('; '))
    console.log(
      '  INFO  bloblang-highlighted: ' +
        ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((k) => k.toUpperCase() + '=' + result[k].bloblang).join(' ')
    )

    // --- Block A: the regression ---
    const a = result.a
    check('A: Prism highlighted the block', a.highlighted)
    check(
      'A: callouts are in source order',
      JSON.stringify(a.domOrder) === '[1,2,3,4]',
      `got ${JSON.stringify(a.domOrder)}`
    )
    check(
      'A: one callout per line',
      a.byLine.length === 4 && a.byLine.every((l) => l.length === 1),
      `lines ${JSON.stringify(a.byLine)}`
    )
    check(
      'A: lines ascend 1,2,3,4 top to bottom',
      JSON.stringify(a.byLine) === '[[1],[2],[3],[4]]',
      `lines ${JSON.stringify(a.byLine)}`
    )
    check(
      'A: no duplicate conum nodes',
      a.totalConums === 4,
      `${a.totalConums} conum nodes for 4 callouts`
    )
    check(
      'A: copied text carries no "(N)" fallback',
      !/\(\d\)/.test(a.text),
      JSON.stringify(a.text.slice(0, 120))
    )
    check(
      'A: copied text keeps the block scalar indicator',
      a.text.includes('mapping: |'),
      JSON.stringify(a.text.slice(0, 80))
    )

    // --- Block B: negative control ---
    const b = result.b
    check('B: Prism highlighted the block', b.highlighted)
    check(
      'B: Bloblang highlighting still applies when no callouts are present',
      b.bloblang,
      'the guard has switched the feature off wholesale'
    )

    // --- Block C: plain-line callouts, already working ---
    const c = result.c
    check('C: Prism highlighted the block', c.highlighted)
    check(
      'C: callouts in source order',
      JSON.stringify(c.domOrder) === '[1,2]',
      `got ${JSON.stringify(c.domOrder)}`
    )
    check('C: no duplicate conum nodes', c.totalConums === 2, `${c.totalConums} nodes`)
    // --- Block D: the shape the quickstart now uses ---
    const d = result.d
    check('D: Prism highlighted the block', d.highlighted)
    check(
      'D: callouts in source order, one per line',
      JSON.stringify(d.byLine) === '[[1],[2],[3],[4]]',
      `lines ${JSON.stringify(d.byLine)}`
    )
    check('D: no duplicate conum nodes', d.totalConums === 4, `${d.totalConums} nodes`)
    // A single-line plain scalar ("mapping: root.x = ...") is not a Prism
    // string/scalar token, so the Bloblang pass never collected it and this
    // form has never been Bloblang-highlighted - with or without the guard.
    // Recorded so a future change to the YAML grammar does not silently
    // reintroduce the clobber on this shape.
    check(
      'D: plain single-line scalar is left alone by the Bloblang pass',
      d.bloblang === false,
      'this form is now re-rendered - re-check that callouts survive it'
    )
    // --- Block E: blank line inside the scalar ---
    const e = result.e
    check('E: Prism highlighted the block', e.highlighted)
    check(
      'E: callouts in source order, one per line',
      JSON.stringify(e.byLine) === '[[1],[2],[3]]',
      `lines ${JSON.stringify(e.byLine)}`
    )
    check('E: no duplicate conum nodes', e.totalConums === 3, `${e.totalConums} nodes`)

    // --- Block F: mixed numbering, a repeated callout number is legitimate ---
    const f = result.f
    check('F: Prism highlighted the block', f.highlighted)
    check(
      'F: callouts in source order, repeated number kept on both lines',
      JSON.stringify(f.domOrder) === '[1,1,2]',
      `got ${JSON.stringify(f.domOrder)}`
    )
    check(
      'F: both <1> markers survive, one per line, not deduplicated away',
      JSON.stringify(f.byLine) === '[[1],[1],[2]]',
      `lines ${JSON.stringify(f.byLine)}`
    )
    check('F: no markers lost or spuriously added', f.totalConums === 3, `${f.totalConums} nodes`)

    // --- Block G: markup with the icons attribute unset ---
    const g = result.g
    check('G: Prism highlighted the block', g.highlighted)
    check(
      'G: callouts in source order, one per line',
      JSON.stringify(g.byLine) === '[[1],[2]]',
      `lines ${JSON.stringify(g.byLine)}`
    )
    check('G: no duplicate conum nodes', g.totalConums === 2, `${g.totalConums} nodes`)
    check('G: text markers were converted', !/\(\d\)/.test(g.text), JSON.stringify(g.text))
  } finally {
    await browser.close()
    server.close()
  }

  if (failures.length) {
    console.error(`\n${failures.length} check(s) failed:\n  - ${failures.join('\n  - ')}`)
    process.exit(1)
  }
  console.log('\nAll callout-preservation checks passed.')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
