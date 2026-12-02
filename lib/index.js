/**
 * dsh-workbuddy-image-budget —— DSH 每次启动时，检查并补回
 * dsh-connect-workbuddy 的图片预算补丁。
 *
 * ## 为什么要有这个
 *
 * 2026-12-02 使用者遇到两次 400：会话里图越堆越多，等历史图片累计到
 * 约 6.5 MB 原始字节（base64 约 9 MB）时，上游按业务码 `11133`
 * 拒收整条请求。两次分别是 19 张（session-31e1a0a4）和 27 张
 * （session-fac31d63）。
 *
 * 根因不在上游：`dsh-connect-workbuddy` 把 `REQUEST_IMAGE_BUDGETS` 里的
 * `maxRequestImages` 和 `imageOffloadCountQuantum` 都写成了 `1e6`。
 * 注释里明说是「用大得不像话的值满足类型要求，等于没有上限」—— 判断没错，
 * 只是那也正是宿主自带那道理赔机制（`dsh-compaction-image-offload`）的
 * 开关。它只在适配器抛 `IMAGE_OFFLOAD_REQUIRED` 时才动，而上游的 11133
 * 不在那个清单里，所以救不回来。
 *
 * ## 为什么是补丁，而不是别的
 *
 * 没有配置项。那两个值是打包产物里的模块级常量，插件在启动时把它塞进
 * 手搓的 resolved profile，宿主侧的配置校验根本看不到它们。能改的方式只有
 * 改文件。
 *
 * 而改文件会被 `pnpm install` 覆盖 —— tarball 重新解包，我改的那行没了。
 * `AGENTS.md` 里记着同样的教训：改 node_modules 里的 `lib/*.js`，一次升级全白费。
 *
 * 所以这个插件的全部价值就是：**每次启动自己检查一遍，没了就补上**。
 *
 * ## 边界
 *
 * - 只在 `apply()` 跑一次。不挂任何每轮监听器 —— 那个常量在进程启动时就被
 *   读走了，运行中改文件没有任何效果，只会平白增加负担。
 * - 不重启、不杀进程。补上了就写进 `~/.dsh/var/` 的心跳里，并留一条警告；
 *   下次启动生效。杀进程这件事不该由一个静默的维护插件来干。
 * - 改之前先备份。备份文件名带时间戳，和 `AGENTS.md` 里那条
 *   「备份文件的 LastWriteTime 是源文件的 mtime」不冲突 —— 动作时刻在名字里。
 * - 找不到插件、找不到锚点、字段被改名 —— 一律只告警，不动手。
 *   猜一个键名写进去只会让 schema 校验在启动时炸，那比不修更糟。
 */

export const name = 'dsh-workbuddy-image-budget'

/**
 * 不注入任何服务。
 *
 * `AGENTS.md` 里那条硬事实：没写进 `inject` 的服务，碰一下就是**抛异常**，
 * 而且会安静地把 `apply()` 后面所有注册一起带走。这里除了 `node:fs` 什么都
 * 不需要，空数组就是最安全的选择。
 *
 * 唯一用到的是 `ctx.logger` —— 它是 cordis 的内置字段，不经过服务注入。
 */
export const inject = []

import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { TARGET_BUDGETS, applyBudgets, inspectBudgets } from './patch.js'

/**
 * 被补丁的插件。包名固定，但**文件位置不写死**。
 *
 * 不写死是因为 `AGENTS.md` 里那条教训的另一半：profile 可能有 desktop /
 * webdesktop / 别的名字，写死一个 `profiles/desktop` 会在另一种启动方式下
 * 静默失效 —— 而这个插件的全部功能就是「静默失效时别失效」。
 *
 * 候选路径按可能性排序，第一个存在的就用。
 */
const TARGET_PACKAGE = 'dsh-connect-workbuddy'
const TARGET_RELATIVE = join('node_modules', TARGET_PACKAGE, 'lib', 'index.js')

/** Windows 的 `~/.dsh` 下所有 profile 目录。 */
function profileCandidates() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const profiles = join(home, 'profiles')
  const out = []
  // desktop 是这个机器上在跑的那个；其余按字母序兜底，保证同一台机器上
  // 换个 profile 启动时也能找到。
  for (const name of ['desktop', 'webdesktop']) out.push(join(profiles, name, TARGET_RELATIVE))
  return { home, out }
}

/**
 * 心跳：落一个戳，证明「我这次启动真的跑到了这一步，结论是什么」。
 *
 * 为什么要有：bundles 里名字写错、node_modules 里链接错位、package.json
 * 里没这条依赖 —— 宿主对这三种都是**静默跳过**。插件列表里看不到它，
 * 它也不会报错。没有这个戳，判断「装上了没有」只能等下一次会话炸，
 * 那就是拿使用者的话当测试环境。
 *
 * 落盘才算数：写完再读一遍，读回来的内容才是真的。
 */
