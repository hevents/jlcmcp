import * as extensionConfig from '../extension.json';

const APP_NAME = String((extensionConfig as any).displayName || 'JLC Bridge');
const APP_VERSION = String((extensionConfig as any).version || '0.0.0');
const BRIDGE_DIR = 'C:\\Users\\0\\.openclaw\\workspace\\jlc-bridge';
const COMMAND_FILE = `${BRIDGE_DIR}\\command.json`;
const RESULT_FILE = `${BRIDGE_DIR}\\result.json`;
const LOG_FILE = `${BRIDGE_DIR}\\bridge.log`;
const POLL_INTERVAL_MS = 500;
const ENABLED_STORAGE_KEY = 'jlcBridgeEnabled';
const TIMER_ID = 'jlc_bridge_poll_loop';

let bridgeEnabled = false;
let nativeIntervalHandle: ReturnType<typeof setInterval> | null = null;
let usingNativeTimer = false;
let usingSysTimer = false;
let lastCommandTime = 0;
let pollInProgress = false;

// ─── WebSocket state ───
const WS_URL = 'ws://127.0.0.1:18800/ws/bridge';
const WS_RECONNECT_MS = 3000;
let wsConnection: WebSocket | null = null;
let wsConnected = false;
let wsReconnectHandle: ReturnType<typeof setTimeout> | null = null;

type BridgeCommand = {
  id: string;
  action: string;
  params: Record<string, any>;
  timestamp: number;
};

type BridgeResult = {
  id: string;
  success: boolean;
  data?: any;
  error?: string;
  durationMs?: number;
};

function anyEda(): any {
  return eda as any;
}

function hasLegacyFileApi(): boolean {
  const fileApi = anyEda()?.sys_File;
  return Boolean(fileApi?.readFile && fileApi?.writeFile);
}

function hasFileSystemApi(): boolean {
  const fsApi = anyEda()?.sys_FileSystem;
  return Boolean(fsApi?.readFileFromFileSystem && fsApi?.saveFileToFileSystem);
}

async function readTextFile(filePath: string): Promise<string | undefined> {
  try {
    const fileApi = anyEda()?.sys_File;
    if (fileApi?.readFile) {
      const content = fileApi.readFile(filePath);
      if (typeof content === 'string') return content;
      return undefined;
    }
  } catch {
    // continue with fallback
  }

  try {
    const fsApi = anyEda()?.sys_FileSystem;
    if (!fsApi?.readFileFromFileSystem) return undefined;

    const file: File | undefined = await fsApi.readFileFromFileSystem(filePath);
    if (!file) return undefined;
    if (typeof file.text !== 'function') return undefined;
    return await file.text();
  } catch {
    return undefined;
  }
}

async function writeTextFile(filePath: string, content: string): Promise<boolean> {
  try {
    const fileApi = anyEda()?.sys_File;
    if (fileApi?.writeFile) {
      fileApi.writeFile(filePath, content);
      return true;
    }
  } catch {
    // continue with fallback
  }

  try {
    const fsApi = anyEda()?.sys_FileSystem;
    if (!fsApi?.saveFileToFileSystem) return false;

    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const ok = await fsApi.saveFileToFileSystem(filePath, blob, undefined, true);
    return Boolean(ok);
  } catch {
    return false;
  }
}

async function ensureBridgeDir(): Promise<void> {
  try {
    const fileApi = anyEda()?.sys_File;
    if (fileApi?.mkdir) {
      fileApi.mkdir(BRIDGE_DIR);
    }
  } catch {
    // ignore
  }
}

function showInfo(content: string, title = APP_NAME): void {
  try {
    anyEda()?.sys_Dialog?.showInformationMessage?.(content, title);
    return;
  } catch {
    // fall through
  }

  try {
    (globalThis as any).alert?.(`${title}\n${content}`);
    return;
  } catch {
    // fall through
  }

  console.log(`[${APP_NAME}] ${title}: ${content}`);
}

function showError(title: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error ?? 'unknown error');
  showInfo(`${title}\n${message}`, APP_NAME);
  console.error(`[${APP_NAME}]`, title, error);
}

function appendLog(message: string): void {
  void (async () => {
    await ensureBridgeDir();
    const line = `${new Date().toISOString()} ${message}\n`;
    const prev = (await readTextFile(LOG_FILE)) || '';
    await writeTextFile(LOG_FILE, prev + line);
  })();
}

function log(message: string): void {
  console.log(`[${APP_NAME}] ${message}`);
  appendLog(message);
}

function readEnabledPref(): boolean {
  try {
    const raw = anyEda()?.sys_Storage?.getExtensionUserConfig?.(ENABLED_STORAGE_KEY);
    return raw === true || raw === 'true' || raw === 1;
  } catch {
    return false;
  }
}

async function saveEnabledPref(enabled: boolean): Promise<void> {
  try {
    await anyEda()?.sys_Storage?.setExtensionUserConfig?.(ENABLED_STORAGE_KEY, enabled);
  } catch {
    // ignore
  }
}

function getTimerMode(): string {
  if (usingSysTimer) return 'sys_Timer';
  if (usingNativeTimer) return 'setInterval';
  return 'none';
}

function getFileApiMode(): string {
  const modes: string[] = [];
  if (hasLegacyFileApi()) modes.push('sys_File');
  if (hasFileSystemApi()) modes.push('sys_FileSystem');
  return modes.length ? modes.join(' + ') : 'none';
}

function readFirstStringValue(target: any, getterNames: string[]): string {
  for (const getterName of getterNames) {
    try {
      const getter = target?.[getterName];
      if (typeof getter !== 'function') continue;
      const raw = getter.call(target);
      if (typeof raw === 'string') {
        const text = raw.trim();
        if (text) return text;
      } else if (raw !== undefined && raw !== null) {
        const text = String(raw).trim();
        if (text) return text;
      }
    } catch {
      // ignore getter errors
    }
  }
  return '';
}

function readFirstNumberValue(target: any, getterNames: string[]): number | undefined {
  for (const getterName of getterNames) {
    try {
      const getter = target?.[getterName];
      if (typeof getter !== 'function') continue;
      const value = Number(getter.call(target));
      if (Number.isFinite(value)) return value;
    } catch {
      // ignore getter errors
    }
  }
  return undefined;
}

function readFirstBooleanValue(target: any, getterNames: string[]): boolean | undefined {
  for (const getterName of getterNames) {
    try {
      const getter = target?.[getterName];
      if (typeof getter !== 'function') continue;
      return Boolean(getter.call(target));
    } catch {
      // ignore getter errors
    }
  }
  return undefined;
}

function normalizeNetArray(raw: any): string[] {
  if (!Array.isArray(raw)) return [];
  const dedup = new Set<string>();
  for (const item of raw) {
    if (typeof item === 'string') {
      const net = item.trim();
      if (net) dedup.add(net);
      continue;
    }

    if (item && typeof item === 'object') {
      const netRaw = (item as any).net;
      if (typeof netRaw === 'string') {
        const net = netRaw.trim();
        if (net) dedup.add(net);
      }
    }
  }
  return Array.from(dedup);
}

type Box = {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
};

