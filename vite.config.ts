import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath, URL } from 'node:url'
import type { Plugin } from 'vite'
// Módulo .mjs compartido con la función de Netlify (vite.config.ts no entra en `tsc -b`).
import { handleEdgeTts } from './netlify/lib/edge-tts.mjs'

/** Voces gratuitas de Edge en desarrollo: atiende la misma URL que la función
 *  de Netlify (`netlify/functions/tts-edge.mjs`) con el mismo código, para que
 *  `npm run dev` funcione igual que el sitio publicado. */
function ttsEdgeDev(): Plugin {
  return {
    name: 'tts-edge-dev',
    configureServer(server) {
      server.middlewares.use('/.netlify/functions/tts-edge', (req, res) => {
        let body = ''
        req.setEncoding('utf8')
        req.on('data', (c: string) => { body += c })
        req.on('end', async () => {
          const r = await handleEdgeTts({ method: req.method, origin: req.headers.origin, host: req.headers.host, body })
          res.statusCode = r.status
          for (const [k, v] of Object.entries(r.headers as Record<string, string>)) res.setHeader(k, v)
          res.end(typeof r.body === 'string' ? r.body : Buffer.from(r.body))
        })
      })
    },
  }
}

export default defineConfig(({ command, mode }) => {
  // ElevenLabs desde el .env (sin prefijo VITE_, así que Vite no lo expone solo):
  // voz y modelo son valores por defecto del proveedor; la CLAVE solo se inyecta
  // con el servidor de desarrollo — nunca acaba en un build publicado. Lo que se
  // configure en Ajustes → Narración tiene siempre prioridad (ver src/tts/tts.ts).
  const env = loadEnv(mode, process.cwd(), 'ELEVENLABS_')
  const elevenlabs = {
    key: command === 'serve' ? (env.ELEVENLABS_API_KEY || '').trim() : '',
    voice: (env.ELEVENLABS_VOICE_ID || '').trim(),
    model: (env.ELEVENLABS_MODEL || '').trim(),
  }
  return {
    plugins: [react(), ttsEdgeDev()],
    resolve: {
      alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
    },
    define: { __ELEVENLABS_ENV__: JSON.stringify(elevenlabs) },
  }
})