function beat(payload) {
  try {
    const { home } = profileCandidates()
    const dir = join(home, 'var')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'workbuddy-image-budget.json')
    writeFileSync(
      file,
      JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...payload }, null, 2),
      'utf8',
    )
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    // 心跳失败不影响任何事 —— 它只是给人看的。
    return null
  }
}

/**
 * 备份一份，名字里带动作时刻。
 *
 * 用 `.bak-imagebudget-<时间戳>` 而不是覆盖同名备份：这个补丁会在每次
 * 插件升级后重打，留一份「升级后原样」的快照比留一份「上一次打完的」有用。
 */
function backup(file) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  const dest = `${file}.bak-imagebudget-${stamp}`
  copyFileSync(file, dest)
  return dest
}

/**
 * 检查一个候选路径，返回结论。
 *
 * 返回值里的 `state` 是这个插件对外唯一的判断依据：
 *   - `ok`        已经是目标值，什么都不用做
 *   - `patched`   这次补上了（需要重启才生效）
 *   - `missing`   没装 / 路径不对
 *   - `anchor-missing` / `missing-key:*`  插件结构变了
 *   - `error`     读写失败
 */
function checkOne(file) {
  if (!existsSync(file)) return { state: 'missing', file }

  let source
  try {
    source = readFileSync(file, 'utf8')
  } catch (err) {
    return { state: 'error', file, error: err?.message ?? String(err) }
  }

  const before = inspectBudgets(source)
  if (!before.found) return { state: 'anchor-missing', file, before }
  if (before.ok) return { state: 'ok', file, before }

  const result = applyBudgets(source)
  if (!result.changed) {
    return { state: result.reason ?? 'unchanged', file, before }
  }

  // 写完回读核对。AGENTS.md 里那条：写进去的东西，验收标准是
  // 「重新读一遍磁盘」，不是「函数返回 ok」。
  let backupPath = null
  try {
    backupPath = backup(file)
    writeFileSync(file, result.source, 'utf8')
  } catch (err) {
    return { state: 'error', file, before, error: err?.message ?? String(err) }
  }

  const after = inspectBudgets(readFileSync(file, 'utf8'))
  if (!after.ok) {
    return { state: 'error', file, before, after, backupPath, error: 'write verified but budgets still off' }
  }

  return { state: 'patched', file, before, after, backupPath, size: statSync(file).size }
}

/** 依次试候选路径，第一个存在的就用；都不存在则报告 missing。 */
function check() {
  const { out } = profileCandidates()
  const tried = []
  for (const file of out) {
    const result = checkOne(file)
    tried.push({ file, state: result.state })
    if (result.state !== 'missing') return { ...result, tried }
  }
  return { state: 'missing', file: out[0], tried }
}

export function apply(ctx) {
  let result
  try {
    result = check()
  } catch (err) {
    // 检查本身炸了绝不该挡住 DSH 启动。记一笔就走。
    ctx.logger?.warn?.(`[workbuddy-image-budget] 检查失败，放行:${err?.message ?? err}`)
    beat({ state: 'error', error: err?.message ?? String(err) })
    return
  }

  if (result.state === 'patched') {
    const line = `图片预算补丁已补上（${Object.entries(TARGET_BUDGETS).map(([k, v]) => `${k}=${v}`).join(', ')}）；重启 DSH 后生效`
    ctx.logger?.warn?.(`[workbuddy-image-budget] ${line}`)
    beat({ ...result, message: line })
    return
  }

  if (result.state === 'ok') {
    // 正常路径不吵人，但留一句 info，日志里能看见「这次启动检查过了」。
    ctx.logger?.info?.('[workbuddy-image-budget] 图片预算已是目标值，无需处理')
    beat({ ...result })
    return
  }

  // 其余状态都是「我搞不定，需要人看一眼」。
  const hint =
    result.state === 'missing'
      ? `没找到 ${TARGET_PACKAGE} 的 lib/index.js。装了吗？路径试过：${result.tried.map((t) => t.file).join(' | ')}`
      : result.state === 'anchor-missing'
        ? '找到了文件但找不到 REQUEST_IMAGE_BUDGETS 块 —— 插件大概改过结构，需要人核对'
        : result.state?.startsWith('missing-key')
          ? `字段不见了（${result.state}）—— 插件的预算键换名字了，别猜，去看它的 lib`
          : `读写失败：${result.error ?? result.state}`

  ctx.logger?.warn?.(`[workbuddy-image-budget] ${hint}`)
  beat({ ...result, message: hint })
}

export { TARGET_BUDGETS, check, checkOne }
