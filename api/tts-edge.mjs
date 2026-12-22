// Función de Vercel (producción): intermediario de las voces gratuitas de
// Microsoft Edge para la narración TTS del editor. Mismo código que la función
// de Netlify y el middleware de Vite (ver netlify/lib/edge-tts.mjs).
// URL: /api/tts-edge (en Netlify, una redirección la lleva a su función).
import { handleEdgeTts } from '../netlify/lib/edge-tts.mjs'

/** Cuerpo en texto: Vercel puede haberlo parseado ya (JSON) o dejarlo en el flujo. */
async function leerCuerpo (req) {
  if (typeof req.body === 'string') return req.body
  if (Buffer.isBuffer(req.body)) return req.body.toString('utf8')
  if (req.body && typeof req.body === 'object') return JSON.stringify(req.body)
  let s = ''
  for await (const c of req) s += typeof c === 'string' ? c : c.toString('utf8')
  return s
}

export default async function handler (req, res) {
  const r = await handleEdgeTts({
    method: req.method,
    origin: req.headers.origin,
    host: req.headers['x-forwarded-host'] || req.headers.host,
    body: req.method === 'POST' ? await leerCuerpo(req) : '',
  })
  res.statusCode = r.status
  for (const [k, v] of Object.entries(r.headers)) res.setHeader(k, v)
  res.end(typeof r.body === 'string' ? r.body : Buffer.from(r.body))
}
