/**
 * Voces neuronales de Microsoft Edge («Leer en voz alta») para la narración TTS.
 *
 * Es el servicio que usa el propio navegador Edge: gratuito y sin clave, pero NO
 * oficial — Microsoft puede cambiarlo, limitarlo o cortarlo sin aviso. Solo
 * acepta conexiones que se presentan como Edge (cabeceras Origin/User-Agent de
 * la extensión de lectura), algo que una página web no puede fijar en un
 * WebSocket: por eso el editor no llama directo, sino a través de este
 * intermediario (función de Netlify `tts-edge` en producción y middleware de
 * Vite en desarrollo, ver vite.config.ts). Mismo código en los dos sitios.
 *
 * Sin dependencias: usa el `WebSocket` global de Node ≥ 22 (undici), que admite
 * la opción no estándar `headers`. Devuelve MP3 mono 24 kHz / 96 kbps.
 * Protocolo y constantes tomados de la librería `msedge-tts` (MIT).
 */

const TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'
const WSS = 'wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1'
const GEC_VERSION = '1-143.0.3650.96'
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
  Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
}
/** Límite por petición: el editor trocea antes (ver `EDGE_MAX_CHARS` en src/tts/tts.ts);
 *  2.000 caracteres tardan ~3,5 s, holgado frente a los 10 s de una función de Netlify. */
export const MAX_CHARS = 2500
const VOICE_RE = /^[a-z]{2,3}-[A-Z]{2}-[A-Za-z]+Neural$/

const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('')
const uuid = () => hex(crypto.getRandomValues(new Uint8Array(16)))
const escXml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** Token Sec-MS-GEC: SHA-256 de (ticks de Windows redondeados a 5 min + token). */
async function secMsGec () {
  const secs = Math.floor(Date.now() / 1000) + 11644473600
  const ticks = BigInt(secs - (secs % 300)) * 10000000n
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${ticks}${TOKEN}`))).toUpperCase()
}

/** Sintetiza un texto (sin troceado) y devuelve los bytes MP3. */
export async function synthesizeEdge (text, voice, ratePct = 0) {
  if (typeof WebSocket === 'undefined') throw new Error('Este servidor no tiene WebSocket nativo (hace falta Node 22 o superior).')
  const url = `${WSS}?Ocp-Apim-Subscription-Key=${TOKEN}&Sec-MS-GEC=${await secMsGec()}&Sec-MS-GEC-Version=${GEC_VERSION}&ConnectionId=${uuid()}`
  const ws = new WebSocket(url, { headers: HEADERS })
  ws.binaryType = 'arraybuffer'
  const parts = []
  let size = 0
  return await new Promise((resolve, reject) => {
    let opened = false
    // Se quitan los manejadores antes de cerrar: si no, close() vuelve a disparar
    // onerror/onclose → fail() otra vez, en bucle (desbordaba la pila).
    const fail = (msg) => {
      clearTimeout(timer)
      ws.onerror = ws.onclose = ws.onmessage = null
      try { ws.close() } catch { /* ya cerrado */ }
      reject(Object.assign(new Error(msg), { opened }))
    }
    const timer = setTimeout(() => fail('El servicio de voces de Edge no respondió a tiempo.'), 9000)
    ws.onerror = () => fail(opened ? 'Se cortó la conexión con el servicio de voces de Edge.' : 'El servicio de voces de Edge rechazó la conexión (puede estar saturado o haber cambiado).')
    ws.onclose = () => fail('El servicio de voces de Edge cerró la conexión antes de terminar.')
    ws.onopen = () => {
      opened = true
      ws.send('Content-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n' + JSON.stringify({
        context: { synthesis: { audio: { metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'false' }, outputFormat: 'audio-24khz-96kbitrate-mono-mp3' } } },
      }))
      const rate = `${ratePct >= 0 ? '+' : ''}${ratePct}%`
      const lang = voice.split('-').slice(0, 2).join('-')
      ws.send(`X-RequestId:${uuid()}\r\nContent-Type:application/ssml+xml\r\nPath:ssml\r\n\r\n`
        + `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${lang}"><voice name="${voice}"><prosody rate="${rate}">${escXml(text)}</prosody></voice></speak>`)
    }
    ws.onmessage = (m) => {
      if (typeof m.data === 'string') {
        if (m.data.includes('Path:turn.end')) {
          clearTimeout(timer)
          ws.onclose = null
          ws.onerror = null
          ws.close()
          if (!size) return reject(new Error('El servicio de voces de Edge no devolvió audio (¿voz inexistente?).'))
          const out = new Uint8Array(size)
          let off = 0
          for (const p of parts) { out.set(p, off); off += p.length }
          resolve(out)
        }
        return
      }
      // Mensaje binario: 2 bytes con la longitud de la cabecera de texto + cabecera + audio.
      const buf = new Uint8Array(m.data)
      const audio = buf.subarray(2 + ((buf[0] << 8) | buf[1]))
      if (audio.length) { parts.push(audio); size += audio.length }
    }
  })
}

/**
 * Atiende una petición del editor: `POST {text, voice, rate}` → `audio/mpeg`.
 * Valida la entrada (para no ser un proxy abierto de uso arbitrario) y solo
 * acepta llamadas desde la propia web (Origin con el mismo host). Si la
 * conexión falla de entrada (límite de Microsoft), reintenta una vez.
 * @returns {{ status: number, headers: Record<string,string>, body: Uint8Array | string }}
 */
export async function handleEdgeTts ({ method, origin, host, body }) {
  const json = (status, error) => ({ status, headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: JSON.stringify({ error: { message: error } }) })
  if (method !== 'POST') return json(405, 'Método no permitido.')
  if (origin) {
    let oh = ''
    try { oh = new URL(origin).host } catch { /* origen ilegible */ }
    if (oh !== host) return json(403, 'Origen no permitido.')
  }
  let p
  try { p = JSON.parse(body || '{}') } catch { return json(400, 'Petición no válida.') }
  const text = typeof p.text === 'string' ? p.text.trim() : ''
  const voice = typeof p.voice === 'string' ? p.voice : ''
  const rate = Math.round(Number(p.rate) || 0)
  if (!text) return json(400, 'No hay texto que locutar.')
  if (text.length > MAX_CHARS) return json(413, `Texto demasiado largo (máximo ${MAX_CHARS} caracteres por petición).`)
  if (!VOICE_RE.test(voice)) return json(400, 'Voz no válida.')
  if (rate < -50 || rate > 100) return json(400, 'Velocidad fuera de rango.')
  for (let intento = 1; ; intento++) {
    try {
      const audio = await synthesizeEdge(text, voice, rate)
      return { status: 200, headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' }, body: audio }
    } catch (e) {
      // Solo se reintenta si no llegó a abrir (rechazo de entrada, típico del límite):
      // un corte a mitad no se repite aquí para no pasar del tiempo de la función.
      if (intento < 2 && !e.opened) { await new Promise((r) => setTimeout(r, 1500)); continue }
      return json(503, e.message)
    }
  }
}
