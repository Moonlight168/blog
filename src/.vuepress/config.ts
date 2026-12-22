import { defineUserConfig } from "vuepress";
import { viteBundler } from "@vuepress/bundler-vite";
import theme from "./theme.js";
import { getDirname, path } from 'vuepress/utils'
import { registerComponentsPlugin } from "@vuepress/plugin-register-components";
import { jobs, fetchLog } from '../../data/jobs-store.mjs';
import { checkin } from '../../data/checkin-store.mjs';
import { answerHistoryPlugin } from './plugins/answer-history.js';

const __dirname = import.meta.dirname || getDirname(import.meta.url)
const componentsDir = path.resolve(__dirname, 'components');

// 通用 JSON 响应辅助
function json(res, code, body) {
  res.statusCode = code
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(body))
}

// 读 POST body 为 JSON
function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk.toString('utf-8') })
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}) }
      catch (e) { reject(e) }
    })
    req.on('error', reject)
  })
}

// 人才储备库自动判定：
//   applied=1 或 5（已投递/已结束）+ applied_at 距今 > 21 天 + result 为空 → result=-10（人才储备库）
//   已有 result(过/挂/撤回/其他) 不覆盖；applied=0/4（待投递/已 offer）不触发
const TALENT_POOL_DAYS = 21
const applyTalentPoolRule = (rows) => {
  if (!Array.isArray(rows) || rows.length === 0) return rows
  const nowMs = Date.now()
  let mutated = false
  const out = rows.map((row) => {
    const ap = Number(row.applied ?? 0)
    if (ap !== 1 && ap !== 5) return row
    const rs = row.result == null ? null : Number(row.result)
    if (rs != null) return row  // 已有定性结果,不覆盖
    const apAt = row.applied_at
    if (!apAt || typeof apAt !== 'string') return row
    const ts = Date.parse(apAt.length > 10 ? apAt : `${apAt}T00:00:00`)
    if (Number.isNaN(ts)) return row
    const days = (nowMs - ts) / 86400000
    if (days > TALENT_POOL_DAYS) {
      mutated = true
      return { ...row, result: -10 }
    }
    return row
  })
  return mutated ? out : rows
}
function applyTalentPoolRuleTo(rows) {
  return applyTalentPoolRule(rows)
}

