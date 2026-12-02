import { useEffect, useMemo, useRef, useState } from 'react'
import { useCourseStore } from '../store/courseStore'
import { allScreens } from '../schema/traverse'
import { buildPreviewHtml } from '../preview/buildPreview'
import type { AssetMap } from '../export/exportScorm'
import { listNarrationAudioPaths } from '../tts/tts'
import { useCompressedAudioUrls } from '../media/useCompressedAudioUrls'

// Caché de blob URLs a nivel de MÓDULO (no ligada al ciclo de montaje del
// componente): en desarrollo, React.StrictMode monta cada componente, ejecuta
// la limpieza de sus efectos una vez de más y vuelve a montarlo (para detectar
// fugas). Si las blob URLs se crean y se revocan dentro de un efecto propio de
// `StudentPreview`, esa limpieza extra revoca las URLs recién insertadas en el
// <iframe> sin volver a crearlas — bug real observado: las imágenes se veían
// bien en el Editor (mismo `assets` del store) pero nunca en Vista estudiante,
// con `net::ERR_FILE_NOT_FOUND` sobre la propia blob URL en la consola del
// iframe. Al vivir la caché fuera del componente, sobrevive intacta a ese
// doble montaje: `resolveAssetUrls` es idempotente (misma entrada → mismo
// resultado, sin crear ni revocar nada de nuevo) y solo revoca cuando un
// asset realmente cambia o desaparece del proyecto.
const assetUrlCache = new Map<string, { blob: AssetMap[string]; url: string }>()

function resolveAssetUrls(assets: AssetMap): Record<string, string> {
  const current = new Set(Object.keys(assets))
  for (const [path, entry] of assetUrlCache) {
    if (!current.has(path) || assets[path] !== entry.blob) {
      URL.revokeObjectURL(entry.url)
      assetUrlCache.delete(path)
    }
  }
  const map: Record<string, string> = {}
  for (const [path, val] of Object.entries(assets)) {
    let entry = assetUrlCache.get(path)
    if (!entry) {
      const blob = val instanceof Blob ? val : new Blob([val as BlobPart])
      entry = { blob: val, url: URL.createObjectURL(blob) }
      assetUrlCache.set(path, entry)
    }
    map[path] = entry.url
  }
  return map
}

export function StudentPreview() {
  const course = useCourseStore((s) => s.course)
  const assets = useCourseStore((s) => s.assets)
  const selectedScreenId = useCourseStore((s) => s.selectedScreenId)
  const selectScreen = useCourseStore((s) => s.selectScreen)
  const updateScreen = useCourseStore((s) => s.updateScreen)

  const baseAssetUrls = useMemo(() => resolveAssetUrls(assets), [assets])
  // Audio de locución recomprimido (si `narration.compressAudio` está activo):
  // misma caché que el export ZIP, así «lo que se oye en Vista estudiante es
  // lo que se exporta» también vale para el audio comprimido. Se fusiona SOBRE
  // las URLs originales (misma ruta de asset, sin renombrar — a diferencia del
  // ZIP, aquí no hay extensión/Content-Type de por medio: es un blob URL con
  // su propio `type`); mientras un archivo se comprime por primera vez, se oye
  // el original, nunca se bloquea la reproducción.
  const compressCfg = course.narration.compressAudio
  const narrationPaths = useMemo(() => listNarrationAudioPaths(course), [course])
  const compressedUrls = useCompressedAudioUrls(assets, narrationPaths, compressCfg.enabled, compressCfg.kbps)
  const assetUrls = useMemo(() => ({ ...baseAssetUrls, ...compressedUrls }), [baseAssetUrls, compressedUrls])

  // Reconstruye la previsualización al cambiar el curso o las URLs de assets
  // La vista informa por postMessage de la diapositiva en la que se navega; así
  // al volver a la pestaña «Editar» el editor se sitúa en esa misma pantalla.
  const frameRef = useRef<HTMLIFrameElement>(null)
  // Pantalla en la que está la vista (la de arranque al montar y luego la que
  // informa el iframe): si el curso cambia y hay que regenerar el iframe, se
  // reabre en ella en vez de volver a la de arranque.
  const lastScreenRef = useRef(selectedScreenId)
  // El cambio de «Pendiente de revisión» hecho DESDE la vista ya está aplicado
  // en el iframe (app.js lo pinta en vivo): ese cambio del curso no regenera el
  // iframe, así no se pierde la posición, el estado ni el modo autor.
  const skipRebuildRef = useRef(false)
  useEffect(() => {
    function onMessage(e: MessageEvent) {
      // Solo se aceptan mensajes del propio iframe de la vista previa.
      if (e.source !== frameRef.current?.contentWindow) return
      const d = e.data
      if (d && d.type === 'me-screen-change' && typeof d.screenId === 'string') {
        lastScreenRef.current = d.screenId
        selectScreen(d.screenId)
      } else if (
        d && d.type === 'me-review-set' && typeof d.screenId === 'string' &&
        typeof d.flagged === 'boolean' && typeof d.note === 'string' && d.note.length <= 20000
      ) {
        const cur = allScreens(useCourseStore.getState().course).find((sc) => sc.id === d.screenId)
        // Sin cambio real (o pantalla desconocida) no se toca el curso: el
        // salto de regeneración solo se arma si de verdad va a cambiar.
        if (!cur || (cur.review.flagged === d.flagged && cur.review.note === d.note)) return
        skipRebuildRef.current = true
        updateScreen(d.screenId, { review: { flagged: d.flagged, note: d.note } })
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [selectScreen, updateScreen])

  // El iframe se construye al montar (en la pantalla activa del editor) y se
  // regenera solo cuando cambian el curso o las URLs de assets — no al navegar
  // dentro de la propia vista.
  const [srcDoc, setSrcDoc] = useState(() => buildPreviewHtml(course, assetUrls, lastScreenRef.current || undefined))
  const mountedRef = useRef(false)
  useEffect(() => {
    if (!mountedRef.current) { mountedRef.current = true; return }
    if (skipRebuildRef.current) { skipRebuildRef.current = false; return }
    setSrcDoc(buildPreviewHtml(course, assetUrls, lastScreenRef.current || undefined))
  }, [course, assetUrls])

  return (
    <div className="ed-preview">
      {/* allowFullScreen: sin él, el botón de pantalla completa de la carcasa
          no estaría disponible dentro de la vista previa */}
      <iframe ref={frameRef} className="ed-preview-frame" title="Vista estudiante" srcDoc={srcDoc} allowFullScreen />
    </div>
  )
}
