import { z } from 'zod';
import { execFileSync } from 'child_process';
import { BridgeClient } from '../bridge-client.js';

// ─── 路线1: LCSC 取件解析器 + easyeda-agent 放置委派 ───
// 背景：JLCMCP 外部 bridge 的 sch_PrimitiveComponent.create（引用式 libraryUuid+uuid）在本机被
// 编辑器 7ms 硬拒（"数据不符合规范"），而 easyeda-agent 的 `sch place` 走编辑器内连接器解析，
// 是当前唯一经验证的放置通道。因此 sch_create_component 改为：
//   1) 由 easyeda lib search 把 LCSC 编号/名称解析成 device identity (libraryUuid+uuid)；
//   2) 先试 JLCMCP 原生 create；
//   3) 失败则降级委派 easyeda-agent `sch place`（它自带连接器 + 在线取件）。
// 这样 JLCMCP 获得统一放置入口，并复用 easyeda-agent 的 LCSC 取件解析能力。
const EASYEDA_BIN = process.env.EASYEDA_BIN || 'E:\\@Install\\@easyeda-agent\\easyeda.exe';

function resolveEasyedaComponent(q: string): { libraryUuid: string; uuid: string } | null {
  try {
    const out = execFileSync(EASYEDA_BIN, ['lib', 'search', '--query', q, '--limit', '1'], {
      encoding: 'utf8', timeout: 30000,
    });
    const parsed = JSON.parse(out);
    const comp = parsed?.result?.components?.[0] || parsed?.components?.[0];
    if (!comp) return null;
    const libraryUuid = comp.libraryUuid || comp.deviceLibraryUuid;
    const uuid = comp.uuid || comp.deviceUuid;
    if (libraryUuid && uuid) return { libraryUuid, uuid };
  } catch {
    // lib search 失败（离线库空 / 连接器未连）→ 返回 null，由上层报错
  }
  return null;
}

function delegateEasyedaPlace(p: {
  libraryUuid: string; uuid: string; x: number; y: number;
  rotation?: number; mirror?: boolean; designator?: string;
}): { raw: string } {
  const args = ['sch', 'place', '--lib', p.libraryUuid, '--uuid', p.uuid, '--x', String(p.x), '--y', String(p.y)];
  if (p.rotation !== undefined) args.push('--rotation', String(p.rotation));
  if (p.mirror) args.push('--mirror');
  if (p.designator) args.push('--designator', p.designator);
  const raw = execFileSync(EASYEDA_BIN, args, { encoding: 'utf8', timeout: 60000 });
  return { raw };
}