function toFinite(value: any, fallback = 0): number {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function normalizeAngle(angle: number): number {
  let value = toFinite(angle, 0);
  while (value <= -180) value += 360;
  while (value > 180) value -= 360;
  return value;
}

function createBoxFromCenter(x: number, y: number, width: number, height: number): Box {
  const halfW = Math.max(0, toFinite(width, 0) / 2);
  const halfH = Math.max(0, toFinite(height, 0) / 2);
  return {
    minX: x - halfW,
    minY: y - halfH,
    maxX: x + halfW,
    maxY: y + halfH,
  };
}

function isVerticalAngle(angle: number): boolean {
  const a = Math.abs(normalizeAngle(angle));
  return Math.abs(a - 90) <= 20;
}

function estimateStringBox(x: number, y: number, text: string, fontSize: number, rotation: number): Box {
  const content = String(text || '');
  const size = Math.max(1, toFinite(fontSize, 10));
  const estimatedWidth = Math.max(size * Math.max(content.length, 1) * 0.6, size * 0.8);
  const estimatedHeight = Math.max(size, 1);
  const width = isVerticalAngle(rotation) ? estimatedHeight : estimatedWidth;
  const height = isVerticalAngle(rotation) ? estimatedWidth : estimatedHeight;
  return createBoxFromCenter(x, y, width, height);
}

function boxIntersects(a: Box, b: Box, tolerance = 0): boolean {
  const t = Math.max(0, toFinite(tolerance, 0));
  if (a.maxX < b.minX - t) return false;
  if (a.minX > b.maxX + t) return false;
  if (a.maxY < b.minY - t) return false;
  if (a.minY > b.maxY + t) return false;
  return true;
}

function boxInside(inner: Box, outer: Box, margin = 0): boolean {
  const m = Math.max(0, toFinite(margin, 0));
  return (
    inner.minX >= outer.minX - m &&
    inner.minY >= outer.minY - m &&
    inner.maxX <= outer.maxX + m &&
    inner.maxY <= outer.maxY + m
  );
}

async function getBBoxOfPrimitive(primitive: any): Promise<Box | undefined> {
  try {
    const bbox = await anyEda()?.pcb_Primitive?.getPrimitivesBBox?.([primitive]);
    if (!bbox) return undefined;
    return {
      minX: toFinite((bbox as any).minX, NaN),
      minY: toFinite((bbox as any).minY, NaN),
      maxX: toFinite((bbox as any).maxX, NaN),
      maxY: toFinite((bbox as any).maxY, NaN),
    };
  } catch {
    return undefined;
  }
}

function firstBox(boxes: Array<Box | undefined>): Box | undefined {
  for (const box of boxes) {
    if (!box) continue;
    const ok =
      Number.isFinite(box.minX) &&
      Number.isFinite(box.minY) &&
      Number.isFinite(box.maxX) &&
      Number.isFinite(box.maxY);
    if (ok) return box;
  }
  return undefined;
}

function makeRectPolygonSource(x1: number, y1: number, x2: number, y2: number): Array<number | string> {
  const minX = Math.min(toFinite(x1), toFinite(x2));
  const maxX = Math.max(toFinite(x1), toFinite(x2));
  const minY = Math.min(toFinite(y1), toFinite(y2));
  const maxY = Math.max(toFinite(y1), toFinite(y2));
  return [minX, minY, 'L', maxX, minY, maxX, maxY, minX, maxY];
}

function makeRectPolygonSourceR(x1: number, y1: number, x2: number, y2: number): Array<number | string> {
  const minX = Math.min(toFinite(x1), toFinite(x2));
  const maxX = Math.max(toFinite(x1), toFinite(x2));
  const minY = Math.min(toFinite(y1), toFinite(y2));
  const maxY = Math.max(toFinite(y1), toFinite(y2));
  const width = Math.max(1, maxX - minX);
  const height = Math.max(1, maxY - minY);
  return ['R', minX, minY, width, height, 0, 0];
}

function waitMs(delay: number): Promise<void> {
  const ms = Number.isFinite(delay) && delay > 0 ? Math.floor(delay) : 0;
  if (!ms) return Promise.resolve();

  return new Promise<void>((resolve) => {
    if (typeof setTimeout === 'function') {
      setTimeout(() => resolve(), ms);
      return;
    }

    const timerApi = anyEda()?.sys_Timer;
    if (!timerApi?.setTimeoutTimer) {
      resolve();
      return;
    }

    const timerId = `jlc_bridge_wait_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    timerApi.setTimeoutTimer(timerId, ms, () => {
      try {
        resolve();
      } finally {
        try {
          timerApi.clearTimeoutTimer?.(timerId);
        } catch {
          // ignore
        }
      }
    });
  });
}

function encodeBase64FromArrayBuffer(buffer: ArrayBuffer): string {
  const maybeBuffer = (globalThis as any)?.Buffer;
  if (maybeBuffer?.from) {
    return maybeBuffer.from(buffer).toString('base64');
  }

  if (typeof btoa !== 'function') {
    throw new Error('base64 encoding unavailable');
  }

  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    const chunk = bytes.subarray(index, Math.min(index + chunkSize, bytes.length));
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  const mimeType = blob?.type || 'image/png';
  const buffer = await blob.arrayBuffer();
  const base64 = encodeBase64FromArrayBuffer(buffer);
  return `data:${mimeType};base64,${base64}`;
}

function readTabIdFromDocumentInfo(info: any): string | undefined {
  if (!info) return undefined;

  if (typeof info?.tabId === 'string' && info.tabId.trim()) {
    return info.tabId.trim();
  }

  if (typeof info?.getState_TabId === 'function') {
    try {
      const tabId = info.getState_TabId();
      if (typeof tabId === 'string' && tabId.trim()) {
        return tabId.trim();
      }
    } catch {
      // ignore
    }
  }

  return undefined;
}

async function resolveCaptureTabId(): Promise<string | undefined> {
  const api = anyEda();

  try {
    const currentDoc = await api?.dmt_SelectControl?.getCurrentDocumentInfo?.();
    const tabId = readTabIdFromDocumentInfo(currentDoc);
    if (tabId) return tabId;
  } catch {
    // ignore
  }

  try {
    const boardInfo = await api?.dmt_Board?.getCurrentBoardInfo?.();
    const pcbUuid = String(boardInfo?.pcb?.uuid || '').trim();
    if (!pcbUuid) return undefined;

    try {
      const openedTabId = await api?.dmt_EditorControl?.openDocument?.(pcbUuid);
      if (typeof openedTabId === 'string' && openedTabId.trim()) {
        return openedTabId.trim();
      }
    } catch {
      // ignore open error
    }

    return pcbUuid;
  } catch {
    return undefined;
  }
}

async function tryCaptureRenderedAreaImageDataUrl(): Promise<string | undefined> {
  const api = anyEda();
  if (!api?.dmt_EditorControl?.getCurrentRenderedAreaImage) {
    return undefined;
  }

  const tabId = await resolveCaptureTabId();

  if (tabId && api?.dmt_EditorControl?.activateDocument) {
    try {
      await api.dmt_EditorControl.activateDocument(tabId);
    } catch {
      // ignore
    }
  }

  if (api?.dmt_EditorControl?.zoomToAllPrimitives) {
    try {
      await api.dmt_EditorControl.zoomToAllPrimitives(tabId);
    } catch {
      // ignore
    }
  }

  await waitMs(120);

  try {
    const blob: Blob | undefined = await api.dmt_EditorControl.getCurrentRenderedAreaImage(tabId);
    if (blob?.arrayBuffer) {
      return await blobToDataUrl(blob);
    }
  } catch {
    // ignore
  }

  try {
    const fallbackBlob: Blob | undefined = await api.dmt_EditorControl.getCurrentRenderedAreaImage();
    if (fallbackBlob?.arrayBuffer) {
      return await blobToDataUrl(fallbackBlob);
    }
  } catch {
    // ignore
  }

  return undefined;
}

async function getBoardBoundingBox(): Promise<Box | undefined> {
  const api = anyEda();
  const layerCandidates = [api?.EPCB_LayerId?.BOARD_OUTLINE, 11].filter((item) => Number.isFinite(Number(item)));

  let merged: Box | undefined;
  for (const layer of layerCandidates) {
    try {
      const lines = await api?.pcb_PrimitiveLine?.getAll?.(undefined, Number(layer));
      const arcs = await api?.pcb_PrimitiveArc?.getAll?.(undefined, Number(layer));
      const polys = await api?.pcb_PrimitivePolyline?.getAll?.(undefined, Number(layer));
      const rows = [...(Array.isArray(lines) ? lines : []), ...(Array.isArray(arcs) ? arcs : []), ...(Array.isArray(polys) ? polys : [])];
      for (const row of rows) {
        const box = await getBBoxOfPrimitive(row);
        if (!box) continue;
        if (!merged) {
          merged = { ...box };
          continue;
        }
        merged.minX = Math.min(merged.minX, box.minX);
        merged.minY = Math.min(merged.minY, box.minY);
        merged.maxX = Math.max(merged.maxX, box.maxX);
        merged.maxY = Math.max(merged.maxY, box.maxY);
      }
      if (merged) return merged;
    } catch {
      // try next candidate
    }
  }

  try {
    const state = await getPCBState();
    if (state?.boardBounds) {
      return {
        minX: toFinite(state.boardBounds.minX, 0),
        minY: toFinite(state.boardBounds.minY, 0),
        maxX: toFinite(state.boardBounds.maxX, 100),
        maxY: toFinite(state.boardBounds.maxY, 100),
      };
    }
  } catch {
    // ignore
  }

  return undefined;
}

async function getSelectedPrimitiveIdSet(): Promise<Set<string>> {
  const result = new Set<string>();
  try {
    const ids = await anyEda()?.pcb_SelectControl?.getAllSelectedPrimitives_PrimitiveId?.();
    if (Array.isArray(ids)) {
      for (const id of ids) {
        if (typeof id === 'string' && id.trim()) {
          result.add(id.trim());
        }
      }
    }
  } catch {
    // ignore
  }
  return result;
}

async function collectSilkscreenRows(): Promise<any[]> {
  const api = anyEda();
  const dedup = new Map<string, any>();
  const stringApi = api?.pcb_PrimitiveString;
  const tryPushRow = (row: any) => {
    const primitiveId = readFirstStringValue(row, ['getState_PrimitiveId']);
    if (!primitiveId) return;
    dedup.set(primitiveId, row);
  };

  if (stringApi?.getAll) {
    for (const layer of [3, 4]) {
      try {
        const rows = await stringApi.getAll(layer);
        if (Array.isArray(rows)) {
          for (const row of rows) {
            tryPushRow(row);
          }
        }
      } catch {
        // ignore layer read error
      }
    }

    if (dedup.size === 0) {
      try {
        const rows = await stringApi.getAll();
        if (Array.isArray(rows)) {
          for (const row of rows) {
            tryPushRow(row);
          }
        }
      } catch {
        // ignore
      }
    }
  }

  if (dedup.size > 0) {
    return Array.from(dedup.values());
  }

  try {
    const rows = await api?.pcb_Document?.getPrimitivesInRegion?.(-1_000_000, 1_000_000, 1_000_000, -1_000_000, false);
    if (!Array.isArray(rows)) return [];
    for (const row of rows) {
      const textGetter = row?.getState_Text;
      if (typeof textGetter !== 'function') continue;
      tryPushRow(row);
    }
  } catch {
    // ignore
  }

  return Array.from(dedup.values());
}

async function buildSilkscreenItem(row: any, selectedSet: Set<string>): Promise<any | null> {
  const primitiveId = readFirstStringValue(row, ['getState_PrimitiveId']);
  if (!primitiveId) return null;

  const text = readFirstStringValue(row, ['getState_Text', 'getState_Content']);
  const x = readFirstNumberValue(row, ['getState_X', 'getState_CenterX']);
  const y = readFirstNumberValue(row, ['getState_Y', 'getState_CenterY']);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;

  const rotation = toFinite(readFirstNumberValue(row, ['getState_Rotation']), 0);
  const fontSize = toFinite(readFirstNumberValue(row, ['getState_FontSize']), 10);
  const parentPrimitiveId = readFirstStringValue(row, ['getState_ParentPrimitiveId', 'getState_BelongPrimitiveId']);
  const layer = readFirstNumberValue(row, ['getState_Layer']);
  const locked = Boolean(readFirstBooleanValue(row, ['getState_PrimitiveLock']));

  const measuredBox = await getBBoxOfPrimitive(row);
  const estimatedBox = estimateStringBox(x, y, text, fontSize, rotation);
  const bbox = firstBox([measuredBox, estimatedBox]) || estimatedBox;

  return {
    primitiveId,
    text,
    x,
    y,
    rotation,
    fontSize,
    parentPrimitiveId: parentPrimitiveId || '',
    layer: Number.isFinite(layer) ? Number(layer) : undefined,
    locked,
    selected: selectedSet.has(primitiveId),
    bbox,
    width: bbox.maxX - bbox.minX,
    height: bbox.maxY - bbox.minY,
  };
}

function buildObstacleBoxFromPrimitiveRow(row: any, diameterGetterNames: string[]): Box | undefined {
  const x = readFirstNumberValue(row, ['getState_X', 'getState_CenterX']);
  const y = readFirstNumberValue(row, ['getState_Y', 'getState_CenterY']);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;

  const diameter = readFirstNumberValue(row, diameterGetterNames);
  const size = Math.max(1, toFinite(diameter, 10));
  return createBoxFromCenter(x, y, size, size);
}

async function collectPadObstacleBoxes(limit = 10000): Promise<Array<{ primitiveId: string; net: string; box: Box }>> {
  const rows = await anyEda()?.pcb_PrimitivePad?.getAll?.();
  const result: Array<{ primitiveId: string; net: string; box: Box }> = [];
  if (!Array.isArray(rows)) return result;

  for (const row of rows) {
    const primitiveId = readFirstStringValue(row, ['getState_PrimitiveId']);
    if (!primitiveId) continue;
    const net = readFirstStringValue(row, ['getState_Net', 'getState_NetName']);
    const measuredBox = await getBBoxOfPrimitive(row);
    const estimatedBox = buildObstacleBoxFromPrimitiveRow(row, ['getState_Diameter', 'getState_PadDiameter']);
    const box = firstBox([measuredBox, estimatedBox]);
    if (!box) continue;
    result.push({ primitiveId, net, box });
    if (result.length >= limit) break;
  }
  return result;
}

async function collectViaObstacleBoxes(limit = 10000): Promise<Array<{ primitiveId: string; net: string; box: Box }>> {
  const rows = await anyEda()?.pcb_PrimitiveVia?.getAll?.();
  const result: Array<{ primitiveId: string; net: string; box: Box }> = [];
  if (!Array.isArray(rows)) return result;

  for (const row of rows) {
    const primitiveId = readFirstStringValue(row, ['getState_PrimitiveId']);
    if (!primitiveId) continue;
    const net = readFirstStringValue(row, ['getState_Net', 'getState_NetName']);
    const measuredBox = await getBBoxOfPrimitive(row);
    const estimatedBox = buildObstacleBoxFromPrimitiveRow(row, ['getState_Diameter']);
    const box = firstBox([measuredBox, estimatedBox]);
    if (!box) continue;
    result.push({ primitiveId, net, box });
    if (result.length >= limit) break;
  }
  return result;
}

async function detectSilkscreenConflicts(
  silkscreens: any[],
): Promise<{
  perSilk: Map<string, any[]>;
  stats: { totalConflicts: number; byType: Record<string, number> };
  boardBox?: Box;
}> {
  const padObstacles = await collectPadObstacleBoxes();
  const viaObstacles = await collectViaObstacleBoxes();
  const boardBox = await getBoardBoundingBox();
  const perSilk = new Map<string, any[]>();
  const byType: Record<string, number> = {};
  let totalConflicts = 0;

  const pushConflict = (silkId: string, conflict: any) => {
    if (!perSilk.has(silkId)) perSilk.set(silkId, []);
    perSilk.get(silkId)!.push(conflict);
    const key = String(conflict.type || 'unknown');
    byType[key] = (byType[key] || 0) + 1;
    totalConflicts += 1;
  };

  for (const silk of silkscreens) {
    const silkBox: Box | undefined = silk?.bbox;
    const silkId = String(silk?.primitiveId || '');
    if (!silkBox || !silkId) continue;

    if (boardBox && !boxInside(silkBox, boardBox, 0)) {
      pushConflict(silkId, {
        type: 'out_of_board',
        targetId: 'BOARD',
        description: 'silkscreen out of board',
      });
    }

    for (const pad of padObstacles) {
      if (boxIntersects(silkBox, pad.box, 0.5)) {
        pushConflict(silkId, {
          type: 'overlap_pad',
          targetId: pad.primitiveId,
          net: pad.net || '',
          description: 'silkscreen overlaps pad',
        });
      }
    }

    for (const via of viaObstacles) {
      if (boxIntersects(silkBox, via.box, 0.5)) {
        pushConflict(silkId, {
          type: 'overlap_via',
          targetId: via.primitiveId,
          net: via.net || '',
          description: 'silkscreen overlaps via',
        });
      }
    }
  }

  for (let i = 0; i < silkscreens.length; i += 1) {
    const a = silkscreens[i];
    const boxA: Box | undefined = a?.bbox;
    const idA = String(a?.primitiveId || '');
    if (!boxA || !idA) continue;

    for (let j = i + 1; j < silkscreens.length; j += 1) {
      const b = silkscreens[j];
      const boxB: Box | undefined = b?.bbox;
      const idB = String(b?.primitiveId || '');
      if (!boxB || !idB) continue;
      if (!boxIntersects(boxA, boxB, 0.5)) continue;

      pushConflict(idA, {
        type: 'overlap_silkscreen',
        targetId: idB,
        description: 'silkscreen overlaps silkscreen',
      });
      pushConflict(idB, {
        type: 'overlap_silkscreen',
        targetId: idA,
        description: 'silkscreen overlaps silkscreen',
      });
    }
  }

  return {
    perSilk,
    stats: {
      totalConflicts,
      byType,
    },
    boardBox: boardBox || undefined,
  };
}

async function getSilkscreens(params?: { includeConflicts?: boolean; onlyConflicted?: boolean; limit?: number }): Promise<any> {
  const rows = await collectSilkscreenRows();
  const selectedSet = await getSelectedPrimitiveIdSet();
  const limitRaw = toFinite(params?.limit, 20000);
  const limit = Math.max(1, Math.floor(limitRaw));

  const silkscreens: any[] = [];
  for (const row of rows) {
    const item = await buildSilkscreenItem(row, selectedSet);
    if (!item) continue;
    silkscreens.push(item);
    if (silkscreens.length >= limit) break;
  }

  const includeConflicts = Boolean(params?.includeConflicts || params?.onlyConflicted);
  if (!includeConflicts) {
    return {
      totalSilkscreens: silkscreens.length,
      returnedSilkscreens: silkscreens.length,
      silkscreens,
    };
  }

  const conflictResult = await detectSilkscreenConflicts(silkscreens);
  const onlyConflicted = Boolean(params?.onlyConflicted);
  const output = [];
  for (const item of silkscreens) {
    const conflicts = conflictResult.perSilk.get(item.primitiveId) || [];
    const next = {
      ...item,
      hasConflict: conflicts.length > 0,
      conflicts,
      conflictCount: conflicts.length,
    };
    if (!onlyConflicted || next.hasConflict) {
      output.push(next);
    }
  }

  return {
    totalSilkscreens: silkscreens.length,
    returnedSilkscreens: output.length,
    conflictSummary: conflictResult.stats,
    boardBox: conflictResult.boardBox || null,
    silkscreens: output,
  };
}

async function moveSilkscreen(params: { primitiveId: string; x: number; y: number; rotation?: number }): Promise<any> {
  const api = anyEda();
  if (!params?.primitiveId) throw new Error('primitiveId is required');
  if (!Number.isFinite(Number(params?.x)) || !Number.isFinite(Number(params?.y))) {
    throw new Error('x/y must be numbers');
  }
  if (!api?.pcb_PrimitiveString?.modify) {
    throw new Error('current EDA does not support silkscreen modify');
  }

  const property: any = {
    x: Number(params.x),
    y: Number(params.y),
  };
  if (params.rotation !== undefined) {
    property.rotation = Number(params.rotation);
  }

  await api.pcb_PrimitiveString.modify(String(params.primitiveId), property);
  return {
    primitiveId: String(params.primitiveId),
    x: Number(params.x),
    y: Number(params.y),
    rotation: params.rotation !== undefined ? Number(params.rotation) : undefined,
  };
}

function makeTranslatedSilkBox(item: any, x: number, y: number, rotation: number): Box {
  const w = Math.max(1, toFinite(item?.width, 10));
  const h = Math.max(1, toFinite(item?.height, 10));
  const vertical = isVerticalAngle(rotation);
  return createBoxFromCenter(x, y, vertical ? h : w, vertical ? w : h);
}

async function autoSilkscreen(params?: {
  maxMoves?: number;
  step?: number;
  maxRadius?: number;
  tryAngles?: number[];
  onlyConflicted?: boolean;
}): Promise<any> {
  const api = anyEda();
  if (!api?.pcb_PrimitiveString?.modify) {
    throw new Error('current EDA does not support silkscreen modify');
  }

  const maxMoves = Math.max(1, Math.floor(toFinite(params?.maxMoves, 80)));
  const step = Math.max(2, toFinite(params?.step, 12));
  const maxRadius = Math.max(step, toFinite(params?.maxRadius, 96));
  const angleCandidatesBase = Array.isArray(params?.tryAngles) && params?.tryAngles.length > 0
    ? params!.tryAngles.map((a) => toFinite(a, 0))
    : [0, 90, 180, -90];

  const silkResult = await getSilkscreens({ includeConflicts: true, onlyConflicted: Boolean(params?.onlyConflicted) });
  const items: any[] = Array.isArray(silkResult?.silkscreens) ? silkResult.silkscreens : [];
  if (items.length === 0) {
    return {
      total: 0,
      moved: 0,
      improved: 0,
      skipped: 0,
      details: [],
    };
  }

  const padObstacles = await collectPadObstacleBoxes();
  const viaObstacles = await collectViaObstacleBoxes();
  const boardBox = (await getBoardBoundingBox()) || undefined;

  const fixedBoxes = new Map<string, Box>();
  for (const item of items) {
    if (item?.primitiveId && item?.bbox) {
      fixedBoxes.set(String(item.primitiveId), item.bbox as Box);
    }
  }

  const evaluateScore = (selfId: string, candidateBox: Box): number => {
    let score = 0;
    for (const pad of padObstacles) {
      if (boxIntersects(candidateBox, pad.box, 0.5)) score += 20;
    }
    for (const via of viaObstacles) {
      if (boxIntersects(candidateBox, via.box, 0.5)) score += 18;
    }
    for (const [otherId, otherBox] of fixedBoxes.entries()) {
      if (otherId === selfId) continue;
      if (boxIntersects(candidateBox, otherBox, 0.5)) score += 12;
    }
    if (boardBox && !boxInside(candidateBox, boardBox, 0)) {
      score += 50;
    }
    return score;
  };

  const sortItems = [...items].sort((a, b) => Number(b?.conflictCount || 0) - Number(a?.conflictCount || 0));
  const details: any[] = [];
  let moved = 0;
  let improved = 0;
  let skipped = 0;

  for (const item of sortItems) {
    if (moved >= maxMoves) break;
    const primitiveId = String(item?.primitiveId || '');
    if (!primitiveId || item?.locked) {
      skipped += 1;
      continue;
    }

    const originalX = toFinite(item.x, 0);
    const originalY = toFinite(item.y, 0);
    const originalRot = toFinite(item.rotation, 0);
    const originalBox = makeTranslatedSilkBox(item, originalX, originalY, originalRot);
    const originalScore = evaluateScore(primitiveId, originalBox);

    let best = {
      x: originalX,
      y: originalY,
      rotation: originalRot,
      score: originalScore,
      distance: 0,
    };

    const directionCandidates = [
      [1, 0], [-1, 0], [0, 1], [0, -1],
      [1, 1], [-1, 1], [1, -1], [-1, -1],
      [0, 0],
    ];

    const tryAngles = Array.from(new Set([originalRot, ...angleCandidatesBase]));
    for (let radius = 0; radius <= maxRadius; radius += step) {
      for (const [dx, dy] of directionCandidates) {
        const x = round3(originalX + dx * radius);
        const y = round3(originalY + dy * radius);
        for (const rotation of tryAngles) {
          const box = makeTranslatedSilkBox(item, x, y, rotation);
          const score = evaluateScore(primitiveId, box);
          const distance = Math.hypot(x - originalX, y - originalY);
          if (score < best.score || (score === best.score && distance < best.distance)) {
            best = { x, y, rotation, score, distance };
          }
          if (best.score === 0 && best.distance <= step) {
            break;
          }
        }
      }
    }

    if (best.score < originalScore) {
      await api.pcb_PrimitiveString.modify(primitiveId, {
        x: best.x,
        y: best.y,
        rotation: best.rotation,
      });
      moved += 1;
      improved += 1;
      const finalBox = makeTranslatedSilkBox(item, best.x, best.y, best.rotation);
      fixedBoxes.set(primitiveId, finalBox);
      details.push({
        primitiveId,
        from: { x: originalX, y: originalY, rotation: originalRot, score: originalScore },
        to: { x: best.x, y: best.y, rotation: best.rotation, score: best.score },
      });
    } else {
      skipped += 1;
      details.push({
        primitiveId,
        from: { x: originalX, y: originalY, rotation: originalRot, score: originalScore },
        skipped: true,
      });
    }
  }

  return {
    total: sortItems.length,
    moved,
    improved,
    skipped,
    details,
  };
}

async function getPCBState(): Promise<any> {
  const api = anyEda();

  const components: any[] = [];
  if (api?.pcb_PrimitiveComponent?.getAll) {
    const rows = await api.pcb_PrimitiveComponent.getAll();
    if (Array.isArray(rows)) {
      for (const row of rows) {
        const primitiveId = row?.getState_PrimitiveId?.() || '';
        const designator = row?.getState_Designator?.() || '';
        if (!primitiveId || !designator) continue;

        components.push({
          primitiveId,
          designator,
          name: row?.getState_Name?.() || '',
          x: Number(row?.getState_X?.() ?? 0),
          y: Number(row?.getState_Y?.() ?? 0),
          rotation: Number(row?.getState_Rotation?.() ?? 0),
          width: Number(row?.getState_Width?.() ?? 0),
          height: Number(row?.getState_Height?.() ?? 0),
          layer: String(row?.getState_Layer?.() ?? ''),
          locked: Boolean(row?.getState_PrimitiveLock?.()),
          padNets: normalizeNetArray(row?.getState_Pads?.()),
        });
      }
    }
  }

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const c of components) {
    minX = Math.min(minX, c.x - c.width / 2);
    minY = Math.min(minY, c.y - c.height / 2);
    maxX = Math.max(maxX, c.x + c.width / 2);
    maxY = Math.max(maxY, c.y + c.height / 2);
  }

  const nets: any[] = [];
  if (api?.pcb_Net?.getAllNetsName) {
    const names = await api.pcb_Net.getAllNetsName();
    if (Array.isArray(names)) {
      for (const name of names) {
        if (typeof name === 'string' && name.trim()) {
          const netName = name.trim();
          let length: number | undefined;
          try {
            length = await api.pcb_Net.getNetLength(netName);
          } catch {
            // ignore
          }
          nets.push({ name: netName, length });
        }
      }
    }
  }

  return {
    components,
    nets,
    boardBounds: {
      minX: minX === Number.POSITIVE_INFINITY ? 0 : minX,
      minY: minY === Number.POSITIVE_INFINITY ? 0 : minY,
      maxX: maxX === Number.NEGATIVE_INFINITY ? 100 : maxX,
      maxY: maxY === Number.NEGATIVE_INFINITY ? 100 : maxY,
    },
    layerCount: 2,
  };
}

async function getPads(params?: { nets?: string[] | string; limit?: number; includeBBox?: boolean }): Promise<any> {
  const api = anyEda();
  if (!api?.pcb_PrimitivePad?.getAll) {
    throw new Error('current EDA does not support pad query');
  }

  const rows = await api.pcb_PrimitivePad.getAll();
  const limitRaw = Number(params?.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 10000;
  const includeBBox = Boolean(params?.includeBBox);

  const netsInput = Array.isArray(params?.nets)
    ? params?.nets
    : typeof params?.nets === 'string'
    ? params.nets.split(',').map((item) => item.trim()).filter(Boolean)
    : [];
  const netFilter = new Set<string>(netsInput.map((item) => String(item || '').trim().toUpperCase()).filter(Boolean));

  const pads: any[] = [];
  for (const row of rows || []) {
    const primitiveId = readFirstStringValue(row, ['getState_PrimitiveId']);
    if (!primitiveId) continue;

    const net = readFirstStringValue(row, ['getState_Net', 'getState_NetName']);
    if (netFilter.size > 0) {
      if (!net || !netFilter.has(net.toUpperCase())) {
        continue;
      }
    }

    const x = readFirstNumberValue(row, ['getState_X', 'getState_CenterX', 'getState_PosX']);
    const y = readFirstNumberValue(row, ['getState_Y', 'getState_CenterY', 'getState_PosY']);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      continue;
    }

    const layerRaw = readFirstNumberValue(row, ['getState_Layer']);
    const layer = Number.isFinite(layerRaw) ? Number(layerRaw) : undefined;

    const pad: any = {
      primitiveId,
      net: net || '',
      x,
      y,
      layer: layer !== undefined ? layer : String(readFirstStringValue(row, ['getState_Layer']) || ''),
      parentPrimitiveId: readFirstStringValue(row, [
        'getState_ParentPrimitiveId',
        'getState_BelongPrimitiveId',
        'getState_ComponentPrimitiveId',
      ]),
      designator: readFirstStringValue(row, ['getState_Designator']),
      locked: Boolean(readFirstBooleanValue(row, ['getState_PrimitiveLock'])),
      holeDiameter: readFirstNumberValue(row, ['getState_HoleDiameter', 'getState_DrillDiameter']),
      diameter: readFirstNumberValue(row, ['getState_Diameter', 'getState_PadDiameter']),
      shape: readFirstStringValue(row, ['getState_Shape', 'getState_PadShape']),
    };

    if (includeBBox) {
      try {
        const bbox = await api.pcb_Primitive.getPrimitivesBBox([row as any]);
        if (bbox) {
          pad.bbox = {
            minX: bbox.minX,
            minY: bbox.minY,
            maxX: bbox.maxX,
            maxY: bbox.maxY,
          };
        }
      } catch {
        // ignore bbox errors
      }
    }

    pads.push(pad);
    if (pads.length >= limit) break;
  }

  const netStats = new Map<string, number>();
  for (const item of pads) {
    const key = String(item.net || '').trim();
    if (!key) continue;
    netStats.set(key, (netStats.get(key) || 0) + 1);
  }

  const nets = Array.from(netStats.entries())
    .map(([name, padCount]) => ({ name, padCount }))
    .sort((a, b) => b.padCount - a.padCount);

  return {
    totalPads: Array.isArray(rows) ? rows.length : 0,
    returnedPads: pads.length,
    nets,
    pads,
  };
}

async function moveComponent(params: { designator: string; x: number; y: number; rotation?: number }): Promise<any> {
  const api = anyEda();
  if (!api?.pcb_PrimitiveComponent?.getAll || !api?.pcb_PrimitiveComponent?.modify) {
    throw new Error('current EDA does not support component modify');
  }

  const rows = await api.pcb_PrimitiveComponent.getAll();
  let targetId: string | null = null;
  let targetRow: any = null;

  for (const row of rows) {
    const designator = row?.getState_Designator?.() || '';
    if (designator === params.designator) {
      targetId = row?.getState_PrimitiveId?.() || null;
      targetRow = row;
      break;
    }
  }

  if (!targetId) throw new Error(`component not found: ${params.designator}`);
  if (targetRow?.getState_PrimitiveLock?.()) {
    throw new Error(`component locked: ${params.designator}`);
  }

  await api.pcb_PrimitiveComponent.modify(targetId, {
    x: params.x,
    y: params.y,
    rotation: params.rotation ?? targetRow?.getState_Rotation?.() ?? 0,
  });

  return {
    moved: params.designator,
    x: params.x,
    y: params.y,
    rotation: params.rotation ?? targetRow?.getState_Rotation?.() ?? 0,
  };
}

function parsePrimitiveIds(params: any): string | string[] {
  if (Array.isArray(params?.primitiveIds)) {
    const ids = params.primitiveIds.map((item: any) => String(item || '').trim()).filter(Boolean);
    if (ids.length === 0) {
      throw new Error('primitiveIds must not be empty');
    }
    return ids;
  }
  if (params?.primitiveId !== undefined) {
    const id = String(params.primitiveId || '').trim();
    if (!id) throw new Error('primitiveId must not be empty');
    return id;
  }
  if (params?.id !== undefined) {
    const id = String(params.id || '').trim();
    if (!id) throw new Error('id must not be empty');
    return id;
  }
  throw new Error('primitiveId or primitiveIds is required');
}

function getRectParams(params: any): { x1: number; y1: number; x2: number; y2: number } {
  const x1 = toFinite(params?.x1, NaN);
  const y1 = toFinite(params?.y1, NaN);
  const x2 = toFinite(params?.x2, NaN);
  const y2 = toFinite(params?.y2, NaN);
  if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) {
    throw new Error('x1/y1/x2/y2 are required');
  }
  return { x1, y1, x2, y2 };
}

function getPrimitiveId(primitive: any): string {
  try {
    const id = primitive?.getState_PrimitiveId?.();
    if (typeof id === 'string' && id.trim()) return id.trim();
  } catch {
    // ignore
  }
  return '';
}

function makeRectPolygon(params: { x1: number; y1: number; x2: number; y2: number }): any {
  const api = anyEda();
  const sourceLine = makeRectPolygonSource(params.x1, params.y1, params.x2, params.y2);
  const sourceRect = makeRectPolygonSourceR(params.x1, params.y1, params.x2, params.y2);
  const polygonByLine = api?.pcb_MathPolygon?.createPolygon?.(sourceLine as any);
  if (polygonByLine) return polygonByLine;
  const polygonByRect = api?.pcb_MathPolygon?.createPolygon?.(sourceRect as any);
  if (polygonByRect) return polygonByRect;
  throw new Error('failed to create rectangle polygon');
}

function buildRectPolygonCandidates(params: { x1: number; y1: number; x2: number; y2: number }): any[] {
  const api = anyEda();
  const sourceLine = makeRectPolygonSource(params.x1, params.y1, params.x2, params.y2);
  const sourceRect = makeRectPolygonSourceR(params.x1, params.y1, params.x2, params.y2);
  const list: any[] = [];

  const add = (item: any) => {
    if (!item) return;
    list.push(item);
  };

  add(api?.pcb_MathPolygon?.createPolygon?.(sourceLine as any));
  add(api?.pcb_MathPolygon?.createPolygon?.(sourceRect as any));
  add(api?.pcb_MathPolygon?.createComplexPolygon?.(sourceLine as any));
  add(api?.pcb_MathPolygon?.createComplexPolygon?.(sourceRect as any));
  add(sourceLine as any);
  add(sourceRect as any);
  return list;
}

async function createVia(params: {
  net: string;
  x: number;
  y: number;
  holeDiameter?: number;
  diameter?: number;
  viaType?: number;
  primitiveLock?: boolean;
}): Promise<any> {
  const api = anyEda();
  if (!api?.pcb_PrimitiveVia?.create) {
    throw new Error('current EDA does not support via create');
  }

  const net = String(params?.net || '').trim();
  if (!net) throw new Error('net is required');

  const x = toFinite(params?.x, NaN);
  const y = toFinite(params?.y, NaN);
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('x/y are required');

  const holeDiameter = Math.max(1, toFinite(params?.holeDiameter, 10));
  const diameter = Math.max(holeDiameter + 1, toFinite(params?.diameter, 22));
  const viaType = Number.isFinite(Number(params?.viaType)) ? Number(params.viaType) : undefined;
  const primitiveLock = params?.primitiveLock !== undefined ? Boolean(params.primitiveLock) : false;

  const via = await api.pcb_PrimitiveVia.create(net, x, y, holeDiameter, diameter, viaType, undefined, undefined, primitiveLock);
  return {
    primitiveId: getPrimitiveId(via),
    net,
    x,
    y,
    holeDiameter,
    diameter,
    viaType: viaType ?? null,
  };
}

async function deleteVia(params: { primitiveId?: string; primitiveIds?: string[] }): Promise<any> {
  const api = anyEda();
  if (!api?.pcb_PrimitiveVia?.delete) {
    throw new Error('current EDA does not support via delete');
  }
  const primitiveIds = parsePrimitiveIds(params);
  const ok = await api.pcb_PrimitiveVia.delete(primitiveIds as any);
  return {
    deleted: Boolean(ok),
    primitiveIds: Array.isArray(primitiveIds) ? primitiveIds : [primitiveIds],
  };
}

async function createKeepoutRect(params: {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  layer?: number;
  ruleTypes?: number[];
  regionName?: string;
  lineWidth?: number;
  primitiveLock?: boolean;
}): Promise<any> {
  const api = anyEda();
  if (!api?.pcb_PrimitiveRegion?.create || !api?.pcb_MathPolygon?.createPolygon) {
    throw new Error('current EDA does not support region create');
  }

  const rect = getRectParams(params);
  const requestedLayer = Number.isFinite(Number(params?.layer)) ? Number(params.layer) : 12;
  const ruleTypes = Array.isArray(params?.ruleTypes) && params.ruleTypes.length > 0
    ? params.ruleTypes.map((item) => Number(item)).filter((item) => Number.isFinite(item))
    : [2, 3, 5, 6, 7];
  const regionName = String(params?.regionName || `KEEP_OUT_${Date.now()}`);
  const lineWidth = Math.max(0, toFinite(params?.lineWidth, 4));
  const primitiveLock = params?.primitiveLock !== undefined ? Boolean(params.primitiveLock) : false;

  const layerCandidates = Array.from(new Set([requestedLayer, 12, 1, 2].filter((item) => Number.isFinite(item))));
  const polygonCandidates = buildRectPolygonCandidates(rect);
  const ruleTypeCandidates: Array<any> = [];
  if (ruleTypes.length > 0) ruleTypeCandidates.push(ruleTypes);
  ruleTypeCandidates.push([5], [2, 3, 5, 6, 7], undefined);
  const nameCandidates = [regionName, undefined];
  const lineWidthCandidates = [lineWidth, undefined];

  let region: any = undefined;
  let usedLayer = requestedLayer;
  let usedRuleTypes: any = ruleTypes;
  let usedName: any = regionName;
  let usedLineWidth: any = lineWidth;
  let lastError: any = null;

  outer: for (const layer of layerCandidates) {
    for (const polygon of polygonCandidates) {
      for (const rt of ruleTypeCandidates) {
        for (const rn of nameCandidates) {
          for (const lw of lineWidthCandidates) {
            try {
              region = await api.pcb_PrimitiveRegion.create(layer, polygon, rt, rn, lw, primitiveLock);
              if (region) {
                usedLayer = layer;
                usedRuleTypes = rt;
                usedName = rn;
                usedLineWidth = lw;
                break outer;
              }
            } catch (error) {
              lastError = error;
            }
          }
        }
      }
    }
  }

  if (!region) {
    if (lastError) throw lastError;
    throw new Error('failed to create keepout region');
  }

  return {
    primitiveId: getPrimitiveId(region),
    layer: usedLayer,
    ruleTypes: Array.isArray(usedRuleTypes) ? usedRuleTypes : [],
    regionName: usedName || '',
    lineWidth: Number.isFinite(Number(usedLineWidth)) ? Number(usedLineWidth) : null,
    rect,
  };
}

async function deleteRegion(params: { primitiveId?: string; primitiveIds?: string[] }): Promise<any> {
  const api = anyEda();
  if (!api?.pcb_PrimitiveRegion?.delete) {
    throw new Error('current EDA does not support region delete');
  }
  const primitiveIds = parsePrimitiveIds(params);
  const ok = await api.pcb_PrimitiveRegion.delete(primitiveIds as any);
  return {
    deleted: Boolean(ok),
    primitiveIds: Array.isArray(primitiveIds) ? primitiveIds : [primitiveIds],
  };
}

async function createPourRect(params: {
  net: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  layer?: number;
  fillMethod?: string;
  preserveSilos?: boolean;
  pourName?: string;
  pourPriority?: number;
  lineWidth?: number;
  primitiveLock?: boolean;
}): Promise<any> {
  const api = anyEda();
  if (!api?.pcb_PrimitivePour?.create || !api?.pcb_MathPolygon?.createPolygon) {
    throw new Error('current EDA does not support pour create');
  }

  const net = String(params?.net || '').trim();
  if (!net) throw new Error('net is required');
  const rect = getRectParams(params);
  const requestedLayer = Number.isFinite(Number(params?.layer)) ? Number(params.layer) : 1;
  const fillMethod = String(params?.fillMethod || 'solid').trim().toLowerCase();
  const preserveSilos = params?.preserveSilos !== undefined ? Boolean(params.preserveSilos) : false;
  const pourName = String(params?.pourName || `POUR_${net}_${Date.now()}`);
  const pourPriority = Math.max(1, Math.floor(toFinite(params?.pourPriority, 1)));
  const lineWidth = Math.max(0, toFinite(params?.lineWidth, 8));
  const primitiveLock = params?.primitiveLock !== undefined ? Boolean(params.primitiveLock) : false;

  const layerCandidates = Array.from(new Set([requestedLayer, 1, 2].filter((item) => Number.isFinite(item))));
  const polygonCandidates = buildRectPolygonCandidates(rect);
  const fillMethodCandidates = Array.from(new Set([fillMethod, 'solid', undefined] as Array<any>));
  const preserveCandidates = Array.from(new Set([preserveSilos, false, true]));
  const nameCandidates = [pourName, undefined];
  const priorityCandidates = [pourPriority, undefined];
  const lineWidthCandidates = [lineWidth, undefined];

  let pour: any = undefined;
  let usedLayer = requestedLayer;
  let usedFillMethod: any = fillMethod;
  let usedPreserveSilos: any = preserveSilos;
  let usedName: any = pourName;
  let usedPriority: any = pourPriority;
  let usedLineWidth: any = lineWidth;
  let lastError: any = null;

  outer: for (const layer of layerCandidates) {
    for (const polygon of polygonCandidates) {
      for (const fm of fillMethodCandidates) {
        for (const ps of preserveCandidates) {
          for (const pn of nameCandidates) {
            for (const pp of priorityCandidates) {
              for (const lw of lineWidthCandidates) {
                try {
                  pour = await api.pcb_PrimitivePour.create(
                    net,
                    layer,
                    polygon,
                    fm,
                    ps,
                    pn,
                    pp,
                    lw,
                    primitiveLock,
                  );
                  if (pour) {
                    usedLayer = layer;
                    usedFillMethod = fm;
                    usedPreserveSilos = ps;
                    usedName = pn;
                    usedPriority = pp;
                    usedLineWidth = lw;
                    break outer;
                  }
                } catch (error) {
                  lastError = error;
                }
              }
            }
          }
        }
      }
    }
  }

  if (!pour) {
    if (lastError) throw lastError;
    throw new Error('failed to create pour');
  }

  return {
    primitiveId: getPrimitiveId(pour),
    net,
    layer: usedLayer,
    fillMethod: usedFillMethod || '',
    preserveSilos: Boolean(usedPreserveSilos),
    pourName: usedName || '',
    pourPriority: Number.isFinite(Number(usedPriority)) ? Number(usedPriority) : null,
    lineWidth: Number.isFinite(Number(usedLineWidth)) ? Number(usedLineWidth) : null,
    rect,
  };
}

async function deletePour(params: { primitiveId?: string; primitiveIds?: string[] }): Promise<any> {
  const api = anyEda();
  if (!api?.pcb_PrimitivePour?.delete) {
    throw new Error('current EDA does not support pour delete');
  }
  const primitiveIds = parsePrimitiveIds(params);
  const ok = await api.pcb_PrimitivePour.delete(primitiveIds as any);
  return {
    deleted: Boolean(ok),
    primitiveIds: Array.isArray(primitiveIds) ? primitiveIds : [primitiveIds],
  };
}

async function createDifferentialPair(params: { name: string; positiveNet: string; negativeNet: string }): Promise<any> {
  const api = anyEda();
  if (!api?.pcb_Drc?.createDifferentialPair) {
    throw new Error('current EDA does not support differential pair');
  }

  const name = String(params?.name || '').trim();
  const positiveNet = String(params?.positiveNet || '').trim();
  const negativeNet = String(params?.negativeNet || '').trim();
  if (!name || !positiveNet || !negativeNet) {
    throw new Error('name/positiveNet/negativeNet are required');
  }

  const ok = await api.pcb_Drc.createDifferentialPair(name, positiveNet, negativeNet);
  return { created: Boolean(ok), name, positiveNet, negativeNet };
}

async function deleteDifferentialPair(params: { name: string }): Promise<any> {
  const api = anyEda();
  if (!api?.pcb_Drc?.deleteDifferentialPair) {
    throw new Error('current EDA does not support differential pair');
  }
  const name = String(params?.name || '').trim();
  if (!name) throw new Error('name is required');
  const ok = await api.pcb_Drc.deleteDifferentialPair(name);
  return { deleted: Boolean(ok), name };
}

async function listDifferentialPairs(): Promise<any> {
  const api = anyEda();
  if (!api?.pcb_Drc?.getAllDifferentialPairs) {
    throw new Error('current EDA does not support differential pair');
  }
  const rows = await api.pcb_Drc.getAllDifferentialPairs();
  const pairs = Array.isArray(rows)
    ? rows.map((row: any) => ({
        name: String(row?.name || ''),
        positiveNet: String(row?.positiveNet || ''),
        negativeNet: String(row?.negativeNet || ''),
      }))
    : [];
  return { totalPairs: pairs.length, pairs };
}

async function createEqualLengthGroup(params: {
  name: string;
  nets: string[];
  color?: { r: number; g: number; b: number; alpha: number };
}): Promise<any> {
  const api = anyEda();
  if (!api?.pcb_Drc?.createEqualLengthNetGroup) {
    throw new Error('current EDA does not support equal-length group');
  }
  const name = String(params?.name || '').trim();
  const nets = Array.isArray(params?.nets)
    ? params.nets.map((item) => String(item || '').trim()).filter(Boolean)
    : [];
  if (!name || nets.length === 0) {
    throw new Error('name and nets are required');
  }
  const color = params?.color || { r: 255, g: 128, b: 0, alpha: 1 };
  const ok = await api.pcb_Drc.createEqualLengthNetGroup(name, nets, color);
  return { created: Boolean(ok), name, nets, color };
}

async function deleteEqualLengthGroup(params: { name: string }): Promise<any> {
  const api = anyEda();
  if (!api?.pcb_Drc?.deleteEqualLengthNetGroup) {
    throw new Error('current EDA does not support equal-length group');
  }
  const name = String(params?.name || '').trim();
  if (!name) throw new Error('name is required');
  const ok = await api.pcb_Drc.deleteEqualLengthNetGroup(name);
  return { deleted: Boolean(ok), name };
}

async function listEqualLengthGroups(): Promise<any> {
  const api = anyEda();
  if (!api?.pcb_Drc?.getAllEqualLengthNetGroups) {
    throw new Error('current EDA does not support equal-length group');
  }
  const rows = await api.pcb_Drc.getAllEqualLengthNetGroups();
  const groups = Array.isArray(rows)
    ? rows.map((row: any) => ({
        name: String(row?.name || ''),
        nets: Array.isArray(row?.nets) ? row.nets : [],
        color: row?.color || null,
      }))
    : [];
  return { totalGroups: groups.length, groups };
}

// ─── Board / Schematic / Cross-document commands ───

async function getBoardInfo(): Promise<any> {
  const api = anyEda();
  if (!api?.dmt_Board?.getCurrentBoardInfo) {
    throw new Error('current EDA does not support dmt_Board.getCurrentBoardInfo');
  }
  const info = await api.dmt_Board.getCurrentBoardInfo();
  return {
    name: String(info?.name || info?.title || ''),
    schematicUuid: String(info?.schematicUuid || info?.schUuid || info?.sch_uuid || ''),
    pcbUuid: String(info?.pcbUuid || info?.pcb_uuid || ''),
  };
}

async function openDocument(params: { uuid: string }): Promise<any> {
  const api = anyEda();
  if (!api?.dmt_EditorControl?.openDocument) {
    throw new Error('current EDA does not support dmt_EditorControl.openDocument');
  }
  const uuid = String(params?.uuid || '').trim();
  if (!uuid) throw new Error('uuid is required');
  await api.dmt_EditorControl.openDocument(uuid);
  // Wait for document to load
  await new Promise(r => setTimeout(r, 500));
  return { opened: uuid };
}

async function getSchematicState(): Promise<any> {
  const api = anyEda();
  if (!api?.sch_PrimitiveComponent?.getAll) {
    throw new Error('current EDA does not support sch_PrimitiveComponent.getAll');
  }

  // Read all components across all schematic pages
  const rows = await api.sch_PrimitiveComponent.getAll(undefined, true);
  const components = (Array.isArray(rows) ? rows : []).map((r: any) => ({
    primitiveId: r?.getState_PrimitiveId?.() || '',
    designator: r?.getState_Designator?.() || '',
    name: r?.getState_Name?.() || r?.getState_DisplayName?.() || '',
    value: r?.getState_Value?.() || '',
    component: {
      libraryUuid: r?.getState_LibraryUuid?.() || r?.getState_ComponentLibraryUuid?.() || '',
      uuid: r?.getState_Uuid?.() || r?.getState_ComponentUuid?.() || '',
    },
  })).filter((c: any) => c.primitiveId);

  // Read pins
  let pins: any[] = [];
  if (api?.sch_PrimitivePin?.getAll) {
    try {
      const pinRows = await api.sch_PrimitivePin.getAll();
      pins = (Array.isArray(pinRows) ? pinRows : []).map((p: any) => ({
        primitiveId: p?.getState_PrimitiveId?.() || '',
        pinNumber: p?.getState_PinNumber?.() || p?.getState_Number?.() || '',
        pinName: p?.getState_PinName?.() || p?.getState_Name?.() || '',
        net: p?.getState_Net?.() || p?.getState_NetName?.() || '',
        x: Number(p?.getState_X?.() ?? 0),
        y: Number(p?.getState_Y?.() ?? 0),
      })).filter((p: any) => p.primitiveId);
    } catch { /* ignore */ }
  }

  // Read wires
  let wires: any[] = [];
  if (api?.sch_PrimitiveWire?.getAll) {
    try {
      const wireRows = await api.sch_PrimitiveWire.getAll();
      wires = (Array.isArray(wireRows) ? wireRows : []).map((w: any) => ({
        primitiveId: w?.getState_PrimitiveId?.() || '',
        net: w?.getState_Net?.() || w?.getState_NetName?.() || '',
      })).filter((w: any) => w.primitiveId);
    } catch { /* ignore */ }
  }

  return { components, pins, wires };
}

async function getNetlist(params: { type?: string }): Promise<any> {
  const api = anyEda();
  if (!api?.sch_Netlist?.getNetlist) {
    throw new Error('current EDA does not support sch_Netlist.getNetlist');
  }
  const netlist = await api.sch_Netlist.getNetlist(params?.type);
  return { netlist: typeof netlist === 'string' ? netlist : JSON.stringify(netlist) };
}

async function runSchDrc(params: { strict?: boolean }): Promise<any> {
  const api = anyEda();
  if (!api?.sch_Drc?.check) {
    throw new Error('current EDA does not support sch_Drc.check');
  }
  const strict = params?.strict !== false;
  const result = await api.sch_Drc.check(strict, false);
  return { passed: Boolean(result) };
}

async function createPcbComponent(params: {
  component: { libraryUuid: string; uuid: string };
  layer: number;
  x: number;
  y: number;
  rotation?: number;
}): Promise<any> {
  const api = anyEda();
  if (!api?.pcb_PrimitiveComponent?.create) {
    throw new Error('current EDA does not support pcb_PrimitiveComponent.create');
  }
  const { component, layer, x, y, rotation } = params;
  if (!component?.libraryUuid || !component?.uuid) {
    throw new Error('component.libraryUuid and component.uuid are required');
  }
  const result = await api.pcb_PrimitiveComponent.create(
    { libraryUuid: component.libraryUuid, uuid: component.uuid },
    layer, x, y, rotation ?? 0, false,
  );
  const primitiveId = result?.getState_PrimitiveId?.() || result?.primitiveId || '';
  const designator = result?.getState_Designator?.() || result?.designator || '';
  return { primitiveId, designator };
}

// ─── Schematic primitive create actions (BP2861 原理图绘制) ───

async function schCreateComponent(params: {
  libraryUuid: string;
  uuid: string;
  x: number;
  y: number;
  rotation?: number;
  mirror?: boolean;
  locked?: boolean;
}): Promise<any> {
  const api = anyEda();
  if (!api?.sch_PrimitiveComponent?.create) {
    throw new Error('current EDA does not support sch_PrimitiveComponent.create');
  }
  const { libraryUuid, uuid, x, y, rotation = 0, mirror = false, locked = false } = params;
  const px = toFinite(x, 0);
  const py = toFinite(y, 0);
  const rot = toFinite(rotation, 0);
  const mir = Boolean(mirror);
  const candidates: Array<() => Promise<any>> = [
    () => api.sch_PrimitiveComponent.create({ libraryUuid, symbolUuid: uuid, x: px, y: py, rotation: rot, mirrored: mir }),
    () => api.sch_PrimitiveComponent.create({ libraryUuid, symbolUuid: uuid }, px, py, rot, mir, locked),
    () => api.sch_PrimitiveComponent.create(libraryUuid, uuid, px, py, rot, mir, locked),
    () => api.sch_PrimitiveComponent.create({ libraryUuid, uuid }, px, py, rot, mir, locked),
    () => api.sch_PrimitiveComponent.create(libraryUuid, uuid, px, py, rot, mir, locked),
  ];
  let lastErr: any = null;
  for (const fn of candidates) {
    try {
      const r = await fn();
      if (r) {
        return {
          primitiveId: r?.getState_PrimitiveId?.() || r?.primitiveId || String(r),
          libraryUuid,
          uuid,
          x: px,
          y: py,
        };
      }
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('sch_PrimitiveComponent.create returned nothing');
}

async function schCreateWire(params: {
  points: string;
  color?: string;
  lineWidth?: number;
}): Promise<any> {
  const api = anyEda();
  if (!api?.sch_PrimitiveWire?.create) {
    throw new Error('current EDA does not support sch_PrimitiveWire.create');
  }
  const { points, color = '#008800', lineWidth = 1 } = params;
  // 尝试多种 points 格式：JSON 数组、扁平逗号串、分号串
  const flat = (() => {
    try {
      const arr: Array<[number, number]> = JSON.parse(points);
      if (Array.isArray(arr)) {
        const flatList = arr.map((p) => `${p[0]},${p[1]}`).join(',');
        const semiList = arr.map((p) => `${p[0]},${p[1]}`).join(';');
        return [flatList, semiList];
      }
    } catch { /* ignore */ }
    return [];
  })();
  const candidates: Array<() => Promise<any>> = [
    () => api.sch_PrimitiveWire.create(points, color, lineWidth),
    ...flat.map((f) => () => api.sch_PrimitiveWire.create(f, color, lineWidth)),
    ...flat.map((f) => () => api.sch_PrimitiveWire.create(f)),
    () => api.sch_PrimitiveWire.create(points, color),
    () => api.sch_PrimitiveWire.create(points),
  ];
  let lastErr: any = null;
  for (const fn of candidates) {
    try {
      const r = await fn();
      if (r) {
        return { primitiveId: r?.getState_PrimitiveId?.() || r?.primitiveId || String(r), points };
      }
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('sch_PrimitiveWire.create returned nothing');
}

async function schCreateNetLabel(params: {
  net: string;
  x: number;
  y: number;
  orientation?: string;
  color?: string;
  fontSize?: number;
}): Promise<any> {
  const api = anyEda();
  const cls: any = api?.sch_PrimitiveNetLabel || api?.sch_PrimitiveNetFlag;
  if (!cls?.create) {
    throw new Error('current EDA does not support sch_PrimitiveNetLabel/NetFlag.create');
  }
  const { net, x, y, orientation = 'left', color = '#555555', fontSize = 24 } = params;
  const px = toFinite(x, 0);
  const py = toFinite(y, 0);
  const candidates: Array<() => Promise<any>> = [
    () => cls.create(net, px, py, orientation, color, fontSize),
    () => cls.create(net, px, py, orientation),
    () => cls.create(net, px, py),
  ];
  let lastErr: any = null;
  for (const fn of candidates) {
    try {
      const r = await fn();
      if (r) {
        return { primitiveId: r?.getState_PrimitiveId?.() || r?.primitiveId || String(r), net, x: px, y: py };
      }
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('sch netlabel create returned nothing');
}

async function schCreateJunction(params: { x: number; y: number }): Promise<any> {
  const api = anyEda();
  const cls: any = api?.sch_PrimitiveJunction;
  if (!cls?.create) {
    throw new Error('current EDA does not support sch_PrimitiveJunction.create');
  }
  const { x, y } = params;
  const px = toFinite(x, 0);
  const py = toFinite(y, 0);
  const candidates: Array<() => Promise<any>> = [
    () => cls.create(px, py),
    () => cls.create({ x: px, y: py }),
  ];
  let lastErr: any = null;
  for (const fn of candidates) {
    try {
      const r = await fn();
      if (r) {
        return { primitiveId: r?.getState_PrimitiveId?.() || r?.primitiveId || String(r), x: px, y: py };
      }
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('sch_PrimitiveJunction.create returned nothing');
}

// ─── 诊断 v22：穷举元件 create 签名，定位「数据不符合规范」根因 ───
async function schDiagnoseV22(params?: any): Promise<any> {
  const api: any = anyEda();
  const out: any = { marker: 'v22-0.1.46', comp: {}, wire: {}, netflag: {} };
  const sym = params?.uuid || '62c78370590f48209997e237adf33548'; // D1
  const rootLib = '0819f05c4eef4c71ace90d822a990e87';
  const libs = [rootLib, '', sym];
  const keys = ['symbolUuid', 'uuid'];
  const T = 3000;

  const withTimeout = (p: Promise<any>, label: string) =>
    Promise.race([
      p,
      new Promise((_, rej) => setTimeout(() => rej(new Error('TIMEOUT_' + T + 'ms')), T)),
    ]);

  const testCreate = async (arg1: any, label: string) => {
    try {
      const r: any = await withTimeout(api.sch_PrimitiveComponent.create(arg1, 300, 300, 0, false, false), label);
      out.comp[label] = { ok: !!r, res: r ? String(r).slice(0, 200) : 'null' };
    } catch (e: any) {
      out.comp[label] = { ok: false, error: e?.message || String(e) };
    }
  };
  const testCreateObj = async (obj: any, label: string) => {
    try {
      const r: any = await withTimeout(api.sch_PrimitiveComponent.create(obj), label);
      out.comp[label] = { ok: !!r, res: r ? String(r).slice(0, 200) : 'null' };
    } catch (e: any) {
      out.comp[label] = { ok: false, error: e?.message || String(e) };
    }
  };

  // 位置参数： (libraryUuid, symbolUuid/uuid, x, y, ...)
  for (const lib of libs) {
    for (const k of keys) {
      const obj: any = {}; obj[k] = sym;
      await testCreate(lib || undefined, `${k}|pos|lib=${lib.slice(0, 6)}`);
    }
  }
  // 对象参数： {libraryUuid, symbolUuid/uuid, x, y, rotation, mirrored}
  for (const lib of libs) {
    for (const k of keys) {
      const obj: any = { x: 300, y: 300, rotation: 0, mirrored: false };
      if (lib) obj.libraryUuid = lib;
      obj[k] = sym;
      await testCreateObj(obj, `${k}|obj|lib=${lib.slice(0, 6)}`);
    }
  }

  // 取符号后创建（fetch-then-create）：先 getSymbol 取完整符号定义，再 create
  let fetched: any = null;
  try {
    fetched = await withTimeout(api.sch_PrimitiveComponent.getSymbol(rootLib, sym), 'getSymbol');
  } catch (e: any) {
    out.comp['getSymbol|err'] = e?.message || String(e);
  }
  if (!fetched) {
    try {
      fetched = await withTimeout(api.lib_Symbol.get(rootLib, sym, 'online'), 'lib_Symbol.get');
    } catch (e: any) {
      out.comp['lib_Symbol.get|err'] = e?.message || String(e);
    }
  }
  if (fetched) {
    try {
      const r: any = await withTimeout(
        api.sch_PrimitiveComponent.create({ ...fetched, x: 300, y: 300, rotation: 0, mirrored: false }),
        'create|spread-obj',
      );
      out.comp['create|spread-obj'] = { ok: !!r, res: r ? String(r).slice(0, 200) : 'null' };
    } catch (e: any) {
      out.comp['create|spread-obj'] = { ok: false, error: e?.message || String(e) };
    }
    try {
      const r: any = await withTimeout(
        api.sch_PrimitiveComponent.create(fetched, 300, 300, 0, false, false),
        'create|spread-pos',
      );
      out.comp['create|spread-pos'] = { ok: !!r, res: r ? String(r).slice(0, 200) : 'null' };
    } catch (e: any) {
      out.comp['create|spread-pos'] = { ok: false, error: e?.message || String(e) };
    }
    out.comp['getSymbol|keys'] = Object.keys(fetched);
    out.comp['getSymbol|sample'] = JSON.stringify(fetched).slice(0, 600);
    if (fetched.symbolMainId) {
      try {
        const r: any = await withTimeout(
          api.sch_PrimitiveComponent.create({ libraryUuid: rootLib, symbolMainId: fetched.symbolMainId, x: 300, y: 300, rotation: 0, mirrored: false }),
          'create|symbolMainId',
        );
        out.comp['create|symbolMainId'] = { ok: !!r, res: r ? String(r).slice(0, 200) : 'null' };
      } catch (e: any) {
        out.comp['create|symbolMainId'] = { ok: false, error: e?.message || String(e) };
      }
    }
  }

  // 走线点格式
  const ptsArr = [[300, 300], [400, 300], [400, 400]];
  const formats: Record<string, string> = {
    jsonArr: JSON.stringify(ptsArr),
    flat: ptsArr.map((p) => p.join(',')).join(','),
    semi: ptsArr.map((p) => p.join(',')).join(';'),
    nested: JSON.stringify(ptsArr.map((p) => `(${p[0]},${p[1]})`)),
  };
  for (const [fmt, str] of Object.entries(formats)) {
    try {
      const r: any = await withTimeout(api.sch_PrimitiveWire.create(str, '#008800', 1), 'wire_' + fmt);
      out.wire[fmt] = { ok: !!r, res: r ? String(r).slice(0, 120) : 'null' };
    } catch (e: any) {
      out.wire[fmt] = { ok: false, error: e?.message || String(e) };
    }
  }
  for (const [fmt, str] of Object.entries(formats)) {
    try {
      const r: any = await withTimeout(api.sch_PrimitiveWire.create({ points: str, color: '#008800', lineWidth: 1 }), 'wire_obj_' + fmt);
      out.wire['obj_' + fmt] = { ok: !!r, res: r ? String(r).slice(0, 120) : 'null' };
    } catch (e: any) {
      out.wire['obj_' + fmt] = { ok: false, error: e?.message || String(e) };
    }
  }

  // NetFlag（离页网络标号）
  try {
    const r: any = await withTimeout(api.sch_PrimitiveComponent.createNetFlag('AC_L', 150, 555, 0, false, false), 'netflag');
    out.netflag.createNetFlag = { ok: !!r, res: r ? String(r).slice(0, 120) : 'null' };
  } catch (e: any) {
    out.netflag.createNetFlag = { ok: false, error: e?.message || String(e) };
  }

  return out;
}

// ─── 诊断 v23：用 lib_* API 取符号（含图形/定义），验证 create 能否 inline 放置 ───
async function schDiagnoseV23(params?: any): Promise<any> {
  const api: any = anyEda();
  const out: any = { marker: 'v23-0.1.47', fetches: {}, libProbe: {}, createAttempts: [] };
  const T = 8000;
  const wt = (p: Promise<any>, label: string) =>
    Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout:' + label)), T))]);
  const safeStr = (v: any) => {
    try { return JSON.stringify(v); } catch { try { return String(v); } catch { return '[unserializable]'; } }
  };
  const sym = params?.uuid || '62c78370590f48209997e237adf33548'; // D1
  const lib = params?.libraryUuid || BP2861_LIB_UUID;

  // 当前文档源（学习 LIB~ 组件编码格式）
  try {
    const src: any = await wt(api.sys_FileManager.getDocumentSource(), 'getsrc');
    out.docSourceLen = src ? String(src).length : 0;
    out.docSourceHead = safeStr(String(src).slice(0, 600));
  } catch (e: any) { out.docSourceErr = e?.message || String(e); }

  // lib_ 命名空间方法枚举
  for (const n of ['lib_Symbol', 'lib_Component', 'lib_Device', 'lib_Library']) {
    const o = api[n];
    out.libProbe[n] = o ? Object.getOwnPropertyNames(o).filter((x: string) => typeof o[x] === 'function').slice(0, 50) : 'UNDEFINED';
  }

  // 取符号（proxy 对象不进返回值，仅存本地用于后续 create）
  const fetched: any = {};
  const doFetch = async (tag: string, fn: () => Promise<any>) => {
    try {
      const r: any = await wt(fn(), tag);
      fetched[tag] = r;
      out.fetches[tag] = {
        ok: true, type: typeof r, isArr: Array.isArray(r),
        len: Array.isArray(r) ? r.length : undefined,
        keys: r && typeof r === 'object' && !Array.isArray(r) ? Object.keys(r).slice(0, 30) : undefined,
        sample: safeStr(r).slice(0, 1000),
      };
    } catch (e: any) { out.fetches[tag] = { ok: false, error: e?.message || String(e) }; }
  };
  if (api.lib_Library?.getByUuid) await doFetch('lib_Library.getByUuid', () => api.lib_Library.getByUuid(lib));
  if (api.lib_Symbol?.getByUuid) await doFetch('lib_Symbol.getByUuid', () => api.lib_Symbol.getByUuid(sym));
  if (api.lib_Symbol?.get) {
    await doFetch('lib_Symbol.get(sym,lib)', () => api.lib_Symbol.get(sym, lib));
    await doFetch('lib_Symbol.get(lib,sym)', () => api.lib_Symbol.get(lib, sym));
  }
  if (api.lib_Component?.getByUuid) await doFetch('lib_Component.getByUuid', () => api.lib_Component.getByUuid(sym));
  if (api.lib_Device?.getByUuid) await doFetch('lib_Device.getByUuid', () => api.lib_Device.getByUuid(sym));

  // 用取到的符号对象尝试 create（多种入参形态）
  for (const [tag, obj] of Object.entries(fetched)) {
    if (!obj) continue;
    const forms: Array<[string, () => Promise<any>]> = [
      ['create|obj', () => api.sch_PrimitiveComponent.create(obj, 300, 300, 0, false, false)],
      ['create|spread', () => api.sch_PrimitiveComponent.create({ ...obj, x: 300, y: 300, rotation: 0, mirrored: false })],
      ['create|spread+lib', () => api.sch_PrimitiveComponent.create({ ...obj, libraryUuid: lib, symbolUuid: sym, x: 300, y: 300 })],
    ];
    for (const [ftag, fn] of forms) {
      try {
        const r: any = await wt(fn(), ftag);
        out.createAttempts.push({ from: tag, form: ftag, ok: true, id: safeStr(r).slice(0, 160) });
      } catch (e: any) { out.createAttempts.push({ from: tag, form: ftag, ok: false, error: e?.message || String(e) }); }
    }
  }
  return out;
}

// ─── BP2861 原理图一次性绘制（重画；复用已验证几何，避免"整图灌源"不确定性） ───
// 数据来自 tmp_relayout.ps1（已通过 bridge-check 0/0）。
// 元件坐标 = 元件插入点；走线点 = 多边形顶点；AC 为 off-sheet 网络标号。

// 公共库根 uuid（与 CLI --lib 一致）
const BP2861_LIB_UUID = '0819f05c4eef4c71ace90d822a990e87';

const BP2861_PARTS: Array<[string, string, number, number]> = [
  ['D1',  '62c78370590f48209997e237adf33548', 180, 560], // 整流桥
  ['C1',  '0d42c8d3948849ea8232cf767c4484c4', 330, 670], //  bulk 电容 47uF
  ['R5',  'c7281c9cdbbe450db427b86e03926377', 260, 650], //  HV 启动 300k
  ['U1',  '38f8986522414cc7b1f6d0dfecadf712', 440, 620], //  BP2861XJ
  ['R1',  '823f6821cbb04f2a9d3c9fa0c262c994', 520, 720], //  CS 取样 220m
  ['L1',  'ef294fe144674b99a42acc44e3f86ded', 620, 590], //  电感 1mH
  ['D2',  '590c967f6e1b4c1b83917b05751b5999', 620, 460], //  续流二极管 M7
  ['R3',  'eff3a61a6b7b46eba9491f440f28f0e8', 760, 590], //  ROVP 上 200k
  ['R4',  '1115b8f19e43425ea6b6b953cedebe63', 760, 720], //  ROVP 下 4.3k
  ['LED1','83e7d83ce7274fd39a824b21f1b14da7', 820, 640], //  36W LED 负载
];

// 每条走线 = [net, [[x,y],...]]
const BP2861_NETS: Array<[string, Array<[number, number]>]> = [
  // GND
  ['GND',  [[210, 565], [210, 790], [800, 790], [800, 640]]],
  ['GND',  [[350, 670], [350, 790]]],
  ['GND',  [[395, 635], [395, 790]]],
  ['GND',  [[540, 720], [540, 790]]],
  ['GND',  [[780, 720], [780, 790]]],
  // VBUS+
  ['VBUS+',[[210, 555], [230, 555], [230, 670], [310, 670]]],
  ['VBUS+',[[240, 650], [230, 650]]],
  // HV
  ['HV',   [[395, 605], [280, 605], [280, 650]]],
  // ROVP
  ['ROVP', [[395, 625], [780, 625], [780, 590]]],
  ['ROVP', [[740, 720], [740, 625]]],
  // DRAIN
  ['DRAIN',[[600, 460], [540, 460], [540, 615], [485, 615]]],
  ['DRAIN',[[485, 605], [540, 605]]],
  ['DRAIN',[[600, 590], [540, 590]]],
  // VOUT
  ['VOUT', [[640, 460], [690, 460], [690, 590], [640, 590], [690, 590], [840, 590], [840, 640]]],
  // CS
  ['CS',   [[485, 635], [500, 635], [500, 720]]],
];

// AC 市电输入（off-sheet 网络标号，位于 D1 左侧）
const BP2861_AC: Array<[string, [number, number]]> = [
  ['AC_L', [150, 555]],
  ['AC_N', [150, 565]],
];

// ─── 诊断 v24：穷举 sch_PrimitiveComponent 放置类方法，找到可用签名后整图绘制 ───
async function schDiagnoseV24(params?: any): Promise<any> {
  const api: any = anyEda();
  const out: any = { marker: 'v24-0.1.49', ts: Date.now(), stage: 'start' };
  const V24_OUT = `${BRIDGE_DIR}\\sch_v24_output.json`;
  const save = async () => { try { await writeTextFile(V24_OUT, JSON.stringify(out, null, 2)); } catch { /* ignore */ } };
  await save(); // 立即落盘确认运行（即使被 60s 限制杀掉也能确认已加载新版本）
  const T = 4000;
  const wt = (p: Promise<any>, tag: string) =>
    Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout:' + tag)), T))]);
  const safeId = (r: any) => {
    try {
      return String(
        r?.getState_PrimitiveId?.() || r?.primitiveId ||
        (r && typeof r === 'object' ? Object.keys(r).slice(0, 6).join(',') : r),
      ).slice(0, 80);
    } catch { return '[?]'; }
  };
  const fnNames = (cls: any): string[] => {
    if (!cls || typeof cls !== 'object') return [];
    const set = new Set<string>();
    let c = cls; let d = 0;
    while (c && d < 5) {
      for (const n of Object.getOwnPropertyNames(c)) {
        if (n === 'constructor' || n === 'prototype') continue;
        try { if (typeof c[n] === 'function') set.add(n); } catch { /* ignore */ }
      }
      c = Object.getPrototypeOf(c); d++;
    }
    return [...set].sort();
  };

  const cls: any = api?.sch_PrimitiveComponent;
  if (!cls) { out.error = 'no sch_PrimitiveComponent'; await save(); return out; }

  const allMethods = fnNames(cls);
  out.allMethodCount = allMethods.length;
  out.placementMethods = allMethods.filter((n) =>
    /place|add|import|register|attach|insert|Cbb|Symbol|create|load|fetch/i.test(n));
  await save(); // 枚举完成即落盘，避免 relay 超时丢失

  // 在第一个已验证元件（DB1 整流桥）上穷举放置方法
  const [pDesg, pUuid, pX, pY] = BP2861_PARTS[0];
  const libUuid = BP2861_LIB_UUID;
  const buildArgs = (idx: number, uuid: string, x: number, y: number): any[] => {
    switch (idx) {
      case 0: return [libUuid, uuid, x, y, 0, false, false];
      case 1: return [libUuid, uuid, x, y];
      case 2: return [{ libraryUuid: libUuid, symbolUuid: uuid, x, y }];
      case 3: return [uuid, x, y];
      default: return [libUuid, uuid, x, y];
    }
  };

  out.probe = [];
  let placement: { method: string; pattern: number } | null = null;
  for (const m of out.placementMethods) {
    const f = cls[m];
    if (typeof f !== 'function') continue;
    for (let pi = 0; pi < 4; pi++) {
      try {
        const r = await wt(f.apply(cls, buildArgs(pi, pUuid, pX, pY)), `${m}#${pi}`);
        out.probe.push({ method: m, pattern: pi, ok: true, id: safeId(r) });
        if (!placement) placement = { method: m, pattern: pi };
        break;
      } catch (e: any) {
        out.probe.push({ method: m, pattern: pi, ok: false, error: (e?.message || String(e)).slice(0, 110) });
      }
    }
    if (placement) break;
    await save(); // 每个方法探测完即落盘
  }
  out.placement = placement;
  await save();

  if (!placement) {
    out.conclusion = 'NO_WORKING_PLACEMENT_METHOD';
    await save();
    return out;
  }

  // ── 找到放置方法：清空并整图绘制 ──
  const draw: any = { components: [], wires: [], labels: [], errors: [] };
  try { draw.cleared = await schClearAll(); } catch (e: any) { draw.errors.push('clear:' + (e?.message || String(e))); }

  const placeOne = (uuid: string, x: number, y: number) =>
    (cls[placement!.method] as Function).apply(cls, buildArgs(placement!.pattern, uuid, x, y));

  for (const [desg, uuid, x, y] of BP2861_PARTS) {
    try {
      const r = await wt(placeOne(uuid, x, y), 'place_' + desg);
      draw.components.push({ desg, ok: true, id: safeId(r) });
    } catch (e: any) {
      draw.errors.push(`component ${desg}: ` + (e?.message || String(e)));
    }
    await save();
  }

  // 走线：v22 验证必须传对象点 {x,y}
  for (const [net, pts] of BP2861_NETS) {
    try {
      const r = await wt(
        api.sch_PrimitiveWire.create({ points: pts.map(([x, y]) => ({ x, y })), color: '#008800', lineWidth: 1 }),
        'wire_' + net,
      );
      draw.wires.push({ net, ok: true, id: safeId(r) });
    } catch (e: any) {
      draw.errors.push(`wire ${net}: ` + (e?.message || String(e)));
    }
    await save();
  }

  // 网络标号（离页 AC 输入）：先 NetLabel 再 NetFlag 兜底
  for (const [net, xy] of BP2861_AC) {
    let placed = false;
    try {
      if (api?.sch_PrimitiveNetLabel?.create) {
        const r = await wt(api.sch_PrimitiveNetLabel.create(net, xy[0], xy[1]), 'nl_' + net);
        draw.labels.push({ net, ok: true, via: 'NetLabel', id: safeId(r) });
        placed = true;
      }
    } catch (e: any) { draw.errors.push(`netlabel ${net}: ` + (e?.message || String(e))); }
    if (!placed) {
      try {
        if (api?.sch_PrimitiveComponent?.createNetFlag) {
          const r = await wt(api.sch_PrimitiveComponent.createNetFlag(net, xy[0], xy[1], 0, false, false), 'nf_' + net);
          draw.labels.push({ net, ok: true, via: 'NetFlag', id: safeId(r) });
        }
      } catch (e: any) { draw.errors.push(`netflag ${net}: ` + (e?.message || String(e))); }
    }
    await save();
  }

  try { draw.drc = await runSchDrc({ strict: false }); } catch (e: any) { draw.errors.push('drc:' + (e?.message || String(e))); }

  try {
    const comps = await wt(api.sch_PrimitiveComponent.getAll(undefined, true), 'count');
    draw.componentCount = Array.isArray(comps) ? comps.length : -1;
    const wires = await wt(api.sch_PrimitiveWire.getAll(undefined, true), 'wcount');
    draw.wireCount = Array.isArray(wires) ? wires.length : -1;
  } catch (e: any) { draw.countError = e?.message || String(e); }

  out.draw = draw;
  out.conclusion = 'PLACED_VIA_' + placement.method;
  await save();
  return out;
}

