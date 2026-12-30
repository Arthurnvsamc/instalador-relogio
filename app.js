'use strict'
// Converte um .zab para "preview" no navegador, publica no GitHub e mostra o QR.
const REPO = 'Arthurnvsamc/instalador-relogio'
const BRANCH = 'pacotes' // guarda só o último pacote, sem histórico
const TREX3 = [8126720, 8126721]
const $ = (id) => document.getElementById(id)

// ---- zip ----
async function pipe(data, stream) {
  return new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(stream)).arrayBuffer())
}

function readZip(buf) {
  const v = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('não é um .zip/.zab válido')
  const count = v.getUint16(eocd + 10, true)
  let p = v.getUint32(eocd + 16, true)
  const files = new Map()
  for (let n = 0; n < count; n++) {
    if (v.getUint32(p, true) !== 0x02014b50) throw new Error('índice do .zip danificado')
    const method = v.getUint16(p + 10, true)
    const csize = v.getUint32(p + 20, true)
    const nameLen = v.getUint16(p + 28, true)
    const skip = nameLen + v.getUint16(p + 30, true) + v.getUint16(p + 32, true)
    const local = v.getUint32(p + 42, true)
    const name = new TextDecoder().decode(buf.subarray(p + 46, p + 46 + nameLen))
    files.set(name, async () => {
      const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true)
      const data = buf.subarray(start, start + csize)
      if (method === 0) return data.slice()
      if (method === 8) return pipe(data, new DecompressionStream('deflate-raw'))
      throw new Error('compressão não suportada em ' + name)
    })
    p += 46 + skip
  }
  return files
}

const CRC = Int32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1
  return n
})
function crc32(buf) {
  let c = -1
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}

async function writeZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  const d = new Date()
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  for (const { name, data } of entries) {
    const nameBuf = new TextEncoder().encode(name)
    const isDir = name.endsWith('/')
    const comp = isDir ? new Uint8Array(0) : await pipe(data, new CompressionStream('deflate-raw'))
    // campos comuns aos dois cabeçalhos
    const common = (v, at) => {
      v.setUint16(at, 20, true)
      v.setUint16(at + 2, 0x0800, true)
      v.setUint16(at + 4, isDir ? 0 : 8, true)
      v.setUint16(at + 6, time, true)
      v.setUint16(at + 8, date, true)
      v.setUint32(at + 10, isDir ? 0 : crc32(data), true)
      v.setUint32(at + 14, comp.length, true)
      v.setUint32(at + 18, isDir ? 0 : data.length, true)
      v.setUint16(at + 22, nameBuf.length, true)
    }
    const lh = new DataView(new ArrayBuffer(30))
    lh.setUint32(0, 0x04034b50, true)
    common(lh, 4)
    locals.push(new Uint8Array(lh.buffer), nameBuf, comp)
    const ch = new DataView(new ArrayBuffer(46))
    ch.setUint32(0, 0x02014b50, true)
    ch.setUint16(4, 20, true)
    common(ch, 6)
    ch.setUint32(38, isDir ? 0x10 : 0, true)
    ch.setUint32(42, offset, true)
    centrals.push(new Uint8Array(ch.buffer), nameBuf)
    offset += 30 + nameBuf.length + comp.length
  }
  const size = centrals.reduce((n, c) => n + c.length, 0)
  const end = new DataView(new ArrayBuffer(22))
  end.setUint32(0, 0x06054b50, true)
  end.setUint16(8, entries.length, true)
  end.setUint16(10, entries.length, true)
  end.setUint32(12, size, true)
  end.setUint32(16, offset, true)
  return new Uint8Array(await new Blob([...locals, ...centrals, end.buffer]).arrayBuffer())
}

async function rewrite(buf, change) {
  const entries = []
  for (const [name, read] of readZip(buf)) {
    const data = name.endsWith('/') ? new Uint8Array(0) : await read()
    entries.push({ name, data: await change(name, data) })
  }
  return writeZip(entries)
}

// ---- pacote ----
const json = (bytes) => JSON.parse(new TextDecoder().decode(bytes))

async function appJsonOf(zpk) {
  try {
    const dev = readZip(await readZip(zpk).get('device.zip')())
    return json(await dev.get('app.json')())
  } catch (e) {
    return null
  }
}

// Escolhe o pacote da tela 480x480 / T-Rex 3 dentro do .zab
async function pickZpk(zab) {
  const files = readZip(zab)
  let names = [...files.keys()].filter((f) => f.endsWith('.zpk'))
  if (!names.length) throw new Error('nenhum pacote .zpk dentro do .zab')
  if (files.has('manifest.json')) {
    const m = json(await files.get('manifest.json')())
    const hits = (m.zpks || [])
      .filter((z) => files.has(z.name) && (z.platforms || []).some((p) => p.screenResolution === '480x480'))
      .map((z) => z.name)
    if (hits.length) names = hits
  }
  if (names.length > 1) {
    for (const n of names) {
      const a = await appJsonOf(await files.get(n)())
      if (a && (a.platforms || []).some((p) => TREX3.includes(Number(p.deviceSource)))) {
        names = [n]
        break
      }
    }
  }
  return files.get(names[0])()
}

