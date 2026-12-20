# Markdown 语法 — SoloMD 都支持哪些

这是一份能动手验证的速查表。切到 **预览** 模式（按 `Ctrl+Shift+P` 直到看到预览）就能看到每个块的渲染效果。

[TOC]

## 正文目录

把 `[TOC]` 单独放在一行，预览中就会自动生成按标题层级嵌套的可点击目录。源文件仍只保留这个纯文本标记，标题变化后目录会自动更新。

## 标题

```
# 一级   ## 二级   ### 三级   #### 四级
```

# 一级标题
## 二级标题
### 三级标题

## 行内

**粗体**、*斜体*、~~删除线~~、==高亮==、`行内代码`、[链接](https://solomd.app)、脚注[^1]。

[^1]: 脚注会自动编号。

## 列表

- 无序
  - 嵌套
- 还有

1. 有序
2. 列表
   1. 嵌套

- [ ] 任务列表
- [x] 已完成

## 引用块

> "Markdown 是带规则的纯文本。"
> —— 任何用过 CMS 的人

## 代码

```ts
function greet(name: string): string {
  return `你好，${name}！`;
}
```

## 表格

| 功能 | 编辑 | 预览 |
| --- | :--: | :--: |
| 自动换行 | ✓ | — |
| 大纲 | ✓ | ✓ |
| Mermaid / 思维导图 / 表格 | ✓ | ✓ |

## 数学公式 (KaTeX)

行内：$E = mc^2$。

块级：

$$
\int_0^\infty e^{-x^2}\, dx = \frac{\sqrt{\pi}}{2}
$$

## 流程图 (Mermaid)

```mermaid
flowchart LR
  A[输入 Markdown] --> B{要预览吗？}
  B -- 要 --> C[看渲染效果]
  B -- 不要 --> D[继续打字]
  C --> E[导出]
```

## Front matter

```yaml
---
title: 我的文档
imageRoot: ./images
---
```

`imageRoot` 是 SoloMD 的扩展 —— 粘贴/拖拽进来的图片会保存到这个目录（相对于文档所在位置）。

## 横线 = 演讲分页符

普通预览里 `---` 显示为横分隔线。**演讲模式**（`Ctrl+Alt+P`）里它是幻灯片之间的分页。

## 提示块（Callouts / Alerts）

支持 GitHub / Obsidian 风格的 `> [!TYPE]` 提示块（`NOTE`、`INFO`、`TIP`、`SUCCESS`、`IMPORTANT`、`WARNING`、`CAUTION`、`DANGER`）以及围栏容器语法（`:::tip`、`:::warning`、`:::alert-warning 自定义标题`）：

> [!NOTE]
> 这是信息提示块（`> [!NOTE]` 或 `> [!INFO]`）。

> [!TIP]
> 这是技巧提示块（`> [!TIP]` 或 `> [!SUCCESS]`）。

> [!WARNING]
> 这是警告提示块（`> [!WARNING]`）。

> [!CAUTION]
> 这是危险提示块（`> [!CAUTION]` 或 `> [!DANGER]`）。

:::alert-tip 自定义标题
围栏式提示块支持自定义标题，内部可包含空行、列表或代码块。
:::

## 内容折叠（标题与代码块）

- **标题章节折叠**：点击行号栏/标题左侧的折叠箭头，或通过菜单栏「视图 → 折叠」一键按二级/三级标题折叠全文。
- **代码块折叠**：点击代码块右上角的 `▾` 按钮可折叠为「语言 · 行数」摘要条，也支持「折叠所有代码块 / 展开所有代码块」。
- **手动折叠块**：支持标准 HTML `<details>` 语法：

<details>
<summary>点击展开详细说明</summary>

折叠块内可以包含任意 Markdown 段落、列表或代码。

</details>