async function schDrawBp2861(params?: { clear?: boolean; libUuid?: string }): Promise<any> {
  const api = anyEda();
  const libUuid = params?.libUuid || BP2861_LIB_UUID;
  const clear = params?.clear !== false; // 默认先清空当前页

  const report: any = { ok: true, components: [], wires: [], labels: [], errors: [] };

  if (clear) {
    try {
      const cleared = await schClearAll();
      report.cleared = cleared;
    } catch (e: any) {
      report.errors.push('clear: ' + (e?.message || String(e)));
    }
  }

  // 1) 放置 10 个元件
  for (const [designator, uuid, x, y] of BP2861_PARTS) {
    try {
      const r = await schCreateComponent({ libraryUuid: libUuid, uuid, x, y, rotation: 0 });
      // 尽量设置位号（部分 EDA 版本支持 setState_Designator）
      try {
        const comp: any = r;
        if (comp?.setState_Designator) comp.setState_Designator(designator);
      } catch { /* 位号保留自动值，不致命 */ }
      report.components.push({ designator, ...r });
    } catch (e: any) {
      report.errors.push(`component ${designator}: ` + (e?.message || String(e)));
    }
  }

  // 2) 绘制走线
  for (const [net, pts] of BP2861_NETS) {
    const points = JSON.stringify(pts);
    try {
      const r = await schCreateWire({ points, color: '#008800', lineWidth: 1 });
      report.wires.push({ net, ...r });
    } catch (e: any) {
      report.errors.push(`wire ${net}: ` + (e?.message || String(e)));
    }
  }

  // 3) AC 市电输入（离页网络标号 / NetFlag）
  for (const [net, xy] of BP2861_AC) {
    try {
      let r: any = null;
      if (api?.sch_PrimitiveComponent?.createNetFlag) {
        r = await api.sch_PrimitiveComponent.createNetFlag(net, xy[0], xy[1], 0, false, false);
      }
      if (!r && api?.sch_PrimitiveNetLabel?.create) {
        r = await api.sch_PrimitiveNetLabel.create(net, xy[0], xy[1]);
      }
      if (!r) throw new Error('no netflag/netlabel API available');
      report.labels.push({ net, primitiveId: r?.getState_PrimitiveId?.() || r?.primitiveId || String(r) });
    } catch (e: any) {
      report.errors.push(`ac ${net}: ` + (e?.message || String(e)));
    }
  }

  // 4) 跑一次 ERC 作为自检
  try {
    report.drc = await runSchDrc({ strict: false });
  } catch (e: any) {
    report.errors.push('drc: ' + (e?.message || String(e)));
  }

  report.ok = report.errors.length === 0;
  return report;
}

