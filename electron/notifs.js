const { spawn } = require('child_process')
const { EventEmitter } = require('events')
const fs = require('fs')
const path = require('path')
const readline = require('readline')
const { app } = require('electron')

// Notifikasi contoh untuk mode demo (npm run demo): melihat tampilan slide Notifikasi
// tanpa izin Windows. Waktunya dibuat relatif terhadap sekarang.
const ago = (min) => new Date(Date.now() - min * 60000).toISOString()
const demoItems = () => [
  { id: 1, app: 'whatsapp', appName: 'WhatsApp', appId: 'demo.whatsapp', from: 'Aldi', body: 'Bro, jadi rapat jam 3?', time: ago(1) },
  { id: 2, app: 'telegram', appName: 'Telegram', appId: 'demo.telegram', from: 'Grup Kampus', body: 'Dosen: tugas dikumpul besok', time: ago(6) },
  { id: 3, app: 'gmail', appName: 'Gmail', appId: 'demo.gmail', from: 'GitHub', body: 'Run failed: Ponycat build #12', time: ago(14) },
  { id: 4, app: 'other', appName: 'Windows Security', appId: 'demo.other', from: 'Pembaruan selesai', body: 'Perangkat kamu sudah aman', time: ago(32) },
]

class NotifBridge extends EventEmitter {
  constructor() {
    super()
    this.proc = null
    this.last = { ok: false, items: [] }
    this.stopped = false
    this.restarts = 0
    this.startedAt = 0
    this.restartTimer = null
  }

  start() {
    this.stopped = false
    if (process.env.ISLAND_DEMO_NOTIFS === '1') return this.startDemo()
    if (process.platform !== 'win32') {
      console.log('[notifs] hanya Windows')
      return
    }
    this.spawnHelper()
  }

  spawnHelper() {
    if (this.stopped || this.proc) return
    const script = app.isPackaged
      ? path.join(process.resourcesPath, 'app.asar.unpacked', 'electron', 'notifs.ps1')
      : path.join(__dirname, 'notifs.ps1')
    this.startedAt = Date.now()
    if (!fs.existsSync(script)) {
      this.reportHelperError(new Error(`Helper PowerShell tidak ditemukan: ${script}`))
      this.scheduleRestart()
      return
    }

    let proc
    try {
      proc = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
      )
    } catch (error) {
      this.reportHelperError(error)
      this.scheduleRestart()
      return
    }
    this.proc = proc

    const rl = readline.createInterface({ input: proc.stdout })
    rl.on('line', (raw) => {
      const line = raw.replace(/^\uFEFF/, '').trim()
      if (!line) return
      try {
        const data = JSON.parse(line)
        this.last = data
        this.emit('update', data)
      } catch (error) {
        console.error('[notifs] JSON helper tidak valid:', error.message)
      }
    })

    proc.stderr.on('data', (d) => console.error('[notifs]', String(d).trim()))
    proc.stdin.on('error', () => {})

    proc.on('error', (error) => {
      console.error('[notifs] gagal menjalankan helper:', error.message)
      if (this.proc === proc) this.proc = null
      this.reportHelperError(error)
      this.scheduleRestart()
    })

    // Jalankan lagi dengan jeda yang makin panjang; jangan menyerah (lihat media.js)
    proc.on('exit', (code, signal) => {
      if (this.proc !== proc) return
      this.proc = null
      if (this.stopped) return
      if (code !== 0) this.reportHelperError(new Error(`Helper berhenti (code=${code}, signal=${signal || 'none'})`))
      this.scheduleRestart()
    })
  }

  reportHelperError(error) {
    this.last = {
      ok: false,
      error: 'helper_unavailable',
      message: 'Helper notifikasi Windows tidak dapat dijalankan.',
      detail: String(error?.message || error),
      items: [],
    }
    this.emit('update', this.last)
  }

  scheduleRestart() {
    if (this.stopped || this.restartTimer) return
    if (Date.now() - this.startedAt > 60000) this.restarts = 0
    this.restarts += 1
    const delay = Math.min(3000 * 2 ** Math.min(this.restarts - 1, 4), 30000)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (!this.stopped && !this.proc) this.spawnHelper()
    }, delay)
  }

  // ---------- Mode demo ----------

  startDemo() {
    console.log('[notifs] mode demo aktif')
    this.demo = demoItems()
    this.pushDemo()
    // Kirim lagi setelah window selesai dimuat
    setTimeout(() => this.pushDemo(), 2500)
  }

  pushDemo() {
    this.last = { ok: true, access: 'Allowed', items: this.demo }
    this.emit('update', this.last)
  }

  command(cmd) {
    if (this.demo) {
      const [name, arg] = String(cmd).trim().split(/\s+/, 2)
      if (name === 'clear') this.demo = []
      if (name === 'dismiss') this.demo = this.demo.filter((n) => String(n.id) !== arg)
      return this.pushDemo()
    }
    if (!this.proc?.stdin?.writable) return
    try {
      this.proc.stdin.write(String(cmd) + '\n')
    } catch {
      // ignore
    }
  }

  stop() {
    this.stopped = true
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    if (this.proc) {
      try {
        this.proc.kill()
      } catch {
        // ignore
      }
      this.proc = null
    }
  }
}

module.exports = { NotifBridge }
