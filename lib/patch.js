/**
 * 纯逻辑：给 dsh-connect-workbuddy 的 `REQUEST_IMAGE_BUDGETS` 打图片预算补丁。
 *
 * 文件里不碰任何 IO —— 输入源文本、输出新文本，其余交给 index.js 和测试。
 * 分开的理由很实在：这个补丁要能在没装 DSH 的机器上跑测试。
 */

/**
 * 要写进去的四个键。
 *
 * 为什么是这四个数（2026-12-02 量出来的，不是拍的）：
 *
 * - `maxRequestImages: 24` —— 两个出事的会话分别是 19 张和 27 张图时被上游
 *   按 11133 拒收，而插件原值 `1e6` 等于把这道理赔闸门**焊死了**。
 * - `imageOffloadCountQuantum: 8` —— 每次超限一次卸 8 张，24 张的池子大约
 *   三分之一的步长。设 1 等于每来一张新图就重写一次前缀，把 KV 缓存打碎。
 * - `maxRequestImageBytes: 6291456`（6 MiB）—— 出事时累计原始字节 6.46 MB /
 *   6.59 MB，base64 后约 8.8~9.0 MB。取 6 MiB 留出余量，在真正撞线之前卸图。
 * - `requestImageBudgetCount: 4` —— 宿主用
 *   `floor(总预算 / 这个数 / 4) * 3` 算每张图能分到多少 base64 字节，
 *   结果必须 ≥ 1 MiB（`maxImageBytes` 那个硬上限），否则**每张图的上限**
 *   会被这个除法结果顶下去 —— 那是个更隐蔽的 bug：不是会话炸，是图变糊。
 *   floor(6291456 / 4 / 4) * 3 = 1179648 ≥ 1048576，安全。
 *   原值 14 是给 20 MiB 配的，缩小总预算后必须跟着缩，否则 14 这个除数
 *   会把每张图的份额压到 337k，图像质量直接崩。
 */
export const TARGET_BUDGETS = {
  maxRequestImages: '24',
  imageOffloadCountQuantum: '8',
  maxRequestImageBytes: '6291456',
  requestImageBudgetCount: '4',
}

/** 这个对象块的开头。用 `\b` 防止误配到名字更长的别的常量。 */
const BLOCK_HEAD = /\bREQUEST_IMAGE_BUDGETS\s*=\s*\{/

/**
 * 定位 `REQUEST_IMAGE_BUDGETS = { ... }` 的块。
 *
 * 手写花括号配对而不是正则匹配到第一个 `}`：对象里可能有嵌套，虽然现在
 * 没有，但下一次别人往里塞个嵌套对象时，正则版会**静默切在半个对象中间**
 * 然后写出一份语法错误的文件 —— 那种失败比找不到锚点糟得多。
 *
 * @param {string} source 文件全文
 * @returns {{start: number, end: number, body: string} | null}
 */
export function findBudgetBlock(source) {
  if (typeof source !== 'string' || source.length === 0) return null
  const head = BLOCK_HEAD.exec(source)
  if (head === null) return null

  const open = head.index + head[0].length - 1
  let depth = 0
  let inString = null
  let escaped = false

  for (let i = open; i < source.length; i += 1) {
    const ch = source[i]

    if (inString !== null) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === inString) inString = null
      continue
    }

    if (ch === '"' || ch === "'" || ch === '`') {
      inString = ch
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        return { start: head.index, end: i + 1, body: source.slice(open + 1, i) }
      }
    }
  }
  // 花括号没闭合 —— 文件本身有问题，别去改它。
  return null
}

/** 一个键在块里的值；没有这个键返回 undefined。 */
export function readBudget(body, key) {
  const re = new RegExp(`(^|[\\s,{])${key}\\s*:\\s*([^,}\\s]+)`)
  const m = re.exec(body)
  return m === null ? undefined : m[2]
}

/**
 * 块里现有的四个键各是什么、期望各是什么。
 *
 * 只是读一遍给心跳和日志用 —— 决定改不改的是 {@link applyBudgets}。
 */
export function inspectBudgets(source) {
  const block = findBudgetBlock(source)
  if (block === null) return { found: false, current: {}, expected: TARGET_BUDGETS, ok: false }
  const current = {}
  for (const key of Object.keys(TARGET_BUDGETS)) current[key] = readBudget(block.body, key)
  const ok = Object.keys(TARGET_BUDGETS).every((k) => current[k] === TARGET_BUDGETS[k])
  return { found: true, current, expected: TARGET_BUDGETS, ok }
}

/**
 * 把四个键改成目标值，其余键一个字节都不动。
 *
 * 只替换值，不重排版：插件文件是 tsdown 打包出来的，重排会制造一大片
 * 无意义的 diff，下次升级时人眼没法看出到底哪行是补丁。
 *
 * 返回 `changed: false` 表示已经是目标值（幂等），调用方**不该**写盘 ——
 * 写一次没变的文件也会刷新 mtime，而那会让 dsh-hot-reloader 误以为
 * 插件源码变了、白跑一轮重建。
 *
 * @param {string} source
 * @returns {{source: string, changed: boolean, reason?: string}}
 */
export function applyBudgets(source) {
  const block = findBudgetBlock(source)
  if (block === null) {
    return { source, changed: false, reason: 'anchor-missing' }
  }

  let body = block.body
  let changed = false

  for (const [key, want] of Object.entries(TARGET_BUDGETS)) {
    const re = new RegExp(`(^|[\\s,{])(${key}\\s*:\\s*)([^,}\\s]+)`, 'm')
    if (!re.test(body)) {
      // 键不见了：说明上游把这个字段改名或删了，我手上的数值已经没有意义。
      // 这时宁可不改 —— 猜一个键名写进去只会让 schema 校验在启动时炸。
      return { source, changed: false, reason: `missing-key:${key}` }
    }
    body = body.replace(re, (whole, lead, middle, value) => {
      if (value === want) return whole
      changed = true
      return lead + middle + want
    })
  }

  if (!changed) return { source, changed: false }

  return {
    source: source.slice(0, block.start) + source.slice(block.start, block.end).replace(block.body, body) + source.slice(block.end),
    changed: true,
  }
}
