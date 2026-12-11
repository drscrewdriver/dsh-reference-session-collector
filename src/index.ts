/**
 * dsh-reference-session-collector 宿主半（T5.1）。
 *
 * - `export const inject = ['webServer']`（唯一声明；webStartup 不列，老线兼容
 *   ——trustedHosts 经 ctx.get 双名回退链 best-effort 读取）。
 * - 单条 fenced 路由 `GET/POST /api/dsh-reference-session-collector`，op 分发
 *   status / sessions / session / surface / recall / search / sync。
 * - 双通道注册（direct `ctx.get` + `ctx.inject` 迟到臂），duplicate-route
 *   容错（同 lib 双挂载 = 成功），`ctx.effect` 注销。
 * - webServer 缺席时插件本体照常同步，仅 HTTP 面缺失（fail-soft）。
 * - 启动延迟 2.5s 首轮 syncAll + interval 轮（缺省 5 分钟，env 可关/可调）；
 *   dispose 关库清定时器。
 *
 * - 跨插件读面：`drsReadFacade()` 返回绑本插件**活 QueryContext** 的只读门面（供
 *   消费方进程内调用，绕开宿主对插件服务端请求的 HTTP 鉴权）。消费方只需认这一个
 *   稳定符号，不必知道 QueryContext/store 的存在，也不必自己开库（自开库会多占一份
 *   常驻 summaries 与一个读事务，且要自己拿五个内部导出名）。库未就绪/已 dispose
 *   时返回 undefined，由消费方降级。
 *
 * 只读纪律：本文件不直接触碰会话文件——全部经 ProjectionSync 端口。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  createQueryContext,
  listSessions,
  recallReport,
  search,
  searchGrouped,
  sessionDetail,
  status,
  surfaceLedger,
  type QueryContext,
  type SessionDetailOptions,
} from './surface.ts'
import { openProjectionStore, type FrameWatermark, type ProjectionStore, type SessionRow } from './schema.ts'
import { projectSessionEvents, projectSessionIncremental } from './projection.ts'
import type { ProjectionPrior, SessionIncrementDelta, SessionProjection, SessionSummary } from './projection.ts'

// steward 式导出面：库/投影/切词/查询/同步 API 对消费方（与单测）可导入。
export { openProjectionStore, reloadSummaries, PROJECTION_SCHEMA_VERSION,
  type ProjectionStore, type SessionRow } from './schema.ts'
export { projectSessionEvents, extractSearchEventText, extractTitleFromEvents,
  type SessionProjection, type ProjectionSegment, type ProjectionReplace,
  type SessionSummary, type ProjectionOptions, type ExactCounter } from './projection.ts'
export { segmentForIndex, segmentQueryTerm, sanitizeFtsQuery } from './segment.ts'
export { stripInjectedBlocks, INJECTED_BLOCK_TAGS } from './strip-injected.ts'
export { createQueryContext, status, listSessions, sessionDetail, surfaceLedger,
  recallReport, search, searchGrouped, buildSearchSnippet, LedgerCache, LEDGER_LRU_CAP,
  type QueryContext, type GroupedSearchRequest, type GroupedSearchHit } from './surface.ts'
export { ProjectionSync, discoverSessionLogs, resolveDshHome, resolveIndexDir,
  resolveExactCounter, readArchivedSessionIds, startIntervalSync, resolveSyncIntervalMs,
  DEFAULT_SYNC_INTERVAL_MS, SYNC_INTERVAL_ENV, DISCOVERY_LIMIT,
  resolveSyncBudgetMs, DEFAULT_SYNC_BUDGET_MS, SYNC_BUDGET_ENV,
  type SyncResult, type SyncStorePort, type ProjectionPort } from './sync.ts'
export { decodeSessionLogBytes, decodeSessionLogFile, classifySessionHeader,
  readSessionGenerations, generationLogFilename,
  type DecodedEvent, type SessionLogRead } from './session-file-decode.ts'
export { decodeSessionLogBytesAsync, DEFAULT_YIELD_EVERY_FRAMES, DEFAULT_YIELD_EVERY_LINES }
  from './session-decode-async.ts'
import {
  ProjectionSync,
  resolveIndexDir,
  startIntervalSync,
  type SyncReplaceMeta,
  type SyncStorePort,
  type SyncWatermark,
} from './sync.ts'

/** 本插件声明的宿主服务（唯一声明；webStartup 走 ctx.get 回退臂）。 */
export const inject = ['webServer']