async function schClearAll(): Promise<any> {
  const api = anyEda();
  const deleted: Record<string, number> = { wires: 0, netlabels: 0, junctions: 0, components: 0 };
  const targets: Array<[string, string]> = [
    ['wires', 'sch_PrimitiveWire'],
    ['netlabels', 'sch_PrimitiveNetLabel'],
    ['junctions', 'sch_PrimitiveJunction'],
    ['components', 'sch_PrimitiveComponent'],
  ];
  for (const [name, clsName] of targets) {
    try {
      const cls: any = (api as any)?.[clsName];
      if (!cls?.getAll || !cls?.delete) continue;
      const rows = await cls.getAll(undefined, true);
      const ids = (Array.isArray(rows) ? rows : [])
        .map((r: any) => getPrimitiveId(r))
        .filter(Boolean);
      if (ids.length) {
        await cls.delete(ids);
        deleted[name] = ids.length;
      }
    } catch {
      // ignore per-class errors
    }
  }
  return deleted;
}

async function schDiagnose(params: { uuids?: string[] } = {}): Promise<any> {
  const api: any = anyEda();
  const out: any = {};
  const keys = api ? Object.keys(api) : [];
  const schKeys = keys.filter((k) => /sch/i.test(k));
  out.schNamespaces = schKeys;
  const fnNames = (cls: any) => {
    if (!cls) return [];
    const set = new Set<string>();
    let c = cls;
    let d = 0;
    while (c && d < 4) {
      for (const n of Object.getOwnPropertyNames(c)) {
        if (n === 'constructor' || n === 'prototype') continue;
        try { if (typeof c[n] === 'function') set.add(n); } catch { /* ignore */ }
      }
      c = Object.getPrototypeOf(c);
      d++;
    }
    return [...set].sort();
  };
  out.componentMethods = fnNames(api?.sch_PrimitiveComponent);
  out.wireMethods = fnNames(api?.sch_PrimitiveWire);
  out.textMethods = fnNames(api?.sch_PrimitiveText);
  out.busMethods = fnNames(api?.sch_PrimitiveBus);
  out.documentMethods = fnNames(api?.sch_Document);
  out.netMethods = fnNames(api?.sch_Net);
  // scan all sch classes for netlabel/flag/junction/port related methods
  out.netRelated = {};
  for (const k of schKeys) {
    const m = fnNames((api as any)[k]).filter((n) =>
      /NetLabel|NetFlag|Junction|Flag|Label|Port|Power|Ground|ShortCircuit/i.test(n),
    );
    if (m.length) out.netRelated[k] = m;
  }
  // dump create source signatures (most valuable)
  const sig = (cls: any, name: string) => {
    try {
      const f = cls?.[name] || cls?.prototype?.[name];
      if (!f) return null;
      const s = String(f);
      return { length: f.length, src: s.length > 400 ? s.slice(0, 400) : s };
    } catch (e: any) {
      return { error: e?.message || String(e) };
    }
  };
  out.createSig = {
    component: sig(api?.sch_PrimitiveComponent, 'create'),
    wire: sig(api?.sch_PrimitiveWire, 'create'),
    text: sig(api?.sch_PrimitiveText, 'create'),
    document: sig(api?.sch_Document, 'create'),
  };
  out.attempts = [];
  const timeout = (ms: number, tag: string) =>
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout:' + tag)), ms));
  const u = (params.uuids || []).filter(Boolean);
  if (u.length >= 1) {
    const sources = [
      { libraryUuid: u[0], uuid: u[1] || u[0] },
      { uuid: u[1] || u[0], libraryUuid: u[0] },
      { libraryUuid: u[0], symbolUuid: u[1] || u[0] },
      { uuid: u[0] },
    ];
    for (const src of sources) {
      try {
        const r = await Promise.race([
          api.sch_PrimitiveComponent.create(src, 300, 300, 0, false, false),
          timeout(8000, 'create'),
        ]);
        out.attempts.push({ src, ok: true, id: r?.getState_PrimitiveId?.() || String(r) });
      } catch (e: any) {
        out.attempts.push({ src, ok: false, error: e?.message || String(e) });
      }
    }
  }
  return out;
}