// ============================================================
//  Offer API Vite Plugin (enforce: 'pre')
//
//  关键发现:server.middlewares.use('/api', handler) 会先剥离
//  /api 前缀,然后把 pathname='/jobs/stats' 传给 handler
//  (不是 '/api/jobs/stats')
//
//  所以内部判断用剥离后的 pathname
// ============================================================
async function handleApi(req, res) {
  const u = new URL(req.url, 'http://localhost')
  const pathname = u.pathname
  const method = req.method

  // ---------- /jobs/stats ----------
  if (pathname === '/jobs/stats' && method === 'GET') {
    try {
      return json(res, 200, { success: true, stats: jobs.stats() })
    } catch (e) {
      return json(res, 500, { success: false, error: e.message })
    }
  }

  // ---------- /jobs/delete ----------
  // 支持 { id } 或 { ids: [] }；批量时循环单条 delete，沿用现有行为
  if (pathname === '/jobs/delete' && method === 'POST') {
    try {
      const body = await readBody(req)
      const ids = Array.isArray(body.ids)
        ? body.ids.filter(v => v !== null && v !== undefined)
        : (body.id !== undefined && body.id !== null ? [body.id] : [])
      if (ids.length === 0) return json(res, 400, { success: false, error: 'id / ids 必填' })
      let deleted = 0
      for (const id of ids) {
        if (jobs.delete(id)) deleted++
      }
      return json(res, 200, { success: true, deleted, total: ids.length })
    } catch (e) {
      return json(res, 500, { success: false, error: e.message })
    }
  }

  // ---------- /jobs/patch ----------
  if (pathname === '/jobs/patch' && method === 'POST') {
    try {
      const { id, ...patch } = await readBody(req)
      if (!id) return json(res, 400, { success: false, error: 'id 必填' })
      const existing = jobs.findById(id)
      if (!existing) return json(res, 404, { success: false, error: 'not found' })
      // 人才储备库(result=-10)是后端自动判定,前端不能写入
      if (patch.result !== undefined && Number(patch.result) === -10) {
        return json(res, 400, { success: false, error: '人才储备库不可手动设置,由 21 天自动判定' })
      }
      // 用户改了 applied_at → 触发人才储备库重判,清空 result 让 GET 时重新计算
      if (patch.applied_at !== undefined && patch.applied_at !== existing.applied_at) {
        patch.result = null
      }
      // 同步:result=-1(挂) → applied=5(已结束)
      if (patch.result !== undefined && Number(patch.result) === -1) {
        patch.applied = 5
      }
      const result = jobs.upsert({ ...existing, ...patch })
      return json(res, 200, { success: true, ...result })
    } catch (e) {
      return json(res, 500, { success: false, error: e.message })
    }
  }

  // ---------- /jobs ----------
  if (pathname === '/jobs' && method === 'GET') {
    try {
      const opts = {
        category:      u.searchParams.get('category')?.split(',').filter(Boolean),
        city:          u.searchParams.get('city')?.split(',').filter(Boolean),
        applied:       u.searchParams.get('applied') !== null ? u.searchParams.get('applied') === '1' : undefined,
        isPlaceholder: u.searchParams.get('placeholder') !== null ? u.searchParams.get('placeholder') === '1' : undefined,
        keyword:       u.searchParams.get('q') || undefined,
        weekend:       u.searchParams.get('weekend') || undefined,
        limit:         u.searchParams.get('limit') ? Number(u.searchParams.get('limit')) : undefined,
        offset:        u.searchParams.get('offset') ? Number(u.searchParams.get('offset')) : undefined,
      }
      const data = applyTalentPoolRuleTo(jobs.findAll(opts))
      const stats = jobs.stats()
      return json(res, 200, { success: true, data, stats })
    } catch (e) {
      return json(res, 500, { success: false, error: e.message })
    }
  }

  if (pathname === '/jobs' && method === 'POST') {
    try {
      const body = await readBody(req)
      if (!Array.isArray(body.jobs)) return json(res, 400, { success: false, error: 'jobs 必须是数组' })
      const result = jobs.bulkInsert(body.jobs, { source: body.source || 'manual', skipExisting: false })
      return json(res, 200, { success: true, ...result })
    } catch (e) {
      return json(res, 500, { success: false, error: e.message })
    }
  }

  // ---------- /refresh-jobs ----------
  if (pathname === '/refresh-jobs' && method === 'POST') {
    const { execFile } = await import('node:child_process')
    const { promisify } = await import('node:util')
    const execFileP = promisify(execFile)
    try {
      // Windows 上 npm 是 .cmd 文件，需要 shell 启动；否则 spawn EINVAL
      const isWin = process.platform === 'win32'
      const { stdout, stderr } = await execFileP(
        isWin ? 'npm.cmd' : 'npm',
        ['run', 'fetch:jobs'],
        { cwd: process.cwd(), maxBuffer: 50 * 1024 * 1024, timeout: 10 * 60 * 1000, shell: isWin }
      )
      // 取最近一条 fetch_log 行作为结构化结果
      const lastLog = fetchLog.recent(1)[0] || null
      return json(res, 200, {
        success: true,
        output: stdout,
        stderr: (stderr || '').slice(0, 2000),
        log: lastLog,
      })
    } catch (e) {
      const lastLog = fetchLog.recent(1)[0] || null
      return json(res, 200, {
        success: false,
        output: e.stdout || '',
        stderr: (e.stderr || '').slice(0, 2000),
        error: e.message,
        log: lastLog,
      })
    }
  }

  // ---------- /fetch-log ----------
  if (pathname === '/fetch-log' && method === 'GET') {
    try {
      return json(res, 200, { success: true, data: fetchLog.recent(20) })
    } catch (e) {
      return json(res, 500, { success: false, error: e.message })
    }
  }

  // ---------- /companies — 扫描 src/private/hires/offer/**/*.md,返回 [{ name, route }] ----------
  if (pathname === '/companies' && method === 'GET') {
    try {
      const { readdirSync, statSync, readFileSync } = await import('node:fs')
      const { join, relative, sep } = await import('node:path')
      const OFFER_DIR = join(process.cwd(), 'src/private/hires/offer')
      const items = []
      const walk = (dir) => {
        for (const f of readdirSync(dir)) {
          const p = join(dir, f)
          if (statSync(p).isDirectory()) walk(p)
          else if (f.endsWith('.md')) {
            const rel = relative(OFFER_DIR, p).split(sep).join('/').replace(/\.md$/, '')
            const name = f.replace(/\.md$/, '').trim()
            items.push({ name, route: '/private/hires/offer/' + rel })
          }
        }
      }
      try { walk(OFFER_DIR) } catch (e) { /* dir not exist */ }
      return json(res, 200, { success: true, data: items })
    } catch (e) {
      return json(res, 500, { success: false, error: e.message })
    }
  }

  // ---------- 打卡 /checkin ----------
  if (pathname === '/checkin' && method === 'GET') {
    try {
      const date = u.searchParams.get('date')
      return json(res, 200, { success: true, ...checkin.getDay(date) })
    } catch (e) {
      return json(res, 500, { success: false, error: e.message })
    }
  }

  if (pathname === '/checkin/toggle' && method === 'POST') {
    try {
      const { date, slotId, logId } = await readBody(req)
      checkin.toggle({ date, slotId, logId })
      return json(res, 200, { success: true })
    } catch (e) {
      return json(res, 500, { success: false, error: e.message })
    }
  }

  if (pathname === '/checkin/slot-title' && method === 'POST') {
    try {
      const { date, slotId, title } = await readBody(req)
      checkin.setSlotTitle({ date, slotId, title })
      return json(res, 200, { success: true })
    } catch (e) {
      return json(res, 500, { success: false, error: e.message })
    }
  }

  if (pathname === '/checkin/heatmap' && method === 'GET') {
    try {
      const from = u.searchParams.get('from')
      const to = u.searchParams.get('to')
      return json(res, 200, { success: true, data: checkin.heatmap(from, to) })
    } catch (e) {
      return json(res, 500, { success: false, error: e.message })
    }
  }

  if (pathname === '/checkin/template' && method === 'GET') {
    try {
      return json(res, 200, { success: true, data: checkin.getTemplate() })
    } catch (e) {
      return json(res, 500, { success: false, error: e.message })
    }
  }

  if (pathname === '/checkin/template' && method === 'POST') {
    try {
      const { rows } = await readBody(req)
      return json(res, 200, { success: true, data: checkin.setTemplate(rows) })
    } catch (e) {
      return json(res, 500, { success: false, error: e.message })
    }
  }

  if (pathname === '/checkin/task' && method === 'POST') {
    try {
      const { date, title } = await readBody(req)
      return json(res, 200, { success: true, ...checkin.addTask({ date, title }) })
    } catch (e) {
      return json(res, 500, { success: false, error: e.message })
    }
  }

  if (pathname === '/checkin/task/delete' && method === 'POST') {
    try {
      const { logId } = await readBody(req)
      return json(res, 200, { success: checkin.deleteTask(logId) })
    } catch (e) {
      return json(res, 500, { success: false, error: e.message })
    }
  }

  // ---------- 兼容旧接口 ----------
  if (pathname === '/read-applications' && method === 'GET') {
    try {
      const data = applyTalentPoolRule(jobs.findAll({ isPlaceholder: 0 }))
      return json(res, 200, { success: true, data })
    } catch (e) {
      return json(res, 500, { success: false, error: e.message })
    }
  }

  if (pathname === '/save-applications' && method === 'POST') {
    try {
      const body = await readBody(req)
      if (!Array.isArray(body.jobs)) return json(res, 400, { success: false, error: 'jobs 必须是数组' })
      const result = jobs.bulkInsert(body.jobs, { source: 'manual', skipExisting: false })
      json(res, 200, { success: true, count: result.added, ...result })
    } catch (e) {
      json(res, 500, { success: false, error: e.message })
    }
  }

  // 未匹配 → 405
  return json(res, 405, { success: false, error: 'API not found: ' + pathname })
}

