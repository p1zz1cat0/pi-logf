# pi-logf

[English](README.md) | 简体中文

为 Pi 提供轻量级的日志摘要。

## 安装

```sh
pi install npm:pi-logf
```

已有会话运行一次 `/reload` 就可以用了。


## 它会怎么摘要日志

### 1. 预设文件:

只传 `path` 时，`logf` 会先看看手头的预设能否匹配上这份日志：

- logf 目前提供了三款内置预设（`go`、`tsc`、`xcodebuild`）：会自动挑出编译报错、失败用例、断言位置或 panic 的第一现场，把刷屏的通过日志、文件路径和重复噪声折起来，压缩成短短几行。
- 兜底（`survey`）：如果谁都没匹配上，logf 会自动把时间戳、UUID、IP、十六进制串和数字归成行模板，按出现次数排序，顺便标出整份日志的时间跨度与每类模板第一次出现的行号——方便代理先摸清大致轮廓再决定往哪里细看。

也可以传 `preset: "go"` 或 `preset: "survey"` 直接指定预设。

### 2. 写几行脚本：

代理可以传一段 `code`（或者 `script` 文件路径）按需筛选：

```js
export default function run(lines) {
  const errors = lines.filter(([, text]) => text.includes('ERROR'));
  return {
    total: errors.length,
    lastFive: errors.slice(-5),
  };
}
```

`lines` 是已经载入内存的 `[行号, 文本]` 数组。返回字符串会直接作为文本展示；返回对象则会放进结构化的 `result` 里。

输出不小心超长了也没关系，`logf` 会保留头尾、并把完整结果存进临时文件（通过 `full_output_path` 告诉代理），不会撑坏上下文。

### 3. 画图与统计：

报错和重复日志很容易用文本压成几行，但像延迟、内存、QPS、动画这类随时间变化的 `(timestamp, value)` 日志，纯文本很难压缩——只看汇总数字根本看不出细节，把几百上千行采样全看一遍不仅又占上下文又要费心思在脑内画图。

这时第二个参数里的 `{ plot, stats }`，就能把整段时序直接缩成一张小小的 PNG 图和一组分位数交给代理。

```js
export default function run(lines, { stats, plot }) {
  const points = [];
  const errors = [];
  for (const [, text] of lines) {
    const m = /^(\S+)\s+latency=(\d+(?:\.\d+)?)ms/.exec(text);
    if (m) points.push([Date.parse(m[1]), Number(m[2])]);
    const e = /^(\S+)\s+ERROR\b/.exec(text);
    if (e) errors.push(Date.parse(e[1]));
  }
  plot({ title: 'latency (ms)', time: true, points, marks: errors });
  return stats(points.map(([, v]) => v));
}
```

- **`plot({ title, points, time?, log?, marks? })`**：`time: true` 会把横轴当作 Unix 毫秒时间戳排好刻度；每次调用最多可以叠 6 个面板共享同一条横轴（比如把延迟和内存对齐在一起看），还能用 `marks` 在底部把报错发生的时刻标成小红点。绘图器会自动做包络降采样，并自动标上 P50 / P99 参考线（跨度特别大时也可以开 `log: true` 对数纵轴）。
- **`stats(numbers)`**：顺手算出样本数 `n`、最小值、`p50`、`p90`、`p99`、最大值与平均值，混进来的非有限值会自动滤掉。

## 攒自己的预设

平时经常打交道的日志格式，可以提前对格式写好预设，存进 `~/.pi/agent/logf-presets/`（也可用 `PI_LOGF_PRESETS_DIR` 指定目录），下次遇到它就会自动接手啦。

文件名就是预设名（`survey` 是保留名），和内置预设同名时会自然覆盖内置版本。仓库里还附带了一份 [`logf-preset`](skills/logf-preset/SKILL.md) 技能说明，Pi 读过之后也能自己帮你写新预设。