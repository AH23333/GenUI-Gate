# @genui/attest

Ed25519 签名的 gate 裁决证明（KAN-049）。

gate 的输出 `GateResult` 是一次内存中的裁决；`@genui/attest` 把裁决的四要素——**gate 版本、policy 哈希、IR 哈希、verdict**——用 ed25519 私钥签成可离线验证、可入账本、可跨进程传输的 `VerdictAttestation`。裁决是承诺，trace 是诊断素材：trace 不入签名。

## 用法

```ts
import { generateAttestationKeyPair, signVerdict, verifyAttestation } from '@genui/attest';
import { runGate } from '@genui/gate'; // 宿主侧产出 GateResult

const key = generateAttestationKeyPair(); // ed25519, SPKI/PKCS8 PEM
// 签名方（签发者持有私钥）
const attestation = signVerdict(gateResult, {
  gateVersion: '1.2.3',
  privateKeyPem: key.privateKeyPem,
  policyHash: policySha256, // 可选：把当次 policy 也绑进承诺
});
// 验证方（任何人持有公钥即可）
const check = verifyAttestation(received, key.publicKeyPem, {
  irHash: expectedIrHash, // 可选：绑定比对
});
if (check.ok) { /* check.attestation.verdict 可信 */ }
else { /* check.reason: 'bad-format' | 'bad-signature' | 'binding-mismatch' */ }
```

## API

| 导出 | 说明 |
| --- | --- |
| `generateAttestationKeyPair()` | 生成 ed25519 密钥对（SPKI/PKCS8 PEM） |
| `signVerdict(gateResult, options)` | 签发证明；确定性（RFC 8032），同输入同签名 |
| `verifyAttestation(value, publicKeyPem, expected?)` | 验证，永不抛；结果 in-band |
| `isAttestation(value)` | 形状守卫（formatVersion=1，verdict ∈ 4 动作） |
| `attestationSigningPayload(attestation)` | 签名负载：`JSON.stringify([formatVersion, gateVersion, irHash, verdict, policyHash])`，位置绑定，不依赖键序 |
| `ATTESTATION_FORMAT_VERSION` | 当前为 `1` |

## 设计决策

- **ed25519**：`node:crypto` 内置，零 npm 依赖；签名确定性，可测试。
- **位置数组负载**：五个签名字段按固定位置序列化，杜绝 JSON 键序歧义与字段遗漏。
- **验证端永不抛**（inspectLedger 先例）：坏证明是检验素材不是异常——形状问题 `bad-format`、密钥/签名问题 `bad-signature`、绑定不符 `binding-mismatch`，全部 in-band 返回；只有**调用方**传入不可解析的公钥 PEM（契约违反）才 fail-loud 抛 `RangeError`。
- **签名方 fail-loud**：坏私钥/空 gateVersion 抛 `RangeError`，绝不产出无效证明。
- **trace 不签**：裁决结论是承诺；trace 是可变诊断素材，不入签名域。
- **IR 哈希用 `@genui/ir` 的 `canonicalHash`**：与 specHash 同一规范化路径，跨包一致。
- **attestation 全字段为 JSON 标量**：可 `JSON.stringify` 入 `@genui/tx` 的 TxLedger payload、可过 `isJsonValue`——离线验证、账本存证、wire 传输三通。

## 测试

33 个用例：密钥对形态与新鲜性、黄金字段、确定性 ×50、篡改矩阵（verdict/irHash/gateVersion/policyHash 各字段 → bad-signature）、坏格式 9 形态（null/非对象/缺字段/错版本/坏 verdict/坏类型 → bad-format，永不抛）、绑定比对（irHash/gateVersion/policyHash 匹配与失配，含「无 policy 证明 vs 期望有 policy」）、x25519 错密钥类型（crypto.verify 原生抛 → in-band 降级）、签名方 fail-loud、JSON round-trip、TxLedger 入账后远端验证、isJsonValue 兼容。attestation.ts 行/分支覆盖 100%。
