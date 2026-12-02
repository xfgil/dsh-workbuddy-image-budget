# dsh-workbuddy-image-budget

每次 DSH 启动时检查 `dsh-connect-workbuddy` 的图片预算补丁还在不在，不在就补回去。

## 它解决什么

`dsh-connect-workbuddy` 把 `REQUEST_IMAGE_BUDGETS` 里的 `maxRequestImages` 和
`imageOffloadCountQuantum` 都写成了 `1e6`，注释里说得很清楚：用大得不像话的值满足
类型要求，实际等于「没有上限」。

问题在于，那也是宿主自带那道理赔机制（`@deepseek-ai/dsh-compaction-image-offload`）
的开关。它会在一张老图被换成文字占位之前先拦一道，但它只认适配器抛出的
`IMAGE_OFFLOAD_REQUIRED`，而上游网关的 `11133`（Invalid request parameters）
不在那个清单里。于是图片一直堆到上游拒收整条请求为止。

2026-12-02 实测两次：

| 会话 | 失败时历史里的图 | 原始字节 | base64 后 |
| --- | --- | --- | --- |
| `session-31e1a0a4` | 19 张 | 6.46 MB | ≈ 8.8 MB |
| `session-fac31d63` | 27 张 | 6.59 MB | ≈ 9.0 MB |

两次都报 `code 11133`，插件把它归成 `client`（按参数拒绝），提示「与网络、账号、
额度都无关」—— 那句话是对的，但它没说出真正的原因。

（同一个会话后来还撞过 `requested 3237948 tokens`，那是上下文爆了，跟这个是同一件事的
两个侧面。）

## 为什么要用补丁，而不是配置

那两个值是打包产物里的模块级常量，插件在启动时把它们塞进自己手搓的 resolved
profile。宿主侧的配置校验根本看不到这两个字段，`dsh-connect-workbuddy` 也没有暴露
对应的配置项。能改的方式只有改文件。

改文件会被 `pnpm install` 覆盖 —— tarball 重新解包，改的那行就没了。所以这个插件
的全部价值就是：**每次启动自己检查一遍，没了就补上**。

## 补丁写了什么

```js
maxRequestImages: 24,          // 原来 1e6
imageOffloadCountQuantum: 8,   // 原来 1e6
maxRequestImageBytes: 6291456, // 原来 20971520（20 MiB）
requestImageBudgetCount: 4,    // 原来 14
```

每个数都有一条约束在背后，`test/selftest.mjs` 里各有断言：

- **24 张**：出事时是 19 张和 27 张，取中间偏下，留出「再添几张才卸」的余地。
- **8 张/次**：24 张的池子里大约三分之一步长。设 1 等于每来一张新图就重写一次
  请求前缀，KV 缓存白碎一遍。
- **6 MiB**：必须低于实测撞线的 6.46 MB。太小（比如 4 MiB）会让正常的批量看图
  频繁卸图。
- **除数 4**：宿主用 `floor(总预算 / 除数 / 4) * 3` 算每张图能分到多少 base64 字节，
  结果必须 ≥ 1 MiB（`maxImageBytes` 的硬上限）。原来是给 20 MiB 配的 14，缩小总预算后
  必须跟着缩 —— 否则压下去的不是总预算，而是**每张图的分辨率**，图会变糊而且不报错。
  `floor(6291456 / 4 / 4) * 3 = 1179648 ≥ 1048576`，安全。

## 代价

超过 24 张以后，最老的图会永久变成一行文字（带文件名和只读路径），**模型再也看不到
那些图**。占位文本里有路径，需要时可以重新读一次。

这是刻意的取舍：看不见旧图，好过整个会话炸掉。

## 装

profile 的 `package.json`：

```json
{
  "dependencies": {
    "dsh-workbuddy-image-budget": "link:D:/Plugins/dsh-workbuddy-image-budget"
  },
  "dsh": { "profile": { "bundles": [ "...", "dsh-workbuddy-image-budget" ] } }
}
```

然后 `pnpm install`，重启 DSH。

## 它怎么告诉你结果

每次启动往 `~/.dsh/var/workbuddy-image-budget.json` 写一份结论，写完回读。看这个文件
比看日志快：

```json
{
  "at": "2026-12-02T00:31:00.000Z",
  "pid": 1740,
  "state": "ok"
}
```

`state` 的取值：

| state | 含义 | 该做什么 |
| --- | --- | --- |
| `ok` | 已是目标值 | 什么都不用做 |
| `patched` | 这次补上了 | **重启 DSH 才生效** |
| `missing` | 找不到插件文件 | 检查 workbuddy 插件装没装 |
| `anchor-missing` | 文件在但找不到那个常量块 | 插件改过结构，需要人核对 |
| `missing-key:*` | 某个预算键被改名/删了 | 别猜，去看它的 lib |
| `error` | 读写失败 | 看 `error` 字段 |

只有 `patched` 是成功，其余都是「我看不懂了，需要人看一眼」。

## 它不做什么

- **不重启、不杀进程。** 补上了就记一笔，下次启动生效。杀进程这件事不该由一个
  静默跑的维护插件来干。
- **不挂每轮监听器。** 那个常量在进程启动时就被读走了，运行中改文件没有任何效果。
- **不在结构变了的时候硬改。** 键名不见了就整体放弃 —— 猜一个键名写进去会让
  schema 校验在 DSH 启动时报错，那比不修更糟。
- **不动 `node_modules` 里别的东西。** 只改那四个值，别的字节一个都不碰
  （测试里逐字节比对过：补丁结果和手工改的结果完全相同）。

## 测

```bash
node test/selftest.mjs
```

18 条，不需要装 DSH。三条关键断言做过变异验证 —— 把对应的 `if` 删掉/改坏，测试确实会红：

| 变异 | 结果 |
| --- | --- |
| 目标值改回 `1e6` | `出厂值判定为不符合目标` 红 |
| 去掉「键改名就放弃」的保护 | `某个键被改名时整体放弃，不猜` 红 |
| 去掉锚点正则的 `\b` | `不会误配名字更长的常量` 红 |

## 上游修好之后怎么办

如果 `dsh-connect-workbuddy` 哪天自己把这个值改合理了，这个插件的 `inspectBudgets`
会发现当前值是它自己的目标值 —— 那是好事，但两边的数值可能会打架。

判断方法：`~/.dsh/var/workbuddy-image-budget.json` 里 `state` 长期是 `patched`，
说明每次启动都在改写。那种情况下，看上游 CHANGELOG 有没有提到图片预算，有就卸掉这个插件。

## 卸载

从 profile 的 `package.json` 里删掉依赖和 bundles 里那一项，`pnpm install`。
补丁本身留在插件文件里，不会自动还原 —— 想还原就把 `.bak-imagebudget-*`
备份拷回去。