export function registerSchematicTools(server: any, bridge: BridgeClient) {
  server.tool('sch_get_state', '读取原理图状态', {}, async () => {
    const data = await bridge.command('get_schematic_state');
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
  });

  server.tool('sch_get_netlist', '导出网表', {
    type: z.string().optional().describe('网表格式'),
  }, async ({ type }: { type?: string }) => {
    const params: Record<string, unknown> = {};
    if (type) params.type = type;
    const data = await bridge.command('get_netlist', params);
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
  });

  server.tool('sch_run_drc', '运行原理图 DRC', {
    strict: z.boolean().optional().describe('是否严格模式'),
  }, async ({ strict }: { strict?: boolean }) => {
    const params: Record<string, unknown> = {};
    if (strict !== undefined) params.strict = strict;
    const data = await bridge.command('run_sch_drc', params);
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
  });

  server.tool('pcb_open_document', '切换到指定文档（原理图或 PCB）', {
    uuid: z.string().describe('文档 UUID'),
  }, async ({ uuid }: { uuid: string }) => {
    const data = await bridge.command('open_document', { uuid });
    return { content: [{ type: 'text' as const, text: JSON.stringify(data ?? { success: true }, null, 2) }] };
  });

  server.tool('sch_create_component', '在原理图放置元件。可直接传 libraryUuid+uuid，或传 lcsc/query 由 easyeda-agent 自动解析 device identity（路线1：LCSC 取件解析器）。先试 JLCMCP 原生创建，失败降级委派 easyeda-agent。', {
    libraryUuid: z.string().optional().describe('元件库 UUID（与 lcsc/query 二选一）'),
    uuid: z.string().optional().describe('元件 UUID（device-library uuid，非 instance id）'),
    lcsc: z.string().optional().describe('LCSC 编号，如 C25804（自动 lib search 解析）'),
    query: z.string().optional().describe('元件名/参数查询，如 1N4148 或 "100nF 0402"（自动 lib search 解析）'),
    x: z.number().describe('X 坐标'),
    y: z.number().describe('Y 坐标'),
    rotation: z.number().optional().describe('旋转角度 0/90/180/270'),
    mirror: z.boolean().optional().describe('是否镜像'),
    designator: z.string().optional().describe('位号，如 R1'),
  }, async (args: any) => {
    let { libraryUuid, uuid, lcsc, query, x, y, rotation, mirror, designator } = args;

    // 路线1: LCSC / 名称 取件解析
    if ((lcsc || query) && (!libraryUuid || !uuid)) {
      const resolved = resolveEasyedaComponent(lcsc || query!);
      if (!resolved) {
        return { content: [{ type: 'text' as const, text: JSON.stringify({
          ok: false,
          error: `取件解析失败: ${lcsc || query}（easyeda lib search 未返回 device identity，可能离线库为空或连接器未连）`,
        }, null, 2) }] };
      }
      libraryUuid = resolved.libraryUuid;
      uuid = resolved.uuid;
    }
    if (!libraryUuid || !uuid) {
      return { content: [{ type: 'text' as const, text: JSON.stringify({
        ok: false, error: '需要 libraryUuid+uuid 或 lcsc/query',
      }, null, 2) }] };
    }

    // 1) JLCMCP 原生 create（引用式，本机常被编辑器硬拒）
    let native: any = null;
    try {
      native = await bridge.command('sch_create_component', { libraryUuid, uuid, x, y, rotation, mirror });
      if (native && (native.primitiveId || native.success)) {
        return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, via: 'jlcmcp-native', libraryUuid, uuid, ...native }, null, 2) }] };
      }
    } catch (e: any) { native = { error: String(e?.message || e) }; }

    // 2) 降级委派 easyeda-agent sch place（走连接器内解析）
    try {
      const placed = delegateEasyedaPlace({ libraryUuid, uuid, x, y, rotation, mirror, designator });
      return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, via: 'easyeda-agent', libraryUuid, uuid, ...placed }, null, 2) }] };
    } catch (e2: any) {
      return { content: [{ type: 'text' as const, text: JSON.stringify({
        ok: false,
        error: 'JLCMCP 原生创建与 easyeda-agent 委派均失败',
        native: native?.error || native,
        delegate: String(e2?.message || e2),
        hint: 'JLCMCP 外部 bridge 的引用式 create 被编辑器硬拒；easyeda-agent 委派需其连接器在线（在 EasyEDA 启用 connector 并 Connect）',
      }, null, 2) }] };
    }
  });

  server.tool('sch_create_wire', '在原理图绘制正交导线（points 为 "x1 y1 x2 y2 ..." 空格分隔的点串）', {
    points: z.string().describe('导线点串，如 "100 90 140 90"'),
    color: z.string().optional().describe('颜色，默认 #008800'),
    lineWidth: z.number().optional().describe('线宽，默认 1'),
  }, async (args: any) => {
    const data = await bridge.command('sch_create_wire', args);
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
  });

  server.tool('sch_create_netlabel', '在原理图放置网络标号（绑定到导线上）', {
    net: z.string().describe('网络名'),
    x: z.number().describe('X 坐标'),
    y: z.number().describe('Y 坐标'),
    orientation: z.string().optional().describe('方向 left/right/top/bottom'),
  }, async (args: any) => {
    const data = await bridge.command('sch_create_netlabel', args);
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
  });

  server.tool('sch_create_junction', '在原理图放置连接点（junction）', {
    x: z.number().describe('X 坐标'),
    y: z.number().describe('Y 坐标'),
  }, async (args: any) => {
    const data = await bridge.command('sch_create_junction', args);
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
  });

  server.tool('sch_clear_schematic', '清空当前原理图的所有元件/导线/网络标号/连接点（重绘前清理）', {}, async () => {
    const data = await bridge.command('sch_clear_schematic');
    return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
  });
}