/** API 路由前缀（fenced 单条）。 */
export const DRS_API_PATH = '/api/dsh-reference-session-collector'

/** 启动首轮同步延迟（ms）——让路给宿主冷启动。 */
export const BOOT_SYNC_DELAY_MS = 2_500

/** webServer 服务面（结构化镜像，零 value import）。 */
interface WebServerLike {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): (() => void) | void
}

/** web runtime 服务面：绑定派生的可信 authority。 */
interface WebStartupLike {
  trustedHosts: readonly string[]
}

/** `webServer.register` 对同串 exact 路由抛 duplicate——双挂载视为成功（CCI 同款）。 */
const isDuplicateRouteError = (error: unknown): boolean =>
  String((error as Error)?.message ?? error).includes('duplicate exact route')

function asWebServer(value: unknown): WebServerLike | undefined {
  if (value === null || typeof value !== 'object') return undefined
  return typeof (value as WebServerLike).register === 'function' ? (value as WebServerLike) : undefined
}

function writeJson(res: ServerResponse, code: number, body: unknown): void {
  try {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
  } catch { /* 已发头的 mock res（单测面）忽略 */ }
  res.end(JSON.stringify(body))
}

/** Host 头信任门（steward isTrustedApiRequest 同款简化）：trustedHosts 缺席=放行。 */
function isTrustedRequest(req: IncomingMessage, trustedHosts: readonly string[] | undefined): boolean {
  if (trustedHosts === undefined || trustedHosts.length === 0) return true
  const host = req.headers['host']
  if (typeof host !== 'string') return false
  return trustedHosts.some(trusted => trusted.toLowerCase() === host.toLowerCase())
}

/** R5 水位在 meta 表的键（DDL 冻结不动，kv 面落）。 */
const BLOCKS_WATERMARK_META_KEY = 'blocks_watermark'

/** SyncReplaceMeta.frame → schema FrameWatermark（增量路径 roll 由 delta 终值合并）。 */
function frameFromMeta(meta: SyncReplaceMeta, delta?: SessionIncrementDelta): FrameWatermark | undefined {
  const frame = meta.frame
  if (frame === undefined) return undefined
  return {
    frame_offset: frame.frameOffset,
    frame_consumed: frame.frameConsumed,
    frame_roll_turn: frame.frameRollTurn ?? delta?.rollTurn ?? 0,
    frame_roll_step: frame.frameRollStep ?? delta?.rollStep ?? 0,
    frame_basis: frame.frameBasis,
    frame_artifact: frame.frameArtifact,
  }
}

