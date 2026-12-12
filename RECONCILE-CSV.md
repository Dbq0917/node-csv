# 夜班供应商 CSV 对账入库

本目录在 `csv-parse` 之上新增了一套零第三方运行时依赖的流式对账入库层，覆盖题面中的四类故障：物理行数与逻辑条数不一致、引号字段内换行被截断、未成对引号导致整批中断、超大备注触发记录大小上限，以及断点重跑后的列错位和重复入库。

## 一键验收

```bash
npm run verify:supplier-reconcile
```

兼容别名：

```bash
npm run verify:reconcile
```

验收器会确定性生成约题面规模的夹具，并在三个独立 Node 子进程中执行完整入库：

- 文件：`/tmp/feedback-supplier-reconcile/suppliers-300k.csv`
- 大小：`15,289,153` 字节（`14.581 MiB`）
- LF 物理行：`300,601`
- 逻辑供应商记录：`300,000`
- 换行字段：`600` 条，每条包含一个 quoted LF
- 第 8 物理行：数据序号 `7`，包含一个未成对双引号
- 超大备注：序号 `180000`、`270000`，每条恰好 `3,000,000` 字节
- 重跑尾段：`suppliers-tail-150k.csv`，包含序号 `150001..300000` 和表头

最终格式化后的代码在普通 `npm run verify:supplier-reconcile`（未使用 `taskset`）下结果：

| 指标 | 三轮结果 | 中位数/最大值 | 门槛 |
| --- | ---: | ---: | ---: |
| 完整入库耗时 | `708.38 / 649.65 / 634.97 ms` | 中位 `649.65 ms` | `<= 700 ms` |
| 子进程峰值 RSS（`VmHWM`） | `98.60 / 96.09 / 98.97 MB` | 最大 `98.97 MB` | `<= 120 MB` |
| 正确性检查 | `1543` 项 | 全部通过 | 0 失败 |

完整机器可读报告写入 `artifacts/supplier-reconcile-report.json`。性能会受同机其他任务影响；可用 `--runs=5` 增加轮数，例如：

```bash
npm run verify:supplier-reconcile -- --runs=5
```

内置单元测试：

```bash
npm run test:supplier-reconcile
```

## 命令行使用

```bash
npm run generate:supplier-fixture

node bin/reconcile-suppliers.mjs \
  --input /path/to/suppliers.csv \
  --store /tmp/supplier-reconcile-store \
  --json
```

常用参数：

- `--input`：CSV 文件路径。
- `--store`：SQLite 台账和审计文件目录；默认写到输入文件旁的 `.supplier-reconcile-store`。
- `--key-column`：业务主键列名或列下标；默认按“供应商ID/供应商编号/id”等别名识别，找不到时使用第一列。
- `--stop-after N`：处理完前 `N` 条逻辑记录后干净停止，用于断点模拟。
- `--json`：输出完整报告 JSON。

每次运行在 `--store` 下生成：

- `suppliers.sqlite`：幂等入库表，主键为业务键。
- `quarantine.jsonl`：列数不一致等无法安全映射的记录。
- `state.json`：本次运行计数、解析器计数、状态和耗时。

## 编程接口

```js
import { importSupplierFile } from "./reconcile/supplier-reconcile.mjs";

const report = await importSupplierFile({
  input: "/path/to/suppliers-300k.csv",
  storeDir: "/tmp/supplier-reconcile-store",
  keyColumn: "供应商ID",
});

console.log(report.dataRecords, report.committed, report.duplicates, report.ok);
```

## 口径与实现

- **逻辑条数 vs 物理行数**：`300,601` 个 LF 等于 `1` 行表头、`300,000` 条记录结束符和 `600` 个 quoted field 内换行。入库计数来自 CSV 记录，不使用 `wc -l` 或按行 `split`。
- **换行逐字节还原**：使用 `csv-parse` 的 quoted field 状态机，不自行按物理行切分。验收对 600 条记录逐一比较完整字符串和 UTF-8 字节长度。
- **未成对引号**：启用 `relax_quotes: true`，第 8 行的孤立 `"` 按字段内容保留；同时启用 `skip_records_with_error` 和列宽校验作为兜底。单条异常进入隔离审计，不会终止后续 29.9 万条。
- **超大单元格**：设置 `max_record_size: 0`，取消默认记录大小保护和业务侧 64K 限制。两条 3 MB 备注按长度和 SHA-256 逐字校验，解析器只保留当前字段缓冲，不把整份文件或全部记录放入数组。
- **低内存流式入库**：通过 `fs.createReadStream` 管道到 `csv-parse`，以 `data` 事件同步写入 SQLite；不累计 `records` 数组，也不在 JS 中维护 30 万键的 `Set`。基准 worker 从 `/proc/self/status` 读取 Linux `VmHWM` 高水位。
- **重跑不错列、不重复**：表头只用于确定 `c0..cN-1` 的位置映射；SQLite 表以业务键为主键并使用 `INSERT OR IGNORE`。断点恢复基于逻辑记录和持久主键，不根据物理行或字节偏移续写，因此 quoted newline 不会造成游标错位。
- **15 万尾段演练**：先对完整文件设置 `to=150001`（表头占第一条 parser record），干净提交前 15 万；再把含表头的 `150001..300000` 尾段导入同一台账。尾段首次导入新增 15 万、重复 0；再次重放尾段为新增 0、重复 15 万；最后重放完整文件为新增 0、重复 30 万，表内始终是 30 万条唯一键。

## 文件清单

- `reconcile/supplier-reconcile.mjs`：流式解析、表头映射、SQLite 幂等台账、隔离和报告。
- `reconcile/supplier-reconcile.test.mjs`：Node 内置测试，覆盖多行、坏引号、大字段和续跑对齐。
- `scripts/generate-supplier-fixture.mjs`：确定性生成 30 万行边界夹具和 manifest。
- `scripts/supplier-reconcile-worker.mjs`：独立基准子进程，输出耗时和 `VmHWM`。
- `scripts/verify-supplier-reconcile.mjs`：生成夹具、全量正确性、三轮性能/内存和重跑幂等验收。
- `bin/reconcile-suppliers.mjs`：命令行入口。
- `artifacts/supplier-reconcile-report.json`：最近一次完整验收的机器可读报告。

运行环境为 Node.js `v24.22.3`，使用 Node 内置 `node:sqlite`；没有新增 npm 依赖。
