#!/usr/bin/env node
/**
 * v1.12.0 运维调度模拟端到端门禁 (S38~S45)
 *
 * 顺序运行 test/sim/scenarios.js 的 S38~S45 —— 全部使用本地 mock 链节点 + mock 许可 API +
 * mock HTTP 代理（不访问外网、不调用真实生产 /permit、不发真实交易、不花真钱）：
 *   S38 多代理调度: 每代理容量 C 时间窗计数 + 粘性亲和 + 容量满自动排队(不超额发证)
 *   S39 IP 封禁归因: (A) nginx 裸 403 → 代理 banned + 钱包迁移; (B) 应用层 403 多钱包同代理失败+干净代理恢复 → IP 封禁
 *   S40 钱包受限归因(多干净代理仍被拒) + 自动创建新钱包并下发最小运营资金(BNB+USDT)继续入场
 *   S41 节点静默失败: (A) 返回 hash 被丢弃 → 同 nonce 重发不重复广播; (B) 回执隐藏已上链 → 不重发; (C) 状态滞后交叉核验切换
 *   S42 Gas 节省: allowance 足够跳过 approve / 预检失败零广播 / 动态 gasPrice 上限 / gas 统计与异常告警
 *   S43 资源不足提醒: P×C<W 告警(P/W/C/缺口) + throttle 自动排队 + 代理被封后动态重估
 *   S44 资源不足策略: block 阻止启动(exit 31, 零交易) / warn 仅告警继续(窗口内不超额)
 *   S45 日终归集 core.js sweep: 先代币后 BNB 预留 gas / 精确余额 / 灰尘跳过 / 白名单与母账户永不被归集
 *   S46 钱包角色(2.txt): 列表账号只出资不入场 + 脚本按代理数生成游戏钱包并下发资金
 *   S47 资金账户按需补足(2.txt): 游戏钱包缺 USDT 时由所属列表账号补足门票 → 入场
 *   S48 归集默认目标(2.txt): 未配置 SWEEP_ACCOUNT 时游戏钱包把全部资产转回自己的出资列表账号
 *   S49 次日重新注资(2.txt): 昨日已归集的钱包由资金账户重新注资 → 重新进入今日调度并入场
 *   S50 代理体检 + 代理↔RPC 同区亲和 + 钱包→代理绑定持久化 (v1.13.0)
 *   S51 归集安全加固: 钱包有代币缺 BNB gas → 列表账户预补 gas 后转回(资金守恒无损失); quarantined 钱包资金转回但记录保持 quarantined
 *   S52 储备钱包: 生成并保持储备稳定(ENABLED=false 暂不调用/不注资) + 在岗钱包被封时启用储备替代(调用数量不变)
 *   S53 官方每日限制标记: daily_limited 只标记当天(至次日 UTC+8) → 次日自动取消恢复入场; FStar 子币同理
 *   S54 隔日空闲补转出 + 转入/转出互斥: 第一天未转出/失败标记 PENDING_SWEEP → 次日/空闲补转出; 待转出期间暂缓注资
 *   S55 安全删除生成钱包: 无矿机(V9+FStar)+无币+不可参加游戏才删除; 有矿机/有余额绝不删除并写保护
 *   S56 矿机扫描 + 多选/全选提前撤仓 + 选择账号转出: 母币/子币矿机都扫描; 释放结束前严禁删除
 *   S57 IP 被封立即换 IP: 同代理 rotateUrl(验证出口 IP 变化) / 未生效切换代理 / 直连 VPN 重拨 / 无替代保持停用
 *   S58 代理管理/速度优先: wadmin 代理增删改查(不泄漏凭证) + 延迟入库后低延迟代理优先 + proxy-test 体检
 *
 * 用法: node test/ops-sim-e2e.js [--only S41]
 */
'use strict';
const { spawnSync } = require('child_process');
const path = require('path');

const ROOT = path.dirname(__dirname);
const strip = s => String(s || '').replace(/\x1b\[[0-9;]*m/g, '');
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
const SCENARIOS = ['S38', 'S39', 'S40', 'S41', 'S42', 'S43', 'S44', 'S45', 'S46', 'S47', 'S48', 'S49', 'S50', 'S51', 'S52', 'S53', 'S54', 'S55', 'S56', 'S57', 'S58'].filter(s => !only || s === only);

let failed = 0;
const t0 = Date.now();
for (const s of SCENARIOS) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'test', 'sim', 'scenarios.js'), '--only', s], {
    cwd: ROOT, encoding: 'utf8', timeout: 200000
  });
  const out = strip((r.stdout || '') + (r.stderr || ''));
  const summary = (out.match(/用时 .*\d+ 项通过.*/) || [''])[0];
  if (r.status === 0) {
    console.log(`  ✅ ${s}  ${summary}`);
  } else {
    failed++;
    console.log(`  ❌ ${s} (exit ${r.status})`);
    out.split('\n').filter(l => /❌|异常|Error|超时/.test(l)).slice(0, 14).forEach(l => console.log('      ' + l.trim()));
  }
}
console.log(`\nv1.14.0 运维调度/钱包角色/换IP/矿机/储备/安全删除 模拟链端到端: ${SCENARIOS.length - failed}/${SCENARIOS.length} 场景通过 (${Math.round((Date.now() - t0) / 1000)}s)`);
process.exit(failed ? 1 : 0);