async function schDiagnoseV2(params: {
  libEntry?: string;
  netLabelText?: string;
  netLabelX?: number;
  netLabelY?: number;
} = {}): Promise<any> {
  const api: any = anyEda();
  const out: any = {};
  const fnNames = (cls: any) => {
    if (!cls) return [];
    const set = new Set<string>();
    let c = cls;
    let d = 0;
    while (c && d < 4) {
      for (const n of Object.getOwnPropertyNames(c)) {
        if (n === 'constructor' || n === 'prototype') continue;
        try { if (typeof c[n] === 'function') set.add(n); } catch { /* ignore */ }
      }
      c = Object.getPrototypeOf(c);
      d++;
    }
    return [...set].sort();
  };
  const sig = (cls: any, name: string) => {
    try {
      const f = cls?.[name] || cls?.prototype?.[name];
      if (!f) return null;
      const s = String(f);
      return { length: f.length, src: s.length > 300 ? s.slice(0, 300) : s };
    } catch (e: any) { return { error: e?.message || String(e) }; }
  };
  out.dmt_Schematic = fnNames(api?.dmt_Schematic);
  out.sch_Utils = fnNames(api?.sch_Utils);
  out.attributeMethods = fnNames(api?.sch_PrimitiveAttribute);
  out.createNetLabelSig = sig(api?.sch_PrimitiveAttribute, 'createNetLabel');
  out.createNetFlagSig = sig(api?.sch_PrimitiveComponent, 'createNetFlag');
  out.createNetPortSig = sig(api?.sch_PrimitiveComponent, 'createNetPort');

  const timeout = (ms: number, tag: string) =>
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout:' + tag)), ms));

  // ---- component source schema probing ----
  out.componentProbe = [];
  const entry = params.libEntry || '';
  const gge = entry.match(/gge[a-f0-9]+/);
  const hex32 = entry.match(/[0-9a-f]{32}/g) || [];
  const libUuid = gge ? gge[0] : '';
  const symUuid = hex32[0] || '';
  const footUuid = hex32[1] || '';
  const symStart = entry.indexOf('#@$');
  const symData = symStart >= 0 ? entry.slice(symStart) : '';
  const primitives = symData ? symData.split('#@$').filter(Boolean) : [];
  out.parsed = { libUuid, symUuid, footUuid, primCount: primitives.length };
  const newUuid = () => 'u' + Math.random().toString(16).slice(2, 10) + Date.now().toString(16);
  const candidates: any[] = [
    { uuid: symUuid, libraryUuid: libUuid, convertFlag: 0, head: { uuid: symUuid }, canvas: 'CA~200~200~#FFFFFF~yes~#CCCCCC~5~200~200~line~5~pixel~5~0~0', shape: primitives, tail: {} },
    { uuid: newUuid(), libraryUuid: libUuid, convertFlag: 0, head: { uuid: newUuid() }, canvas: 'CA~200~200~#FFFFFF~yes~#CCCCCC~5~200~200~line~5~pixel~5~0~0', shape: primitives, tail: {} },
    { libraryUuid: libUuid, uuid: symUuid, convertFlag: 0, shape: primitives, package: 'Fuse', nameAlias: 'Fuse 1A' },
    { uuid: symUuid, libraryUuid: libUuid, convertFlag: 0, shape: primitives },
    { dataStr: entry },
  ];
  if (api?.sch_PrimitiveComponent?.create && candidates.length) {
    for (let i = 0; i < candidates.length; i++) {
      try {
        const r = await Promise.race([
          api.sch_PrimitiveComponent.create(candidates[i], 300, 300, 0, false, false),
          timeout(8000, 'c' + i),
        ]);
        out.componentProbe.push({ i, ok: true, id: r?.getState_PrimitiveId?.() || String(r) });
      } catch (e: any) {
        out.componentProbe.push({ i, ok: false, error: e?.message || String(e) });
      }
    }
  }

  // ---- net label probe ----
  out.netLabelProbe = [];
  const nl = params.netLabelText || 'TEST';
  const nx = toFinite(params.netLabelX, 300);
  const ny = toFinite(params.netLabelY, 200);
  if (api?.sch_PrimitiveAttribute?.createNetLabel) {
    const nlCands: Array<() => Promise<any>> = [
      () => api.sch_PrimitiveAttribute.createNetLabel(nl, nx, ny, 0, '#000000', 9),
      () => api.sch_PrimitiveAttribute.createNetLabel(nl, nx, ny),
      () => api.sch_PrimitiveAttribute.createNetLabel({ net: nl, x: nx, y: ny }),
    ];
    for (let i = 0; i < nlCands.length; i++) {
      try {
        const r = await Promise.race([nlCands[i](), timeout(8000, 'nl' + i)]);
        out.netLabelProbe.push({ i, ok: true, id: r?.getState_PrimitiveId?.() || String(r) });
      } catch (e: any) {
        out.netLabelProbe.push({ i, ok: false, error: e?.message || String(e) });
      }
    }
  }

  // ---- net flag probe (power/ground) ----
  out.netFlagProbe = [];
  if (api?.sch_PrimitiveComponent?.createNetFlag) {
    const pw = api.sch_PrimitiveComponent.netFlagComponentUuid_Power;
    const flCands: Array<() => Promise<any>> = [
      () => api.sch_PrimitiveComponent.createNetFlag(pw, 200, 200, 0, false, false),
      () => api.sch_PrimitiveComponent.createNetFlag(pw, 200, 200),
    ];
    for (let i = 0; i < flCands.length; i++) {
      try {
        const r = await Promise.race([flCands[i](), timeout(8000, 'fl' + i)]);
        out.netFlagProbe.push({ i, ok: true, id: r?.getState_PrimitiveId?.() || String(r) });
      } catch (e: any) {
        out.netFlagProbe.push({ i, ok: false, error: e?.message || String(e) });
      }
    }
  }
  return out;
}

async function schDiagnoseV3(params: { libEntry?: string } = {}): Promise<any> {
  const api: any = anyEda();
  const out: any = {};
  const timeout = (ms: number, tag: string) =>
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout:' + tag)), ms));
  const sig = (cls: any, name: string) => {
    try {
      const f = cls?.[name] || cls?.prototype?.[name];
      if (!f) return null;
      const s = String(f);
      return { length: f.length, src: s.length > 200 ? s.slice(0, 200) : s };
    } catch (e: any) { return { error: e?.message || String(e) }; }
  };
  const entry = params.libEntry || '';
  const gge = entry.match(/gge[a-f0-9]+/);
  const hex32 = entry.match(/[0-9a-f]{32}/g) || [];
  const libUuid = gge ? gge[0] : '';
  const symUuid = hex32[0] || '';
  out.uuids = { libUuid, symUuid };

  // getComponentDetail: try both arg orders
  out.detail = {};
  if (api?.sch_PrimitiveComponent?.getComponentDetail) {
    for (const [a, b, tag] of [
      [libUuid, symUuid, 'lib_uuid'],
      [symUuid, libUuid, 'uuid_lib'],
    ]) {
      try {
        const d = await Promise.race([
          api.sch_PrimitiveComponent.getComponentDetail(a, b),
          timeout(10000, 'detail_' + tag),
        ]);
        out.detail[tag] = d;
      } catch (e: any) {
        out.detail[tag + '_err'] = e?.message || String(e);
      }
    }
  }

  // if any detail returned, try create with it
  out.detailCreate = [];
  const detailSrc = out.detail?.lib_uuid || out.detail?.uuid_lib;
  if (detailSrc && api?.sch_PrimitiveComponent?.create) {
    const srcs = [detailSrc, { ...detailSrc, uuid: 'u' + Math.random().toString(16).slice(2, 10) }];
    for (let i = 0; i < srcs.length; i++) {
      try {
        const r = await Promise.race([
          api.sch_PrimitiveComponent.create(srcs[i], 300, 300, 0, false, false),
          timeout(8000, 'dc' + i),
        ]);
        out.detailCreate.push({ i, ok: true, id: r?.getState_PrimitiveId?.() || String(r) });
      } catch (e: any) {
        out.detailCreate.push({ i, ok: false, error: e?.message || String(e) });
      }
    }
  }

  out.createCbbSymbolSig = sig(api?.sch_PrimitiveComponent, 'createCbbSymbol');
  out.placeSymbolWithMouseSig = sig(api?.sch_PrimitiveComponent, 'placeSymbolWithMouse');
  return out;
}

async function schDiagnoseV4(_params: any = {}): Promise<any> {
  const api: any = anyEda();
  const out: any = {};
  const keys = Object.keys(api || {});
  const fnNames = (cls: any) => {
    if (!cls || typeof cls !== 'object') return [];
    const set = new Set<string>();
    let c = cls;
    let d = 0;
    while (c && d < 5) {
      for (const n of Object.getOwnPropertyNames(c)) {
        if (n === 'constructor' || n === 'prototype') continue;
        try { if (typeof c[n] === 'function') set.add(n); } catch { /* ignore */ }
      }
      c = Object.getPrototypeOf(c);
      d++;
    }
    return [...set].sort();
  };
  out.topLevelKeys = keys.filter((k) =>
    /ymbol|ibrary|evice|omponent|chematic|ocument|roject/i.test(k),
  );
  out.relevantNamespaces = {};
  for (const k of keys) {
    if (/ymbol|ibrary|evice|omponent|chematic|ocument|roject/i.test(k)) {
      const m = fnNames((api as any)[k]).filter((n) =>
        /ymbol|ibrary|mport|dd|evice|omponent|chematic|ocument|roject|load|insert|create|register|fetch|search|get/i.test(n),
      );
      if (m.length) out.relevantNamespaces[k] = m;
    }
  }
  // also scan every namespace for addSymbol/importSymbol/registerSymbol etc.
  out.symbolLoaders = {};
  for (const k of keys) {
    const m = fnNames((api as any)[k]).filter((n) =>
      /addSymbol|importSymbol|registerSymbol|addDevice|importDevice|addComponent|loadSymbol|fetchSymbol|searchSymbol/i.test(n),
    );
    if (m.length) out.symbolLoaders[k] = m;
  }
  return out;
}

async function schDiagnoseV5(params: { libEntry?: string } = {}): Promise<any> {
  const api: any = anyEda();
  const out: any = {};
  const timeout = (ms: number, tag: string) =>
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout:' + tag)), ms));
  const dump = (cls: any, name: string) => {
    try {
      const f = cls?.[name] || cls?.prototype?.[name];
      if (!f) return null;
      const s = String(f);
      return { length: f.length, src: s.length > 300 ? s.slice(0, 300) : s };
    } catch (e: any) { return { error: e?.message || String(e) }; }
  };
  out.libSymbolCreateSig = dump(api?.lib_Symbol, 'create');
  out.libSymbolGetSig = dump(api?.lib_Symbol, 'get');
  out.libDeviceGetSig = dump(api?.lib_Device, 'get');

  const entry = params.libEntry || '';
  const gge = entry.match(/gge[a-f0-9]+/);
  const hex32 = entry.match(/[0-9a-f]{32}/g) || [];
  const libraryUuid = gge ? gge[0] : '';
  const symbolUuid = hex32[0] || '';
  out.uuids = { libraryUuid, symbolUuid };

  // 1) try lib_Symbol.get (read existing symbol from project lib)
  out.getSymbol = {};
  if (api?.lib_Symbol?.get) {
    for (const [a, b, tag] of [
      [libraryUuid, symbolUuid, 'lib_uuid'],
      [symbolUuid, libraryUuid, 'uuid_lib'],
    ]) {
      try {
        const d = await Promise.race([api.lib_Symbol.get(a, b), timeout(10000, 'get_' + tag)]);
        out.getSymbol[tag] = d;
      } catch (e: any) { out.getSymbol[tag + '_err'] = e?.message || String(e); }
    }
  }

  // 2) parse embedded primitives
  const symStart = entry.indexOf('#@$');
  const symData = symStart >= 0 ? entry.slice(symStart) : '';
  const primitives = symData ? symData.split('#@$').filter(Boolean) : [];
  out.primCount = primitives.length;

  // 3) try lib_Symbol.create to register symbol into project lib
  out.symbolCreate = [];
  const candidates: any[] = [
    { libraryUuid, uuid: symbolUuid, convertFlag: 0, head: { uuid: symbolUuid }, canvas: 'CA~200~200~#FFFFFF~yes~#CCCCCC~5~200~200~line~5~pixel~5~0~0', shape: primitives, tail: {} },
    { libraryUuid, uuid: symbolUuid, shape: primitives },
    { uuid: symbolUuid, head: {}, canvas: 'CA~200~200~#FFFFFF~yes~#CCCCCC~5~200~200~line~5~pixel~5~0~0', shape: primitives, tail: {} },
  ];
  if (api?.lib_Symbol?.create) {
    for (let i = 0; i < candidates.length; i++) {
      try {
        const r = await Promise.race([api.lib_Symbol.create(candidates[i]), timeout(8000, 'sc' + i)]);
        out.symbolCreate.push({ i, ok: true, result: String(r) });
        // immediately try component create with registered uuid
        try {
          const c = await Promise.race([
            api.sch_PrimitiveComponent.create({ libraryUuid, uuid: symbolUuid }, 300, 300, 0, false, false),
            timeout(8000, 'cc' + i),
          ]);
          out.symbolCreate.push({ i, componentOk: true, id: c?.getState_PrimitiveId?.() || String(c) });
        } catch (e: any) { out.symbolCreate.push({ i, componentErr: e?.message || String(e) }); }
      } catch (e: any) {
        out.symbolCreate.push({ i, ok: false, error: e?.message || String(e) });
      }
    }
  }
  return out;
}

async function schDiagnoseV6(params: { libEntry?: string } = {}): Promise<any> {
  const api: any = anyEda();
  const out: any = {};
  const timeout = (ms: number, tag: string) =>
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout:' + tag)), ms));
  const dump = (cls: any, name: string) => {
    try {
      const f = cls?.[name] || cls?.prototype?.[name];
      if (!f) return null;
      const s = String(f);
      return { length: f.length, src: s.length > 360 ? s.slice(0, 360) : s };
    } catch (e: any) { return { error: e?.message || String(e) }; }
  };
  out.updateDocSrcSig = dump(api?.lib_Symbol, 'updateDocumentSource');
  out.importChangesSig = dump(api?.sch_Document, 'importChanges');
  out.symbolSearchSig = dump(api?.lib_Symbol, 'search');

  const entry = params.libEntry || '';
  const gge = entry.match(/gge[a-f0-9]+/);
  const hex32 = entry.match(/[0-9a-f]{32}/g) || [];
  const libraryUuid = gge ? gge[0] : '';
  const symbolUuid = hex32[0] || '';
  out.uuids = { libraryUuid, symbolUuid };

  const symStart = entry.indexOf('#@$');
  const symData = symStart >= 0 ? entry.slice(symStart) : '';

  // ---- path A: create empty symbol, then updateDocumentSource with graphics ----
  out.pathA = {};
  if (api?.lib_Symbol?.create && api?.lib_Symbol?.updateDocumentSource) {
    let newSymUuid: any = null;
    try {
      const created = await Promise.race([
        api.lib_Symbol.create(libraryUuid, 'F1_Fuse', '0', 0, 'fuse symbol'),
        timeout(10000, 'A_create'),
      ]);
      out.pathA.createReturn = created;
      // created may be string uuid or object
      if (typeof created === 'string') newSymUuid = created;
      else if (created && created.uuid) newSymUuid = created.uuid;
      else if (created && created.symbolUuid) newSymUuid = created.symbolUuid;
    } catch (e: any) { out.pathA.createErr = e?.message || String(e); }

    if (newSymUuid) {
      // try updateDocumentSource with the embedded graphics in a few formats
      const docCands: any[] = [
        symData,                                   // raw "#@$T~...#@$R~...#@$P~..."
        entry,                                     // whole LIB entry
        { head: {}, canvas: 'CA~200~200~#FFFFFF~yes~#CCCCCC~5~200~200~line~5~pixel~5~0~0', shape: symData.split('#@$').filter(Boolean), tail: {} },
      ];
      out.pathA.updates = [];
      for (let i = 0; i < docCands.length; i++) {
        try {
          const u = await Promise.race([
            api.lib_Symbol.updateDocumentSource(newSymUuid, libraryUuid, docCands[i]),
            timeout(10000, 'A_upd' + i),
          ]);
          out.pathA.updates.push({ i, ok: true, result: String(u) });
          // try placing the component now
          try {
            const c = await Promise.race([
              api.sch_PrimitiveComponent.create({ libraryUuid, uuid: newSymUuid }, 300, 300, 0, false, false),
              timeout(8000, 'A_c' + i),
            ]);
            out.pathA.updates.push({ i, componentOk: true, id: c?.getState_PrimitiveId?.() || String(c) });
          } catch (e: any) { out.pathA.updates.push({ i, componentErr: e?.message || String(e) }); }
        } catch (e: any) { out.pathA.updates.push({ i, ok: false, error: e?.message || String(e) }); }
      }
    }
  }

  // ---- path B: try sch_Document.importChanges with the BP2861 shape array ----
  out.pathB = {};
  if (api?.sch_Document?.importChanges) {
    const shape: string[] = Array.isArray((params as any).shape) ? (params as any).shape : [];
    out.pathB.shapeLen = shape.length;
    const bCands: any[] = [
      { shape },
      shape,
      { source: { shape } },
    ];
    for (let i = 0; i < bCands.length; i++) {
      try {
        const r = await Promise.race([api.sch_Document.importChanges(bCands[i]), timeout(10000, 'B' + i)]);
        out.pathB['c' + i] = { ok: true, result: String(r) };
      } catch (e: any) { out.pathB['c' + i] = { ok: false, error: e?.message || String(e) }; }
    }
  }
  return out;
}

async function schDiagnoseV7(params: { doc?: any } = {}): Promise<any> {
  const api: any = anyEda();
  const out: any = {};
  const timeout = (ms: number, tag: string) =>
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout:' + tag)), ms));
  const dump = (cls: any, name: string) => {
    try {
      const f = cls?.[name] || cls?.prototype?.[name];
      if (!f) return null;
      const s = String(f);
      return { length: f.length, src: s.length > 400 ? s.slice(0, 400) : s };
    } catch (e: any) { return { error: e?.message || String(e) }; }
  };
  out.createSchematicSig = dump(api?.dmt_Schematic, 'createSchematic');
  out.copySchematicSig = dump(api?.dmt_Schematic, 'copySchematic');
  out.modifySchematicNameSig = dump(api?.dmt_Schematic, 'modifySchematicName');

  const doc = (params as any).doc || {};
  out.docKeys = Object.keys(doc);

  out.attempts = [];
  const cands: any[] = [
    { doc },                                   // full doc object
    { source: doc },                           // wrapped
    { document: doc },
    doc,                                       // plain
  ];
  if (api?.dmt_Schematic?.createSchematic) {
    for (let i = 0; i < cands.length; i++) {
      try {
        const r = await Promise.race([
          api.dmt_Schematic.createSchematic(cands[i]),
          timeout(12000, 'cs' + i),
        ]);
        out.attempts.push({ i, ok: true, result: String(r), id: r?.uuid || r?.id || (typeof r === 'string' ? r : undefined) });
      } catch (e: any) {
        out.attempts.push({ i, ok: false, error: e?.message || String(e) });
      }
    }
  }
  return out;
}

async function schDiagnoseV8(params: { doc?: any } = {}): Promise<any> {
  const api: any = anyEda();
  const out: any = {};
  const timeout = (ms: number, tag: string) =>
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout:' + tag)), ms));
  const call = async (fn: any, arg: any, tag: string) => {
    try { return { ok: true, result: await Promise.race([fn(arg), timeout(12000, tag)]) }; }
    catch (e: any) { return { ok: false, error: e?.message || String(e) }; }
  };
  const doc: any = (params as any).doc || {};

  const listSchematics = async () => {
    try { return await api.dmt_Schematic.getAllSchematicsInfo(); } catch (e: any) { return 'ERR:' + (e?.message || String(e)); }
  };
  const countPrims = async () => {
    const r: any = {};
    try { r.components = (await api.sch_PrimitiveComponent.getAll()).length; } catch (e: any) { r.componentsErr = e?.message; }
    try { r.netlabels = (await api.sch_PrimitiveAttribute.getAll()).length; } catch (e: any) { r.netlabelsErr = e?.message; }
    return r;
  };

  out.before = { schematics: await listSchematics(), prims: await countPrims() };

  // try createSchematic with the doc as the direct param
  out.create = await call(api.dmt_Schematic.createSchematic, doc, 'create');

  out.after = { schematics: await listSchematics(), prims: await countPrims() };
  return out;
}

async function schDiagnoseV9(params: { shape?: string[]; doc?: any } = {}): Promise<any> {
  const api: any = anyEda();
  const out: any = {};
  const timeout = (ms: number, tag: string) =>
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout:' + tag)), ms));
  const call = async (fn: any, arg: any, tag: string) => {
    try { return { ok: true, result: String(await Promise.race([fn(arg), timeout(12000, tag)])) }; }
    catch (e: any) { return { ok: false, error: e?.message || String(e) }; }
  };
  const shape: string[] = Array.isArray((params as any).shape) ? (params as any).shape : [];
  const doc: any = (params as any).doc || {};

  // ---- enumerate ALL classes & their methods (incl. prototype chain) ----
  const allKeys = Object.keys(api);
  out.classes = allKeys;
  out.methodNames = {};
  for (const cls of allKeys) {
    if (!/^(sch_|dmt_|lib_|pcb_|eda_)/i.test(cls)) continue;
    const names = new Set<string>();
    let obj: any = api[cls];
    try {
      while (obj && obj !== Object.prototype) {
        for (const n of Object.getOwnPropertyNames(obj)) names.add(n);
        obj = Object.getPrototypeOf(obj);
      }
    } catch { /* ignore */ }
    out.methodNames[cls] = [...names].filter(n => n !== 'constructor' && typeof api[cls]?.[n] === 'function');
  }

  // ---- dump source of promising methods on key classes ----
  const keyClasses = ['sch_Document', 'dmt_Schematic', 'dmt_Project', 'sch_PrimitiveComponent'];
  const want = /(shape|source|content|document|import|load|replace|set|update|open|parse|export|create|apply|insert)/i;
  out.sigs = {};
  for (const cls of keyClasses) {
    const obj = api[cls];
    if (!obj) continue;
    const seen = new Set<string>();
    let o = obj;
    try {
      while (o && o !== Object.prototype) {
        for (const n of Object.getOwnPropertyNames(o)) {
          if (n === 'constructor' || seen.has(n) || !want.test(n)) { seen.add(n); continue; }
          try {
            const s = String(obj[n]);
            if (s.length > 20) out.sigs[cls + '.' + n] = s.length > 280 ? s.slice(0, 280) : s;
          } catch { /* ignore */ }
          seen.add(n);
        }
        o = Object.getPrototypeOf(o);
      }
    } catch { /* ignore */ }
  }

  // ---- try the most likely "whole-document write" entry points on sch_Document ----
  out.tries = [];
  const sd: any = api.sch_Document;
  if (sd) {
    const candidates: Array<[string, any[]]> = [
      ['setShape', [shape]],
      ['setShape', [{ shape }]],
      ['setDocumentSource', [doc]],
      ['setDocumentSource', [{ source: doc }]],
      ['setSource', [doc]],
      ['replaceContent', [doc]],
      ['replaceContent', [{ shape }]],
      ['updateDocument', [doc]],
      ['setData', [doc]],
      ['loadDocument', [doc]],
      ['setShapeArray', [shape]],
    ];
    for (const [m, args] of candidates) {
      if (typeof sd[m] === 'function') {
        const r = await call(sd[m], args[0], 'sd_' + m);
        out.tries.push({ method: m, argType: typeof args[0], ...r });
      }
    }
  }
  // count after
  try { out.afterComponents = (await api.sch_PrimitiveComponent.getAll()).length; } catch (e: any) { out.afterComponentsErr = e?.message; }
  return out;
}

