# @genui/catalog

从宿主组件库的 Props 类型自动推导 gate 兼容的 JSON Schema catalog（KAN-048）。

宿主声明一个类型映射（默认名 `GenuiCatalogProps`，可 `--map` 改名），把组件 id 映射到 Props 类型；生成器用 ts-morph 做静态推导，输出 `Catalog`（见 `@genui/gate` 的 `validateCatalog`），逐组件给出 `propsSchema`。

## 用法

```bash
# 仓库根
pnpm catalog -- packages/your-app/src/genui-entry.ts

# 包内
pnpm --filter @genui/catalog catalog -- path/to/entry.ts [flags]

# 校验现有 JSON manifest（不生成，仅 lint；走 @genui/gate 的 validateCatalog）
pnpm --filter @genui/catalog catalog -- --lint path/to/catalog.json
```

entry 示例：

```ts
// genui-entry.ts
import type { TextProps } from './Text';
import type { ColumnProps } from './Column';

export type GenuiCatalogProps = {
  Text: TextProps;
  Column: ColumnProps;
};
```

CLI flags：

| flag | 说明 |
| --- | --- |
| `--map <name>` | 映射类型导出名（默认 `GenuiCatalogProps`） |
| `--out <file>` | 写入文件（默认 stdout） |
| `--json` | 输出 JSON manifest（默认输出 TS 模块 `export const genuiCatalog: Catalog = ...`） |
| `--no-strict` | 省略 `additionalProperties: false`（默认 strict） |
| `--tsconfig <path>` | 用宿主 tsconfig（支持 paths 别名；不传则单文件内存编译） |
| `--lint <file>` | 校验现有 JSON catalog manifest（走 `validateCatalog`；不可与入口文件/生成选项混用；成功打印 `OK: catalog manifest is valid (N component(s))`，失败 exit 1） |

API（`generateCatalog` / `renderCatalogModule` / `renderCatalogJson` / `runCatalogCli`）均可编程调用，CLI 的 io 已注入化，便于测试。

## 推导规则

- 原始类型 → `{ type: 'string' | 'number' | 'boolean' }`；`null` → `{ type: 'null' }`
- 字面量 → `{ const: v }`；字面量联合（含 string/number 枚举成员）→ `{ enum: [...] }`
- 数组 / tuple / number 索引签名 → `{ type: 'array' }`
- 对象 → `properties` + `required`（可选性读 `SymbolFlags.Optional`，因此 `Partial<T>`/`Pick<T,K>` 正确解析为可选/必填子集）
- 交集 → 逐成员合并（properties 拼接、required 去重并集）
- string 索引签名 → 省略 `additionalProperties`；strict（默认）且无索引签名 → `additionalProperties: false`
- 方法 / 回调 props → 省略（JSON 不可表示；strict 下会被 `additionalProperties: false` 拒绝）
- 深度超过 gate `MAX_SCHEMA_DEPTH`(8) → 浅化为 `{ type: 'object' }` 并警告
- 不可表达（any/unknown/never/symbol/bigint/含 null 联合/含原始类型交集/纯函数类型等）→ 降级为无约束 schema + 警告，绝不静默编造
- 生成结果先过 `@genui/gate` 的 `validateCatalog`（dogfood，fail-loud），再返回/渲染

## 设计事实（ts-morph）

- literal enum（string/number）在类型系统中以字面量联合到达，成员 `isStringLiteral()`/`isNumberLiteral()` 为真；computed-only enum 则 `isEnum()` 为真且 symbol 解析到 `EnumMember`（需回溯父 `EnumDeclaration`）
- `boolean` 即 `true | false` 联合，需坍缩回 `{ type: 'boolean' }`
- `getLiteralValue()` 对 boolean 字面量返回 `undefined`，需 `getText()` 兜底
- in-memory 项目里 `lib` 编译选项是毒药（无 lib 文件可解析），不能显式设置

## 测试

79 个用例覆盖推导各形态、错误路径、CLI（含 `--lint` manifest 校验与 PIT-008 终端控制符消毒）、渲染、文件系统模式（跨文件 import、tsconfig paths 别名）、`__proto__` 敌意键、深度边界与确定性。测试按 derive/errors/render/cli/fs 拆分为 5 个文件并行执行（单文件 82s 的重负载会触发 vitest worker RPC 超时，见根 vitest.config.ts 的 `maxForks`）。
