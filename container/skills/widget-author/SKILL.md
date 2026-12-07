---
name: widget-author
description: Detailed authoring patterns for the widgetRenderer MCP tool — style sets and design cases, palettes, the font library, chart libraries, SVG ramps, interactive idioms, CSS variable tokens, and common pitfalls. Invoke when generating non-trivial widgets (timelines, charts, dashboards, interactive mockups, illustrative diagrams) and the basic tool description isn't enough.
extension: widget
---

# widget-author

Patterns for generating HTML/SVG widgets via the `widgetRenderer` MCP tool.
The host widget service handles security (CSP, sandbox flags), streaming
(morphdom diff), and image rasterization for chat delivery — this skill
covers what you as the agent write inside the `html` field.

---

## Hard rules (do not violate)

1. **Every color comes from the style set, a palette or a theme token — never
   a loose literal.** A widget made to a style set uses its set's colors only
   (see **Style sets**). A widget without one declares a palette on `:root`
   (see **Palette**) and uses `var(--w-…)`, or uses the theme tokens
   (`--background`, `--card`, `--foreground`, `--chart-1`…`--chart-5`, …). A
   literal color (`#fff`, `rgb(...)`, `white`) anywhere else is rejected: it
   is a light value baked into a widget that viewers also open in the dark
   theme. Do not use the fixed `c-{ramp}-100…700` HTML swatches either.

2. **Use inline `style` attributes, not `<style>` blocks, for layout.**
   morphdom replaces `<style>` blocks wholesale on each streaming chunk →
   visible flicker on every diff. Two exceptions: the `:root` palette
   declaration, and `@keyframes` blocks. Neither is re-diffed per rule. Font
   stylesheets are `<link>` tags, not `<style>`.

3. **Never use `position: fixed`.** Fixed elements leave the document's normal
   flow, so `scrollHeight` collapses to roughly 100px and the widget reports
   the wrong height to the host page. Use `position: relative` or `absolute`
   inside a `position: relative` container instead. For modal / overlay
   mockups, create a faux viewport: a normal-flow `<div>` with an explicit
   `min-height` and a semi-transparent background.

4. **Never `fetch()` or `XMLHttpRequest` external data.** CSP `connect-src
'none'` blocks all ordinary widgets. Inline all data into the HTML you emit.
   The one host-granted exception is a root marked `data-nanoclaw-mapbox`:
   Mapbox GL itself may load its style/tiles, but your widget code still must
   not call `fetch()`.

5. **Agent-triggering elements use `window.sendPrompt('...')` and carry
   `data-nanoclaw-agent-action`.** The marker lets the host disable every
   Agent-response action while one request is pending without disabling local
   tabs, map controls, filters, text fields, or state sliders. For elements
   created in JavaScript, set the attribute before appending the element.
   `sendPrompt` bridges a new agent turn attributed to the user who owns the
   widget's session.

6. **No DOCTYPE, `<html>`, `<head>`, or `<body>`.** Emit content fragments
   only — the host wraps them. If you include `body { ... }` rules in a
   `<style>` block, the shell rewrites them to `#content { ... }` (the
   container the shell actually gives you), but you should target `#content`
   yourself for clarity. Putting layout rules on a `body` selector is a
   smell — your content is not the page, it's a fragment inside one.

7. **No `<!-- comments -->` or `/* comments */`.** They waste streaming tokens
   and clutter the morphdom diff.

8. **No font-size below 11px.** Smaller text is unreadable in the chat
   rasterized image. Style sets set their own, higher minimum (16px for
   Chinese text).

9. **No emoji.** Use CSS shapes or inline SVG paths.

10. **Sentence case always.** Applies to every label, heading, and SVG text
    node — never Title Case or ALL CAPS.

11. **Render mathematical notation from LaTeX.** Every formula, and every
    mathematical superscript or subscript, MUST be TeX rendered with MathJax.
    Never fake mathematical structure with HTML `<sup>` / `<sub>`, Unicode
    superscript/subscript glyphs such as `²`, `ᵅ`, or `₁`, or plain-text
    approximations such as `x^2` and `x_1`. See **Mathematical typesetting**
    below for the pinned renderer and SVG placement rule.

12. **Never publish before an independent Agent reads a fresh screenshot.** You
    may call `inspect_widget_screenshot` and revise obvious problems yourself,
    but your own judgment cannot unlock publication. Call
    `request_independent_widget_review`; the Host captures a new PNG, gives it
    to a separate ephemeral, read-only review Agent with no author transcript
    and records the verdict, which no tool of yours can write. If any
    correctness dimension is `revise`, call `revise_widget` with the complete corrected
    HTML/state, then request a NEW independent review. Only its current passing
    correctness receipt may proceed to `publish_reviewed_widget`. Aesthetics
    and design-layer advice do not block publishing.

    The review returns numbered items (F1, F2, ...), each blocking or advice.
    Every `revise_widget` after a review answers all open items in
    `feedbackResponses`: a blocking item takes `adopt`, or `dispute` with the
    reason it does not hold; advice takes `adopt` or `decline`; each answer has
    a short note saying what changed or why not. The next review checks every
    answer against fresh pixels, and an unresolved blocking item comes back.
    When publishing, decline each still-open advice item in `declinedAdvice`
    with a reason; to adopt it instead, revise and review again. For a widget
    with semantic state, pass up to four `reviewViews` (a label and a complete
    state each, such as every value of a toggle) so the reviewer also sees
    those states; declare them again on every re-review.

    **Limits.** Every widget, made to a style set or not, gets at most four
    reviews; the Host refuses a fifth request. Each review raises at most
    three blocking items and five advice items, so fix what it names well
    rather than expecting a long list. If blocking items are still open after
    the fourth review, the widget is not published: when
    `publish_reviewed_widget` or a review request says so, do not revise,
    request again or create a replacement widget on your own. Tell the user in
    the conversation which items are stuck, what each asks for and why it is
    still open, and wait for the user's decision.

13. **Do not put an approval claim inside authored content.** The widget may
    show concrete production checks and source evidence, but never label them
    as “self-review”, “self-approved”, “independent review passed”, “自评依据”,
    “自评通过”, or equivalent wording. Only the host-owned review-proof panel
    may present the independent Agent's publication verdict.

14. **Never generate `alma-container`.** Its rounded concept rectangles,
    connector arrows, divider bands, and caption stacks are frozen historical
    material, not an opt-in style. Do not load, copy, or imitate the historical
    reference even when a prompt names it. The Host rejects explicit Alma
    markers and structural card-grid imitations on create, revision, review,
    and publish.

15. **Keep authored copy selectable.** Titles, labels, annotations, captions,
    and body copy must be real HTML text or SVG `<text>`, never text baked into
    a PNG, canvas, CSS pseudo-element, or background image. Raster assets may
    illustrate the subject, but they do not carry the infographic's copy.
    New `infographic` widgets are stricter: do not use `<img>`, SVG `<image>`,
    canvas, background images, or generated CSS text at all.

16. **Captions teach; they do not defend.** The viewer knows an example is a
    teaching model. Titles, captions, annotations, and footers state what the
    figure shows. Do not write “教学假设”, “仅为示意”, “非实测”, “不代表……”,
    “不能说明……”, “这不是……”, or similar disclaimers, and do not explain what
    no one would misread (for example “comparison counts are not
    milliseconds”). State a model premise once, affirmatively, where it is
    first used (“设每杯材料 2 元，租金 100 元”). Lead with an affirmative
    statement, not “不是 X，而是 Y”. Add a limit only when leaving it out would
    lead to a wrong conclusion, and write it as a concrete condition. A footer
    carries only a conclusion or a data source. The independent review judges
    this as copy tone and blocks publishing on it.

---

## Style sets (decide this before any markup)

Every new `infographic`, `diagram`, `art` or `interactive` widget is made to
one whole style set the Host draws; the Host rejects these kinds without a
ruled `directionId`. Standard charts follow their industry conventions and
need none: `chart`, `mockup` and `map` widgets and the structured `pieChart` /
`barChart` tools skip the draw.

A style set is one real graphic tradition written down as a spec: its source,
four to six conditions without which it is not that look, fixed colors, fonts
and sizes, the content it suits, the one thing that may vary between widgets,
and a sample. You do not mix sets, invent a palette, or borrow another set's
look.

### Shared baseline (every set)

1. The title, or the caption's first sentence, is the conclusion.
2. Values and names sit on the marks; no legends.
3. Everything grey first; color only what the reader must look at.
4. At most six categories and two levels of labels.
5. Chinese text at least 16px, body line height at least 1.6, no italics.
6. No defensive sentences or disclaimers (hard rule 16).

Before drawing, ask whether a paragraph would say it more clearly. If yes,
answer in text. When there are too many nodes or series to read, split into
two graphics.

### The flow