async function schDiagnoseV10(params: { components?: any[] } = {}): Promise<any> {
  const api: any = anyEda();
  const out: any = {};
  const timeout = (ms: number, tag: string) =>
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout:' + tag)), ms));
  const call = async (fn: any, args: any[], tag: string) => {
    try {
      const res = await Promise.race([fn(...args), timeout(12000, tag)]);
      return { ok: true, result: String(res), raw: res };
    } catch (e: any) { return { ok: false, error: e?.message || String(e) }; }
  };

  const comps: any[] = Array.isArray((params as any).components) ? (params as any).components : [];
  out.onlineCheck = await call(api.lib_Symbol.get, [comps[0]?.libraryUuid, comps[0]?.symbolUuid], 'online');

  out.creates = [];
  for (let i = 0; i < comps.length; i++) {
    const c = comps[i];
    const r = await call(
      api.sch_PrimitiveComponent.create,
      [c.libraryUuid, c.symbolUuid, c.x, c.y, 0, false, false, false],
      'create' + i,
    );
    r.index = i;
    r.ref = c.ref;
    out.creates.push(r);
  }

  try { out.afterCount = (await api.sch_PrimitiveComponent.getAll()).length; } catch (e: any) { out.afterCountErr = e?.message; }

  // cleanup: delete everything we just created so the page stays clean
  try {
    const all: any[] = await api.sch_PrimitiveComponent.getAll();
    out.cleanupDeleted = 0;
    for (const c of all) {
      const id = c?.getState_PrimitiveId ? c.getState_PrimitiveId() : (c?.uuid || c);
      try { await api.sch_PrimitiveComponent.delete(id); out.cleanupDeleted++; } catch { /* ignore */ }
    }
    out.afterCount2 = (await api.sch_PrimitiveComponent.getAll()).length;
  } catch (e: any) { out.cleanupErr = e?.message; }
  return out;
}

async function schDiagnoseV11(_params: any = {}): Promise<any> {
  const api: any = anyEda();
  const out: any = {};
  const timeout = (ms: number, tag: string) =>
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout:' + tag)), ms));
  const call = async (fn: any, args: any[], tag: string) => {
    try {
      const res = await Promise.race([fn(...args), timeout(15000, tag)]);
      return {
        ok: true,
        isArray: Array.isArray(res),
        len: Array.isArray(res) ? res.length : undefined,
        sample: res == null ? 'null'
          : typeof res === 'object' ? JSON.stringify(res).slice(0, 500)
          : String(res).slice(0, 500),
      };
    } catch (e: any) { return { ok: false, error: e?.message || String(e) }; }
  };

  out.classes = Object.keys(api);

  // ---- online checks: standard library queries ----
  out.searchResistor = await call(api.lib_Symbol.search, ['resistor', '', 1, 20], 'searchResistor');
  out.searchR = await call(api.lib_Symbol.search, ['R', '', 1, 5], 'searchR');
  out.getDeviceByLcsc = await call(api.lib_Device.getByLcscIds, [['C25804']], 'lcsc');

  // ---- enumerate file/project related classes ----
  const fileClasses = out.classes.filter((c: string) =>
    /^(sys_|dmt_|eda_)/i.test(c) && /(file|project|editor|storage|dialog|document|library)/i.test(c));
  out.fileClasses = fileClasses;
  out.fileClassMethods = {};
  for (const cls of fileClasses) {
    const names = new Set<string>();
    let o: any = api[cls];
    try {
      while (o && o !== Object.prototype) {
        for (const n of Object.getOwnPropertyNames(o)) names.add(n);
        o = Object.getPrototypeOf(o);
      }
    } catch { /* ignore */ }
    out.fileClassMethods[cls] = [...names].filter(n => n !== 'constructor' && typeof api[cls]?.[n] === 'function');
  }
  return out;
}

async function schDiagnoseV12(params: { shape?: string[]; doc?: any } = {}): Promise<any> {
  const api: any = anyEda();
  const out: any = {};
  const timeout = (ms: number, tag: string) =>
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout:' + tag)), ms));
  const dumpSig = (cls: string, m: string) => {
    try { const s = String(api[cls]?.[m]); return s.length > 450 ? s.slice(0, 450) : s; }
    catch (e: any) { return 'ERR:' + (e?.message || String(e)); }
  };
  const shape: string[] = Array.isArray((params as any).shape) ? (params as any).shape : [];
  const doc: any = (params as any).doc || {};

  out.setDocSrcSig = dumpSig('sys_FileManager', 'setDocumentSource');
  out.getDocSrcSig = dumpSig('sys_FileManager', 'getDocumentSource');
  out.importProjSig = dumpSig('sys_FileManager', 'importProjectByProjectFile');

  // inspect current document source format
  try {
    const cur: any = await Promise.race([api.sys_FileManager.getDocumentSource(), timeout(15000, 'getDocSrc')]);
    out.curDocSrc = {
      type: typeof cur,
      isArray: Array.isArray(cur),
      len: Array.isArray(cur) ? cur.length : undefined,
      keys: cur && typeof cur === 'object' && !Array.isArray(cur) ? Object.keys(cur) : undefined,
      sample: cur == null ? 'null'
        : typeof cur === 'object' ? JSON.stringify(cur).slice(0, 700)
        : String(cur).slice(0, 700),
    };
  } catch (e: any) { out.curDocSrcErr = e?.message || String(e); }

  // current project
  try {
    const p: any = await Promise.race([api.dmt_Project.getCurrentProjectInfo(), timeout(15000, 'curProj')]);
    out.curProj = { type: typeof p, sample: p == null ? 'null' : (typeof p === 'object' ? JSON.stringify(p).slice(0, 400) : String(p).slice(0, 400)) };
  } catch (e: any) { out.curProjErr = e?.message || String(e); }

  // try setDocumentSource with BP2861 full doc in several formats
  out.tries = [];
  const fm: any = api.sys_FileManager;
  const cands: Array<[string, any[]]> = [
    ['setDocumentSource', [doc]],
    ['setDocumentSource', [{ source: doc }]],
    ['setDocumentSource', [{ source: shape }]],
    ['setDocumentSource', [{ shape }]],
    ['setDocumentSource', [shape]],
  ];
  for (const [m, args] of cands) {
    if (typeof fm?.[m] === 'function') {
      try {
        const r = await Promise.race([fm[m](...args), timeout(15000, 't_' + m)]);
        out.tries.push({ m, argType: typeof args[0], ok: true, result: String(r).slice(0, 300) });
      } catch (e: any) { out.tries.push({ m, argType: typeof args[0], ok: false, error: e?.message || String(e) }); }
    }
  }

  try { out.afterComponents = (await api.sch_PrimitiveComponent.getAll()).length; } catch (e: any) { out.afterComponentsErr = e?.message; }
  return out;
}

async function schDiagnoseV13(params: { projectFile?: any } = {}): Promise<any> {
  const api: any = anyEda();
  const out: any = {};
  const timeout = (ms: number, tag: string) =>
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout:' + tag)), ms));
  const pf: any = (params as any).projectFile;

  out.pfKeys = pf ? Object.keys(pf) : 'NO_PROJECT_FILE';
  out.pfDocType = pf?.docType;
  out.pfSchematics = pf?.schematics?.length;
  out.pfShapeLen = pf?.schematics?.[0]?.dataStr?.shape?.length;

  // try importProjectByProjectFile with the project file object, then stringified
  out.imports = [];
  const fm: any = api.sys_FileManager;
  const cands: any[] = [pf, JSON.stringify(pf)];
  for (let i = 0; i < cands.length; i++) {
    try {
      const r: any = await Promise.race([
        fm.importProjectByProjectFile(cands[i]),
        timeout(30000, 'imp' + i),
      ]);
      out.imports.push({
        i,
        argType: typeof cands[i],
        ok: true,
        result: String(r).slice(0, 400),
        rawKeys: r && typeof r === 'object' ? Object.keys(r) : undefined,
      });
    } catch (e: any) { out.imports.push({ i, argType: typeof cands[i], ok: false, error: e?.message || String(e) }); }
  }

  // after: what is the current project now?
  try {
    const p: any = await Promise.race([api.dmt_Project.getCurrentProjectInfo(), timeout(15000, 'curProj')]);
    out.afterProj = {
      name: p?.name || p?.friendlyName,
      schematicCount: p?.data?.length,
      sample: p == null ? 'null' : (typeof p === 'object' ? JSON.stringify(p).slice(0, 300) : String(p).slice(0, 300)),
    };
  } catch (e: any) { out.afterProjErr = e?.message || String(e); }

  // after: components in current schematic page
  try { out.afterComponents = (await api.sch_PrimitiveComponent.getAll()).length; } catch (e: any) { out.afterComponentsErr = e?.message; }
  return out;
}

async function schDiagnoseV14(_params: any = {}): Promise<any> {
  const api: any = anyEda();
  const out: any = {};
  const timeout = (ms: number, tag: string) =>
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout:' + tag)), ms));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  let list: any;
  try { list = await Promise.race([api.dmt_Schematic.getAllSchematicsInfo(), timeout(15000, 'list')]); }
  catch (e: any) { out.listErr = e?.message || String(e); return out; }
  out.rawList = list;
  const arr: any[] = Array.isArray(list) ? list : (list?.data || []);
  out.pageCount = arr.length;

  out.pages = [];
  for (const s of arr) {
    const uuid: string = s?.uuid || s;
    const entry: any = { uuid, name: s?.name, title: s?.head?.title || s?.title };
    // switch to this schematic page
    try {
      if (api.dmt_EditorControl?.openDocument) {
        await Promise.race([api.dmt_EditorControl.openDocument(uuid), timeout(10000, 'open_' + uuid)]);
      } else if (api.dmt_Schematic?.switchToSchematic) {
        await Promise.race([api.dmt_Schematic.switchToSchematic(uuid), timeout(10000, 'sw_' + uuid)]);
      }
      await sleep(1500);
      const comps: any[] = await api.sch_PrimitiveComponent.getAll();
      entry.components = comps.length;
      const nets: any[] = await api.sch_PrimitiveNetLabel.getAll().catch(() => []);
      entry.netLabels = nets.length;
      const wires: any[] = await api.sch_PrimitiveWire.getAll().catch(() => []);
      entry.wires = wires.length;
    } catch (e: any) { entry.err = e?.message || String(e); }
    out.pages.push(entry);
  }
  return out;
}

async function schDiagnoseV15(params: any = {}): Promise<any> {
  const api: any = anyEda();
  const out: any = {};
  const timeout = (ms: number, tag: string) =>
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout:' + tag)), ms));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const pf: any = (params as any).projectFile;
  out.pfDocType = pf?.docType;
  out.pfSchematics = pf?.schematics?.length;

  // 1) import the project file (object first, then stringified fallback)
  const fm: any = api.sys_FileManager;
  const cands: any[] = [pf, typeof pf === 'string' ? pf : JSON.stringify(pf)];
  out.imports = [];
  for (let i = 0; i < cands.length; i++) {
    try {
      const r: any = await Promise.race([
        fm.importProjectByProjectFile(cands[i]),
        timeout(30000, 'imp' + i),
      ]);
      out.imports.push({ i, ok: true, result: String(r).slice(0, 400) });
      if (i === 0 && r !== false && r !== undefined && !String(r).includes('fail')) break;
    } catch (e: any) {
      out.imports.push({ i, ok: false, error: e?.message || String(e) });
    }
  }

  await sleep(2500);

  // 2) list all schematic pages (collect real page uuids, NOT schematic uuids)
  let list: any;
  try {
    list = await Promise.race([api.dmt_Schematic.getAllSchematicsInfo(), timeout(15000, 'list')]);
  } catch (e: any) {
    out.listErr = e?.message || String(e);
    return out;
  }
  const schems: any[] = Array.isArray(list) ? list : list?.data || [];
  out.schemCount = schems.length;

  const pages: any[] = [];
  for (const s of schems) {
    const spages: any[] = s?.page || [];
    for (const p of spages) {
      pages.push({
        schematicUuid: s.uuid,
        pageUuid: p.uuid,
        name: p.name,
        title: p?.titleBlockData?.title,
      });
    }
  }
  out.pageCount = pages.length;

  // 3) per page: open the real page uuid, then count primitives
  out.pages = [];
  for (const pg of pages) {
    const entry: any = { pageUuid: pg.pageUuid, name: pg.name, title: pg.title };
    try {
      if (api.dmt_EditorControl?.openDocument) {
        await Promise.race([
          api.dmt_EditorControl.openDocument(pg.pageUuid),
          timeout(10000, 'open_' + pg.pageUuid),
        ]);
      } else if (api.dmt_Schematic?.switchToSchematic) {
        await Promise.race([
          api.dmt_Schematic.switchToSchematic(pg.pageUuid),
          timeout(10000, 'sw_' + pg.pageUuid),
        ]);
      }
      await sleep(1500);
      const comps: any[] = await api.sch_PrimitiveComponent.getAll();
      entry.components = comps?.length;
      const nets: any[] = await api.sch_PrimitiveNetLabel.getAll().catch(() => []);
      entry.netLabels = nets?.length;
      const wires: any[] = await api.sch_PrimitiveWire.getAll().catch(() => []);
      entry.wires = wires?.length;
    } catch (e: any) {
      entry.err = e?.message || String(e);
    }
    out.pages.push(entry);
  }
  return out;
}

async function schDiagnoseV16(params: any = {}): Promise<any> {
  const api: any = anyEda();
  const out: any = {};
  const timeout = (ms: number, tag: string) =>
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout:' + tag)), ms));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const keys = Object.keys(api);
  out.totalKeys = keys.length;
  out.schKeys = keys.filter((k) => k.startsWith('sch_'));
  out.dmtKeys = keys.filter((k) => k.startsWith('dmt_'));
  out.sysKeys = keys.filter((k) => k.startsWith('sys_'));
  out.edaKeys = keys.filter((k) => k.startsWith('eda_'));

  // primitive access candidates
  const primCands = [
    'sch_PrimitiveComponent', 'sch_PrimitiveWire', 'sch_PrimitiveNetLabel',
    'sch_PrimitiveJunction', 'sch_PrimitiveBus', 'sch_PrimitivePower',
    'sch_PrimitiveGND', 'sch_PrimitivePort', 'sch_PrimitiveText',
    'sch_Document', 'sch_Schematic', 'sch_Editor',
  ];
  out.primCheck = {};
  for (const c of primCands) {
    const o = api[c];
    if (!o) out.primCheck[c] = 'UNDEFINED';
    else
      out.primCheck[c] = {
        keys: Object.keys(o).slice(0, 25),
        hasGetAll: typeof o.getAll === 'function',
        hasCreate: typeof o.create === 'function',
      };
  }
  out.schWithGetAll = keys.filter(
    (k) => k.startsWith('sch_') && api[k] && typeof api[k].getAll === 'function',
  );

  // method-key enumeration for control/project/filemanager
  out.editorControlKeys = api.dmt_EditorControl ? Object.keys(api.dmt_EditorControl).slice(0, 50) : 'UNDEFINED';
  out.schematicKeys = api.dmt_Schematic ? Object.keys(api.dmt_Schematic).slice(0, 50) : 'UNDEFINED';
  out.projectKeys = api.dmt_Project ? Object.keys(api.dmt_Project).slice(0, 50) : 'UNDEFINED';
  out.fileManagerKeys = api.sys_FileManager ? Object.keys(api.sys_FileManager).slice(0, 50) : 'UNDEFINED';

  // import attempts: file path, object, stringified
  const fm: any = api.sys_FileManager;
  const pf: any = (params as any).projectFile;
  const path: any = (params as any).projectPath;
  out.imports = [];
  const cands: any[] = [];
  if (path) cands.push({ tag: 'path', val: path });
  cands.push({ tag: 'object', val: pf });
  cands.push({ tag: 'string', val: JSON.stringify(pf) });
  for (const c of cands) {
    try {
      const r: any = await Promise.race([
        fm.importProjectByProjectFile(c.val),
        timeout(20000, 'imp_' + c.tag),
      ]);
      out.imports.push({ tag: c.tag, ok: true, result: String(r).slice(0, 200) });
    } catch (e: any) {
      out.imports.push({ tag: c.tag, ok: false, error: e?.message || String(e) });
    }
  }
  await sleep(2000);

  // re-list schematics
  let list: any;
  try {
    list = await Promise.race([api.dmt_Schematic.getAllSchematicsInfo(), timeout(15000, 'list')]);
  } catch (e: any) {
    out.listErr = e?.message || String(e);
    return out;
  }
  const schems: any[] = Array.isArray(list) ? list : list?.data || [];
  out.schemCount = schems.length;
  out.pages = [];
  for (const s of schems) {
    const sp: any[] = s?.page || [];
    out.pages.push({
      schematic: s.uuid,
      name: s.name,
      pages: sp.map((p: any) => ({ uuid: p.uuid, name: p.name })),
    });
  }

  // for the first page: open it, then try multiple candidate primitive getters
  if (out.pages.length && out.pages[0].pages.length) {
    const firstPageUuid = out.pages[0].pages[0].uuid;
    try {
      if (api.dmt_EditorControl?.openDocument) {
        await Promise.race([api.dmt_EditorControl.openDocument(firstPageUuid), timeout(10000, 'open')]);
      } else if (api.dmt_Schematic?.switchToSchematic) {
        await Promise.race([api.dmt_Schematic.switchToSchematic(firstPageUuid), timeout(10000, 'sw')]);
      }
      await sleep(1500);
    } catch (e: any) {
      out.openErr = e?.message || String(e);
    }
    const getters: Record<string, () => any> = {
      'sch_PrimitiveComponent.getAll': () => api.sch_PrimitiveComponent?.getAll(),
      'sch_Document.PrimitiveComponent.getAll': () => api.sch_Document?.PrimitiveComponent?.getAll(),
      'sch_Schematic.PrimitiveComponent.getAll': () => api.sch_Schematic?.PrimitiveComponent?.getAll(),
      'sch_Editor.PrimitiveComponent.getAll': () => api.sch_Editor?.PrimitiveComponent?.getAll(),
    };
    out.primitiveProbe = {};
    for (const [name, fn] of Object.entries(getters)) {
      try {
        const r: any = await fn();
        out.primitiveProbe[name] = { ok: true, len: Array.isArray(r) ? r.length : String(r).slice(0, 100) };
      } catch (e: any) {
        out.primitiveProbe[name] = { ok: false, error: e?.message || String(e) };
      }
    }
  }
  return out;
}

async function schDiagnoseV17(params: any = {}): Promise<any> {
  const api: any = anyEda();
  const out: any = {};
  const timeout = (ms: number, tag: string) =>
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout:' + tag)), ms));

  // 1) dump create/delete function sources to learn signatures
  const src = (fn: any, n = 1800) =>
    typeof fn === 'function' ? String(fn).slice(0, n) : 'NOT_A_FUNCTION';
  out.fnSources = {
    componentCreate: src(api.sch_PrimitiveComponent?.create),
    componentDelete: src(api.sch_PrimitiveComponent?.delete),
    wireCreate: src(api.sch_PrimitiveWire?.create),
    wireDelete: src(api.sch_PrimitiveWire?.delete),
    textCreate: src(api.sch_PrimitiveText?.create),
  };

  // 2) probe real method names (methods are non-enumerable)
  const probe = (obj: any, names: string[]) => {
    const r: any = {};
    for (const n of names) r[n] = typeof obj?.[n];
    return r;
  };
  out.fileManagerProbe = probe(api.sys_FileManager, [
    'importProjectByProjectFile', 'importProject', 'openProject', 'openProjectFile',
    'importProjectByFile', 'loadProject', 'openFile', 'importFile', 'importSchematic',
    'openSchematic', 'newProject', 'setProjectSource',
  ]);
  out.schematicProbe = probe(api.dmt_Schematic, [
    'getAllSchematicsInfo', 'switchToSchematic', 'openSchematic', 'addSchematic',
    'createSchematic', 'importSchematic', 'getSchematic', 'setSchematicSource',
    'updateSchematic', 'getCurrentSchematic',
  ]);
  out.editorControlProbe = probe(api.dmt_EditorControl, [
    'openDocument', 'openFile', 'openSchematic', 'switchToSchematic',
    'setDocumentSource', 'getCurrentDocument', 'getCurrentDocumentUuid',
  ]);

  // 3) try creating the FIRST component with a couple of signatures
  const comps: any[] = (params as any).components || [];
  const first: any = comps[0];
  out.firstComp = first;
  if (first) {
    // object form
    try {
      const r: any = await Promise.race([
        api.sch_PrimitiveComponent.create({
          libraryUuid: first.libraryUuid,
          symbolUuid: first.symbolUuid,
          x: first.x,
          y: first.y,
          rotation: 0,
          mirrored: false,
        }),
        timeout(15000, 'cObj'),
      ]);
      out.createObj = { ok: true, res: String(r).slice(0, 300) };
    } catch (e: any) {
      out.createObj = { ok: false, error: e?.message || String(e) };
    }
    // positional form
    try {
      const r: any = await Promise.race([
        api.sch_PrimitiveComponent.create(
          first.libraryUuid, first.symbolUuid, first.x, first.y, 0, false,
        ),
        timeout(15000, 'cPos'),
      ]);
      out.createPos = { ok: true, res: String(r).slice(0, 300) };
    } catch (e: any) {
      out.createPos = { ok: false, error: e?.message || String(e) };
    }
  }

  // 4) if created, count + clean up (delete first created)
  try {
    const all: any[] = await api.sch_PrimitiveComponent.getAll();
    out.afterCreateCount = all?.length;
  } catch (e: any) {
    out.afterCreateCountErr = e?.message;
  }
  return out;
}

async function schDiagnoseV18(params: any = {}): Promise<any> {
  const api: any = anyEda();
  const out: any = {};
  const timeout = (ms: number, tag: string) =>
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout:' + tag)), ms));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const fm: any = api.sys_FileManager;
  out.setDocSrcExists = typeof fm?.setDocumentSource;
  out.setDocSrcSig = typeof fm?.setDocumentSource === 'function' ? String(fm.setDocumentSource).slice(0, 600) : 'NONE';
  out.getDocSrcSig = typeof fm?.getDocumentSource === 'function' ? String(fm.getDocumentSource).slice(0, 600) : 'NONE';

  // ensure a schematic page is active
  try {
    const list: any = await Promise.race([api.dmt_Schematic.getAllSchematicsInfo(), timeout(15000, 'list')]);
    const schems: any[] = Array.isArray(list) ? list : list?.data || [];
    const firstPage: string | undefined = schems[0]?.page?.[0]?.uuid;
    out.firstPage = firstPage;
    if (firstPage && api.dmt_EditorControl?.openDocument) {
      await Promise.race([api.dmt_EditorControl.openDocument(firstPage), timeout(10000, 'open')]);
      await sleep(1200);
    }
  } catch (e: any) {
    out.openErr = e?.message || String(e);
  }

  // current source sample
  try {
    const cur: any = await Promise.race([fm.getDocumentSource(), timeout(15000, 'g')]);
    out.curSrc = { type: typeof cur, sample: cur == null ? 'null' : String(cur).slice(0, 200) };
  } catch (e: any) {
    out.curSrcErr = e?.message || String(e);
  }

  const schObj: any = (params as any).schObj;
  const shapeJoined: any = (params as any).shapeJoined;
  const schText: any = (params as any).schText;

  const cands: Array<[string, any]> = [
    ['shapeJoined', shapeJoined],
    ['shapeJson', JSON.stringify(schObj?.shape)],
    ['fullJson', schText],
    ['obj', schObj],
  ];
  out.tries = [];
  for (const [tag, val] of cands) {
    const entry: any = { tag, argType: typeof val };
    try {
      const r: any = await Promise.race([fm.setDocumentSource(val), timeout(15000, 'set_' + tag)]);
      entry.setOk = true;
      entry.setRes = String(r).slice(0, 200);
    } catch (e: any) {
      entry.setOk = false;
      entry.setErr = e?.message || String(e);
    }
    await sleep(1500);
    try {
      const c: any = await api.sch_PrimitiveComponent.getAll();
      entry.components = c?.length;
    } catch (e: any) {
      entry.componentsErr = e?.message || String(e);
    }
    try {
      const w: any = await api.sch_PrimitiveWire.getAll();
      entry.wires = w?.length;
    } catch (e: any) {
      entry.wiresErr = e?.message || String(e);
    }
    out.tries.push(entry);
  }
  return out;
}

