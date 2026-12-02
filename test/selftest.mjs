/**
 * dsh-workbuddy-image-budget 的自测。
 *
 * 跑法：`node test/selftest.mjs`（或 `npm test`）。不需要装 DSH —— 全部
 * 逻辑都喂字符串，不碰真实 node_modules。
 *
 * 每个断言都问同一件事：**把这个 if 删掉，它会不会红？**
 * 「测试全过」和「测试在检查」是两回事，后者才值钱。
 */

import assert from 'node:assert/strict'

import {
  TARGET_BUDGETS,
  applyBudgets,
  findBudgetBlock,
  inspectBudgets,
  readBudget,
} from '../lib/patch.js'

let passed = 0
let failed = 0
const failures = []

function it(label, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ok   ${label}`)
  } catch (err) {
    failed += 1
    failures.push({ label, err })
    console.log(`  FAIL ${label}`)
    console.log(`         ${err.message.split('\n')[0]}`)
  }
}

/** 和真文件同形状的样本：前置代码 + 那个对象 + 后置代码。 */
function makeSample(overrides = {}) {
  const values = { ...TARGET_BUDGETS, ...overrides }
  return [
    'const INERT_AUTH = { credentials: {} };',
    'const REQUEST_IMAGE_BUDGETS = {',
    `\tmaxRequestImages: ${values.maxRequestImages},`,
    `\timageOffloadCountQuantum: ${values.imageOffloadCountQuantum},`,
    `\tmaxRequestImageBytes: ${values.maxRequestImageBytes},`,
    '\trequestImagePixelBudget: 4194304,',
    '\trequestImageMaxBytes: 1048576,',
    '\tmaxImageBytes: 1048576,',
    `\trequestImageBudgetCount: ${values.requestImageBudgetCount}`,
    '};',
    'const INERT_AUTH_2 = { credentials: {} };',
  ].join('\n')
}

/** 插件出厂的原始值 —— 也就是出事那天的样子。 */
const UPSTREAM = {
  maxRequestImages: '1e6',
  imageOffloadCountQuantum: '1e6',
  maxRequestImageBytes: '20971520',
  requestImageBudgetCount: '14',
}

console.log('\nfindBudgetBlock')

it('能找到块，并精确覆盖到配对的花括号', () => {
  const block = findBudgetBlock(makeSample())
  assert.ok(block !== null, '应当找到块')
  const text = makeSample()
  assert.equal(text[block.start], 'R', `块应从常量名开始，实际是 ${JSON.stringify(text[block.start])}`)
  assert.equal(text[block.end - 1], '}', '块应结束在配对的 } 上')
  // 块在 } 上收尾，不吞掉后面的分号 —— 吞了的话改完整份文件是语法错。
  assert.equal(text[block.end], ';', '} 之后紧随的分号不该被算进块里')
})

it('嵌套对象不会把块切在半个对象中间', () => {
  const src = [
    'const REQUEST_IMAGE_BUDGETS = {',
    '\tinner: { a: 1, b: { c: 2 } },',
    '\tmaxRequestImages: 1e6,',
    '};',
    'const AFTER = 1;',
  ].join('\n')
  const block = findBudgetBlock(src)
  assert.ok(block !== null)
  assert.ok(block.body.includes('maxRequestImages'), '块里应当包含后面的键')
  assert.equal(src[block.end], ';', '} 之后紧随的分号不该被算进块里')
})

it('字符串里的花括号不算配对', () => {
  const src = [
    'const REQUEST_IMAGE_BUDGETS = {',
    '\tnote: "a } brace inside a string",',
    '\tmaxRequestImages: 1e6,',
    '};',
  ].join('\n')
  const block = findBudgetBlock(src)
  assert.ok(block !== null)
  assert.ok(block.body.includes('maxRequestImages'), '字符串里的 } 不该提前结束块')
})

it('锚点不存在时返回 null，而不是抛', () => {
  assert.equal(findBudgetBlock('const OTHER = {};'), null)
  assert.equal(findBudgetBlock(''), null)
  assert.equal(findBudgetBlock(null), null)
})

it('不会误配名字更长的常量', () => {
  // `_` 是 word 字符，所以 \b 在 `OLD_REQUEST_IMAGE_BUDGETS` 里挡得住 ——
  // 没有 \b 的时候，锚点会落在这个更长名字的中间，然后去改一个
  // 跟本插件无关的常量。
  const src = 'const OLD_REQUEST_IMAGE_BUDGETS = { maxRequestImages: 1 };\nconst X = 1;'
  assert.equal(findBudgetBlock(src), null, '名字里含锚点时不该命中')
})

console.log('\nreadBudget / inspectBudgets')

it('读得出每个键的值', () => {
  const block = findBudgetBlock(makeSample(UPSTREAM))
  assert.ok(block !== null)
  assert.equal(readBudget(block.body, 'maxRequestImages'), '1e6')
  assert.equal(readBudget(block.body, 'requestImageBudgetCount'), '14')
  assert.equal(readBudget(block.body, 'noSuchKey'), undefined)
})

it('出厂值判定为不符合目标', () => {
  const result = inspectBudgets(makeSample(UPSTREAM))
  assert.equal(result.found, true)
  assert.equal(result.ok, false)
  assert.equal(result.current.maxRequestImages, '1e6')
  assert.equal(result.expected.maxRequestImages, '24')
})

it('目标值判定为符合', () => {
  const result = inspectBudgets(makeSample())
  assert.equal(result.found, true)
  assert.equal(result.ok, true, `当前值 ${JSON.stringify(result.current)} 应当等于目标`)
})

console.log('\napplyBudgets')

it('把出厂值改成目标值，四个键全换', () => {
  const { source, changed } = applyBudgets(makeSample(UPSTREAM))
  assert.equal(changed, true)
  const after = inspectBudgets(source)
  assert.equal(after.ok, true, `改完仍不符：${JSON.stringify(after.current)}`)
})

it('幂等：已经是目标值时 changed=false', () => {
  // 这一条是「写一次没变的文件也是在制造噪音」的闸门。
  // 删掉 applyBudgets 里的 `if (!changed) return` 之后，
  // 它会照样返回 changed:false —— 因为没有任何键被替换。
  // 所以这条真正盯的是：**不产生无意义的改写**。
  const src = makeSample()
  const { source, changed } = applyBudgets(src)
  assert.equal(changed, false)
  assert.equal(source, src, '没有改动时应当原样返回，一个字节都不动')
})

it('只动那四个键，别的键一个字节不改', () => {
  const src = makeSample(UPSTREAM)
  const { source } = applyBudgets(src)
  assert.ok(source.includes('requestImagePixelBudget: 4194304,'), 'pixel budget 不该被碰')
  assert.ok(source.includes('requestImageMaxBytes: 1048576,'), 'per-image bytes 不该被碰')
  assert.ok(source.includes('maxImageBytes: 1048576,'), 'maxImageBytes 不该被碰')
  assert.ok(source.includes('const INERT_AUTH = { credentials: {} };'), '块外的前置代码不该被碰')
  assert.ok(source.includes('const INERT_AUTH_2 = { credentials: {} };'), '块外的后置代码不该被碰')
})

it('一半是旧值时只改那一半', () => {
  const src = makeSample({ maxRequestImages: '1e6' })
  const { source, changed } = applyBudgets(src)
  assert.equal(changed, true)
  assert.equal(inspectBudgets(source).ok, true)
})

it('锚点缺失时不动手，并说明原因', () => {
  const src = 'const OTHER = { maxRequestImages: 1e6 };'
  const result = applyBudgets(src)
  assert.equal(result.changed, false)
  assert.equal(result.reason, 'anchor-missing')
  assert.equal(result.source, src, '找不到锚点时必须原样返回')
})

it('某个键被改名时整体放弃，不猜', () => {
  // 猜一个键名写进去会让 schema 校验在 DSH 启动时炸 —— 比不修更糟。
  const src = makeSample().replace('maxRequestImages:', 'maxImagesPerRequest:')
  const result = applyBudgets(src)
  assert.equal(result.changed, false)
  assert.equal(result.reason, 'missing-key:maxRequestImages')
  assert.equal(result.source, src)
})

it('改完的文件仍是可解析的 JS —— 括号配平没坏', () => {
  const { source } = applyBudgets(makeSample(UPSTREAM))
  let depth = 0
  for (const ch of source) {
    if (ch === '{') depth += 1
    if (ch === '}') depth -= 1
    assert.ok(depth >= 0, '括号不配平：中途 depth 变负')
  }
  assert.equal(depth, 0, '括号不配平：最后 depth 不为 0')
})

console.log('\n数值约束（改动前先算，别改成更糟的）')

it('requestImageBudgetCount 让每张图能分到 ≥ 1 MiB', () => {
  // 宿主算法：floor(总预算 / 这个数 / 4) * 3 = 每张图的 base64 上限；
  // 再与 maxImageBytes（1 MiB）取 min。份额低于 1 MiB 时，
  // 顶下去的是图像质量 —— 一个不会报错、只会让图变糊的 bug。
  const total = Number(TARGET_BUDGETS.maxRequestImageBytes)
  const count = Number(TARGET_BUDGETS.requestImageBudgetCount)
  const share = Math.floor(total / count / 4) * 3
  assert.ok(
    share >= 1048576,
    `每张图只能分到 ${share}，低于 1 MiB —— 图会被压糊`,
  )
})

it('卸图步长不超过张数上限', () => {
  // llm-pi-ai 会在启动时校验这一条，违反即抛。
  const quantum = Number(TARGET_BUDGETS.imageOffloadCountQuantum)
  const max = Number(TARGET_BUDGETS.maxRequestImages)
  assert.ok(quantum <= max, `每次卸 ${quantum} 张，超过上限 ${max} 张`)
  assert.ok(quantum > 1, '步长为 1 等于每来一张新图就重写前缀，KV 缓存白碎')
})

it('字节上限低于实测撞线的位置', () => {
  // 2026-12-02 两次 400 分别发生在原始字节 6.46 MB / 6.59 MB。
  const total = Number(TARGET_BUDGETS.maxRequestImageBytes)
  assert.ok(total < Math.floor(6.46 * 1024 * 1024), '上限必须留在撞线以内，否则等于没设')
  assert.ok(total >= 4 * 1024 * 1024, '太小会让正常的批量看图频繁卸图')
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  for (const f of failures) {
    console.error(`\n--- ${f.label} ---\n${f.err.stack}`)
  }
  process.exit(1)
}
