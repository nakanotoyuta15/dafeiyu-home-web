import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

describe('serve-dist & /__sync_proxy__ security', () => {
  it('serves static index.html and enforces SSRF/method guardrails on /__sync_proxy__', async () => {
    const tempDist = mkdtempSync(path.join(os.tmpdir(), 'chat-demo-dist-'))
    writeFileSync(path.join(tempDist, 'index.html'), '<!doctype html><html><body>ok</body></html>')
    const port = 18090 + Math.floor(Math.random() * 1000)
    const child = spawn(process.execPath, [path.join(rootDir, 'scripts/serve-dist.mjs')], {
      cwd: rootDir,
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DIST_DIR: tempDist },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('serve-dist startup timeout')), 5000)
        child.stdout.on('data', (chunk: Buffer) => {
          if (chunk.toString('utf8').includes('listening')) {
            clearTimeout(timer)
            resolve()
          }
        })
        child.on('exit', (code) => {
          clearTimeout(timer)
          reject(new Error(`serve-dist exited early with code ${code}`))
        })
      })

      const base = `http://127.0.0.1:${port}`

      const indexRes = await fetch(`${base}/`)
      assert.equal(indexRes.status, 200)
      const html = await indexRes.text()
      assert.ok(html.includes('<!doctype html>') || html.includes('<!DOCTYPE html>'))

      // 非 POST 请求必须被拒绝 (405)
      const getProxy = await fetch(`${base}/__sync_proxy__`)
      assert.equal(getProxy.status, 405)

      // 禁止代理访问云元数据地址 (403)
      const metadataBlocked = await fetch(`${base}/__sync_proxy__`, {
        method: 'POST',
        headers: {
          'x-sync-target-url': 'http://169.254.169.254/latest/meta-data/',
          'x-sync-method': 'GET',
        },
      })
      assert.equal(metadataBlocked.status, 403)

      // 禁止代理访问本机回环地址 (403)
      const loopbackBlocked = await fetch(`${base}/__sync_proxy__`, {
        method: 'POST',
        headers: {
          'x-sync-target-url': 'http://127.0.0.1:8080/secret',
          'x-sync-method': 'GET',
        },
      })
      assert.equal(loopbackBlocked.status, 403)
    } finally {
      child.kill()
      rmSync(tempDist, { recursive: true, force: true })
    }
  })
})