async function schDiagnoseV19(params: any = {}): Promise<any> {
  const api: any = anyEda();
  const out: any = {};
  const timeout = (ms: number, tag: string) =>
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout:' + tag)), ms));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const fm: any = api.sys_FileManager;
  let cur = '';
  try {
    cur = (await Promise.race([fm.getDocumentSource(), timeout(15000, 'g')])) || '';
  } catch (e: any) {
    out.getErr = e?.message || String(e);
  }
  out.curFull = cur;
  out.curLen = cur.length;
  out.curHasPipeN = cur.includes('|n');
  out.curHasDblPipe = cur.includes('||');

  const schObj: any = (params as any).schObj;
  const shapeJoined = (params as any).shapeJoined; // sch.shape.join('||')
  const shapeArr: any[] = (params as any).shapeArr || schObj?.shape || [];

  // open the only page
  try {
    const list: any = await Promise.race([api.dmt_Schematic.getAllSchematicsInfo(), timeout(15000, 'list')]);
    const schems: any[] = Array.isArray(list) ? list : list?.data || [];
    const fp: string | undefined = schems[0]?.page?.[0]?.uuid;
    if (fp && api.dmt_EditorControl?.openDocument) {
      await Promise.race([api.dmt_EditorControl.openDocument(fp), timeout(10000, 'open')]);
      await sleep(1000);
    }
  } catch (e: any) {
    out.openErr = e?.message || String(e);
  }

  const countNow = async () => {
    let c = 0;
    let w = 0;
    try {
      c = (await api.sch_PrimitiveComponent.getAll())?.length || 0;
    } catch (e: any) {
      out.countErr = e?.message;
    }
    try {
      w = (await api.sch_PrimitiveWire.getAll())?.length || 0;
    } catch (e: any) {
      out.countErr2 = e?.message;
    }
    return { c, w };
  };

  // candidate sources
  const head = schObj?.head || {};
  const pageHead = JSON.stringify(Object.assign({}, head, { docType: 'SCH_PAGE' }));
  const canvas = JSON.stringify(Object.assign({ type: 'CANVAS' }, schObj?.canvas || {}));
  const candidates: Array<[string, string]> = [
    ['cur_dblpipe', cur + '||' + shapeJoined],
    ['cur_pipen', cur + '|n' + shapeJoined],
    ['cur_newline', cur + '\n' + shapeJoined],
    ['recon_pipen', '{"type":"DOCHEAD"}||' + pageHead + '|n' + canvas + '||' + shapeJoined],
    ['recon_dblpipe', '{"type":"DOCHEAD"}||' + pageHead + '||' + canvas + '||' + shapeJoined],
  ];

  out.tries = [];
  for (const [tag, src] of candidates) {
    const e: any = { tag, srcLen: src.length };
    try {
      const r: any = await Promise.race([fm.setDocumentSource(src), timeout(15000, 'set_' + tag)]);
      e.setRes = String(r).slice(0, 50);
    } catch (err: any) {
      e.setErr = err?.message || String(err);
    }
    await sleep(1500);
    const n = await countNow();
    e.components = n.c;
    e.wires = n.w;
    out.tries.push(e);
  }
  return out;
}

async function schDiagnoseV20(params: any = {}): Promise<any> {
  const api: any = anyEda();
  const out: any = {};
  const timeout = (ms: number, tag: string) =>
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout:' + tag)), ms));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const fm: any = api.sys_FileManager;
  let cur = '';
  try {
    cur = (await Promise.race([fm.getDocumentSource(), timeout(15000, 'g')])) || '';
  } catch (e: any) {
    out.getErr = e?.message || String(e);
  }
  out.curLen = cur.length;

  try {
    const list: any = await Promise.race([api.dmt_Schematic.getAllSchematicsInfo(), timeout(15000, 'list')]);
    const schems: any[] = Array.isArray(list) ? list : list?.data || [];
    const fp: string | undefined = schems[0]?.page?.[0]?.uuid;
    if (fp && api.dmt_EditorControl?.openDocument) {
      await Promise.race([api.dmt_EditorControl.openDocument(fp), timeout(10000, 'open')]);
      await sleep(1000);
    }
  } catch (e: any) {
    out.openErr = e?.message || String(e);
  }

  const countNow = async () => {
    let c = 0;
    let w = 0;
    try {
      c = (await api.sch_PrimitiveComponent.getAll())?.length || 0;
    } catch (e: any) {
      out.countErr = e?.message;
    }
    try {
      w = (await api.sch_PrimitiveWire.getAll())?.length || 0;
    } catch (e: any) {
      out.countErr2 = e?.message;
    }
    return { c, w };
  };

  const schObj: any = (params as any).schObj;
  const shapeJoined: string = (params as any).shapeJoined;
  const shapeArr: any[] = (params as any).shapeArr || schObj?.shape || [];

  // 1) round-trip with the exact current source string
  try {
    const r: any = await Promise.race([fm.setDocumentSource(cur), timeout(15000, 'rt')]);
    out.roundTrip = String(r);
  } catch (e: any) {
    out.roundTripErr = e?.message || String(e);
  }
  await sleep(1000);
  let n = await countNow();
  out.roundTripComponents = n.c;

  // 2) string-format variants: fix origin placement / strip origin
  const lastDbl = cur.lastIndexOf('||');
  const prefix = cur.slice(0, lastDbl); // DOCHEAD||SCH_PAGE|\nCANVAS
  const originBlock = cur.slice(lastDbl + 2); // {"originX":0,"originY":0}
  const strCands: Array<[string, string]> = [
    ['noOrigin', prefix + '||' + shapeJoined],
    ['originLast', prefix + '||' + shapeJoined + '||' + originBlock],
    ['originMiddle', prefix + '||' + originBlock + '||' + shapeJoined],
  ];
  out.strTries = [];
  for (const [tag, src] of strCands) {
    const e: any = { tag, srcLen: src.length };
    try {
      const r: any = await Promise.race([fm.setDocumentSource(src), timeout(15000, 'set_' + tag)]);
      e.setRes = String(r).slice(0, 30);
    } catch (err: any) {
      e.setErr = err?.message || String(err);
    }
    await sleep(1500);
    const nn = await countNow();
    e.components = nn.c;
    e.wires = nn.w;
    out.strTries.push(e);
  }

  // 3) JSON Pro-format variant (dataStr.shape) as a contrast
  const proCands: Array<[string, any]> = [
    ['proJson', { docType: 1, dataStr: { shape: shapeArr }, head: schObj?.head, canvas: schObj?.canvas }],
    ['stdJsonShape', { docType: 1, shape: shapeArr, head: schObj?.head, canvas: schObj?.canvas }],
  ];
  out.jsonTries = [];
  for (const [tag, obj] of proCands) {
    const e: any = { tag };
    try {
      const r: any = await Promise.race([fm.setDocumentSource(obj), timeout(15000, 'json_' + tag)]);
      e.setRes = String(r).slice(0, 30);
    } catch (err: any) {
      e.setErr = err?.message || String(err);
    }
    await sleep(1500);
    const nn = await countNow();
    e.components = nn.c;
    e.wires = nn.w;
    out.jsonTries.push(e);
  }
  return out;
}

async function schDiagnoseV21(params: any = {}): Promise<any> {
  const api: any = anyEda();
  const out: any = {};
  const timeout = (ms: number, tag: string) =>
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout:' + tag)), ms));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const fm: any = api.sys_FileManager;
  let cur = '';
  try {
    cur = (await Promise.race([fm.getDocumentSource(), timeout(15000, 'g')])) || '';
  } catch (e: any) {
    out.getErr = e?.message || String(e);
  }
  const prefix = cur.slice(0, cur.lastIndexOf('||')); // DOCHEAD||SCH_PAGE|\nCANVAS

  try {
    const list: any = await Promise.race([api.dmt_Schematic.getAllSchematicsInfo(), timeout(15000, 'list')]);
    const schems: any[] = Array.isArray(list) ? list : list?.data || [];
    const fp: string | undefined = schems[0]?.page?.[0]?.uuid;
    if (fp && api.dmt_EditorControl?.openDocument) {
      await Promise.race([api.dmt_EditorControl.openDocument(fp), timeout(10000, 'open')]);
      await sleep(1000);
    }
  } catch (e: any) {
    out.openErr = e?.message || String(e);
  }

  const countNow = async () => {
    let c = 0;
    let w = 0;
    try {
      c = (await api.sch_PrimitiveComponent.getAll())?.length || 0;
    } catch (e: any) {
      out.countErr = e?.message;
    }
    try {
      w = (await api.sch_PrimitiveWire.getAll())?.length || 0;
    } catch (e: any) {
      out.countErr2 = e?.message;
    }
    return { c, w };
  };

  const shapeArr: any[] = (params as any).shapeArr || [];
  const nonLib: string[] = shapeArr.filter((s: string) => !String(s).startsWith('LIB~'));
  const libShapes: string[] = shapeArr.filter((s: string) => String(s).startsWith('LIB~'));
  out.counts = { total: shapeArr.length, nonLib: nonLib.length, lib: libShapes.length };

  const trySrc = async (tag: string, src: string) => {
    const e: any = { tag, srcLen: src.length };
    try {
      const r: any = await Promise.race([fm.setDocumentSource(src), timeout(15000, 'set_' + tag)]);
      e.setRes = String(r).slice(0, 30);
    } catch (err: any) {
      e.setErr = err?.message || String(err);
    }
    await sleep(1500);
    const n = await countNow();
    e.components = n.c;
    e.wires = n.w;
    return e;
  };

  // bisect: non-LIB only vs LIB only
  out.nonLibTry = await trySrc('nonLib', prefix + '||' + nonLib.join('||'));
  out.libTry = await trySrc('libOnly', prefix + '||' + libShapes.join('||'));

  // try injecting embedded library uuid as a LIBRARY block before shapes
  const embLib: string | undefined = (params as any).embeddedLibraryUuid;
  if (embLib) {
    // guess formats for a library block
    const libBlockForms: string[] = [
      'LIBRARY~' + embLib,
      'LIB~' + embLib,
      '{"type":"LIBRARY","uuid":"' + embLib + '"}',
    ];
    out.libBlockTries = [];
    for (let i = 0; i < libBlockForms.length; i++) {
      const src = prefix + '||' + libBlockForms[i] + '||' + libShapes.join('||');
      out.libBlockTries.push(await trySrc('libBlock' + i, src));
    }
  }

  // probe lib_ namespaces + methods
  const keys = Object.keys(api);
  out.libKeys = keys.filter((k) => k.startsWith('lib_'));
  const probe = (obj: any, names: string[]) => {
    const r: any = {};
    for (const n of names) r[n] = typeof obj?.[n];
    return r;
  };
  out.libDeviceProbe = probe(api.lib_Device, ['getByLcscIds', 'getByUuid', 'search']);
  out.libSymbolProbe = probe(api.lib_Symbol, ['getByUuid', 'search', 'getByLcsc']);
  out.libComponentProbe = probe(api.lib_Component, ['getByUuid', 'search', 'getByLcscIds']);
  out.libLibraryProbe = probe(api.lib_Library, ['addLibrary', 'registerLibrary', 'getByUuid']);

  // try getByLcscIds with extracted lcsc list
  const lcsc: string[] = (params as any).lcscList || [];
  out.lcscList = lcsc;
  if (lcsc.length && api.lib_Device?.getByLcscIds) {
    try {
      const r: any = await Promise.race([
        api.lib_Device.getByLcscIds(lcsc),
        timeout(20000, 'lcsc'),
      ]);
      out.lcscResult = { type: typeof r, sample: String(r).slice(0, 800), len: Array.isArray(r) ? r.length : undefined };
    } catch (e: any) {
      out.lcscErr = e?.message || String(e);
    }
  }
  return out;
}

async function getFeatureSupport(): Promise<any> {
  const api = anyEda();
  return {
    bridgeVersion: APP_VERSION,
    screenshot: {
      renderedAreaImage: Boolean(api?.dmt_EditorControl?.getCurrentRenderedAreaImage),
      exportImage: Boolean(api?.pcb_Document?.exportImage),
      canvasToDataUrl: Boolean(api?.sys_Canvas?.toDataURL),
    },
    silkscreen: {
      query: Boolean(api?.pcb_PrimitiveString?.getAll),
      modify: Boolean(api?.pcb_PrimitiveString?.modify),
      auto: Boolean(api?.pcb_PrimitiveString?.modify),
    },
    via: {
      create: Boolean(api?.pcb_PrimitiveVia?.create),
      delete: Boolean(api?.pcb_PrimitiveVia?.delete),
    },
    keepout: {
      create: Boolean(api?.pcb_PrimitiveRegion?.create && api?.pcb_MathPolygon?.createPolygon),
      delete: Boolean(api?.pcb_PrimitiveRegion?.delete),
    },
    pour: {
      create: Boolean(api?.pcb_PrimitivePour?.create && api?.pcb_MathPolygon?.createPolygon),
      delete: Boolean(api?.pcb_PrimitivePour?.delete),
    },
    routingRules: {
      differentialPair: Boolean(api?.pcb_Drc?.createDifferentialPair),
      equalLengthGroup: Boolean(api?.pcb_Drc?.createEqualLengthNetGroup),
      drcCheck: Boolean(api?.pcb_Drc?.check || api?.pcb_Drc?.runDrc),
      padPairGroup: Boolean(api?.pcb_Drc?.createPadPairGroup),
    },
    schematic: {
      getBoardInfo: Boolean(api?.dmt_Board?.getCurrentBoardInfo),
      openDocument: Boolean(api?.dmt_EditorControl?.openDocument),
      getComponents: Boolean(api?.sch_PrimitiveComponent?.getAll),
      getNetlist: Boolean(api?.sch_Netlist?.getNetlist),
      schDrc: Boolean(api?.sch_Drc?.check),
      createPcbComponent: Boolean(api?.pcb_PrimitiveComponent?.create),
      createComponent: Boolean(api?.sch_PrimitiveComponent?.create),
      createWire: Boolean(api?.sch_PrimitiveWire?.create),
      createNetLabel: Boolean(api?.sch_PrimitiveNetLabel?.create || api?.sch_PrimitiveNetFlag?.create),
      createJunction: Boolean(api?.sch_PrimitiveJunction?.create),
    },
  };
}

// ─── Track / net query & delete ───

async function getTracks(params: { net?: string; layer?: number }): Promise<any> {
  const api = anyEda();
  if (!api?.pcb_PrimitiveLine?.getAll) {
    throw new Error('current EDA does not support track query');
  }
  const rows = await api.pcb_PrimitiveLine.getAll(params.net, params.layer);
  const tracks = (Array.isArray(rows) ? rows : []).map((r: any) => ({
    primitiveId: r?.getState_PrimitiveId?.() || '',
    net: r?.getState_Net?.() || '',
    layer: r?.getState_Layer?.() ?? '',
    startX: Number(r?.getState_StartX?.() ?? 0),
    startY: Number(r?.getState_StartY?.() ?? 0),
    endX: Number(r?.getState_EndX?.() ?? 0),
    endY: Number(r?.getState_EndY?.() ?? 0),
    width: Number(r?.getState_Width?.() ?? 0),
  })).filter((t: any) => t.primitiveId);
  return { tracks, count: tracks.length };
}

async function deleteTracks(params: { primitiveId?: string; primitiveIds?: string[] }): Promise<any> {
  const api = anyEda();
  if (!api?.pcb_PrimitiveLine?.delete) {
    throw new Error('current EDA does not support track delete');
  }
  const primitiveIds = parsePrimitiveIds(params);
  const ok = await api.pcb_PrimitiveLine.delete(primitiveIds as any);
  return {
    deleted: Boolean(ok),
    primitiveIds: Array.isArray(primitiveIds) ? primitiveIds : [primitiveIds],
  };
}

async function getNetPrimitives(params: { net: string }): Promise<any> {
  const api = anyEda();
  const net = String(params?.net || '').trim();
  if (!net) throw new Error('net is required');

  const result: { tracks: any[]; vias: any[]; pads: any[] } = { tracks: [], vias: [], pads: [] };

  // Tracks on this net
  if (api?.pcb_PrimitiveLine?.getAll) {
    const rows = await api.pcb_PrimitiveLine.getAll(net);
    for (const r of (Array.isArray(rows) ? rows : [])) {
      const id = r?.getState_PrimitiveId?.();
      if (!id) continue;
      result.tracks.push({
        primitiveId: id,
        startX: Number(r?.getState_StartX?.() ?? 0),
        startY: Number(r?.getState_StartY?.() ?? 0),
        endX: Number(r?.getState_EndX?.() ?? 0),
        endY: Number(r?.getState_EndY?.() ?? 0),
        layer: r?.getState_Layer?.() ?? '',
        width: Number(r?.getState_Width?.() ?? 0),
      });
    }
  }

  // Vias on this net
  if (api?.pcb_PrimitiveVia?.getAll) {
    try {
      const rows = await api.pcb_PrimitiveVia.getAll();
      for (const r of (Array.isArray(rows) ? rows : [])) {
        const viaNet = r?.getState_Net?.() || '';
        if (viaNet !== net) continue;
        const id = r?.getState_PrimitiveId?.();
        if (!id) continue;
        result.vias.push({
          primitiveId: id,
          x: Number(r?.getState_X?.() ?? 0),
          y: Number(r?.getState_Y?.() ?? 0),
        });
      }
    } catch { /* ignore */ }
  }

  // Pads on this net
  if (api?.pcb_PrimitivePad?.getAll) {
    try {
      const rows = await api.pcb_PrimitivePad.getAll();
      for (const r of (Array.isArray(rows) ? rows : [])) {
        const padNet = r?.getState_Net?.() || r?.getState_NetName?.() || '';
        if (padNet !== net) continue;
        const id = r?.getState_PrimitiveId?.();
        if (!id) continue;
        result.pads.push({
          primitiveId: id,
          x: Number(r?.getState_X?.() ?? r?.getState_CenterX?.() ?? 0),
          y: Number(r?.getState_Y?.() ?? r?.getState_CenterY?.() ?? 0),
          designator: r?.getState_Designator?.() || '',
        });
      }
    } catch { /* ignore */ }
  }

  return result;
}

async function relocateComponent(params: {
  designator: string; x: number; y: number; rotation?: number;
}): Promise<any> {
  const api = anyEda();
  if (!api?.pcb_PrimitiveComponent?.getAll || !api?.pcb_PrimitiveComponent?.modify) {
    throw new Error('current EDA does not support component modify');
  }

  // 1. Find the component and read its pad nets
  const rows = await api.pcb_PrimitiveComponent.getAll();
  let targetId: string | null = null;
  let targetRow: any = null;
  for (const row of rows) {
    if ((row?.getState_Designator?.() || '') === params.designator) {
      targetId = row?.getState_PrimitiveId?.() || null;
      targetRow = row;
      break;
    }
  }
  if (!targetId) throw new Error(`component not found: ${params.designator}`);
  if (targetRow?.getState_PrimitiveLock?.()) {
    throw new Error(`component locked: ${params.designator}`);
  }

  const padNets = normalizeNetArray(targetRow?.getState_Pads?.());
  const uniqueNets = [...new Set(padNets.map((p: any) => p.net).filter(Boolean))];

  // 2. Collect pad positions for this component
  const padPositions: { x: number; y: number }[] = [];
  if (api?.pcb_PrimitivePad?.getAll) {
    try {
      const allPads = await api.pcb_PrimitivePad.getAll();
      for (const p of (Array.isArray(allPads) ? allPads : [])) {
        const des = p?.getState_Designator?.() || '';
        const parentId = p?.getState_ParentPrimitiveId?.()
          || p?.getState_BelongPrimitiveId?.()
          || p?.getState_ComponentPrimitiveId?.() || '';
        if (des === params.designator || parentId === targetId) {
          padPositions.push({
            x: Number(p?.getState_X?.() ?? p?.getState_CenterX?.() ?? 0),
            y: Number(p?.getState_Y?.() ?? p?.getState_CenterY?.() ?? 0),
          });
        }
      }
    } catch { /* ignore */ }
  }

  // 3. Find and delete tracks directly connected to this component's pads
  const deletedTracks: string[] = [];
  const COORD_TOLERANCE = 2; // mil tolerance for coordinate matching
  if (api?.pcb_PrimitiveLine?.getAll && api?.pcb_PrimitiveLine?.delete && padPositions.length > 0) {
    for (const net of uniqueNets) {
      try {
        const trackRows = await api.pcb_PrimitiveLine.getAll(net);
        const toDelete: string[] = [];
        for (const t of (Array.isArray(trackRows) ? trackRows : [])) {
          const sx = Number(t?.getState_StartX?.() ?? 0);
          const sy = Number(t?.getState_StartY?.() ?? 0);
          const ex = Number(t?.getState_EndX?.() ?? 0);
          const ey = Number(t?.getState_EndY?.() ?? 0);
          // Check if either endpoint touches a pad of this component
          const touchesPad = padPositions.some(pad =>
            (Math.abs(sx - pad.x) <= COORD_TOLERANCE && Math.abs(sy - pad.y) <= COORD_TOLERANCE) ||
            (Math.abs(ex - pad.x) <= COORD_TOLERANCE && Math.abs(ey - pad.y) <= COORD_TOLERANCE)
          );
          if (touchesPad) {
            const id = t?.getState_PrimitiveId?.();
            if (id) toDelete.push(id);
          }
        }
        if (toDelete.length > 0) {
          await api.pcb_PrimitiveLine.delete(toDelete as any);
          deletedTracks.push(...toDelete);
        }
      } catch { /* ignore per-net errors */ }
    }
  }

  // 4. Move the component
  await api.pcb_PrimitiveComponent.modify(targetId, {
    x: params.x,
    y: params.y,
    rotation: params.rotation ?? targetRow?.getState_Rotation?.() ?? 0,
  });

  return {
    moved: params.designator,
    x: params.x,
    y: params.y,
    rotation: params.rotation ?? targetRow?.getState_Rotation?.() ?? 0,
    deletedTracks,
    deletedTrackCount: deletedTracks.length,
    netsToReroute: uniqueNets,
  };
}