const offerApiPlugin = {
  name: 'offer-api',
  enforce: 'pre',
  configureServer(server) {
    console.log('[offer-api] ★ configureServer called, registering /api middleware')
    // 单个 /api 前缀的 middleware,内部按 pathname 分发
    server.middlewares.use('/api', async (req, res, next) => {
      console.log('[offer-api] →', req.method, req.url)
      await handleApi(req, res)
      // handleApi 总是自己处理完 response,不需要 next
    })
  },
}

export default defineUserConfig({
    base: "/",
    lang: "zh-CN",
    theme: theme,
    port: 8888,
    bundler: viteBundler({
      viteOptions: {
        plugins: [offerApiPlugin],
      },
    }),

    // 注:VuePress 2 / @vuepress/markdown 不支持 markdown.link.preprocess 钩子。
    // 也尝试过 extendsMarkdown + markdown-it core.ruler 改 link token,但实际渲染
    // 出来仍是相对路径。改回绝对路径字面量最可靠。
    // 路径常量统一维护在项目根 .env 的 ANSWER_HISTORY_REL,只在文档里参考使用。

    plugins: [
        {
            name: "exclude-private-pages",
            extendsMarkdown(_markdown, app) {
                // VuePress creates pages after this hook. Use the actual app mode.
                if (app.env.isBuild) app.options.pagePatterns.push("!private/**");
            },
        },
        registerComponentsPlugin({
            componentsDir: componentsDir
        }),
        answerHistoryPlugin(),
    ],
    head: [
        [
            'script', {}, `
      var _hmt = _hmt || [];
      (function() {
        var hm = document.createElement("script");
        hm.src = "https://hm.baidu.com/hm.js/4854a35f85e77afdd57bc6802b616bde";
        var s = document.getElementsByTagName("script")[0];
        s.parentNode.insertBefore(hm, s);
      })();
    `]
    ],
})
