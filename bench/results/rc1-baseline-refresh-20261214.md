# RC1 basic 指令基线刷新（2026-12-14）

## 状态：fixture 已同步，真实基准未执行

本记录不是新的 benchmark 成绩。未发送模型请求；费用为 0；没有模拟模型结果。
本次环境没有设置 OMNIROUTE_API_KEY、OPENAI_API_KEY 或 OMNIROUTE_BASE_URL。现有 bench/llm.mjs 会在缺少环境变量时回退读取 ~/.dsh/.credentials.yaml；本次未触发该回退，也未读取凭据。
需由用户确认可用模型路由、费用边界后，使用环境变量安全注入凭据再运行。不得打印、读取或复制密钥。

## 来源与历史结果

- 当前权威文本来自 @deepseek-ai/dsh-compaction-basic@0.3.0-rc.1/lib/index.js 的 COMPACTION_INSTRUCTION，按原数组 join 提取并保留尾部换行。
- 当前 fixture 路径为 bench/fixtures/basic-instruction.txt；版本、入口文件 SHA-256、fixture SHA-256、规范化指令 SHA-256 见 bench/fixtures/basic-instruction.metadata.json。
- 原 fixture 逐字节归档在 bench/fixtures/basic-instruction.pre-rc1.txt。原产生它的 backend 版本没有记录，不推断。
- 历史 basic-15pairs-20261108.json 及 Layer2 sample20 JSON/Markdown 均保持不变；metadata 固化其 SHA-256。它们记录的是旧 fixture，不是 RC1 指令结果。
- 新 RC1 指令不再强制旧八节结构和逐项细规则；prompt 质量、覆盖率、长度和评分可能变化。parity 通过只证明指令来源匹配，不证明摘要质量。

## 原样本与评分路径

### G2.10：固定15题

原脚本 `bench/experiments/basic15.mjs` 的固定题目 ID（复用历史 JSON）：

```text
e47becba 95bcc1c8 76d63226 00ca467f 81507db6
505af2f5 6456829e 0ea62687 efc3f7c2 gpt4_18c2b244
gpt4_98f46fc6 6613b389 06db6396 7e00a6cb e3fc4d6e
```

原设置：压缩与答题请求 balanced-lite，temperature 默认0；LongMemEval_S revision 2ec2a557f339b6c0369619b1ed5793734cc87533，数据 SHA-256 08d8dad4be43ee2049a22ff5674eb86725d0ce5ff434cde2627e5e8e7e117894。源代码实际压缩上限为32768（注释误称16384），timeout为压缩900s、答题300s，答题未设maxTokens。原字符串判分是规范化后双向substring包含，空答案也可能误判；为可比性不能偷偷改旧规则，另报严格判分需分列。
最多需要15次压缩+15次答题的真实请求；答题无输出上限，费用无法预先可靠封顶。原脚本会覆盖旧结果文件，不得在原树直接执行。需在隔离副本把输出指向全新文件，并补充逐题模型/usage记录。

### Layer2：等距sample20、四臂

原结果 bench/results/layer2-qa-sample20-20261108.json 记录了20个固定questionIds；--sample 20 对500条等距抽样。四臂、模型别名、budget、max steps、judge/string两种评分应保持一致，另存新文件。计划命令（未执行）：

```bash
node bench/layer2-qa.mjs \
  --dataset /home/agent/workspaces/lcmx-study/data/longmemeval_s.json \
  --sample 20 \
  --arms full-context,basic-oneshot,lcm-oneshot,lcm-agentic \
  --answer-model balanced-lite \
  --judge-model deepseek-v4-flash-auto \
  --max-steps 6 --answer-max-tokens 256 --full-max-tokens 0 \
  --out bench/results/layer2-qa-sample20-rc1-20261214
```

历史答题器resolved model为null，judge曾解析为deepseek-v4.1-flash-1017。相同别名不保证今天路由到相同实际模型；若无法固定/核实解析模型，只能称同别名复跑，不能声称同模型受控实验。20题四臂会触发大量真实推理与判分请求；旧跑耗时9316秒，本次费用不可准确预估。

## 当前只读路由证据与缺项

历史报告说明balanced-lite是会漂移的路由别名，曾路由到多个后端；旧Layer2 judge曾解析为deepseek-v4.1-flash-1017。这些不能确认路由现在仍可用。源码里的默认HTTP endpoint也不是可用性证据。当前没有可见非秘密路由清单证明上述名称仍可调用；缺少端点/凭据注入和费用上限。不会读用户凭据文件、发模型请求或自行替换模型。

## 继续执行需用户选择

1. 只重跑G2.10固定15题，还是同时重跑Layer2 sample20四臂？
2. 是否授权使用现存balanced-lite/deepseek-v4-flash-auto别名和gateway当前解析后端，并接受路由漂移造成不可严格同模型比较？
3. 费用上限是多少；若没有现成低成本/免费路由，就先不发请求。
4. 用户或lead以环境变量安全提供有效gateway URL与key（不放文件、不在对话或日志打印），确认basic15输出路径改为新的RC1文件。
