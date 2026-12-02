import type { Course, Screen } from './course.schema'

/**
 * Quita del curso las pantallas marcadas para revisión (`screen.review.flagged`)
 * antes de exportar el paquete SCORM. Es la mitad "export" de la excepción
 * deliberada a la invariante «Vista estudiante = export»: el visor SÍ las
 * muestra (con borde rojo + nota, ver `arquitectura-runtime.md`), el ZIP real
 * nunca las lleva — ni su contenido ni sus assets (al filtrar antes de
 * `collectAssetPaths`, sus imágenes/vídeos exclusivos quedan fuera solos).
 * No podan contenedores que se queden vacíos (módulo/unidad sin pantallas):
 * un contenedor vacío es un estado válido, igual que tras borrar a mano.
 */
export function stripFlaggedForReview(course: Course): Course {
  const clone: Course = JSON.parse(JSON.stringify(course))
  const keep = (screens: Screen[]) => screens.filter((s) => !s.review?.flagged)
  clone.intro_screens = keep(clone.intro_screens)
  clone.closing_screens = keep(clone.closing_screens)
  clone.modules.forEach((m) => {
    m.screens = keep(m.screens)
    m.units.forEach((u) => { u.screens = keep(u.screens) })
    m.closing_screens = keep(m.closing_screens)
  })
  return clone
}

/** Campos que solo sirven al equipo editorial: la carcasa no los lee nunca. */
const EDITORIAL_ONLY = new Set(['editor_notes', 'source_refs', 'transcript_content_hash', 'audio_transcript_hash'])
/** Objetivo de pantalla y de pregunta: metadato de trazabilidad (la carcasa no los pinta). */
const OBJECTIVES = new Set(['objective', 'learning_objective'])

/**
 * Quita del curso los datos editoriales antes de empaquetarlo: notas del editor,
 * trazabilidad (`source_refs`, en pantallas, interacciones, glosario, preguntas…),
 * nota de revisión, objetivo de pantalla (`objective`), `learning_objective` de las
 * preguntas, lista de calidad y huellas internas. Nada de eso se muestra al alumnado.
 * Además, el paquete se puede abrir: no debe revelar de qué cursos sale cada pantalla,
 * qué está redactado con IA ni los criterios de evaluación. Todo sigue completo en el
 * `.scormproj`, que es la fuente de trabajo y de acreditación. Se aplica después de
 * `stripFlaggedForReview`. Las claves se vacían, no se borran, para que el
 * `course.json` del paquete siga validando con el esquema si se reabre como proyecto.
 */
export function stripEditorialData(course: Course): Course {
  const clone: Course = JSON.parse(JSON.stringify(course))
  const walk = (o: unknown): void => {
    if (Array.isArray(o)) { o.forEach(walk); return }
    if (!o || typeof o !== 'object') return
    const rec = o as Record<string, unknown>
    for (const k of Object.keys(rec)) {
      if (EDITORIAL_ONLY.has(k)) {
        if (Array.isArray(rec[k])) rec[k] = []
        else delete rec[k]
      } else if (OBJECTIVES.has(k) && typeof rec[k] === 'string') rec[k] = ''
      else if (k === 'review' && rec[k] && typeof rec[k] === 'object' && 'flagged' in (rec[k] as object)) rec[k] = { flagged: false, note: '' }
      else walk(rec[k])
    }
  }
  walk(clone)
  clone.quality_checklist = {}
  return clone
}

/** Cuenta las pantallas marcadas para revisión (para el aviso de `validators.ts`). */
export function countFlaggedForReview(course: Course): number {
  let n = 0
  const count = (screens: Screen[]) => { n += screens.filter((s) => s.review?.flagged).length }
  count(course.intro_screens)
  count(course.closing_screens)
  course.modules.forEach((m) => {
    count(m.screens)
    m.units.forEach((u) => count(u.screens))
    count(m.closing_screens)
  })
  return n
}