async function routeTrack(params: { net: string; points: any[]; layer: number; width?: number }): Promise<any> {
  const api = anyEda();
  if (!api?.pcb_PrimitiveLine?.create) {
    throw new Error('current EDA does not support track create');
  }

  const width = params.width ?? 10;
  let created = 0;

  for (let i = 0; i < params.points.length - 1; i += 1) {
    const p1 = params.points[i];
    const p2 = params.points[i + 1];
    try {
      await api.pcb_PrimitiveLine.create(params.net, params.layer, p1.x, p1.y, p2.x, p2.y, width, false);
      created += 1;
    } catch (error) {
      console.error(`[${APP_NAME}] route segment failed`, i, error);
    }
  }

  return { createdSegments: created };
}

async function runDRC(): Promise<any> {
  const api = anyEda();
  if (!api?.pcb_Drc?.check && !api?.pcb_Drc?.runDrc) {
    throw new Error('current EDA does not support DRC');
  }

  let passed: boolean | undefined;
  let issues: any[] = [];

  if (api?.pcb_Drc?.check) {
    try {
      const verbose = await api.pcb_Drc.check(true, false, true);
      if (Array.isArray(verbose)) {
        issues = verbose;
        passed = verbose.length === 0;
      } else if (typeof verbose === 'boolean') {
        passed = verbose;
      }
    } catch {
      // try non-verbose branch
      try {
        const quick = await api.pcb_Drc.check(true, false, false);
        if (typeof quick === 'boolean') {
          passed = quick;
        }
      } catch {
        // ignore
      }
    }
  }

  if (issues.length === 0 && api?.pcb_Drc?.runDrc) {
    try {
      const raw = await api.pcb_Drc.runDrc();
      if (Array.isArray(raw)) {
        issues = raw;
        if (passed === undefined) passed = raw.length === 0;
      }
    } catch {
      // ignore runDrc fallback
    }
  }

  const normalized = issues.map((item: any, index: number) => {
    const rule = String(item?.rule || item?.type || item?.name || '').trim();
    const message = String(item?.message || item?.description || '').trim();
    const refs = Array.isArray(item?.primitiveIds)
      ? item.primitiveIds.map((id: any) => String(id || '')).filter(Boolean)
      : [];
    const text = `${rule} ${message}`.toLowerCase();
    let severity = 'unknown';
    if (/error|错误|违规/.test(text)) severity = 'error';
    else if (/warning|警告/.test(text)) severity = 'warning';
    else if (/info|提示/.test(text)) severity = 'info';

    return {
      index: index + 1,
      severity,
      rule,
      message,
      primitiveIds: refs,
      raw: item,
    };
  });

  if (passed === undefined) {
    passed = normalized.length === 0;
  }

  const summary = {
    errors: normalized.filter((item) => item.severity === 'error').length,
    warnings: normalized.filter((item) => item.severity === 'warning').length,
    infos: normalized.filter((item) => item.severity === 'info').length,
    unknown: normalized.filter((item) => item.severity === 'unknown').length,
  };

  return {
    passed: Boolean(passed),
    totalCount: normalized.length,
    summary,
    issues: normalized,
  };
}

async function takeScreenshot(): Promise<any> {
  const api = anyEda();

  const renderedAreaDataUrl = await tryCaptureRenderedAreaImageDataUrl();
  if (typeof renderedAreaDataUrl === 'string' && renderedAreaDataUrl.startsWith('data:')) {
    return { imageDataUrl: renderedAreaDataUrl };
  }

  if (api?.pcb_Document?.exportImage) {
    try {
      const dataUrl = await api.pcb_Document.exportImage('png');
      if (typeof dataUrl === 'string' && dataUrl.startsWith('data:')) {
        return { imageDataUrl: dataUrl };
      }
    } catch {
      // ignore
    }
  }

  if (api?.sys_Canvas?.toDataURL) {
    try {
      const dataUrl = await api.sys_Canvas.toDataURL('image/png');
      if (typeof dataUrl === 'string' && dataUrl.startsWith('data:')) {
        return { imageDataUrl: dataUrl };
      }
    } catch {
      // ignore
    }
  }

  throw new Error(`screenshot unavailable, save manually to ${BRIDGE_DIR}\\screenshot.png`);
}

async function executeCommand(cmd: BridgeCommand): Promise<BridgeResult> {
  const start = Date.now();
  try {
    let data: any;

    switch (cmd.action) {
      case 'ping':
        data = { message: 'pong', timestamp: Date.now() };
        break;
      case 'get_state':
        data = await getPCBState();
        break;
      case 'get_feature_support':
        data = await getFeatureSupport();
        break;
      case 'screenshot':
        data = await takeScreenshot();
        break;
      case 'get_silkscreens':
        data = await getSilkscreens(cmd.params);
        break;
      case 'move_silkscreen':
        data = await moveSilkscreen(cmd.params);
        break;
      case 'auto_silkscreen':
        data = await autoSilkscreen(cmd.params);
        break;
      case 'move_component':
        data = await moveComponent(cmd.params);
        break;
      case 'route_track':
        data = await routeTrack(cmd.params);
        break;
      case 'create_via':
        data = await createVia(cmd.params);
        break;
      case 'delete_via':
        data = await deleteVia(cmd.params);
        break;
      case 'get_tracks':
        data = await getTracks(cmd.params);
        break;
      case 'delete_tracks':
        data = await deleteTracks(cmd.params);
        break;
      case 'get_net_primitives':
        data = await getNetPrimitives(cmd.params);
        break;
      case 'relocate_component':
        data = await relocateComponent(cmd.params);
        break;
      case 'create_keepout_rect':
        data = await createKeepoutRect(cmd.params);
        break;
      case 'delete_region':
        data = await deleteRegion(cmd.params);
        break;
      case 'create_pour_rect':
        data = await createPourRect(cmd.params);
        break;
      case 'delete_pour':
        data = await deletePour(cmd.params);
        break;
      case 'create_differential_pair':
        data = await createDifferentialPair(cmd.params);
        break;
      case 'delete_differential_pair':
        data = await deleteDifferentialPair(cmd.params);
        break;
      case 'list_differential_pairs':
        data = await listDifferentialPairs();
        break;
      case 'create_equal_length_group':
        data = await createEqualLengthGroup(cmd.params);
        break;
      case 'delete_equal_length_group':
        data = await deleteEqualLengthGroup(cmd.params);
        break;
      case 'list_equal_length_groups':
        data = await listEqualLengthGroups();
        break;
      case 'run_drc':
        data = await runDRC();
        break;
      case 'get_pads':
        data = await getPads(cmd.params);
        break;
      case 'select_component': {
        const api = anyEda();
        if (!api?.pcb_SelectControl?.selectByDesignator) {
          throw new Error('select not supported');
        }
        await api.pcb_SelectControl.selectByDesignator(cmd.params.designator);
        data = { selected: cmd.params.designator };
        break;
      }
      case 'delete_selected': {
        const api = anyEda();
        if (!api?.pcb_SelectControl?.deleteSelected) {
          throw new Error('delete not supported');
        }
        await api.pcb_SelectControl.deleteSelected();
        data = { deleted: true };
        break;
      }
      case 'get_board_info':
        data = await getBoardInfo();
        break;
      case 'open_document':
        data = await openDocument(cmd.params);
        break;
      case 'get_schematic_state':
        data = await getSchematicState();
        break;
      case 'get_netlist':
        data = await getNetlist(cmd.params);
        break;
      case 'run_sch_drc':
        data = await runSchDrc(cmd.params);
        break;
      case 'create_pcb_component':
        data = await createPcbComponent(cmd.params);
        break;
      case 'sch_create_component':
        data = await schCreateComponent(cmd.params);
        break;
      case 'sch_create_wire':
        data = await schCreateWire(cmd.params);
        break;
      case 'sch_create_netlabel':
        data = await schCreateNetLabel(cmd.params);
        break;
      case 'sch_create_junction':
        data = await schCreateJunction(cmd.params);
        break;
      case 'sch_clear_schematic':
        data = await schClearAll();
        break;
      case 'sch_diagnose':
        data = await schDiagnose(cmd.params);
        break;
      case 'sch_diagnose_v2':
        data = await schDiagnoseV2(cmd.params);
        break;
      case 'sch_diagnose_v3':
        data = await schDiagnoseV3(cmd.params);
        break;
      case 'sch_diagnose_v4':
        data = await schDiagnoseV4(cmd.params);
        break;
      case 'sch_diagnose_v5':
        data = await schDiagnoseV5(cmd.params);
        break;
      case 'sch_diagnose_v6':
        data = await schDiagnoseV6(cmd.params);
        break;
      case 'sch_diagnose_v7':
        data = await schDiagnoseV7(cmd.params);
        break;
      case 'sch_diagnose_v8':
        data = await schDiagnoseV8(cmd.params);
        break;
      case 'sch_diagnose_v9':
        data = await schDiagnoseV9(cmd.params);
        break;
      case 'sch_diagnose_v10':
        data = await schDiagnoseV10(cmd.params);
        break;
      case 'sch_diagnose_v11':
        data = await schDiagnoseV11(cmd.params);
        break;
      case 'sch_diagnose_v12':
        data = await schDiagnoseV12(cmd.params);
        break;
      case 'sch_diagnose_v13':
        data = await schDiagnoseV13(cmd.params);
        break;
      case 'sch_diagnose_v14':
        data = await schDiagnoseV14(cmd.params);
        break;
      case 'sch_diagnose_v15':
        data = await schDiagnoseV15(cmd.params);
        break;
      case 'sch_diagnose_v16':
        data = await schDiagnoseV16(cmd.params);
        break;
      case 'sch_diagnose_v17':
        data = await schDiagnoseV17(cmd.params);
        break;
      case 'sch_diagnose_v18':
        data = await schDiagnoseV18(cmd.params);
        break;
      case 'sch_diagnose_v19':
        data = await schDiagnoseV19(cmd.params);
        break;
      case 'sch_diagnose_v20':
        data = await schDiagnoseV20(cmd.params);
        break;
      case 'sch_diagnose_v21':
        data = await schDiagnoseV21(cmd.params);
        break;
      case 'sch_diagnose_v22':
        data = await schDiagnoseV22(cmd.params);
        break;
      case 'sch_diagnose_v23':
        data = await schDiagnoseV23(cmd.params);
        break;
      case 'sch_diagnose_v24':
        data = await schDiagnoseV24(cmd.params);
        break;
      case 'sch_draw_bp2861':
        data = await schDrawBp2861(cmd.params);
        break;
      default:
        throw new Error(`unknown action: ${cmd.action}`);
    }

    return { id: cmd.id, success: true, data, durationMs: Date.now() - start };
  } catch (error) {
    return {
      id: cmd.id,
      success: false,
      error: error instanceof Error ? error.message : String(error),
      durationMs: Date.now() - start,
    };
  }
}

async function readCommand(): Promise<BridgeCommand | null> {
  const content = await readTextFile(COMMAND_FILE);
  if (!content || !content.trim()) return null;

  try {
    const cmd = JSON.parse(content) as BridgeCommand;
    if (!cmd || typeof cmd.timestamp !== 'number') return null;
    if (cmd.timestamp <= lastCommandTime) return null;
    return cmd;
  } catch {
    return null;
  }
}

async function clearCommand(): Promise<void> {
  await writeTextFile(COMMAND_FILE, '');
}

async function writeResult(result: BridgeResult): Promise<void> {
  await writeTextFile(RESULT_FILE, JSON.stringify(result, null, 2));
}

async function pollOnce(): Promise<void> {
  if (!bridgeEnabled || pollInProgress) return;

  pollInProgress = true;
  try {
    const cmd = await readCommand();
    if (!cmd) return;

    lastCommandTime = cmd.timestamp;
    await clearCommand();
    const result = await executeCommand(cmd);
    await writeResult(result);
    log(`command done: ${cmd.action} -> ${result.success ? 'ok' : 'fail'}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`poll error: ${message}`);
  } finally {
    pollInProgress = false;
  }
}

function startNativeInterval(): boolean {
  if (nativeIntervalHandle) return true;
  if (typeof setInterval !== 'function') return false;

  nativeIntervalHandle = setInterval(() => {
    void pollOnce();
  }, POLL_INTERVAL_MS);

  usingNativeTimer = true;
  usingSysTimer = false;
  return true;
}

function startSysInterval(): boolean {
  const timerApi = anyEda()?.sys_Timer;
  if (!timerApi?.setIntervalTimer) return false;

  const ok = timerApi.setIntervalTimer(TIMER_ID, POLL_INTERVAL_MS, () => {
    void pollOnce();
  });

  if (!ok) return false;

  usingNativeTimer = false;
  usingSysTimer = true;
  return true;
}

function stopIntervals(): void {
  if (nativeIntervalHandle) {
    try {
      clearInterval(nativeIntervalHandle);
    } catch {
      // ignore
    }
    nativeIntervalHandle = null;
  }

  if (usingSysTimer) {
    try {
      anyEda()?.sys_Timer?.clearIntervalTimer?.(TIMER_ID);
    } catch {
      // ignore
    }
  }

  usingNativeTimer = false;
  usingSysTimer = false;
}

async function ensureBridgeFiles(): Promise<void> {
  await ensureBridgeDir();
  const existing = await readTextFile(COMMAND_FILE);
  if (existing === undefined) {
    await writeTextFile(COMMAND_FILE, '');
  }
}

// ─── WebSocket transport ───

const EDA_WS_ID = 'jlc_bridge_ws';
let usingSysWs = false;

function wsCleanup(): void {
  if (wsReconnectHandle) {
    clearTimeout(wsReconnectHandle);
    wsReconnectHandle = null;
  }
  if (usingSysWs) {
    try { anyEda()?.sys_WebSocket?.close?.(EDA_WS_ID); } catch { /* ignore */ }
  }
  if (wsConnection) {
    try { wsConnection.close(); } catch { /* ignore */ }
    wsConnection = null;
  }
  wsConnected = false;
  usingSysWs = false;
}

function wsSend(data: Record<string, unknown>): void {
  const json = JSON.stringify(data);
  if (usingSysWs && wsConnected) {
    try { anyEda()?.sys_WebSocket?.send?.(EDA_WS_ID, json); return; } catch { /* fallthrough */ }
  }
  if (!wsConnection || wsConnection.readyState !== WebSocket.OPEN) return;
  try { wsConnection.send(json); } catch { /* ignore */ }
}

function wsPushEvent(event: string, payload?: Record<string, unknown>): void {
  wsSend({ type: 'event', event, data: payload ?? {} });
}

async function handleWsMessage(raw: string): Promise<void> {
  let msg: any;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }

  // Handle ping from gateway
  if (msg?.type === 'ping') {
    wsSend({ type: 'pong', id: msg.id, timestamp: Date.now(), payload: null });
    return;
  }

  // Handle command — support both flat and payload-wrapped formats
  if (msg?.type === 'command') {
    const action = msg.action ?? msg.payload?.action;
    const params = msg.params ?? msg.payload?.params ?? {};
    const cmdId = msg.id;
    if (!action || !cmdId) return;

    const cmd: BridgeCommand = {
      id: cmdId,
      action,
      params,
      timestamp: msg.timestamp ?? Date.now(),
    };
    lastCommandTime = cmd.timestamp;
    const result = await executeCommand(cmd);

    // Reply in gateway-expected format: { type: 'result', payload: { commandId, success, data, error } }
    wsSend({
      type: 'result',
      id: cmdId,
      timestamp: Date.now(),
      payload: {
        commandId: cmdId,
        success: result.success,
        data: result.data,
        error: result.error,
        durationMs: result.durationMs,
      },
    });
    log(`ws command done: ${cmd.action} -> ${result.success ? 'ok' : 'fail'}`);
  }
}

function scheduleWsReconnect(): void {
  if (wsReconnectHandle || !bridgeEnabled) return;
  wsReconnectHandle = setTimeout(() => {
    wsReconnectHandle = null;
    if (bridgeEnabled) {
      void connectWebSocket();
    }
  }, WS_RECONNECT_MS);
}

async function connectWebSocket(): Promise<boolean> {
  // Strategy 1: Use EDA's sys_WebSocket API (bypasses browser security restrictions)
  const sysWs = anyEda()?.sys_WebSocket;
  if (sysWs?.register) {
    return new Promise<boolean>((resolve) => {
      const timeout = setTimeout(() => { resolve(false); }, 5000);
      try {
        sysWs.register(
          EDA_WS_ID,
          WS_URL,
          // onMessage
          (ev: MessageEvent) => {
            const data = typeof ev.data === 'string' ? ev.data : '';
            if (data) void handleWsMessage(data);
          },
          // onConnected
          () => {
            clearTimeout(timeout);
            usingSysWs = true;
            wsConnection = null; // not using native WS
            wsConnected = true;
            stopIntervals();
            log('ws connected via sys_WebSocket, file polling stopped');
            wsSend({ type: 'hello', name: APP_NAME, version: APP_VERSION });
            resolve(true);
          },
        );
      } catch (e) {
        clearTimeout(timeout);
        log(`sys_WebSocket failed: ${e instanceof Error ? e.message : String(e)}`);
        resolve(false);
      }
    });
  }

  // Strategy 2: Native WebSocket (may be blocked by EDA security)
  if (typeof WebSocket === 'undefined') return false;

  return new Promise<boolean>((resolve) => {
    try {
      const ws = new WebSocket(WS_URL);

      const timeout = setTimeout(() => {
        try { ws.close(); } catch { /* ignore */ }
        resolve(false);
      }, 5000);

      ws.onopen = () => {
        clearTimeout(timeout);
        wsConnection = ws;
        wsConnected = true;
        usingSysWs = false;

        stopIntervals();
        log('ws connected via native WebSocket, file polling stopped');

        wsSend({ type: 'hello', name: APP_NAME, version: APP_VERSION });
        resolve(true);
      };

      ws.onmessage = (ev) => {
        const data = typeof ev.data === 'string' ? ev.data : '';
        if (data) void handleWsMessage(data);
      };

      ws.onclose = () => {
        clearTimeout(timeout);
        const wasConnected = wsConnected;
        wsConnection = null;
        wsConnected = false;

        if (wasConnected && bridgeEnabled) {
          log('ws disconnected, falling back to file polling');
          const timerStarted = startSysInterval() || startNativeInterval();
          if (!timerStarted) {
            log('warning: could not restart file polling after ws disconnect');
          }
        }

        scheduleWsReconnect();

        if (!wasConnected) resolve(false);
      };

      ws.onerror = () => {
        clearTimeout(timeout);
      };
    } catch {
      resolve(false);
    }
  });
}

async function startPolling(silent = false): Promise<void> {
  if (bridgeEnabled) return;

  await ensureBridgeFiles();
  bridgeEnabled = true;

  // Try WebSocket first
  const wsOk = await connectWebSocket();
  if (wsOk) {
    await saveEnabledPref(true);
    log(`bridge enabled (WebSocket)`);
    if (!silent) {
      showInfo([
        'Bridge enabled (WebSocket)',
        `WS endpoint: ${WS_URL}`,
        `Fallback: file polling`,
      ].join('\n'));
    }
    return;
  }

  // Fallback to file polling
  const timerStarted = startSysInterval() || startNativeInterval();
  if (!timerStarted) {
    bridgeEnabled = false;
    throw new Error('no available timer API (sys_Timer/setInterval)');
  }

  // Schedule WS reconnect in background
  scheduleWsReconnect();

  await saveEnabledPref(true);
  log(`bridge enabled (${getTimerMode()}, ws reconnecting in background)`);

  if (!silent) {
    showInfo([
      'Bridge enabled (file polling)',
      `Command file: ${COMMAND_FILE}`,
      `Result file: ${RESULT_FILE}`,
      `Poll interval: ${POLL_INTERVAL_MS}ms`,
      `Timer: ${getTimerMode()}`,
      `File API: ${getFileApiMode()}`,
      `WS: reconnecting in background...`,
    ].join('\n'));
  }
}

async function stopPolling(silent = false): Promise<void> {
  wsCleanup();
  stopIntervals();
  bridgeEnabled = false;
  await saveEnabledPref(false);
  log('bridge disabled');

  if (!silent) {
    showInfo('Bridge disabled');
  }
}

export function toggleBridge(): void {
  log('toggleBridge clicked');
  void (async () => {
    const enabled = bridgeEnabled || readEnabledPref();
    if (enabled) {
      await stopPolling();
      return;
    }

    try {
      await startPolling();
    } catch (error) {
      showError('Failed to enable bridge', error);
    }
  })();
}

export function showStatus(): void {
  log('showStatus clicked');
  void (async () => {
    const persisted = readEnabledPref();

    if (persisted && !bridgeEnabled) {
      try {
        await startPolling(true);
      } catch {
        // keep reporting stopped below
      }
    }

    const runtime = bridgeEnabled ? 'running' : 'stopped';
    const transport = wsConnected ? 'WebSocket' : (bridgeEnabled ? `file polling (${getTimerMode()})` : 'none');
    const lines = [
      `Bridge version: ${APP_VERSION}`,
      `Runtime: ${runtime}`,
      `Transport: ${transport}`,
      `Persisted enabled: ${persisted ? 'yes' : 'no'}`,
      `Command file: ${COMMAND_FILE}`,
      `Result file: ${RESULT_FILE}`,
      `Poll interval: ${POLL_INTERVAL_MS}ms`,
      `Timer: ${getTimerMode()}`,
      `File API: ${getFileApiMode()}`,
      `WS: ${wsConnected ? 'connected' : 'disconnected'}`,
      `Last command time: ${lastCommandTime || '(none)'}`,
    ];
    showInfo(lines.join('\n'), `${APP_NAME} Status v${APP_VERSION}`);
  })();
}

export async function testCommand(): Promise<void> {
  log('testCommand clicked');
  try {
    showInfo('Reading PCB state...', `${APP_NAME} Test`);
    const state = await getPCBState();
    const preview = state.components
      .slice(0, 5)
      .map((c: any) => `${c.designator}: (${c.x.toFixed(1)}, ${c.y.toFixed(1)})`);

    showInfo(
      [
        'Test success',
        `Components: ${state.components.length}`,
        `Nets: ${state.nets.length}`,
        `Bounds: (${state.boardBounds.minX.toFixed(1)}, ${state.boardBounds.minY.toFixed(1)}) - (${state.boardBounds.maxX.toFixed(1)}, ${state.boardBounds.maxY.toFixed(1)})`,
        '',
        'Top 5 components:',
        ...preview,
      ].join('\n'),
      `${APP_NAME} Test`,
    );
  } catch (error) {
    showError('Test failed', error);
  }
}

// ─── EDA event push via WebSocket ───

export function notifyPcbChanged(detail?: Record<string, unknown>): void {
  if (!wsConnected) return;
  wsPushEvent('pcb_changed', detail);
}

export function notifySelectionChanged(detail?: Record<string, unknown>): void {
  if (!wsConnected) return;
  wsPushEvent('selection_changed', detail);
}

export function activate(_status?: 'onStartupFinished', _arg?: string): void {
  void (async () => {
    try {
      await anyEda()?.sys_HeaderMenu?.replaceHeaderMenus?.((extensionConfig as any).headerMenus);
    } catch (error) {
      console.error(`[${APP_NAME}] replaceHeaderMenus failed`, error);
    }

    log(`plugin loaded (v${APP_VERSION})`);

    if (readEnabledPref()) {
      try {
        await startPolling(true);
        log('bridge auto-restored to running state');
      } catch (error) {
        showError('Auto-restore bridge failed', error);
      }
    } else {
      stopIntervals();
      bridgeEnabled = false;
    }
  })();
}
