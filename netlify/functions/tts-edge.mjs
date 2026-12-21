// Función de Netlify: intermediario de las voces gratuitas de Microsoft Edge
// para la narración TTS del editor (ver netlify/lib/edge-tts.mjs).
// URL: /.netlify/functions/tts-edge (la misma que atiende Vite en desarrollo).
import { handleEdgeTts } from '../lib/edge-tts.mjs'

export default async (req) => {
  const r = await handleEdgeTts({
    method: req.method,
    origin: req.headers.get('origin'),
    host: new URL(req.url).host,
    body: req.method === 'POST' ? await req.text() : '',
  })
  return new Response(r.body, { status: r.status, headers: r.headers })
}
