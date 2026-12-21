import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptsDir = path.dirname(fileURLToPath(import.meta.url))
const serverScript = path.join(scriptsDir, 'serve-dist.mjs')
const logFile = path.join(scriptsDir, 'service.log')
const host = process.env.HOST ?? '127.0.0.1'
const port = Number.parseInt(process.env.PORT ?? '8090', 10)

const log = (msg) => {
  try {
    appendFileSync(logFile, `[${new Date().toISOString()}] ${msg}\n`, 'utf8')
  } catch {
    // 忽略日志写入错误
  }
}

const isPortListening = () =>
  new Promise((resolve) => {
    const socket = net.createConnection({ host, port })
    socket.setTimeout(800)
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('timeout', () => {
      socket.destroy()
      resolve(false)
    })
    socket.once('error', () => {
      socket.destroy()
      resolve(false)
    })
  })

const runLoop = async () => {
  if (await isPortListening()) {
    // 已有实例监听 8090，单例静默退出
    process.exit(0)
  }

  let consecutiveFastExits = 0
  while (true) {
    const startedAt = Date.now()
    log(`Starting serve-dist.mjs on ${host}:${port}`)
    const exitCode = await new Promise((resolve) => {
      const child = spawn(process.execPath, [serverScript], {
        cwd: path.resolve(scriptsDir, '..'),
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      })
      child.stderr.on('data', (chunk) => {
        log(`stderr: ${chunk.toString('utf8').trim()}`)
      })
      child.on('exit', (code) => resolve(code ?? 0))
      child.on('error', (err) => {
        log(`spawn error: ${err.message}`)
        resolve(1)
      })
    })

    if (exitCode === 0) {
      log('serve-dist.mjs exited cleanly.')
      break
    }

    const elapsed = Date.now() - startedAt
    consecutiveFastExits = elapsed < 5000 ? consecutiveFastExits + 1 : 0
    const delayMs = Math.min(30_000, 2_000 * Math.pow(2, Math.min(consecutiveFastExits, 4)))
    log(`serve-dist.mjs exited with code ${exitCode}, restarting in ${delayMs}ms`)
    await new Promise((r) => setTimeout(r, delayMs))
    if (await isPortListening()) {
      log('Port is already listening again, daemon exiting.')
      break
    }
  }
}

void runLoop()