/** sync 端口 → ProjectionStore 真身适配（dir 水位经常驻 Map 扫描）。 */
export function createStorePort(store: ProjectionStore): SyncStorePort {
  return {
    getSessionByDir(dirId: string): SyncWatermark | undefined {
      for (const row of store.summaries.values()) {
        if (row.dir_id !== dirId) continue
        return {
          sessionId: row.session_id,
          artifactBytes: row.artifact_bytes,
          artifactMtimeMs: row.artifact_mtime_ms,
          archived: row.archived,
          frameOffset: row.frame_offset,
          frameConsumed: row.frame_consumed,
          frameRollTurn: row.frame_roll_turn,
          frameRollStep: row.frame_roll_step,
          frameBasis: row.frame_basis,
          frameArtifact: row.frame_artifact,
          formatGeneration: row.format_generation,
        }
      }
      return undefined
    },
    replaceSession(projection: unknown, meta: SyncReplaceMeta): void {
      const frame = frameFromMeta(meta)
      store.replaceSession(projection as SessionProjection, meta.artifactBytes, meta.artifactMtimeMs, {
        archived: meta.archived === 1 ? 1 : 0,
        ...(frame !== undefined ? { frame } : {}),
      })
    },
    getSessionState(sessionId: string): unknown | undefined {
      const state = store.getSessionState(sessionId)
      if (state === undefined) return undefined
      const row = state.row
      // ProjectionPrior 桥接：sessions 行 → summary（camelCase）+ 窄视图 + 水位滚动值。
      const summary: SessionSummary = {
        sessionId: row.session_id,
        dirId: row.dir_id,
        title: row.title,
        cwd: row.cwd,
        eventCount: row.event_count,
        maxSeq: row.max_seq,
        turnCount: row.turn_count,
        segmentTokens: row.segment_tokens,
        surfaceTokens: row.surface_tokens,
        grossSaved: row.gross_saved,
        recallTokens: row.recall_tokens,
        compressPairs: row.compress_pairs,
        recallPairs: row.recall_pairs,
        basis: row.basis === 'ds-token' ? 'ds-token' : 'chars/4',
        lastTimeMs: row.last_time_ms,
        formatGeneration: row.format_generation,
      }
      const prior: ProjectionPrior = {
        summary,
        rollTurn: row.frame_roll_turn,
        rollStep: row.frame_roll_step,
        segments: state.segments.map(seg => ({
          seq: seg.seq,
          tokens: seg.tokens,
          onSurface: seg.on_surface as 0 | 1,
          compressed: seg.compressed as 0 | 1,
          replacedBy: seg.replaced_by,
          surfaceTokens: seg.surface_tokens,
        })),
        replaces: state.replaces.map(rep => ({
          seq: rep.seq,
          aTokens: rep.a_tokens,
          bTokens: rep.b_tokens,
          kind: rep.kind,
          live: rep.live as 0 | 1,
        })),
      }
      return prior
    },
    applyIncrement(sessionId: string, delta: unknown, meta: SyncReplaceMeta): void {
      const typed = delta as SessionIncrementDelta
      const frame = frameFromMeta(meta, typed)
      store.applyIncrement(sessionId, typed, meta.artifactBytes, meta.artifactMtimeMs, {
        archived: meta.archived === 1 ? 1 : 0,
        ...(frame !== undefined ? { frame } : {}),
      })
    },
    setSessionArchived(sessionId: string, archived: number): void {
      store.setArchived(sessionId, archived === 1 ? 1 : 0)
    },
    listProjectedDirs(): { dirId: string; sessionId: string }[] {
      const out: { dirId: string; sessionId: string }[] = []
      for (const row of store.summaries.values()) {
        out.push({ dirId: row.dir_id, sessionId: row.session_id })
      }
      return out
    },
    deleteSession(sessionId: string): void {
      store.deleteSession(sessionId)
    },
    blocksWatermark(): { current: number; last: number } {
      const current = Number((store.db.prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM blocks').get() as { m: number | bigint }).m)
      const row = store.db.prepare('SELECT value FROM meta WHERE key=?').get(BLOCKS_WATERMARK_META_KEY) as { value: string } | undefined
      const parsed = row === undefined ? 0 : Number(row.value)
      return { current, last: Number.isFinite(parsed) ? parsed : 0 }
    },
    setBlocksWatermark(value: number): void {
      store.db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run(BLOCKS_WATERMARK_META_KEY, String(value))
    },
  }
}

/** 请求处理依赖（导出面便于路由单测直调）。 */
export interface DrsHandlerDeps {
  query: QueryContext
  sync: { syncAll: () => Promise<unknown>; lastSyncResult: unknown; isSyncing: boolean }
  trustedHosts?: readonly string[]
}

/**
 * 省参自解析（CCI 无参臂契约）：max(last_time_ms) 的最活跃会话；
 * 同刻按 synced_at 新者；空库返回 undefined（调用侧 400）。
 */
function resolveLatestSessionId(query: QueryContext): string | undefined {
  let bestId: string | undefined
  let bestTime = -1
  let bestSync = ''
  for (const row of query.store.summaries.values()) {
    if (row.last_time_ms > bestTime || (row.last_time_ms === bestTime && row.synced_at > bestSync)) {
      bestId = row.session_id
      bestTime = row.last_time_ms
      bestSync = row.synced_at
    }
  }
  return bestId
}

/**
 * v5 参数解析（R3/R4）：`redact` 仅 '1' 为真，其余/非法=0（缺省原文臂）；
 * `tail` 正整数生效，非法/≤0=忽略（全量）。
 */
function parseRedact(url: URL): boolean {
  return url.searchParams.get('redact') === '1'
}

function parseTail(url: URL): number | undefined {
  const raw = url.searchParams.get('tail')
  if (raw === null) return undefined
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined
  return Math.floor(parsed)
}

/**
 * op 分发：GET `?op=…`；POST `?op=sync` 触发后台同步。
 * POST 的 op 只从 **query** 读（`{op:'sync'}` 落进 body 会 400 unknown POST op）。
 * 未知 op / 缺参 → 400（不留空壳）。
 */
export async function handleDrsRequest(deps: DrsHandlerDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!isTrustedRequest(req, deps.trustedHosts)) {
    writeJson(res, 403, { ok: false, error: 'forbidden' })
    return
  }
  // 延迟初始化未完成——投影面不可用（503）。
  if (deps.query === undefined) {
    writeJson(res, 503, { ok: false, error: 'initializing' })
    return
  }
  let url: URL
  try {
    url = new URL(req.url ?? DRS_API_PATH, 'http://localhost')
  } catch {
    writeJson(res, 400, { ok: false, error: 'bad url' })
    return
  }
  const op = url.searchParams.get('op') ?? ''
  const sessionId = url.searchParams.get('session') ?? ''
  const method = String(req.method ?? 'GET').toUpperCase()

  if (method === 'POST') {
    if (op !== 'sync') {
      writeJson(res, 400, { ok: false, error: `unknown POST op: ${op || '(missing)'}` })
      return
    }
    // 触发后台同步即回（syncing 旗标防撞轮，busy 轮自然合并到下一 interval）。
    void deps.sync.syncAll().catch(() => {})
    writeJson(res, 200, { ok: true, accepted: true, lastResult: deps.sync.lastSyncResult ?? null })
    return
  }

  switch (op) {
    case 'status': {
      // syncing：真实在跑旗标（单次触发即回、后台跑完才落 last_sync），
      // 消费方（dsh-search-index 深度同步）靠它判断慢扫何时落定。
      writeJson(res, 200, { ok: true, ...status(deps.query, deps.sync.lastSyncResult ?? null), syncing: deps.sync.isSyncing })
      return
    }
    case 'sessions': {
      const offset = Number(url.searchParams.get('offset') ?? '0')
      const limit = Number(url.searchParams.get('limit') ?? '50')
      writeJson(res, 200, { ok: true, ...listSessions(deps.query,
        Number.isFinite(offset) ? offset : 0,
        Number.isFinite(limit) ? limit : 50) })
      return
    }
    case 'session': {
      if (sessionId === '') {
        writeJson(res, 400, { ok: false, error: 'session parameter required' })
        return
      }
      const turn = url.searchParams.get('turn') ?? undefined
      const fields = url.searchParams.get('fields') ?? undefined
      const redact = parseRedact(url)
      const tail = parseTail(url)
      const detail = sessionDetail(deps.query, sessionId, {
        ...(turn === undefined ? {} : { turn }),
        ...(fields === undefined ? {} : { fields }),
        ...(tail === undefined ? {} : { tail }),
        ...(redact ? { redact: true } : {}),
      })
      if (detail.session === undefined) {
        writeJson(res, 200, { ok: true, session: null, rows: [] })
        return
      }
      writeJson(res, 200, { ok: true, ...detail })
      return
    }
    case 'surface': {
      const sid = sessionId !== '' ? sessionId : resolveLatestSessionId(deps.query)
      if (sid === undefined) {
        writeJson(res, 400, { ok: false, error: 'session parameter required (no sessions to resolve)' })
        return
      }
      const ledger = surfaceLedger(deps.query, sid)
      writeJson(res, 200, sessionId !== ''
        ? { ok: true, ...ledger }
        : { ok: true, ...ledger, resolved_session_id: sid, resolved_by: 'latest' })
      return
    }
    case 'recall': {
      const sid = sessionId !== '' ? sessionId : resolveLatestSessionId(deps.query)
      if (sid === undefined) {
        writeJson(res, 400, { ok: false, error: 'session parameter required (no sessions to resolve)' })
        return
      }
      const report = recallReport(deps.query, sid)
      writeJson(res, 200, sessionId !== ''
        ? { ok: true, ...report }
        : { ok: true, ...report, resolved_session_id: sid, resolved_by: 'latest' })
      return
    }
    case 'search': {
      const q = url.searchParams.get('q') ?? ''
      if (q === '') {
        writeJson(res, 400, { ok: false, error: 'q parameter required' })
        return
      }
      const redact = parseRedact(url)
      // 分组臂（steward 直连）：group=session 时走 searchGrouped，参数见
      // GroupedSearchRequest；缺省仍为逐文档平铺命中（CCI/既有调用不变）。
      if (url.searchParams.get('group') === 'session') {
        const kindsRaw = url.searchParams.get('kinds') ?? ''
        const archivedRaw = url.searchParams.get('archived')
        const fromRaw = url.searchParams.get('from')
        const toRaw = url.searchParams.get('to')
        const limitRaw = url.searchParams.get('limit')
        const grouped = searchGrouped(deps.query, {
          query: q,
          ...(kindsRaw === '' ? {} : { kinds: kindsRaw.split(',').map(k => k.trim()).filter(Boolean) }),
          ...(archivedRaw === 'active' || archivedRaw === 'archived' || archivedRaw === 'all'
            ? { archived: archivedRaw } : {}),
          ...(fromRaw !== null && Number.isFinite(Number(fromRaw)) ? { from: Number(fromRaw) } : {}),
          ...(toRaw !== null && Number.isFinite(Number(toRaw)) ? { to: Number(toRaw) } : {}),
          ...(url.searchParams.get('surface') === '0' ? { surfaceOnly: false } : {}),
          ...(url.searchParams.get('sort') === 'time' ? { sortBy: 'time' as const } : {}),
          ...(limitRaw !== null && Number.isFinite(Number(limitRaw)) ? { limit: Number(limitRaw) } : {}),
          ...(url.searchParams.get('expand') === '1' ? { expand: true } : {}),
          ...(redact ? { redact: true } : {}),
        })
        writeJson(res, 200, { ok: true, ...grouped })
        return
      }
      // kinds：与分组臂（:391）同口径——逗号分隔 / trim / 过滤空串；缺省不传即不过滤。
      const kindsRaw = url.searchParams.get('kinds') ?? ''
      const limitRaw = url.searchParams.get('limit')
      writeJson(res, 200, { ok: true, ...search(deps.query, q, {
        ...(sessionId === '' ? {} : { session: sessionId }),
        ...(limitRaw === null ? {} : { limit: Number(limitRaw) }),
        ...(redact ? { redact: true } : {}),
        ...(kindsRaw === '' ? {} : { kinds: kindsRaw.split(',').map(k => k.trim()).filter(Boolean) }),
      }) })
      return
    }
    default: {
      writeJson(res, 400, { ok: false, error: `unknown op: ${op || '(missing)'}` })
    }
  }
}

/** cordis 对未声明 inject 的服务面访问（属性读与 ctx.get）都会抛——两层安全
 * 包裹（装机实锤×2：请求期未保护读 webStartup/webRuntime → webServer 全局
 * 兑底 400 空体；Proxy 属性读臂同样需要 try）。 */
function safeReadService(ctx: Context, name: string): unknown {
  try {
    const direct = (ctx as unknown as Record<string, unknown>)[name]
    if (direct !== undefined) return direct
  } catch { /* Proxy 面：未声明服务属性读抛 */ }
  try {
    return typeof ctx.get === 'function' ? ctx.get(name) : undefined
  } catch {
    return undefined
  }
}

/**
 * 跨插件只读门面的返回形状：与 HTTP 面 `handleDrsRequest` 同字段
 * （消费方已按那套映射写）。
 */
export interface DrsReadFacade {
  /** 会话汇总分页（按 last_time_ms 降序）。 */
  listSessions: (offset?: number, limit?: number) => { total: number; rows: SessionRow[] }
  /** 单会话明细；opts.tail 缺省即全量（消费方的重建事实源臂依赖这点）。 */
  sessionDetail: (sessionId: string, opts?: SessionDetailOptions) => { session: SessionRow | undefined; rows: unknown[] }
  /** 全文检索（脱敏臂由 opts.redact 控制）。 */
  search: (query: string, opts?: { session?: string; limit?: number; redact?: boolean }) => { query: string; match: string; hits: Record<string, unknown>[] }
}

/**
 * 活 QueryContext（在 apply 的 setImmediate 臂赋值，dispose 时清空）。
 *
 * 为何要模块级一份：消费方从自己包作用域 `import` 本包时，在 **hoisted 布局**
 * （desktop profile 就是 `nodeLinker: hoisted`）下解析到同一物理 lib/index.js，
 * Node 的 ESM 缓存会返回**同一个模块实例**，因此读到的是这里已赋值的活库。
 * 若某个部署是 pnpm 隔离布局且两包各有链接副本，两侧会是不同实例、本变量在消费侧
 * 为 undefined——门面会诚实返回 undefined，消费方回退自开库，不会读到错数据。
 */
let liveQuery: QueryContext | undefined

/**
 * 取跨插件只读门面。库尚未就绪（apply 延迟初始化未完成）或已 dispose 时返回
 * **undefined**，不抛——让消费方自己决定降级口径（报不可用或回退 HTTP）。
 */
export function drsReadFacade(): DrsReadFacade | undefined {
  const ctx = liveQuery
  if (ctx === undefined) return undefined
  return {
    listSessions: (offset, limit) => listSessions(ctx, offset, limit),
    sessionDetail: (sessionId, opts) => sessionDetail(ctx, sessionId, opts),
    search: (query, opts) => search(ctx, query, opts),
  }
}

/**
 * 插件主体：apply() 立即返回，重活（开库/建 sync/注册路由）推迟到 setImmediate。
 * 宿主插件装载串行同步——apply 不返回则整列插件都装不上，前端一直 Loading plugins…。
 * @param ctx - host 插件上下文（webServer 声明注入；webStartup/webRuntime 回退臂）。
 */
export function apply(ctx: Context): void {
  const log = (level: 'info' | 'warn', message: string, ...args: unknown[]): void => {
    try {
      const logger = (ctx as unknown as { logger?: { warn?: (m: string, ...a: unknown[]) => void; info?: (m: string, ...a: unknown[]) => void } }).logger
      if (level === 'warn' && typeof logger?.warn === 'function') logger.warn(message, ...args)
      else if (level === 'info' && typeof logger?.info === 'function') logger.info(message, ...args)
      else console[level]('[dsh-reference-session-collector]', message, ...args)
    } catch { /* 日志面永不致命 */ }
  }

  // 延迟初始化状态（setImmediate 臂赋值；请求面兜底 503）。
  let store: ProjectionStore | undefined
  let query: QueryContext | undefined
  let sync: ProjectionSync | undefined
  let bootTimer: ReturnType<typeof setTimeout> | undefined
  let disposeInterval: () => void = () => {}
  let registered = false

  // trustedHosts best-effort（双名回退链，属性/get 两层 safe；缺席=放行）。
  const readStartupFace = (): WebStartupLike | undefined => {
    const direct = safeReadService(ctx, 'webStartup') ?? safeReadService(ctx, 'webRuntime')
    return direct !== null && typeof direct === 'object' ? direct as WebStartupLike : undefined
  }

  const depsFor = (): DrsHandlerDeps => {
    const startup = readStartupFace()
    return {
      query: query!,
      sync: sync!,
      ...(startup?.trustedHosts !== undefined ? { trustedHosts: startup.trustedHosts } : {}),
    }
  }

  const register = (webServer: WebServerLike, channel: 'direct' | 'inject'): void => {
    if (registered) return
    try {
      const off = webServer.register({
        kind: 'exact',
        path: DRS_API_PATH,
        handler: (req, res) => handleDrsRequest(depsFor(), req, res),
      })
      registered = true
      if (typeof off === 'function') {
        ctx.effect(() => off, 'dsh-reference-session-collector: /api route unregister')
      }
      log('info', 'drs api route registered (%s)', channel)
    } catch (error) {
      if (isDuplicateRouteError(error)) {
        registered = true
        log('info', 'drs api route already owned by second mount — ok')
        return
      }
      log('warn', 'drs api route registration failed (%s): %s', channel, String((error as Error)?.message ?? error))
    }
  }

  // 生命周期：dispose 清定时器 + 关库（同步登记，cleanup 在 dispose 时执行）。
  ctx.effect(() => {
    return () => {
      if (bootTimer !== undefined) clearTimeout(bootTimer)
      disposeInterval()
      store?.close()
      // 库已关 → 门面必须同步失效，否则消费方拿到的是指向已关 db 的 QueryContext。
      liveQuery = undefined
      query = undefined
    }
  }, 'dsh-reference-session-collector: projection lifecycle')

  // 延迟初始化：开库/建 sync/注册路由全部推迟，保证 apply 立即返回。
  setImmediate(() => {
    try {
      const storeDir = resolveIndexDir()
      store = openProjectionStore(storeDir)
      query = createQueryContext(store)
      // 对跨插件消费方暴露活查询面（见 drsReadFacade 注）。
      liveQuery = query

      sync = new ProjectionSync({
        store: createStorePort(store),
        project: (events, options) => projectSessionEvents(events, {
          dirId: options.dirId,
          ...(options.header === undefined ? {} : { header: options.header }),
          ...(options.exactCounter === undefined ? {} : {
            exactCounter: (text: string): number => {
              const count = options.exactCounter?.(text)
              return count !== undefined && count.kind === 'exact-tokenizer'
                ? count.tokens
                : Math.ceil(text.length / 4)
            },
          }),
        }),
        projectIncremental: (newEvents, prior, options) => projectSessionIncremental(newEvents, prior as ProjectionPrior, {
          dirId: options.dirId,
          ...(options.exactCounter === undefined ? {} : {
            exactCounter: (text: string): number => {
              const count = options.exactCounter?.(text)
              return count !== undefined && count.kind === 'exact-tokenizer'
                ? count.tokens
                : Math.ceil(text.length / 4)
            },
          }),
        }),
        log: (level, message, ...args) => log(level, message, ...args),
      })

      // 启动延迟首轮 sync + interval 轮。
      bootTimer = setTimeout(() => {
        /**
         * 首轮**同样受预算约束**。实测（smoke 真库 90 会话）首轮全量建库约 70s，
         * 远超 interval 30s：一次跑满既占主线程，又必然轮轮相撞（撞旗标直接 busy）。
         * 会话多时"一轮建不完"是正常形状，靠 resumeCursor 在后续 interval 轮里收敛；
         * 关键是日志不得把"部分完成"说成 done。
         */
        void sync!.syncAll().then(result => {
          if (result.budgetExhausted) {
            log('info', 'boot sync partial: updated=%d skipped=%d deferred=%d basis=%s %dms (续扫留给 interval 轮)',
              result.updated, result.skipped, result.deferred, result.basis, result.durationMs)
            return
          }
          log('info', 'boot sync done: updated=%d skipped=%d basis=%s %dms',
            result.updated, result.skipped, result.basis, result.durationMs)
        }).catch((error: unknown) => log('warn', 'boot sync failed: %s', String((error as Error)?.message ?? error)))
      }, BOOT_SYNC_DELAY_MS)
      disposeInterval = startIntervalSync(sync)

      // 双通道注册路由。
      const readService = (name: string): unknown => safeReadService(ctx, name)
      const active = asWebServer(readService('webServer'))
      if (active !== undefined) {
        register(active, 'direct')
        if (registered) return
      }
      try {
        ctx.inject(['webServer'], (injected) => {
          const webServer = asWebServer((injected as { webServer?: unknown }).webServer)
          if (webServer === undefined) {
            log('warn', 'webServer exposes no register() — drs api route not registered (projection sync keeps running)')
            return
          }
          register(webServer, 'inject')
        })
      } catch (error) {
        log('warn', 'webServer inject arm unavailable: %s — HTTP 面缺席，同步本体照常', String((error as Error)?.message ?? error))
      }

      log('info', 'deferred init done (store opened, sync started, routes registered)')
    } catch (error) {
      log('warn', 'deferred init failed — projection store 不可用（node:sqlite 缺席/目录不可写）：插件停用—— %s',
        String((error as Error)?.message ?? error))
    }
  })
}