async function toPreview(zab) {
  let app = null
  const zpk = await rewrite(await pickZpk(zab), async (name, data) => {
    if (name !== 'device.zip' && name !== 'app-side.zip') return data
    return rewrite(data, async (inner, bytes) => {
      if (inner !== 'app.json') return bytes
      const a = json(bytes)
      app = app || a.app
      a.packageInfo = { ...a.packageInfo, mode: 'preview', timeStamp: Math.floor(Date.now() / 1000) }
      return new TextEncoder().encode(JSON.stringify(a))
    })
  })
  if (!app) throw new Error('app.json não encontrado no pacote')
  return { zpk, app }
}

// ---- GitHub ----
async function api(method, path, body) {
  const r = await fetch('https://api.github.com/repos/' + REPO + path, {
    method,
    cache: 'no-store',
    headers: { Authorization: 'Bearer ' + $('chave').value.trim(), Accept: 'application/vnd.github+json' },
    body: body && JSON.stringify(body),
  })
  if (r.ok) return r.status === 204 ? null : r.json()
  const e = new Error(
    r.status === 401 ? 'O GitHub recusou a chave (errada ou vencida).'
      : r.status === 403 || r.status === 404 ? 'A chave não tem permissão neste repositório. Ela precisa de "Contents: Read and write".'
        : 'O GitHub respondeu com erro ' + r.status + '.'
  )
  e.status = r.status
  throw e
}

function base64(bytes) {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

// Commit sem pai: o ramo aponta só para o pacote atual.
async function publish(zpk) {
  const blob = await api('POST', '/git/blobs', { content: base64(zpk), encoding: 'base64' })
  const tree = await api('POST', '/git/trees', { tree: [{ path: 'app.zip', mode: '100644', type: 'blob', sha: blob.sha }] })
  const commit = await api('POST', '/git/commits', { message: 'Pacote para instalar', tree: tree.sha, parents: [] })
  try {
    await api('PATCH', '/git/refs/heads/' + BRANCH, { sha: commit.sha, force: true })
  } catch (e) {
    if (e.status !== 422 && e.status !== 404) throw e
    await api('POST', '/git/refs', { ref: 'refs/heads/' + BRANCH, sha: commit.sha })
  }
  return 'raw.githubusercontent.com/' + REPO + '/' + commit.sha + '/app.zip'
}

// ---- tela ----
function status(text, kind) {
  $('status').textContent = text
  $('status').className = kind || ''
}

function qr(text) {
  const q = QRCODE(0, 'M')
  q.addData(text)
  q.make()
  const n = q.getModuleCount()
  let d = ''
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) d += `M${c + 4} ${r + 4}h1v1h-1z`
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n + 8} ${n + 8}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#000"/></svg>`
}

let busy = false
async function send(file) {
  if (!file || busy) return
  $('resultado').hidden = true
  if (!$('chave').value.trim()) return status('Cole a chave do GitHub antes de escolher o arquivo.', 'erro')
  busy = true
  try {
    status('Convertendo o pacote…')
    const { zpk, app } = await toPreview(new Uint8Array(await file.arrayBuffer()))
    status('Publicando no GitHub…')
    const path = await publish(zpk)
    remember()
    $('qr').innerHTML = qr('zpkd1://' + path)
    $('qr').dataset.url = 'zpkd1://' + path
    $('app').textContent = app.appName + ' ' + ((app.version && app.version.name) || '')
    $('meta').textContent = 'appId ' + app.appId + ' · ' + Math.round(zpk.length / 1024) + ' KB'
    $('resultado').hidden = false
    status('Pronto. Leia o QR code com o app Zepp.', 'ok')
  } catch (e) {
    status(e instanceof TypeError ? 'Não consegui falar com o GitHub. Confira a internet (a rede pode estar bloqueando api.github.com).' : e.message, 'erro')
  } finally {
    busy = false
  }
}

function remember() {
  if ($('lembrar').checked) localStorage.setItem('chave', $('chave').value.trim())
  else localStorage.removeItem('chave')
}

$('chave').value = localStorage.getItem('chave') || ''
$('lembrar').checked = !!$('chave').value
$('lembrar').onchange = remember
$('esquecer').onclick = () => {
  localStorage.removeItem('chave')
  $('chave').value = ''
  $('lembrar').checked = false
  status('Chave apagada deste navegador.')
}
$('arquivo').onchange = (e) => { send(e.target.files[0]); e.target.value = '' }
$('escolher').onclick = () => $('arquivo').click()
$('apagar').onclick = async () => {
  try {
    await api('DELETE', '/git/refs/heads/' + BRANCH)
    $('resultado').hidden = true
    status('Pacote removido do repositório. O GitHub ainda pode servir o link antigo por um tempo.', 'ok')
  } catch (e) {
    status(e.message, 'erro')
  }
}
for (const ev of ['dragover', 'drop']) document.addEventListener(ev, (e) => e.preventDefault())
document.addEventListener('drop', (e) => send(e.dataTransfer.files[0]))