1. **Draw.** Call `choose_widget_direction` with `action: "draw"`, a one-line
   `topic` and the content `category`:

   | category                | content                                    | sets that may be drawn                  |
   | ----------------------- | ------------------------------------------ | --------------------------------------- |
   | `quantity-comparison`   | 数量对照: how much, how many, compared     | 01 经济学人白底, 02 日经一题一色, 06 FT |
   | `function-relation`     | 函数关系: how one quantity moves another   | 04 期刊图版                             |
   | `process-structure`     | 流程结构: systems, flows, cross-sections   | 05 工程蓝图, 04 期刊图版                |
   | `definition-conclusion` | 定义与结论: one number, one claim, a table | 03 瑞士网格                             |
   | `ranking-grouping`      | 排行与分组: rankings, groups, many rows    | 11 澎湃美数课                           |
   | `icon-count`            | 图标计数: countable things — people, items | 08 Isotype                              |
   | `humanities-narrative`  | 人文叙述: history, society, text-led       | 10 报导者                               |
   | `artwork-plate`         | 作品图版: an art lesson pointing at a work | 09 作品图版, never drawn                |

   The Host avoids the two sets this group used last and draws the set's
   variable (a main color, a panel layout, a paper). It returns the full spec,
   the `rootPalette` to copy, the `fontLinks`, and the sample HTML. Read the
   sample before writing anything; it is the set done right.

2. **Design case.** Call it with `action: "submit"`, the `directionId` and a
   `designCase`:
   - `conclusion`: the claim the picture shows, one sentence.
   - `boldMove`: the one memorable move inside what the set allows — `what` is
     drawn, `where` it sits (one place), `why` it makes the conclusion
     readable, and the condition it may touch in `risk`. When the set alone
     carries the conclusion, send `plain: true` with `why` (「本色」).
   - `requests`, only when you need something outside the spec: `deviate`
     (break a condition or a baseline rule; name which), `redraw` (the drawn
     set cannot carry this content), `format` (portrait, long, interactive),
     `material` (outside images, map bases, an icon the library lacks — name
     source and licence), `illustrative` (estimated or invented numbers).
   - `sketchHtml`: grey boxes for the layout skeleton with the bold move's
     spot marked; no color and no real data. `sketchNote` says what the mark
     is.

   The tool waits while a reviewer from the other model family rules on each
   item. An approved item is done as approved; a rejected item is done as its
   reply says. Nothing is resubmitted, except that a granted redraw returns a
   new set and you submit a design case for that one. A request you did not
   make is a departure the reviewer blocks.

3. **Make it.** Pass the ruled `directionId` on the first `widgetRenderer`
   call. Copy `rootPalette` into a `<style>` block, link the `fontLinks`, put
   `data-nanoclaw-paper="fixed"` and `background:var(--w-paper)` on the outer
   element. Use only the set's colors (role colors through `var(--w-…)`,
   literal-only colors as their hex), only its fonts and weights, and change
   only the drawn variable. Start from the sample's structure, not from a
   blank page.

### What the Host measures before each review

When you call `request_independent_widget_review`, the Host first runs eight
checks against the spec. A failure sends the draft back at once with the item
and its measurement; it is not a review and costs nothing. Fix and ask again.

| check    | measured                                                                    |
| -------- | --------------------------------------------------------------------------- |
| 色板     | chromatic hues used ≤ the set's limit; only the spec's palette roles        |
| 对比度   | the declared palette on its paper: text 4.5:1, lines and accents 3:1        |
| 字体     | every linked or named font is in the spec                                   |
| 固定纸面 | fixed paper declared, no scrolling, the capture fits 900px (portrait ratio) |
| 底色     | `--w-paper` is the spec's paper; no gradients                               |
| 色值     | every color is a spec value exactly, no near matches                        |
| 字号行高 | no text below the spec's minimum size; body line height ≥ the spec's        |
| 图标来源 | no outside images or icons; Isotype only from the library                   |

The reviewer then judges what needs eyes: each condition of the set, whether
every ruling was carried out, template tells, plus layout, accuracy, kind and
copy. As advice it also says whether the widget carries out the set and the
design case, and whether it looks like this group's recent widgets.

### Isotype icons

08 draws quantities only with icons from the Host's library, never icons you
draw. The draw lists the library (`iconLibrary`); use an icon as
`<svg width="32" height="32" style="color:var(--w-accent)"><use href="#iso-person"/></svg>`.
One icon stands for a fixed quantity stated on the picture; more means more
icons, never a bigger icon; no half icons — the remainder goes in the number
at the row's end; at most three kinds of icon per widget. When the library
lacks the icon you need, pick another category and name the missing icon in
the design case (`material` request); do not draw it.

### Art lessons

When a lesson discusses a specific work, send the museum's own image in the
message first; the user can open it full size. Make a plate only to point at
a part, set two works side by side, or enlarge a detail. A plate uses
`category: "artwork-plate"` with the `skeleton` that fits — `single-numbered`
(upright work, sculpture), `image-above-text` (horizontal work, relief),
`full-and-detail` (brushwork, drapery; name the detail 「（局部）」),
`side-by-side` (same scale and height, each with its own facts),
`scroll-segments` (the whole scroll small, segments enlarged right to left,
named 首段、中段、后段) — and `artifactKind: "art"`, since the work is an
image. Never put text on the work, draw composition lines on it, recolor,
stretch or stitch it, or write praise words (「精美」「伟大」); every part the
text names must be visible, and an uncertain date takes 「约」. Images from
the Met, Cleveland, the Rijksmuseum and the Taipei Palace Museum's 1 MP open
data are public domain; ColBase and the Palace Museum's 6 MP files need their
credit line; the Art Institute of Chicago blocks direct fetches, so only link
its image URL; the Beijing Palace Museum and 中华珍宝馆 are not open licences
and are not used.

---

## Palette

Declare the palette on `:root` in one `<style>` block and use the roles
everywhere else:

```html
<style>
  :root {
    --w-paper: light-dark(#ffffff, #17181b);
    --w-ink: light-dark(#23201c, #ece6dc);
    --w-ink-muted: light-dark(#5e574f, #b3aca2);
    --w-rule: light-dark(#8c847a, #6f685f);
    --w-accent: light-dark(#a8321e, #e8785f);
    --w-series-1: light-dark(#1f5f8b, #7fb6dc);
  }
</style>
<section style="background:var(--w-paper);color:var(--w-ink)">…</section>
```

| Role                          | Use                    | Contrast the Host requires on `--w-paper` |
| ----------------------------- | ---------------------- | ----------------------------------------- |
| `--w-paper`                   | canvas ground          | —                                         |
| `--w-ink`                     | text and main lines    | 4.5:1                                     |
| `--w-ink-muted`               | secondary text         | 4.5:1                                     |
| `--w-rule`                    | rules, gridlines       | 3:1                                       |
| `--w-accent`                  | the one emphasis color | 3:1                                       |
| `--w-series-1`…`--w-series-6` | data series, optional  | 3:1 each                                  |
| `--w-surface`                 | local ground, optional | ink and ink-muted 4.5:1 on it             |

- Write each role as `light-dark(light, dark)`. A single value is accepted:
  the Host derives the dark value and stores it, but a derived value can fail
  contrast; give the pair yourself when it matters.
- The check runs in both modes. A rejection names the pair, the mode and the
  ratio; fix that pair.
- The shell paints the page with `--w-paper` and `--w-ink`, so the whole PNG
  is your paper. `h1`–`h6` and `p` take `--w-ink` too.
- Without a palette, the theme tokens below apply as before. Do not mix:
  with a palette, use `--w-*` for everything.

### Fixed paper

