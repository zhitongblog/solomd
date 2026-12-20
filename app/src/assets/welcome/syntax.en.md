# Markdown syntax — the parts SoloMD renders

This is a working cheat sheet. Switch to **Preview** (`Ctrl+Shift+P` until you land on Preview) to see each block render.

[TOC]

## Table of contents

Put `[TOC]` on a line by itself to generate a linked, nested list of the document's headings. The marker stays as plain text in the source and updates automatically in Preview.

## Headings

```
# H1   ## H2   ### H3   #### H4
```

# Heading 1
## Heading 2
### Heading 3

## Inline

**bold**, *italic*, ~~strikethrough~~, ==marked==, `inline code`, [link](https://solomd.app), and footnotes[^1].

[^1]: Footnotes are auto-numbered.

## Lists

- Unordered
  - Nested
- More items

1. Ordered
2. Items
   1. Nested

- [ ] Task list
- [x] Completed

## Block quote

> "Markdown is plain text with rules."
> — anyone who has used a CMS

## Code

```ts
function greet(name: string): string {
  return `Hello, ${name}!`;
}
```

## Tables

| Feature | Edit | Preview |
| ------- | :--: | :-----: |
| Word wrap | ✓ | — |
| Outline | ✓ | ✓ |
| Mermaid / Mindmap / Tables | ✓ | ✓ |

## Math (KaTeX)

Inline: $E = mc^2$.

Display:

$$
\int_0^\infty e^{-x^2}\, dx = \frac{\sqrt{\pi}}{2}
$$

## Diagrams (Mermaid)

```mermaid
flowchart LR
  A[Type Markdown] --> B{Preview?}
  B -- yes --> C[See it render]
  B -- no --> D[Keep typing]
  C --> E[Export]
```

## Front matter

```yaml
---
title: My document
imageRoot: ./images
---
```

`imageRoot` is a SoloMD extension — pasted/dropped images are saved to that folder relative to the file.

## Horizontal rule = slide break

In normal preview a `---` between paragraphs draws a horizontal rule. In **slideshow mode** (`Ctrl+Alt+P`) it splits the doc into slides.

## Callouts & Alert Containers

SoloMD supports GitHub/Obsidian `> [!TYPE]` callouts (`NOTE`, `INFO`, `TIP`, `SUCCESS`, `IMPORTANT`, `WARNING`, `CAUTION`, `DANGER`) and fenced containers (`:::tip`, `:::warning`, `:::alert-warning Custom Title`):

> [!NOTE]
> Informational callout (`> [!NOTE]` or `> [!INFO]`).

> [!TIP]
> Helpful tip (`> [!TIP]` or `> [!SUCCESS]`).

> [!WARNING]
> Warning callout (`> [!WARNING]`).

> [!CAUTION]
> Danger / caution callout (`> [!CAUTION]` or `> [!DANGER]`).

:::alert-tip Custom Title
Fenced alert containers support custom titles, blank lines, lists, and code blocks inside.
:::

## Content Folding (Headings & Code Blocks)

- **Heading folding**: click the chevron next to any heading, or use **View → Fold → Show Down to Level 2 / 3** to collapse sections by heading depth.
- **Code block folding**: click `▾` in the top-right corner of any code block to collapse it into a compact `lang · N lines` bar, or run **Fold: Collapse All Code Blocks**.
- **Manual disclosure**: standard HTML `<details>` blocks work out of the box:

<details>
<summary>Click to expand details</summary>

Any Markdown content, list, or code block can live inside a `<details>` container.

</details>