A widget made to a style set is one printed sheet: put
`data-nanoclaw-paper="fixed"` on the outermost element, give each role ONE
color (the set's `rootPalette`, no `light-dark()`), and paint the paper on
that element so the sheet has clear edges:
`<section data-nanoclaw-paper="fixed" style="background:var(--w-paper);padding:28px">`.
It looks the same in both themes; contrast is checked against that paper. The
Host rejects fixed paper on a widget made without a style set.

---

## Font library

Link the stylesheet, then name the family. Only these families (and
`var(--font-sans)` / `var(--font-mono)`) are accepted, and only with the
weights listed — the Host rejects a weight the font does not have.

```html
<link rel="stylesheet" href="/assets/fonts/noto-serif-sc/5.3.0/font.css" />
<h1 style="font-family:'Noto Serif SC',serif;font-weight:900">…</h1>
```

| id                      | family                | weights                   | character                | stylesheet                                           |
| ----------------------- | --------------------- | ------------------------- | ------------------------ | ---------------------------------------------------- |
| `noto-serif-sc`         | Noto Serif SC         | 400, 700, 900             | 思源宋体，报刊、经济     | `/assets/fonts/noto-serif-sc/5.3.0/font.css`         |
| `noto-sans-sc`          | Noto Sans SC          | 300, 400, 500, 700, 900   | 思源黑体，技术、蓝图     | `/assets/fonts/noto-sans-sc/5.3.0-2/font.css`        |
| `lxgw-wenkai`           | LXGW WenKai           | 400, 700                  | 霞鹜文楷，人文、历史     | `/assets/fonts/lxgw-wenkai/1.7.0/font.css`           |
| `lxgw-marker-gothic`    | LXGW Marker Gothic    | 400                       | 霞鹜漫黑，手绘           | `/assets/fonts/lxgw-marker-gothic/5.3.0/font.css`    |
| `smiley-sans`           | Smiley Sans           | 400                       | 得意黑，海报、粗野       | `/assets/fonts/smiley-sans/3.0.0/font.css`           |
| `chill-round`           | Chill Round           | 400, 700                  | 寒蝉全圆体，柔和         | `/assets/fonts/chill-round/2.0.0/font.css`           |
| `zcool-kuaile`          | ZCOOL KuaiLe          | 400                       | 站酷快乐体，复古、轻松   | `/assets/fonts/zcool-kuaile/5.3.0/font.css`          |
| `zcool-qingke-huangyou` | ZCOOL QingKe HuangYou | 400                       | 庆科黄油体，复古、轻松   | `/assets/fonts/zcool-qingke-huangyou/5.3.0/font.css` |
| `newsreader`            | Newsreader            | 400, 600, 700, italic 400 | 西文报刊衬线             | `/assets/fonts/newsreader/5.3.0/font.css`            |
| `source-serif-4`        | Source Serif 4        | 400, 600, 700, italic 400 | 西文报刊衬线             | `/assets/fonts/source-serif-4/5.3.0/font.css`        |
| `eb-garamond`           | EB Garamond           | 400, 600, italic 400      | 西文古典衬线，人文、历史 | `/assets/fonts/eb-garamond/5.3.0/font.css`           |
| `ibm-plex-mono`         | IBM Plex Mono         | 400, 600                  | 西文等宽，技术、蓝图     | `/assets/fonts/ibm-plex-mono/5.3.0/font.css`         |
| `archivo-black`         | Archivo Black         | 400                       | 西文粗黑，海报、粗野     | `/assets/fonts/archivo-black/5.3.0/font.css`         |
| `fraunces`              | Fraunces              | 400, 700, 900             | 西文柔和衬线             | `/assets/fonts/fraunces/5.3.0/font.css`              |
| `caveat`                | Caveat                | 400, 700                  | 西文手写                 | `/assets/fonts/caveat/5.3.0/font.css`                |

- Pairings that work: Noto Serif SC + Newsreader or Source Serif 4 (press,
  economics); LXGW WenKai + EB Garamond (humanities, history); Noto Sans SC +
  IBM Plex Mono (technical, blueprint); Smiley Sans + Archivo Black (poster);
  Chill Round + Fraunces (soft); LXGW Marker Gothic + Caveat (hand-drawn).
- Smiley Sans, Archivo Black, ZCOOL faces and the marker/hand faces are
  display faces: titles and a few labels, never body text.
- The screenshot fails if a linked font does not load. Text never silently
  falls back to another font.
- `var(--font-sans)` keeps its 400/600 rule (the system CJK fonts have only
  those two weights).

---

## Theme tokens (when the widget has no palette)

Available in inline styles without declaring them, for widgets without a
palette. Values come from the panel's light or dark theme, whichever the
viewer picks, so a widget looks like part of the panel.

| Variable                                     | Role                                                      |
| -------------------------------------------- | --------------------------------------------------------- |
| `--background`                               | page background (the panel's page ground)                 |
| `--foreground`                               | body text                                                 |
| `--primary` / `--primary-foreground`         | brand purple, legible as text / text on it                |
| `--muted` / `--muted-foreground`             | muted fill / secondary text                               |
| `--border` / `--input`                       | borders                                                   |
| `--card` / `--card-foreground`               | card surface (the panel's card) / its text                |
| `--popover` / `--popover-foreground`         | popover surface / its text                                |
| `--secondary` / `--secondary-foreground`     | neutral button / its text                                 |
| `--accent` / `--accent-foreground`           | highlight surface / purple text                           |
| `--destructive` / `--destructive-foreground` | error red / text on it                                    |
| `--ring`                                     | focus ring (brand purple)                                 |
| `--chart-1`…`--chart-7`                      | data series: Blue, Teal, Purple, Orange, Green, Pink, Sky |
| `--chart-other`                              | neutral gray for an "other" bucket                        |
| `--radius`                                   | `0.5rem`                                                  |
| `--font-sans` / `--font-mono`                | CJK-first sans stack / mono stack                         |

The theme is named on the document root: `data-theme="light"` or
`data-theme="dark"`. Every token and `c-*` ramp class re-resolves
automatically when the viewer switches theme, so a widget built on the tokens
adapts to both. Every color you use must stay legible on both the light and
the dark background. Do not branch on the attribute value in script; read the
resolved token colors instead (see Chart.js below).

**Color pairing rule.** Never put `var(--foreground)` text on a colored
background:

- On `var(--primary)` → use `var(--primary-foreground)`.
- On `var(--muted)` → `var(--foreground)` is fine (near-white/near-dark).
- On a ramp-class fill → do not set a text color at all. The unsuffixed
  `c-{ramp}` class already sets legible child text/fill/stroke colors and
  adapts them per theme (see Color ramps below); a manually picked stop
  would have to be a fixed swatch or literal color, and both are rejected
  by validation.

---

## Color ramps (SVG only)

9 ramps × 7 stops: `c-blue c-teal c-emerald c-amber c-orange c-red c-pink
c-violet c-slate`, each with `-100 -200 -300 -400 -500 -600 -700`.

Do not use the suffixed HTML classes (`c-blue-100`…`c-slate-700`) in new
widgets. They are legacy fixed swatches and do not follow the light and dark
themes. Use semantic `var(--…)` tokens for every HTML surface,
text color, and border instead.

**In SVG**, use the adaptive unsuffixed `c-{ramp}` class on a `<g>`, `<rect>`,
`<circle>`, or `<ellipse>`. The class sets fill + stroke + child text
colors and handles dark mode automatically. Do not apply `c-*` to `<path>`
elements — paths don't receive the ramp fill rules.

SVG ramps: `c-blue c-teal c-emerald c-amber c-orange c-red c-pink c-violet
c-slate` plus SVG-specific `c-gray c-purple c-coral c-green`.

---

## Pre-styled tags

`h1 h2 h3 h4 h5 h6 p button input textarea select a .card .badge` are
pre-styled by the host. Their sizes below are the defaults. With a palette and
library fonts you may set `font-family`, `font-size`, `font-weight` and
`color` on them to carry out the style set: colors from `--w-*`, families and
weights from the font library. Without a palette, keep their font and color
and add only layout and spacing.

Default sizes (values match the shipped
`theme.css` / `form.css`):

- `body`: 14px, line-height 1.6
- `h1`: 1.75rem weight 700 / `h2`: 1.4rem weight 600 / `h3`: 1.2rem weight 600
- `h4`: 1.05rem weight 600 / `h5`,`h6`: 1rem weight 600
- `button`, `input`, `textarea`, `select`: inherit (14px) / `p`: line-height 1.55
- `button`: neutral by default / `button.primary`: filled primary CTA /
  `button.destructive`: filled danger
- `.card`: background + border + radius + padding pre-applied
- `.badge`: muted pill / `.badge.primary`: primary (teal) variant

---

## Allowed CDN script sources (CSP whitelist)

External `<script src>` must come from one of:

- `https://cdnjs.cloudflare.com`
- `https://esm.sh`
- `https://cdn.jsdelivr.net`
- `https://unpkg.com`
- `https://api.mapbox.com` only for a `data-nanoclaw-mapbox` widget

Anything else fails silently at the browser CSP level.

---

## Mathematical typesetting

Use this module whenever the widget contains a formula or mathematical
superscript/subscript. TeX is the source; the host's pinned MathJax renders it to SVG so it
stays crisp in both the live widget and the Puppeteer PNG.

Put the configuration before the pinned loader, and emit both only in the final
`isStreaming: false` chunk:

```html
<div>Inline: \(L(N,D)\)</div>
<div>Display: \[\hat{L}(N,D) \approx \frac{A}{N^{\alpha}} + \frac{B}{D^{\beta}} + E\]</div>
<script>
  window.MathJax = {
    tex: { inlineMath: [['\\(', '\\)']], displayMath: [['\\[', '\\]']] },
    svg: { fontCache: 'local' },
  };
</script>
<script src="/assets/mathjax/tex-svg.js"></script>
```

MathJax does not typeset TeX placed in an SVG `<text>` node. Put chart formulae
in an adjacent HTML label. If a formula must occupy SVG coordinates, use an SVG
`<foreignObject>` containing an HTML element with the TeX delimiters. Do not
replace it with hand-positioned Unicode glyphs.

For a formula changed after initial load, clear and typeset only its containing
element after updating its TeX source:

```js
MathJax.typesetClear([formula]);
formula.textContent = '\\(' + nextTex + '\\)';
MathJax.typesetPromise([formula]);
```

Do not paste MathJax's generated SVG paths back into widget HTML. Keep the TeX
source readable and let the pinned renderer produce presentation output.

---

## Bridge globals (injected by the host)

```js
window.sendPrompt(text); // Posts a new user message in the same session
window.openLink(url); // Opens url in the default browser
// <a href="https://..."> also works — clicks intercepted and opened externally

// S4 stateful widgets (persisted, agent-drivable):
window.nanoclawState(); // → the current state object (or null)
window.nanoclawSetState(state, 'user'); // report a user-driven change → host persists it
window.nanoclawRequestUpdate(reason); // ask the agent (via host) to recompute state
document.addEventListener('nanoclaw:state', (e) => {
  /* e.detail = new state; re-render */
});
```

---

## Module: stateful widget — persisted state the user AND the agent can drive

Make a widget interactive **and durable**: its state (e.g. a plot's x-range, a
form's values, a selected tab) is persisted to the host and survives reloads,
the user drives it live in the panel, and the **agent can re-drive it between
turns** with the `update_widget_state` tool, then screenshot the result.

Contract (host handles all of this — you only wire the two hooks):

1. Project state → DOM in one `render(state)` function.
2. On a user control change: call `window.nanoclawSetState(newState, 'user')`.
   The host persists it to `state_json` and echoes it to every open viewer.
3. Listen for `nanoclaw:state` and re-`render(e.detail)` — this fires on load
   (hydrate) and whenever the agent pushes new state via `update_widget_state`.

The state object is **yours** (any JSON). The widget NEVER fetches and NEVER
calls an agent tool directly — the only backend-write path stays `sendPrompt →
agent`. Full reference: `examples/interactive-fn-plot.html` (a `y = x²` plot
whose x-range slider is driven by both the user and the agent).

```js
function render(s) {
  /* draw from s, e.g. plot(s.xRange) */
}
slider.addEventListener('input', () => {
  const s = { xRange: +slider.value };
  render(s);
  window.nanoclawSetState(s, 'user'); // persist the user's change
});
document.addEventListener('nanoclaw:state', (e) => {
  if (e.detail) {
    slider.value = e.detail.xRange;
    render(e.detail);
  } // hydrate / agent re-drive
});
render({ xRange: +slider.value }); // initial
```

Agent side: `get_widget_state({widgetId})` reads it; `update_widget_state({widgetId,
state})` pushes a whole new state (the live surface re-renders immediately, then
screenshot it with agent-browser to deliver the new view).

On the first `widgetRenderer` call, pass the same complete object as
`initialState`. Do not rely on a browser opening and emitting its default state:
creation persists `initialState` atomically at version 1, so the agent can read
and re-drive the widget before any viewer opens.

## Module: Mapbox GL map — real geography with shared camera state

Use Mapbox GL instead of SVG whenever the user asks for a real, pannable map.

- Put `data-nanoclaw-mapbox` on the widget root. This explicitly grants only
  that widget the Mapbox CSP surface.
- Load the pinned SDK and CSS from
  `https://api.mapbox.com/mapbox-gl-js/v3.26.0/`.
- The marker attribute alone is not Mapbox. Interactive vector routes with
  `state.routes[]` must instantiate a real `new mapboxgl.Map(...)`; the host
  rejects custom SVG/canvas “no-basemap” substitutes at publication time.
- Read `window.nanoclawMapboxToken`; never ask for, print, inline, or inspect the
  token. If it is null, show a short configuration error.
- Register a Promise with `window.nanoclawWaitUntilReady(promise)` before
  constructing the map. Resolve it only from Mapbox's first `idle` event after
  the basemap and all authored route/marker layers are visible; reject it on a
  fatal map/style error. A `style.load` event or success label alone is too
  early and can certify an empty canvas.
- Persist researched GeoJSON/place data in semantic state. Mapbox may load its
  own style and tiles; widget-authored `fetch()` remains forbidden.
- Every `initialState.places[]` entry must include the canonical `id`, displayed
  `name`, WGS-84 `coordinates`, `crs`, ISO `countryCode`, and `sourceUrl`.
  `verify_map_markers` must cover that array exactly; missing or altered claims
  are rejected before any provider lookup.
- Every drawn trail/road/network line must live in `initialState.routes[]` with
  canonical `id`, displayed `name`, aliases, WGS-84 GeoJSON geometry, `crs`, ISO
  `countryCode`, `sourceKind: "osm-relation"`, numeric `sourceId`, and the exact
  OSM relation URL. First call `get_osm_route_geometry`; use its returned
  geometry as the drawing reference. You may hand-author a simplified or partial
  main route when that better serves the requested view, but do not guess from a
  screenshot, draw unsupported straight shortcuts, or keep a second fallback
  coordinate array in HTML.
- Build every Mapbox line source directly from
  `window.nanoclawState().routes`. If a requested network has incomplete public
  vector coverage, draw every available sourced relation, label the missing
  coverage explicitly, and use an official overview image only as supporting
  context. Never connect gaps with invented lines.
- Persist camera (`center`, `zoom`, `bearing`, `pitch`) and selection on
  `moveend` / marker selection. Applying a `nanoclaw:state` update must suppress
  the resulting camera event so remote projection does not echo indefinitely.
- Pass the complete initial camera/place object as `initialState`, then use
  `get_widget_state` and `update_widget_state` to adjust the same widget id in
  later turns.
- Before finalization, stream the complete draft, then call
  `verify_map_markers` with every labelled place, its WGS-84 marker coordinate,
  ISO country code, aliases, source URL, and expected referent class. The host
  returns an independent `pass` / `fail` / `cannot-determine` receipt tied to
  the current HTML revision and semantic state version. Fix failed geometry and
  re-run; `cannot-determine` stops automatic correction. Finalize the exact
  verified HTML unchanged, otherwise the receipt is stale and the host rejects
  it.
- For route maps, also call `verify_map_routes` with every canonical route after
  the camera is set to its final detail view. The verifier allows reasonable
  simplification and partial coverage: point density, length difference, and
  omitted source sections are visible warnings, not publication failures. A
  wrong source/name or any sampled segment interior outside the trusted source
  corridor fails. Never suppress those warnings in the artifact notes; explain
  why the retained route is still useful and inspect overview/detail screenshots
  for lines crossing water or visibly leaving roads and paths.
- Route maps require two screenshot inspections over unchanged places/routes:
  first set the island/region camera and call `inspect_widget_screenshot` with
  `reviewKind: "map-overview"`; then zoom at least two levels closer to the
  selected route and call it with `reviewKind: "map-detail"`. Inspect both
  returned images for land/water placement, complete coverage, clipping,
  overlap, and label readability. The rendered map must visibly change scale:
  changing only semantic zoom numbers, captions, or badges while returning the
  same pixels is invalid and the host rejects pixel-identical captures. Request
  the independent three-dimension review against the final detail screenshot.
- Camera changes advance semantic state version. For a route map, capture the
  overview first, switch to the final detail camera, then run both
  `verify_map_markers` (when places exist) and `verify_map_routes`, capture the
  detail screenshot, then call `request_independent_widget_review` with
  `reviewKind: "map-detail"`. Verifying before the camera switch intentionally
  produces stale evidence and cannot finalize.
- After geographic verification, perform the
  same three-dimension visual review required for every widget. Geographic
  oracle evidence proves marker correctness; it does not prove label
  readability, layout hierarchy, clipping, or visual quality. Both receipts
  must pass before `publish_reviewed_widget`.

Reference: `examples/interactive-jeju-mapbox.html`.

Any visualization whose primary content is a geographic route must use the
operational Mapbox surface above and put `data-nanoclaw-route-map` on its root.
An official raster route sheet may appear only as supporting context inside
that operational map. Do not publish a standalone raster image as a map widget:
resizing one image or changing its surrounding controls does not change the
represented geographic extent, even when the whole-page PNG hash changes.
Every remote `<img>` must load successfully before screenshot readiness; broken
or blank supporting images are a render failure.

When the user asks to see a different view of an already published interactive
map, update that widget's semantic camera state and call
`inspect_widget_screenshot` on the same widget ID. Finalized widgets allow this
read-only capture path. Return the image directly; do not create a second,
weaker widget merely because the original component has already been published.

---

## Changing a published widget

A published widget's HTML never changes. Two ways change what the user sees:

- **State only** (a slider value, a map camera, a selected step): call
  `update_widget_state` on the same widget, then `inspect_widget_screenshot`.
- **Text, layout or content** (the user says the copy is unclear, a fact is
  wrong, rewrite the whole thing): make a rewrite. Call `widgetRenderer` with
  `replacesWidgetId` set to the published widget and the complete corrected
  HTML, then inspect, request the independent review and publish as for any
  widget. Without a new `directionId` the rewrite keeps the old widget's style
  set and ruled design case, so a copy correction needs no new draw; draw again
  only when the user asks for a different look.

Publishing the rewrite replaces the old widget: its link opens the rewrite,
the gallery lists only the rewrite, and the old image is taken out of the chat.
Until then the old widget stays as it was, so a rewrite that fails review
changes nothing. Do not tell the user that a published widget cannot be changed
or withdrawn; tell them the rewrite replaced it.

**Withdrawing** a widget with no new version uses
`withdraw_published_widget`, and only when the user explicitly asks to
withdraw, delete or take back that widget. Never withdraw on your own
initiative, never because you judge a widget wrong (rewrite it instead), and
never after a rewrite, which already replaced the old one. Withdrawing removes
every version of the widget: the links stop opening, the gallery drops it, and
each chat image is deleted while Telegram still allows it (sent by this
session less than 48 hours ago). Tell the user which images stay in the chat.

---

## Streaming behavior

- Emit `isStreaming: true` for each intermediate chunk.
- Final chunk: `isStreaming: false` — marks the draft complete but does not
  attach or send it.
- Call `inspect_widget_screenshot`; review-mode rendering executes draft
  scripts so the returned PNG is the actual chart/map/interactive surface.
- Call `request_independent_widget_review`, revise and request another review if
  required, then call `publish_reviewed_widget` to finalize and trigger the
  chat-channel attachment.
- morphdom diffs between chunks. Stable element `id` attributes help the
  diff converge cleanly and avoid thrashing.
- Do not emit `<script>` content until the `isStreaming: false` chunk —
  standard user-facing rendering does not execute draft scripts. Review-mode
  screenshot rendering executes them only after the complete draft exists, so
  mid-stream `<script>` only adds bytes without useful feedback.
- Emit structural HTML early so the user sees something during streaming,
  scripts and chart init last.

---

## SVG setup

Every SVG widget uses `<svg width="100%" viewBox="0 0 900 H">` where `H`
is tight to your content (last element's bottom edge + 40px buffer).

**The 900 is load-bearing.** It matches the widget container so SVG
coordinate units render 1:1 with CSS pixels. Shrinking it (e.g.
`viewBox="0 0 480 H"`) scales everything up by the ratio and breaks font
size calibration. If your content is naturally narrow, keep `viewBox`
width at 900 and center the content (e.g. x=200..700) — do not shrink
the viewBox to hug it.

**Arrow marker.** Include in `<defs>` at the top of every SVG:

```svg
<defs>
  <marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5"
          markerWidth="6" markerHeight="6" orient="auto-start-reverse">
    <path d="M2 1L8 5L2 9" fill="none" stroke="context-stroke"
          stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
  </marker>
</defs>
```

Use `marker-end="url(#arrow)"` on lines. `context-stroke` makes the
arrowhead inherit the line's color automatically.

**Pre-built SVG classes** (loaded in every widget iframe):

The `box` and `node` primitives below are for genuine semantic diagrams and
interactive hit targets. Do not use them to construct an infographic; the Host
and independent reviewer reject a concept-card grid even if its class names or
artifact kind are changed.

- `class="t"` — 14px sans, foreground fill (primary text — not the teal accent)
- `class="ts"` — 12px sans, muted/secondary fill (subtitles, annotations)
- `class="th"` — 14px sans weight 600 (node labels; real W6 bold on CJK)
- `class="box"` — neutral box: put on the `<g>` wrapping the rect; styles the
  inner `<rect>` (muted bg + border stroke), like `node`
- `class="node"` — clickable group: cursor pointer + hover dim effect; styles
  the inner `<rect>`
- `class="arr"` (or `class="edge"`) — 1.5px line, no fill
- `class="leader"` — 0.5px dashed tertiary line (callout leaders)
- `class="label"` — 12px muted text
- `class="c-{ramp}"` — colored group: sets fill + stroke + child text,
  dark mode automatic. Put on a `<g>` wrapping the shapes, or directly on a
  `<rect>`/`<circle>`/`<ellipse>`/`<polygon>` (not `<path>`).

**Weight rule (CJK-safe): only 400 or 600 — never 500.** Every CJK face in
`--font-sans` renders W3 at 400 and W6 at 600: Hiragino Sans GB/TC ship only
those two faces, and the theme pins the Japanese Hiragino Sans to the same pair.
A `font-weight` of 500 rounds _down_ to regular for Chinese/Japanese glyphs, so
"medium" text silently loses its bold. Use `font-weight:400` for regular and
`font-weight:600` for any emphasis/heading — 600 is the lowest weight that hits
the real W6 bold face uniformly across every glyph.

**Font size calibration** (14px sans-serif ≈ 8px per char, weight 600):

- "Authentication Service" (22 chars) → ~167px rendered width
- "Background Job Processor" (24 chars) → ~201px rendered width
- Before placing text inside a box: `rect_width ≥ text_chars × 8 + 48`.
  If the text won't fit, shorten the label or widen the box.

**SVG `<text>` never auto-wraps.** Multi-line text needs explicit
`<tspan x="..." dy="1.2em">` per line. If a subtitle needs wrapping,
shorten it — the complexity budget says ≤5 words per label.

**Connector paths must have `fill="none"`.** SVG defaults to black fill;
a `<path>` without `fill="none"` renders as a solid black shape.

**Stroke widths**: 0.5px for diagram borders and edges; 1.5px for
connectors carrying the arrow marker. Thin strokes read more refined.

---

## Module: infographic — explanatory compositions

Call `widgetRenderer` with `artifactKind: "infographic"`. The tool supplies the
outer contract wrapper. Its style depends on the style set:

- **New infographics** carry a ruled `directionId`, so the style is `directed`:
  the composition follows the drawn set and its sample. The Host still rejects
  repeated rounded card grids, three or more large rounded SVG panels, the
  frozen Alma grammar, and copy baked into images or canvas.
- **Infographics created before style sets** keep the `editorial-specimen`
  style on revision, with its structure below.

Editorial-specimen structure, validated by the Host:

- mark exactly one central artifact with
  `data-nanoclaw-role="dominant-visual"`;
- mark two to four circular details with
  `data-nanoclaw-role="inspection-lens"`;
- mark at least two directly placed labels with
  `data-nanoclaw-role="annotation"`;
- the first streaming call must already contain that complete visible
  skeleton.

Do not begin by drawing nodes. Before writing markup, decide:

1. `contentClass`: process, comparison, hierarchy, system, evidence artifact,
   geography, quantity, or narrative.
2. `relationStructure`: sequence, fan-out, convergence, cycle, spatial
   containment, shared scale, or annotation.
3. `narrativeMode`: explain, compare, inspect, persuade, or explore.
4. `dominantVisual`: the one object that carries the main claim.
5. `layoutFamily`: annotated artifact, route, cutaway, pictogram array,
   radial system, small multiples, timeline band, or a single big figure.
6. how the drawn set's skeleton expresses the relation structure.

### Composition rules

- One dominant visual must carry at least half of the composition.
- Supporting containers should use no more than roughly 30% of the canvas.
- A rectangle is allowed only when it represents a real boundary: a document,
  screen, physical container, grouped evidence region, or interaction target.
- Every connector must encode a real relation. Remove decorative connectors and
  legends that can be replaced with direct labels.
- Use negative space, scale, alignment, and type before adding a border or fill.
- Choose primitives that fit the subject: circles for magnification or cycles,
  routes for progress, repeated marks for quantity, shared-scale panels for
  comparison, freeform contours for fields, and trees for hierarchy.
- After drawing, erase every shape, divider, caption, or callout that does not
  encode a boundary, relation, scale, source, or interaction.

### Reference examples

The sample the draw returns is the reference for a new infographic; it is
the set done right. `examples/editorial-specimen-policy-map.html` shows the
archival specimen structure of infographics made before style sets.

### Editorial specimen

New infographics are always `directed`. `editorial-specimen` remains only on
infographics created before style sets; when you revise one,
keep its structure:

- one central artifact, such as a policy sheet, paper, interface, machine, or
  record;
- open criteria rails rather than card stacks;
- two or three circular magnifiers with direct labels and thin leaders;
- numbering, registration marks, and whitespace for an archival catalog rhythm;
- no paper texture, shadow, fixed warm palette, or rasterized words.

The central artifact may contain a grid when the subject itself is a structured
document. That grid is evidence, not a reusable concept-card layout.

Read `references/styles/editorial-specimen.md` and
`examples/editorial-specimen-policy-map.html` only when revising such a widget.
A new infographic about one inspectable object may still borrow the annotated
artifact idea, built to its drawn constraints. Do not read the frozen Alma
reference during generation.

Do not use a different `artifactKind` to bypass these rules. The independent
reviewer reports its observed kind and anti-Alma style verdict explicitly; a
mislabeled infographic cannot publish.

---

## Frozen history: `alma-container`

The former rounded-card, connector-arrow, divider-band, and caption grammar is
preserved only in `examples/alma-container-policy-map.html` and
`references/styles/alma-container.md` for operator inspection. It is not an
authoring option: do not load, copy, imitate, or route new work to that material.
The Host rejects explicit Alma markers and card-grid imitations on every active
write, review, revision, and publication path.

## Module: mockup — UI wireframes, forms, dashboards

**When to use:** Showing a proposed UI layout, walking through a form,
sketching a dashboard, comparing before/after states.

Pattern: standard HTML with `.card` wrappers, pre-styled `h2/h3/p/button`,
inline grid/flex for layout. No SVG — pure HTML.

### Single-card form mockup

```html
<div class="card" style="max-width:480px;margin:0 auto">
  <h3 style="margin:0 0 16px">New agent group</h3>
  <div style="display:flex;flex-direction:column;gap:12px">
    <div>
      <label
        style="display:block;font-size:12px;color:var(--muted-foreground);
                    margin-bottom:4px"
        >Workspace name</label
      >
      <input type="text" placeholder="e.g. intel-team" style="width:100%;box-sizing:border-box" />
    </div>
    <div>
      <label
        style="display:block;font-size:12px;color:var(--muted-foreground);
                    margin-bottom:4px"
        >Personality</label
      >
      <textarea
        rows="3"
        placeholder="Describe the agent's role and tone…"
        style="width:100%;box-sizing:border-box;resize:vertical"
      ></textarea>
    </div>
    <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:8px">
      <button onclick="window.sendPrompt('cancel new agent group')">Cancel</button>
      <button class="primary" onclick="window.sendPrompt('confirm create agent group')">Create group</button>
    </div>
  </div>
</div>
```

### Dashboard with metric cards

Side-by-side layouts are encouraged — the widget fills the full chat width
(typically 700–1100px). Use `align-items: stretch` to keep equal-height columns.
Metric cards use `var(--muted)` background, no border, a 12px muted label, and
a 24px weight-600 number below.

```html
<div
  style="display:grid;grid-template-columns:repeat(auto-fit,minmax(0,1fr));
            gap:12px;margin-bottom:24px"
>
  <div style="background:var(--muted);border-radius:var(--radius);padding:1rem">
    <p style="margin:0 0 4px;font-size:12px;color:var(--muted-foreground)">Active sessions</p>
    <span style="font-size:24px;font-weight:600">12</span>
  </div>
  <div style="background:var(--muted);border-radius:var(--radius);padding:1rem">
    <p style="margin:0 0 4px;font-size:12px;color:var(--muted-foreground)">Messages today</p>
    <span style="font-size:24px;font-weight:600">348</span>
  </div>
  <div style="background:var(--muted);border-radius:var(--radius);padding:1rem">
    <p style="margin:0 0 4px;font-size:12px;color:var(--muted-foreground)">Delivery errors</p>
    <span style="font-size:24px;font-weight:600;color:var(--destructive)">2</span>
  </div>
</div>

<!-- Two-column detail cards — use align-items:stretch so columns match height -->
<div style="display:flex;gap:16px;align-items:stretch">
  <div class="card" style="flex:1;min-width:0">
    <h3 style="margin:0 0 12px">Recent sessions</h3>
    <div
      style="display:flex;justify-content:space-between;align-items:center;
                padding:8px 0;border-bottom:1px solid var(--border)"
    >
      <span>chronicle_agent</span><span class="badge">active</span>
    </div>
    <div
      style="display:flex;justify-content:space-between;align-items:center;
                padding:8px 0"
    >
      <span>intel_agent</span><span class="badge">idle</span>
    </div>
    <button onclick="window.sendPrompt('show all sessions')" style="width:100%;margin-top:12px">
      View all sessions
    </button>
  </div>
  <div class="card" style="flex:1;min-width:0">
    <h3 style="margin:0 0 12px">Delivery queue</h3>
    <div
      style="display:flex;justify-content:space-between;align-items:center;
                padding:8px 0;border-bottom:1px solid var(--border)"
    >
      <span style="font-size:12px;color:var(--muted-foreground)">msg_id 1482</span>
      <span class="badge primary">pending</span>
    </div>
    <div
      style="display:flex;justify-content:space-between;align-items:center;
                padding:8px 0"
    >
      <span style="font-size:12px;color:var(--muted-foreground)">msg_id 1481</span>
      <span class="badge">delivered</span>
    </div>
    <button onclick="window.sendPrompt('explain the delivery queue')" style="width:100%;margin-top:12px">
      How does delivery work?
    </button>
  </div>
</div>
```

### Option comparison cards

Use `repeat(auto-fit, minmax(180px, 1fr))` for responsive option columns. Each
option gets a `.card`. For the recommended option, use `border: 2px solid
var(--primary)` (the only 2px exception — reserved for featured-item accent) and
a `.badge.primary` inside.

```html
<div
  style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));
            gap:12px"
>
  <div class="card">
    <span class="badge" style="margin-bottom:8px;display:inline-block"> Most isolated </span>
    <h3 style="margin:0 0 6px">Separate agents</h3>
    <p style="margin:0;color:var(--muted-foreground);font-size:13px">
      Each channel gets its own container. Full memory separation.
    </p>
    <button onclick="window.sendPrompt('explain separate agents isolation')" style="margin-top:12px;width:100%">
      Learn more
    </button>
  </div>
  <div class="card" style="border:2px solid var(--primary)">
    <span class="badge primary" style="margin-bottom:8px;display:inline-block"> Recommended </span>
    <h3 style="margin:0 0 6px">Shared agent</h3>
    <p style="margin:0;color:var(--muted-foreground);font-size:13px">
      Multiple channels share one agent. Cross-channel context.
    </p>
    <button
      class="primary"
      onclick="window.sendPrompt('set up shared agent isolation')"
      style="margin-top:12px;width:100%"
    >
      Set this up
    </button>
  </div>
</div>
```

Style notes:

- ≤4 full-width primary action buttons; more → `<select>` or 2-column grid.
- Spacing uses a 4px grid: 4/8/12/16/24px. Do not use 5px, 7px, or 15px.
- Borders are always `1px solid var(--border)`. 2px only for the featured card.

---

## Module: interactive — clickable widgets that drive new agent turns

**When to use:** When the user needs to make a structured choice, drill down
into data, step through a process, or trigger a follow-up turn without typing.

### Choice menu

```html
<div class="card" style="max-width:480px">
  <h3 style="margin:0 0 12px">What would you like to explore?</h3>
  <div style="display:flex;flex-direction:column;gap:8px">
    <button
      onclick="window.sendPrompt('show session DB schema in detail')"
      style="width:100%;text-align:left;padding:10px 14px"
    >
      Session DB schema and tables
    </button>
    <button
      onclick="window.sendPrompt('explain the routing flow step by step')"
      style="width:100%;text-align:left;padding:10px 14px"
    >
      Routing flow (inbound → container wake)
    </button>
    <button
      onclick="window.sendPrompt('explain how delivery retry works')"
      style="width:100%;text-align:left;padding:10px 14px"
    >
      Delivery and retry logic
    </button>
    <button
      onclick="window.sendPrompt('explain how containers get spawned')"
      style="width:100%;text-align:left;padding:10px 14px"
    >
      Container lifecycle
    </button>
  </div>
</div>
```

### Stepper — cyclic or sequential process

Use this instead of a ring diagram for event loops, Krebs cycles, GC,
TCP retransmit, or anything with stages the user should step through.

```html
<div class="card">
  <!-- Progress dots -->
  <div id="dots" style="display:flex;justify-content:center;gap:8px;margin-bottom:16px">
    <span style="width:8px;height:8px;border-radius:50%;background:var(--primary)" data-i="0"></span>
    <span style="width:8px;height:8px;border-radius:50%;background:var(--border)" data-i="1"></span>
    <span style="width:8px;height:8px;border-radius:50%;background:var(--border)" data-i="2"></span>
    <span style="width:8px;height:8px;border-radius:50%;background:var(--border)" data-i="3"></span>
  </div>

  <!-- Step panels: visibility is set as an inline style, not via a class +
       <style> stylesheet — a <style> block gets replaced on every morphdom
       chunk, which would flicker. -->
  <div class="step-panel" data-step="0" style="display:block">
    <h3 style="margin:0 0 8px">1. Timers</h3>
    <p style="margin:0;color:var(--muted-foreground)">
      Executes callbacks scheduled with <code>setTimeout</code> and <code>setInterval</code> whose delay has elapsed.
    </p>
  </div>
  <div class="step-panel" data-step="1" style="display:none">
    <h3 style="margin:0 0 8px">2. Pending callbacks</h3>
    <p style="margin:0;color:var(--muted-foreground)">
      Runs I/O callbacks deferred from the previous loop iteration (e.g. TCP errors).
    </p>
  </div>
  <div class="step-panel" data-step="2" style="display:none">
    <h3 style="margin:0 0 8px">3. Poll</h3>
    <p style="margin:0;color:var(--muted-foreground)">
      Retrieves new I/O events; blocks here if the queue is empty and no timers are pending.
    </p>
  </div>
  <div class="step-panel" data-step="3" style="display:none">
    <h3 style="margin:0 0 8px">4. Check</h3>
    <p style="margin:0;color:var(--muted-foreground)">
      Runs <code>setImmediate</code> callbacks — then wraps back to step 1.
    </p>
  </div>

  <!-- Navigation -->
  <div
    style="display:flex;justify-content:space-between;align-items:center;
              margin-top:16px"
  >
    <button onclick="step(-1)">← Back</button>
    <span id="counter" style="font-size:12px;color:var(--muted-foreground)"> 1 / 4 </span>
    <button onclick="step(1)">Next →</button>
  </div>
</div>

<script>
  var cur = 0,
    panels,
    dots;
  function init() {
    panels = document.querySelectorAll('.step-panel');
    dots = document.querySelectorAll('#dots span');
  }
  function step(dir) {
    if (!panels) init();
    var n = panels.length;
    panels[cur].style.display = 'none';
    dots[cur].style.background = 'var(--border)';
    cur = (cur + dir + n) % n; // wraps: last → first is the loop
    panels[cur].style.display = 'block';
    dots[cur].style.background = 'var(--primary)';
    document.getElementById('counter').textContent = cur + 1 + ' / ' + n;
  }
  init();
</script>
```

### Live calculator / explainer

Slider-driven widgets with live output. Dependencies must update on every
`oninput` event. Round every number before displaying it — JS float
arithmetic leaks artifacts (`0.1 + 0.2 = 0.30000000000000004`).

```html
<div style="max-width:520px">
  <div style="display:flex;align-items:center;gap:12px;margin-bottom:12px">
    <label style="min-width:80px;font-size:13px;color:var(--muted-foreground)"> Principal </label>
    <input
      type="range"
      id="principal"
      min="1000"
      max="100000"
      value="10000"
      step="1000"
      style="flex:1"
      oninput="calc()"
    />
    <span
      id="p-out"
      style="min-width:56px;text-align:right;font-size:13px;
                            font-weight:600"
      >£10,000</span
    >
  </div>
  <div style="display:flex;align-items:center;gap:12px;margin-bottom:12px">
    <label style="min-width:80px;font-size:13px;color:var(--muted-foreground)"> Rate (%) </label>
    <input type="range" id="rate" min="1" max="15" value="7" step="0.5" style="flex:1" oninput="calc()" />
    <span
      id="r-out"
      style="min-width:56px;text-align:right;font-size:13px;
                            font-weight:600"
      >7.0%</span
    >
  </div>
  <div style="display:flex;align-items:center;gap:12px;margin-bottom:20px">
    <label style="min-width:80px;font-size:13px;color:var(--muted-foreground)"> Years </label>
    <input type="range" id="years" min="1" max="40" value="20" step="1" style="flex:1" oninput="calc()" />
    <span
      id="y-out"
      style="min-width:56px;text-align:right;font-size:13px;
                            font-weight:600"
      >20 yr</span
    >
  </div>

  <div style="display:flex;align-items:baseline;gap:8px;margin-bottom:20px">
    <span style="font-size:13px;color:var(--muted-foreground)">Final value</span>
    <span id="result" style="font-size:28px;font-weight:600">£38,697</span>
  </div>

  <div style="position:relative;height:220px">
    <canvas id="chart"></canvas>
  </div>

  <button
    onclick="window.sendPrompt('how does compound interest compare to simple interest?')"
    style="margin-top:12px;width:100%"
  >
    Compare to simple interest
  </button>
</div>

<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.0/dist/chart.umd.min.js" onload="initChart()"></script>
<script>
  var ch;
  function color(name) {
    var probe = document.createElement('span');
    probe.style.color = 'var(' + name + ')';
    document.documentElement.appendChild(probe);
    var resolved = getComputedStyle(probe).color;
    probe.remove();
    return resolved;
  }
  function calc() {
    var p = +document.getElementById('principal').value;
    var r = +document.getElementById('rate').value / 100;
    var y = +document.getElementById('years').value;
    document.getElementById('p-out').textContent = '£' + p.toLocaleString();
    document.getElementById('r-out').textContent = r * 100 + '%';
    document.getElementById('y-out').textContent = y + ' yr';
    var final = Math.round(p * Math.pow(1 + r, y));
    document.getElementById('result').textContent = '£' + final.toLocaleString();
    if (ch) {
      var labels = [],
        data = [];
      for (var i = 0; i <= y; i++) {
        labels.push(i === 0 ? 'now' : 'yr ' + i);
        data.push(Math.round(p * Math.pow(1 + r, i)));
      }
      ch.data.labels = labels;
      ch.data.datasets[0].data = data;
      ch.update();
    }
  }
  function initChart() {
    var ctx = document.getElementById('chart');
    if (!ctx) return;
    ch = new Chart(ctx, {
      type: 'line',
      data: {
        labels: [],
        datasets: [
          {
            label: 'Balance',
            data: [],
            borderColor: color('--chart-1'),
            backgroundColor: 'transparent',
            tension: 0.4,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { color: color('--foreground') }, grid: { color: color('--border') } },
          y: { ticks: { color: color('--foreground') }, grid: { color: color('--border') } },
        },
      },
    });
    calc();
  }
  if (window.Chart) initChart();
  else calc();
  new MutationObserver(function () {
    if (!ch) return;
    ch.data.datasets[0].borderColor = color('--chart-1');
    ['x', 'y'].forEach(function (axis) {
      ch.options.scales[axis].ticks.color = color('--foreground');
      ch.options.scales[axis].grid.color = color('--border');
    });
    ch.update();
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
</script>
```

Style guidance for interactive widgets:

- ≤4 full-width primary action buttons; more → use a `<select>` or a
  2-column grid.
- When a value changes in response to user input, transition its color
  briefly to `var(--primary)` then back (0.3s) to signal "this just updated".
- All slider readouts must be rounded before display — use `Math.round()`,
  `.toFixed(1)`, or `Intl.NumberFormat`.

---

## Structured charts: pieChart / barChart (prefer over hand-written HTML)

For a **standard pie or simple categorical bar chart**, do NOT hand-write
widgetRenderer HTML. Call the dedicated `pieChart` / `barChart` MCP tools
instead — they take structured data and the host builds a self-contained,
theme-matched inline-SVG widget for you, delivered as the same PNG + link.

Input (both tools):

    { "title": "optional", "description": "optional",
      "data": [ { "label": "telegram", "value": 50 },
                { "label": "discord",  "value": 30, "color": "var(--chart-5)" } ] }

- `value` must be a finite, non-negative number. `pieChart` also needs a
  positive total. `color` is optional — omit it to get the theme palette
  (`--chart-1..5`, cycles past 5, flips for dark mode automatically). When
  set it must be a theme token: `var(--chart-1)` … `var(--chart-7)`,
  `var(--chart-other)`, `var(--primary)`, `var(--foreground)`,
  `var(--muted-foreground)` or `var(--destructive)`.
  Literal colors (hex, rgb(), names) are rejected.
- Title/description render inside the chart; do not also repeat them as a
  caption — put your explanation in your normal chat reply.

**When to prefer these over widgetRenderer HTML:**

| You want                                            | Use                           |
| --------------------------------------------------- | ----------------------------- |
| Part-to-whole / share / distribution by %           | `pieChart`                    |
| Counts, comparisons, rankings across categories     | `barChart`                    |
| Trends / time series / line / area                  | widgetRenderer (chart module) |
| Multi-series, stacked/grouped, dual axes, negatives | widgetRenderer                |
| Any custom layout or annotation                     | widgetRenderer                |

These are the **lower-token** path: for a plain pie or bar, emitting structured
data is far cheaper and more reliable than authoring SVG/Chart.js by hand, and
it can't hit the canvas-blank-on-rasterize race (no CDN, no async load).

---

## Module: chart — data visualizations with Chart.js or D3

**When to use:** Trends, distributions, comparisons, time series.

**Recommended libraries (CSP-allowed):**

```html
<!-- Chart.js UMD -->
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.0/dist/chart.umd.min.js" onload="initChart()"></script>

<!-- D3 (use when Chart.js isn't flexible enough) -->
<script src="https://cdn.jsdelivr.net/npm/d3@7/dist/d3.min.js" onload="initChart()"></script>
```

### Chart.js — line chart

```html
<div class="card">
  <h3 style="margin:0 0 4px">Weekly message volume</h3>
  <p style="margin:0 0 12px;font-size:12px;color:var(--muted-foreground)">Last 7 days — all channels combined</p>
  <!-- Custom legend (disable Chart.js default) -->
  <div
    style="display:flex;gap:16px;margin-bottom:8px;font-size:12px;
              color:var(--muted-foreground)"
  >
    <span style="display:flex;align-items:center;gap:4px">
      <span
        style="width:10px;height:10px;border-radius:2px;
                   background:var(--chart-1);display:inline-block"
      ></span>
      Inbound
    </span>
    <span style="display:flex;align-items:center;gap:4px">
      <span
        style="width:10px;height:10px;border-radius:2px;
                   background:var(--chart-2);display:inline-block"
      ></span>
      Outbound
    </span>
  </div>
  <div style="position:relative;height:240px">
    <canvas id="msgChart"></canvas>
  </div>
  <button onclick="window.sendPrompt('break down by channel for this week')" style="margin-top:12px;width:100%">
    Break down by channel
  </button>
</div>

<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.0/dist/chart.umd.min.js" onload="initMsgChart()"></script>
<script>
  function color(name) {
    var probe = document.createElement('span');
    probe.style.color = 'var(' + name + ')';
    document.documentElement.appendChild(probe);
    var resolved = getComputedStyle(probe).color;
    probe.remove();
    return resolved;
  }
  var msgChart;
  function initMsgChart() {
    msgChart = new Chart(document.getElementById('msgChart'), {
      type: 'line',
      data: {
        labels: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
        datasets: [
          {
            label: 'Inbound',
            data: [42, 67, 51, 88, 73, 29, 35],
            borderColor: color('--chart-1'),
            backgroundColor: 'transparent',
            tension: 0.4,
          },
          {
            label: 'Outbound',
            data: [38, 61, 47, 82, 69, 25, 31],
            borderColor: color('--chart-2'),
            backgroundColor: 'transparent',
            tension: 0.4,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          x: {
            ticks: { autoSkip: false, maxRotation: 0, color: color('--foreground') },
            grid: { color: color('--border') },
          },
          y: { ticks: { color: color('--foreground') }, grid: { color: color('--border') } },
        },
      },
    });
  }
  if (window.Chart) initMsgChart();
  new MutationObserver(function () {
    if (!msgChart) return;
    msgChart.data.datasets[0].borderColor = color('--chart-1');
    msgChart.data.datasets[1].borderColor = color('--chart-2');
    ['x', 'y'].forEach(function (axis) {
      msgChart.options.scales[axis].ticks.color = color('--foreground');
      msgChart.options.scales[axis].grid.color = color('--border');
    });
    msgChart.update();
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
</script>
```

### Chart.js rules

- Canvas cannot resolve CSS variables or `light-dark()`. The computed value
  of a custom property still contains `light-dark()`; it is not a canvas color.
  Use the `color(name)` helper above: apply the variable to a temporary
  element's `color`, then read its computed `color`. With a palette, use
  `--w-series-1` for a series, `--w-ink` for tick labels and `--w-rule` for
  gridlines. Without a palette use the theme tokens shown above. Resolve all
  three again and call `chart.update()` when `data-theme` changes. D3 can set
  `style="stroke:var(--w-series-1)"` directly.
- Set height ONLY on the wrapper `<div>` (via `height:` CSS), not on the
  `<canvas>` element. Use `responsive: true, maintainAspectRatio: false`
  in Chart.js options.
- For horizontal bar charts: wrapper height ≥ `(bar_count × 40) + 80` px.
- Always define a named `initChart()` function, add `onload="initChart()"` to
  the CDN script tag, and add `if (window.Chart) initChart();` at the end of
  your inline script. This handles both load orders (sync CDN hit and async
  CDN miss).
- Multiple charts: unique IDs per canvas (`chart1`, `chart2`).
- Disable the default Chart.js legend and build a custom HTML legend above
  the chart. Include the value or percentage inline in each label.
- Negative values: sign goes before the unit — `-$5M`, not `$-5M`.
- For ≤12 categories where all labels must show:
  `scales.x.ticks: { autoSkip: false, maxRotation: 45 }`.

---

## Module: art — decorative SVG illustration

**When to use:** Aesthetic flourish — banners, ornamental dividers, abstract
geometric patterns. Use sparingly; art widgets can dominate the chat scroll.

Pattern: pure SVG, no scripts. Use `c-*` ramp classes for fill colors. Keep
`viewBox` modest (≤900×300 for banners). Art is the one context where a
`<style>` block for `@keyframes` animations is appropriate.

```html
<style>
  @keyframes drift {
    0%,
    100% {
      transform: translateY(0);
    }
    50% {
      transform: translateY(-6px);
    }
  }
  @media (prefers-reduced-motion: no-preference) {
    .float-a {
      animation: drift 4s ease-in-out infinite;
    }
    .float-b {
      animation: drift 5.5s ease-in-out infinite 1.2s;
    }
    .float-c {
      animation: drift 3.8s ease-in-out infinite 0.7s;
    }
  }
</style>

<svg width="100%" viewBox="0 0 900 200">
  <!-- Background band -->
  <rect x="0" y="60" width="900" height="80" rx="12" fill="var(--muted)" opacity="0.6" />
  <!-- Geometric ornaments — three circles, staggered float animation -->
  <circle class="c-teal float-a" cx="220" cy="100" r="38" stroke-width="0.5" style="transform-origin:220px 100px" />
  <circle class="c-violet float-b" cx="450" cy="100" r="50" stroke-width="0.5" style="transform-origin:450px 100px" />
  <circle class="c-amber float-c" cx="680" cy="100" r="32" stroke-width="0.5" style="transform-origin:680px 100px" />
  <!-- Connector lines -->
  <line x1="258" y1="100" x2="398" y2="100" stroke="var(--border)" stroke-width="1" stroke-dasharray="4 4" />
  <line x1="502" y1="100" x2="646" y2="100" stroke="var(--border)" stroke-width="1" stroke-dasharray="4 4" />
  <!-- Labels -->
  <text class="ts" x="220" y="104" text-anchor="middle">Inbound</text>
  <text class="th" x="450" y="104" text-anchor="middle">Agent</text>
  <text class="ts" x="680" y="104" text-anchor="middle">Outbound</text>
</svg>
```

Art rules:

- Keep `viewBox` height ≤300 for decorative banners.
- Wrap `@keyframes` animations in
  `@media (prefers-reduced-motion: no-preference)` — opt-out by default.
- Animation loops should feel calm: 3–6s cycle, `ease-in-out`, `transform`
  and `opacity` only. No physics engines.
- Color encodes meaning when possible; avoid rainbow palettes.
- Fidelity ceiling: shapes should read at a glance. A tank is a rounded rect,
  a flame is three triangles. Do not trace detailed outlines.

---

## Common pitfalls

| Pitfall                                                                                        | Why it breaks                                                                 | Fix                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<style>` block for layout or colors                                                           | morphdom replaces it on every chunk → visual flicker                          | Inline `style="…"`; `<style>` only for the `:root` palette and `@keyframes`                                                                                   |
| `position: fixed`                                                                              | `scrollHeight` collapses → widget reports ~100px height                       | Use `position: relative` / `absolute` inside a relative container                                                                                             |
| `fetch()` or XHR                                                                               | CSP `connect-src 'none'` blocks all network access                            | Inline all data into the HTML                                                                                                                                 |
| `<script>` emitted mid-stream                                                                  | Scripts don't execute until `isStreaming: false` anyway                       | Wait for the final chunk to emit `<script>` content                                                                                                           |
| Non-whitelist CDN                                                                              | Browser CSP silently drops the request                                        | Use cdnjs / esm.sh / jsdelivr / unpkg only                                                                                                                    |
| Formula, superscript, or subscript written as plain text, Unicode glyphs, or `<sup>` / `<sub>` | Browser text metrics do not preserve mathematical structure or baselines      | Author TeX and render it with the pinned MathJax TeX-to-SVG setup                                                                                             |
| TeX placed directly in SVG `<text>`                                                            | MathJax does not typeset ordinary SVG text nodes                              | Use adjacent HTML or HTML inside SVG `<foreignObject>`                                                                                                        |
| Font or color on pre-styled tags without a palette                                             | Breaks the theme defaults                                                     | With a palette, use `--w-*` and library fonts; without one, add only spacing                                                                                  |
| `var(--primary)` or a hex in Chart.js config                                                   | Canvas cannot read variables or `light-dark()`; a hex is rejected             | Apply the token to a temporary element and read its computed `color`, using the `color(name)` helper above                                                    |
| Height set on `<canvas>` element directly                                                      | Chart.js ignores it → wrong dimensions                                        | Set height on the wrapper `<div>` only                                                                                                                        |
| No `onload` + `if (window.Chart)` guard                                                        | Chart init runs before CDN loads → blank canvas                               | Always use `onload="initChart()"` + `if (window.Chart) initChart();`                                                                                          |
| `<style>` block inside SVG in widget                                                           | SVG styles also flicker on morphdom diff                                      | Use `class="c-{ramp}"` and pre-built SVG classes instead                                                                                                      |
| Cyclic process drawn as a ring                                                                 | Orbit math breaks every collision rule                                        | Use an HTML stepper with wrap-around Next button                                                                                                              |
| `c-*` applied to `<path>`                                                                      | Ramp fill rules target shapes, not paths                                      | Apply `c-*` to the innermost `<g>`, `<rect>`, `<circle>`, or `<ellipse>`                                                                                      |
| `c-*` on outer wrapper `<g>` with nested `<g>` inside                                          | Class uses direct-child selectors; grandchild shapes lose fill → render black | Put `c-*` on the innermost group that directly contains the shapes                                                                                            |
| `var(--foreground)` text on colored fill                                                       | May become invisible in dark mode                                             | Do not set text color at all — the unsuffixed `c-{ramp}` class already colors child text/fill/stroke legibly; a fixed `-700` swatch is rejected by validation |
| Float math in slider readouts                                                                  | `0.1 + 0.2 = 0.30000000000000004` leaks into UI                               | Wrap every displayed value in `Math.round()` or `.toFixed(n)`                                                                                                 |
| Arrow path without `fill="none"`                                                               | SVG defaults to black fill → path renders as solid blob                       | Every `<path>` used as a connector must have `fill="none"`                                                                                                    |
| Library font named but not linked, or a weight it lacks                                        | Rejected by the Host before render                                            | `<link>` its stylesheet; use a listed weight                                                                                                                  |
| `viewBox` width ≠ 900                                                                          | Coordinate scale breaks; fonts render at wrong size                           | Keep `viewBox="0 0 900 H"` always; center narrow content inside it                                                                                            |
