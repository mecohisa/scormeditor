import { create } from 'zustand'
import type { Course, Screen, ScreenInput, ScreenType, InteractionType, UnitTest, ScormConfig, ShellConfig, GlossaryTerm, BibliographyEntry, Attachment, Module } from '../schema/course.schema'
import { Course as CourseSchema, Screen as ScreenSchema, Interaction as InteractionSchema, NEW_COURSE_RULES } from '../schema/course.schema'
import { interactionRecipe, migrateInteractionData } from '../schema/interactionRecipes'
import { migrate } from '../schema/migrations'
import { allScreens, INTRO_CONTAINER_ID, OUTRO_CONTAINER_ID, moduleClosingContainerId } from '../schema/traverse'
import { sampleCourse } from '../schema/sample-course'
import { isAssetReferenced, orphanAssetPaths } from '../schema/assetRefs'
import { normalizeObjective } from '../validation/objectives'
import { buildTranscript, contentHash, skipsScreenNarration } from '../tts/buildTranscript'
import type { AssetMap } from '../export/exportScorm'

function clone<T>(x: T): T {
  return JSON.parse(JSON.stringify(x))
}

function newId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 8)}`
}

/** Crea una pantalla vacía válida según el schema. */
function blankScreen(preset?: Partial<ScreenInput>): Screen {
  // El parse rellena los defaults del esquema sobre lo que traiga el preset.
  return ScreenSchema.parse({ id: newId('s'), type: 'content', title: 'Nueva pantalla', ...(preset || {}) })
}

/** Posición de una pantalla: `mi` 'intro'/'outro' = pantalla suelta de
 *  introducción/cierre del curso (`course.intro_screens`/`closing_screens`,
 *  sin módulo, `ui`/`part` ignorados); `ui` null = pantalla propia del
 *  módulo, número = de esa unidad (real o bloque suelto «entre unidades»,
 *  `unit.loose` — mismo `screens`, no tiene parte de cierre propia); `part`
 *  solo distingue, con `ui` null, las pantallas propias del módulo (`'main'`)
 *  de su cierre (`'closing'`, `module.closing_screens`). */
interface Located { mi: number | 'intro' | 'outro'; ui: number | null; part: 'main' | 'closing'; si: number }

/** Lista de pantallas del contenedor localizado (introducción/cierre del
 *  curso, módulo/su cierre, o una unidad — real o bloque suelto). */
function screensAt(course: Course, mi: number | 'intro' | 'outro', ui: number | null, part: 'main' | 'closing'): Screen[] {
  if (mi === 'intro') return course.intro_screens
  if (mi === 'outro') return course.closing_screens
  const m = course.modules[mi]
  if (ui == null) return part === 'closing' ? m.closing_screens : m.screens
  return m.units[ui].screens
}

/** Pantallas del contenedor por id: la introducción o el cierre del curso
 *  (`INTRO_CONTAINER_ID`/`OUTRO_CONTAINER_ID`), un módulo o su cierre
 *  (`moduleClosingContainerId`), o una unidad — real o bloque suelto «entre
 *  unidades» (`unit.loose`, mismo `id`, sin contenedor derivado: ya es su
 *  propio contenedor). Los ids son únicos en todo el curso. */
function containerScreens(course: Course, containerId: string): Screen[] | null {
  if (containerId === INTRO_CONTAINER_ID) return course.intro_screens
  if (containerId === OUTRO_CONTAINER_ID) return course.closing_screens
  for (const m of course.modules) {
    if (m.id === containerId) return m.screens
    if (moduleClosingContainerId(m.id) === containerId) return m.closing_screens
    for (const u of m.units) if (u.id === containerId) return u.screens
  }
  return null
}

/** Si la posición localizada es la de una unidad (real o bloque suelto) que
 *  se ha quedado sin pantallas Y es un bloque suelto «entre unidades»
 *  (`unit.loose`), la quita de `m.units` — es un contenedor efímero: solo
 *  existe mientras tiene contenido, para no dejar clutter invisible en el
 *  árbol. Se llama tras cualquier operación que pueda vaciarlo
 *  (`deleteScreen`, `moveScreen` al mover su última pantalla fuera). */
function pruneIfEmptyLoose(course: Course, mi: number | 'intro' | 'outro', ui: number | null): void {
  if (typeof mi !== 'number' || ui == null) return
  const u = course.modules[mi]?.units[ui]
  if (u && u.loose && u.screens.length === 0) course.modules[mi].units.splice(ui, 1)
}

export type Tab = 'editor' | 'preview' | 'validation' | 'report'

/** Ventana de ajustes abierta (vive en el store para poder abrirla desde Validación). */
export type SettingsModalKind = 'course' | 'narration' | 'appearance' | 'objectives' | 'shortcuts' | 'help' | 'cloud'

/** Instantánea para el historial de deshacer/rehacer. */
type CourseSnapshot = { course: Course; selectedScreenId: string | null }

interface CourseState {
  course: Course
  assets: AssetMap
  selectedScreenId: string | null
  importError: string | null

  // Pestaña activa de la interfaz
  activeTab: Tab
  setActiveTab: (tab: Tab) => void
  /** Selecciona la pantalla Y cambia a la pestaña Editor (enlaces desde Validación/Informe). */
  goToScreen: (id: string) => void
  /** Modal de Ajustes abierto (null = cerrado). */
  settingsModal: SettingsModalKind | null
  setSettingsModal: (m: SettingsModalKind | null) => void

  // Persistencia / autoguardado
  linkedFileName: string | null // archivo de proyecto vinculado, si lo hay
  projectDirty: boolean // cambios sin guardar en el archivo de proyecto
  setProjectDirty: (dirty: boolean) => void
  setLinked: (name: string | null) => void
  /** true tras «Cerrar proyecto» (menú Archivo): sin archivo/nube vinculados,
   *  sin cambios pendientes, y con esta marca explícita para que `WelcomeGate`
   *  se muestre de nuevo aunque el usuario ya la hubiera descartado antes (esa
   *  marca vive en localStorage, ajena a este flag — ver `WelcomeGate.tsx`).
   *  Se persiste en IndexedDB para sobrevivir a un F5: sin esto, recargar
   *  reabriría en silencio el curso vacío que deja `closeProject()`. Cualquier
   *  acción que abra o cree un proyecto (`hydrate`/`resetEmpty`/`resetSample`/
   *  `importJson`) la vuelve a poner a `false`. */
  projectClosed: boolean
  setProjectClosed: (v: boolean) => void
  /** Deja el editor sin proyecto abierto (pantalla de bienvenida). No toca el
   *  archivo/nube vinculados — eso lo hace `closeCurrentProject()` en
   *  `autosave.ts` (el store no puede importarlo, ver nota de `hydrate`). */
  closeProject: () => void
  /** true en cuanto `initAutoSave()` terminó de intentar restaurar desde
   *  IndexedDB (haya encontrado algo o no). Antes de esto no se puede saber
   *  si «no hay nada vinculado» es el estado real o solo que aún no se ha
   *  comprobado — lo usa `WelcomeGate` para no parpadear al arrancar. */
  autosaveReady: boolean
  setAutosaveReady: () => void
  /** Documento-nube vinculado (mutuamente excluyente con `linkedFileName`: un
   *  proyecto es local O es nube, nunca las dos cosas — ver `docs/internals/
   *  persistencia-scormproj.md`). `null` = no vinculado a ningún documento-nube. */
  cloudDocumentId: string | null
  cloudOrgId: string | null
  cloudTitle: string | null
  setCloudLink: (documentId: string | null, orgId: string | null, title: string | null) => void
  /** Id de la versión (`document_versions.id`) que corresponde al contenido
   *  cargado ahora mismo — la referencia para saber si hay una versión más
   *  reciente subida por otra persona (`cloudStale`). */
  cloudVersionId: string | null
  /** true si Realtime ha visto una versión más reciente que `cloudVersionId`
   *  (subida por cualquiera, incluido tú desde otra pestaña/dispositivo). */
  cloudStale: boolean
  /** Email de quien tiene el bloqueo «structural» activo de este documento
   *  (null = nadie más lo tiene abierto, o no se ha comprobado). */
  cloudLockHolderEmail: string | null
  /** Marca la versión sincronizada; limpia `cloudStale` (ya estás al día). */
  setCloudVersion: (versionId: string | null) => void
  setCloudStale: (stale: boolean) => void
  setCloudLockHolder: (email: string | null) => void
  /** true mientras una subida a la nube está en curso — tanto si la disparó
   *  el usuario (Ctrl+S) como si lo hizo el auto-sync (`src/cloud/watch.ts`).
   *  Vive en el store (no en el componente) precisamente para que ambos
   *  orígenes compartan el mismo indicador «Subiendo…» en la Toolbar. */
  cloudSyncing: boolean
  setCloudSyncing: (syncing: boolean) => void
  /** Tu rol EFECTIVO sobre `cloudDocumentId` (null = todavía no se ha
   *  comprobado, o sin acceso). Desde los permisos por carpeta (migración
   *  `20260723000004_permisos_por_carpeta`) ya NO es tu rol de organización:
   *  puede haber una concesión de `folder_access` sobre la carpeta de ESTE
   *  documento que no coincida con tu rol de organización (p. ej. 'viewer'
   *  de la organización con 'editor' concedido justo en esta carpeta). Solo
   *  'owner'/'editor' pueden «tomar el control» — con esto en el store
   *  global (no solo en el modal ☁ Nube) la Toolbar/App.tsx pueden ocultar
   *  esa acción sin repetir la consulta. Tipo inline (no importado de
   *  src/cloud/types) para no acoplar el store a la nube. */
  cloudMyRole: 'owner' | 'editor' | 'viewer' | null
  setCloudMyRole: (role: 'owner' | 'editor' | 'viewer' | null) => void
  hydrate: (course: Course, assets: AssetMap) => void
  replaceAssets: (assets: AssetMap) => void

  setCourse: (c: Course) => void
  importJson: (text: string) => boolean
  resetSample: () => void
  /** Curso mínimo vacío (un módulo/unidad con portada); vacía también los assets. */
  resetEmpty: () => void
  /** Añade un módulo al final (con una unidad vacía dentro). */
  addModule: () => void
  /** Añade una unidad vacía al final del módulo. */
  addUnit: (moduleId: string) => void
  /** Inserta un bloque suelto de pantallas «entre unidades» (`unit.loose`) en
   *  la posición `atIndex` de `m.units`; devuelve su id (o `null` si el
   *  módulo no existe) para que el llamante abra `AddScreenModal` sobre él. */
  addLooseUnit: (moduleId: string, atIndex: number) => string | null
  /** Elimina la unidad con sus pantallas (la confirmación vive en la UI). */
  removeUnit: (id: string) => void
  /** Elimina el módulo con sus unidades y pantallas (confirmación en la UI). */
  removeModule: (id: string) => void
  /** Reordena el módulo dentro del curso (dir: -1 sube, +1 baja). */
  moveModule: (id: string, dir: -1 | 1) => void
  /** Reordena la unidad (dir: -1 sube, +1 baja). Desde el extremo de su módulo
   *  cruza al adyacente: al final del anterior o al principio del siguiente. */
  moveUnit: (id: string, dir: -1 | 1) => void
  /** Sube de nivel: la unidad se convierte en un módulo propio, colocado justo
   *  después del módulo que la contenía; sus pantallas pasan a ser pantallas
   *  propias del nuevo módulo (no queda una unidad intermedia). Retipa
   *  `cover`→`module_cover` entre ellas. Pierde `summary`/`status` de la unidad
   *  (sin equivalente en módulo) y puede dejar huérfano un test de unidad que
   *  la referenciara por `unit_id` (mismo riesgo ya asumido por `removeUnit`). */
  promoteUnit: (unitId: string) => void

  selectScreen: (id: string | null) => void
  locate: (id: string) => Located | null
  getScreen: (id: string) => Screen | null
  updateScreen: (id: string, patch: Partial<Screen>) => void
  changeScreenType: (id: string, type: ScreenType) => void
  /** Cambia el tipo de la interacción de una pantalla migrando el contenido
   *  compatible (misma familia) y descartando el resto — nunca deja claves
   *  huérfanas de otros tipos en `config`. La confirmación de pérdida vive en
   *  la UI (`migrateInteractionData(...).lossy`). Paso de historial propio. */
  changeInteractionType: (screenId: string, type: InteractionType) => void
  /** Añade una pantalla; `containerId` es una unidad o un módulo (pantallas
   *  propias del módulo); `preset` permite recetas (texto+imagen, actividad…) y
   *  `atIndex` fija la posición en el contenedor (si falta: tras `afterId` o al final). */
  addScreen: (containerId: string, afterId?: string, preset?: Partial<ScreenInput>, atIndex?: number) => void
  duplicateScreen: (id: string) => void
  /** Inserta copias de pantallas importadas (paquete `.scormscreen`) en
   *  `containerId`, en `atIndex` o al final, con ids de pantalla/interacción
   *  nuevos, y añade al glosario los términos `glossary` (ya filtrados por el
   *  llamante). Un solo paso de historial. Devuelve el id de la primera
   *  pantalla insertada (queda seleccionada), o `null` si no hay contenedor. */
  insertScreens: (containerId: string, screens: Screen[], atIndex?: number, glossary?: GlossaryTerm[]) => string | null
  deleteScreen: (id: string) => void
  /** Reordena dentro del contenedor o mueve a otro (unidad o módulo). */
  moveScreen: (id: string, toContainerId: string, toIndex: number) => void
  /** Reemplaza el test final (`assessments.final_test`); `null` lo elimina. */
  setFinalTest: (test: UnitTest | null) => void
  /** Actualiza la config SCORM (nota mínima, reglas de finalización, etc.). */
  updateScorm: (patch: Partial<ScormConfig>) => void
  /** Actualiza la config de la carcasa (marca, color, animaciones…). */
  updateShell: (patch: Partial<ShellConfig>) => void
  /** Actualiza la config de narración del curso (curso narrado auto/sí/no, y la
   *  config de voz TTS del proyecto — ver `updateNarration` más abajo).
   *  `coalesceKey` agrupa ediciones seguidas (p. ej. tecleando el «Vibe») en un
   *  solo paso de deshacer, igual que `updateScreen`. */
  updateNarration: (patch: Partial<Course['narration']>, coalesceKey?: string) => void
  /** Rellena la transcripción de las pantallas narrables que la tienen VACÍA, y
   *  REGENERA las que están desactualizadas (huella de contenido no coincide,
   *  ver `updateScreen`) — nunca toca una transcripción al día ni una editada a
   *  mano SIN huella sellada (no hay con qué comparar: transcripciones de
   *  antes de este mecanismo o importadas del GPT), salvo que `force` sea
   *  `true`: entonces regenera TODAS las narrables desde el contenido, también
   *  las que están al día o sin huella — necesario, por ejemplo, tras un
   *  cambio de política de narración (qué se incluye en `buildTranscript`):
   *  una transcripción sin huella no se detecta sola como desactualizada por
   *  mucho que el código haya cambiado. Devuelve cuántas de cada. */
  fillMissingTranscripts: (force?: boolean) => { filled: number; refreshed: number }
  /** Pone el mismo tiempo mínimo (s) en TODAS las pantallas del curso. */
  setAllMinTime: (seconds: number) => void
  /** Pone el mismo nº de intentos en TODAS las interacciones cuyo tipo lo respeta
   *  (`interactionRecipe(...).supportsAttempts`). 0 = ilimitados. */
  setAllAttempts: (attempts: number) => void
  /** Actualiza los metadatos del curso (título principal, subtítulo, entidad…). */
  updateCourseInfo: (patch: Partial<Course['course']>) => void
  /** Renombra un módulo (título estructural del menú lateral). */
  updateModule: (id: string, patch: { title?: string }) => void
  /** Renombra una unidad (título estructural del menú lateral). */
  updateUnit: (id: string, patch: { title?: string; summary?: string; hide_menu_title?: boolean }) => void
  /** Renombra un objetivo de aprendizaje en TODOS sus usos (pantallas,
   *  interacciones y preguntas de test; comparación normalizada). */
  renameObjective: (from: string, to: string) => void
  /** Quita un objetivo de todos sus usos (deja el campo vacío). */
  removeObjective: (text: string) => void
  /** Reemplaza el glosario completo (edición del panel Glosario). */
  setGlossary: (terms: GlossaryTerm[]) => void
  setGlossaryTitle: (title: string) => void
  /** Reemplaza la bibliografía completa (panel Recursos y bibliografía). */
  setBibliography: (entries: BibliographyEntry[]) => void
  setBibliographyTitle: (title: string) => void
  /** Reemplaza la lista de documentos PDF adjuntos (panel Documentos). Los binarios
   *  se gestionan aparte con addAsset/removeAsset. */
  setAttachments: (docs: Attachment[]) => void
  setAttachmentsTitle: (title: string) => void
  /** Rótulo por el que se llama a los módulos/unidades en la UI del editor y en
   *  la portada de módulo (por defecto «Módulo»/«Unidad»); no cambia la estructura. */
  setModuleLabel: (label: string) => void
  setUnitLabel: (label: string) => void

  addAsset: (path: string, blob: Blob) => void
  /** Borra un binario del mapa de assets (irreversible: no entra en el historial). */
  removeAsset: (path: string) => void
  /** Purga los assets huérfanos (sin referencia en el curso). Devuelve cuántos borró. */
  pruneOrphanAssets: () => number

  // Historial de cambios (deshacer / rehacer)
  past: CourseSnapshot[]
  future: CourseSnapshot[]
  undo: () => void
  redo: () => void
}

export const useCourseStore = create<CourseState>((set, get) => {
  // ---- Historial (deshacer / rehacer) -----------------------------------
  const COALESCE_MS = 400 // ediciones de texto seguidas dentro de esta ventana = 1 paso
  const MAX_HISTORY = 50
  let lastKey: string | null = null
  let lastTime = 0

  // Apila el estado ACTUAL en `past` antes de aplicar una mutación e invalida el
  // `future` (rehacer). Si la acción se agrupa con la anterior (misma clave y
  // dentro de la ventana de tiempo) no crea un paso nuevo: así un párrafo entero
  // tecleado se deshace de una vez en lugar de letra a letra.
  function snapshot(coalesceKey?: string) {
    const now = Date.now()
    const coalesce = !!coalesceKey && coalesceKey === lastKey && now - lastTime < COALESCE_MS
    lastKey = coalesceKey ?? null
    lastTime = now
    if (coalesce) {
      set({ future: [] })
      return
    }
    const { past, course, selectedScreenId } = get()
    const entry: CourseSnapshot = { course, selectedScreenId }
    const next = past.length >= MAX_HISTORY ? [...past.slice(1), entry] : [...past, entry]
    set({ past: next, future: [] })
  }
  function resetCoalesce() {
    lastKey = null
    lastTime = 0
  }

  // Sustituye un objetivo por otro texto ('' = quitarlo) en todos sus usos:
  // pantallas (las interacciones heredan el de su pantalla, no tienen uso
  // propio) y preguntas de test (comparación normalizada).
  function remapObjective(from: string, to: string) {
    const key = normalizeObjective(from)
    if (!key) return
    snapshot()
    const course = clone(get().course)
    const apply = (v: string) => (normalizeObjective(v) === key ? to : v)
    for (const s of allScreens(course)) s.objective = apply(s.objective)
    const tests = [...course.assessments.unit_tests, ...(course.assessments.final_test ? [course.assessments.final_test] : [])]
    for (const t of tests)
      for (const q of t.questions) q.learning_objective = apply(q.learning_objective ?? '')
    set({ course })
  }

  return {
  course: sampleCourse,
  assets: {},
  selectedScreenId: allScreens(sampleCourse)[0]?.id ?? null,
  importError: null,

  activeTab: 'editor',
  setActiveTab: (tab) => set({ activeTab: tab }),
  goToScreen: (id) => set({ selectedScreenId: id, activeTab: 'editor' }),
  settingsModal: null,
  setSettingsModal: (m) => set({ settingsModal: m }),

  past: [],
  future: [],

  linkedFileName: null,
  projectDirty: false,
  setProjectDirty: (dirty) => set({ projectDirty: dirty }),
  setLinked: (name) => set({ linkedFileName: name }),
  projectClosed: false,
  setProjectClosed: (v) => set({ projectClosed: v }),
  autosaveReady: false,
  setAutosaveReady: () => set({ autosaveReady: true }),
  cloudDocumentId: null,
  cloudOrgId: null,
  cloudTitle: null,
  cloudVersionId: null,
  cloudStale: false,
  cloudLockHolderEmail: null,
  setCloudLink: (documentId, orgId, title) => {
    // Renombrar llama a esto con el MISMO documentId, solo para actualizar
    // el título — no debe invalidar la versión/aviso/bloqueo ya conocidos.
    // Cambiar de documento de verdad (o desvincular) sí los invalida.
    const sameDoc = documentId !== null && documentId === get().cloudDocumentId
    set(sameDoc
      ? { cloudDocumentId: documentId, cloudOrgId: orgId, cloudTitle: title }
      : { cloudDocumentId: documentId, cloudOrgId: orgId, cloudTitle: title, cloudVersionId: null, cloudStale: false, cloudLockHolderEmail: null })
  },
  setCloudVersion: (versionId) => set({ cloudVersionId: versionId, cloudStale: false }),
  setCloudStale: (stale) => set({ cloudStale: stale }),
  setCloudLockHolder: (email) => set({ cloudLockHolderEmail: email }),
  cloudSyncing: false,
  setCloudSyncing: (syncing) => set({ cloudSyncing: syncing }),
  cloudMyRole: null,
  setCloudMyRole: (role) => set({ cloudMyRole: role }),
  hydrate: (course, assets) => {
    resetCoalesce()
    set({ course, assets, importError: null, past: [], future: [], selectedScreenId: allScreens(course)[0]?.id ?? null })
    // projectClosed NO se toca aquí a propósito (mismo criterio que
    // linkedFileName/projectDirty): initAutoSave() lo restaura aparte desde lo
    // guardado en IndexedDB, justo después de llamar a hydrate().
  },
  replaceAssets: (assets) => set({ assets }),

  setCourse: (c) => {
    resetCoalesce()
    set({ course: c, past: [], future: [] })
  },

  importJson: (text) => {
    try {
      const raw = migrate(JSON.parse(text))
      const parsed = CourseSchema.safeParse(raw)
      if (!parsed.success) {
        set({ importError: parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.')}: ${i.message}`).join('\n') })
        return false
      }
      resetCoalesce()
      set({ course: parsed.data, importError: null, past: [], future: [], selectedScreenId: allScreens(parsed.data)[0]?.id ?? null, projectClosed: false })
      return true
    } catch (e) {
      set({ importError: `JSON inválido: ${(e as Error).message}` })
      return false
    }
  },

  resetSample: () => {
    resetCoalesce()
    // Un curso «nuevo» no es continuación de nada: desvincula el archivo
    // local y la nube que hubiera antes (si no, un Ctrl+S posterior podría
    // sobrescribir en silencio el proyecto anterior con este). El handle de
    // File System Access en sí se limpia aparte, en el llamante (Toolbar),
    // vía clearLocalLink() — courseStore no puede importar autosave.ts sin
    // crear un ciclo.
    set({
      course: sampleCourse, importError: null, past: [], future: [], selectedScreenId: allScreens(sampleCourse)[0]?.id ?? null,
      linkedFileName: null, cloudDocumentId: null, cloudOrgId: null, cloudTitle: null, projectDirty: true, projectClosed: false,
    })
  },

  resetEmpty: () => {
    resetCoalesce()
    // Curso mínimo válido vía parse (defaults del esquema): un módulo/unidad
    // con la portada, listo para empezar de cero. Los assets se vacían: un
    // proyecto nuevo no debe arrastrar binarios del anterior.
    const cover = { id: newId('s'), type: 'cover' as const, title: 'Portada' }
    const course = CourseSchema.parse({
      course: { title: 'Curso nuevo' },
      scorm: { rules: NEW_COURSE_RULES },
      modules: [{ id: newId('m'), title: 'Módulo 1', units: [{ id: newId('u'), title: 'Unidad 1', screens: [cover] }] }],
    })
    // Mismo motivo que en resetSample: desvincula archivo local y nube previos.
    set({
      course, assets: {}, importError: null, past: [], future: [], selectedScreenId: cover.id,
      linkedFileName: null, cloudDocumentId: null, cloudOrgId: null, cloudTitle: null, projectDirty: true, projectClosed: false,
    })
  },

  closeProject: () => {
    resetCoalesce()
    // Mismo curso mínimo válido que resetEmpty (un módulo/unidad con portada,
    // vía parse con los defaults del esquema) — solo queda de fondo, oculto
    // tras la pantalla de bienvenida, así que su contenido es irrelevante en
    // sí mismo, pero debe ser un Course válido igualmente.
    const cover = { id: newId('s'), type: 'cover' as const, title: 'Portada' }
    const course = CourseSchema.parse({
      course: { title: 'Curso nuevo' },
      scorm: { rules: NEW_COURSE_RULES },
      modules: [{ id: newId('m'), title: 'Módulo 1', units: [{ id: newId('u'), title: 'Unidad 1', screens: [cover] }] }],
    })
    set({
      course, assets: {}, importError: null, past: [], future: [], selectedScreenId: cover.id,
      linkedFileName: null, cloudDocumentId: null, cloudOrgId: null, cloudTitle: null,
      projectDirty: false, projectClosed: true,
    })
  },

  addModule: () => {
    snapshot()
    const course = clone(get().course)
    const moduleTitle = `${course.module_label || 'Módulo'} ${course.modules.length + 1}`
    const unitTitle = `${course.unit_label || 'Unidad'} 1`
    course.modules.push({
      id: newId('m'),
      title: moduleTitle,
      // Portada propia (mismo título que el módulo, editable después sin
      // vínculo): así el alumno ve el título en grande antes de entrar en
      // materia, en vez de saltar directo a la primera unidad. Sin esto la
      // portada de módulo (`.me-module-cover`, distinta a propósito de la de
      // unidad — arquitectura-runtime.md) casi nunca llegaba a usarse.
      screens: [blankScreen({ type: 'cover', title: moduleTitle })],
      units: [{ id: newId('u'), title: unitTitle, summary: '', screens: [blankScreen({ type: 'cover', title: unitTitle })], status: 'ok', loose: false, hide_menu_title: false }],
      closing_screens: [],
    })
    set({ course })
  },

  addUnit: (moduleId) => {
    if (!get().course.modules.some((m) => m.id === moduleId)) return
    snapshot()
    const course = clone(get().course)
    const m = course.modules.find((x) => x.id === moduleId)!
    const unitTitle = `${course.unit_label || 'Unidad'} ${m.units.length + 1}`
    // Portada propia, mismo motivo que en addModule.
    m.units.push({ id: newId('u'), title: unitTitle, summary: '', screens: [blankScreen({ type: 'cover', title: unitTitle })], status: 'ok', loose: false, hide_menu_title: false })
    set({ course })
  },

  /** Inserta un bloque suelto de pantallas «entre unidades» (`unit.loose`) en
   *  la posición `atIndex` de `m.units` — no es una unidad real: sin título,
   *  sin resumen, sin exigencia de actividad, sin entrada propia en el menú
   *  del alumno (ver `traverse.ts`/`arquitectura-runtime.md`). Devuelve su
   *  id para que el llamante pueda abrir `AddScreenModal` sobre él; si acaba
   *  vacío (el autor cierra el modal sin añadir nada), `pruneIfEmptyLoose` lo
   *  quita solo en la siguiente operación de pantalla — el llamante debe
   *  invocar `removeUnit` a mano si el modal se cierra sin añadir nada. */
  addLooseUnit: (moduleId, atIndex) => {
    const m = get().course.modules.find((x) => x.id === moduleId)
    if (!m) return null
    snapshot()
    const course = clone(get().course)
    const mod = course.modules.find((x) => x.id === moduleId)!
    const id = newId('u')
    const clamped = Math.max(0, Math.min(atIndex, mod.units.length))
    mod.units.splice(clamped, 0, { id, title: '', summary: '', screens: [], status: 'ok', loose: true, hide_menu_title: false })
    set({ course })
    return id
  },

  removeUnit: (id) => {
    if (!get().course.modules.some((m) => m.units.some((u) => u.id === id))) return
    snapshot()
    const course = clone(get().course)
    let removedScreenIds: string[] = []
    for (const m of course.modules) {
      const i = m.units.findIndex((u) => u.id === id)
      if (i >= 0) {
        removedScreenIds = m.units[i].screens.map((s) => s.id)
        m.units.splice(i, 1)
        break
      }
    }
    const sel = get().selectedScreenId
    set({ course, selectedScreenId: sel && removedScreenIds.includes(sel) ? null : sel })
  },

  removeModule: (id) => {
    if (!get().course.modules.some((m) => m.id === id)) return
    snapshot()
    const course = clone(get().course)
    const mod = course.modules.find((m) => m.id === id)!
    const removedScreenIds = [...mod.screens, ...mod.units.flatMap((u) => u.screens), ...mod.closing_screens].map((s) => s.id)
    course.modules = course.modules.filter((m) => m.id !== id)
    const sel = get().selectedScreenId
    set({ course, selectedScreenId: sel && removedScreenIds.includes(sel) ? null : sel })
  },

  moveModule: (id, dir) => {
    const i = get().course.modules.findIndex((m) => m.id === id)
    const j = i + dir
    if (i < 0 || j < 0 || j >= get().course.modules.length) return
    snapshot()
    const course = clone(get().course)
    ;[course.modules[i], course.modules[j]] = [course.modules[j], course.modules[i]]
    set({ course })
  },

  moveUnit: (id, dir) => {
    const modules = get().course.modules
    const mi = modules.findIndex((m) => m.units.some((u) => u.id === id))
    if (mi < 0) return
    const i = modules[mi].units.findIndex((u) => u.id === id)
    const j = i + dir
    if (j >= 0 && j < modules[mi].units.length) {
      // Dentro del módulo: intercambio con la vecina.
      snapshot()
      const course = clone(get().course)
      const m = course.modules[mi]
      ;[m.units[i], m.units[j]] = [m.units[j], m.units[i]]
      set({ course })
      return
    }
    // En el extremo: la unidad cruza al módulo adyacente (si lo hay) — al
    // final del anterior subiendo, al principio del siguiente bajando.
    const tm = mi + dir
    if (tm < 0 || tm >= modules.length) return
    snapshot()
    const course = clone(get().course)
    const [unit] = course.modules[mi].units.splice(i, 1)
    if (dir === -1) course.modules[tm].units.push(unit)
    else course.modules[tm].units.unshift(unit)
    set({ course })
  },

  promoteUnit: (unitId) => {
    const modules = get().course.modules
    const mi = modules.findIndex((m) => m.units.some((u) => u.id === unitId))
    if (mi < 0) return
    snapshot()
    const course = clone(get().course)
    const i = course.modules[mi].units.findIndex((u) => u.id === unitId)
    const [unit] = course.modules[mi].units.splice(i, 1)
    // La unidad SE CONVIERTE en módulo (no queda envuelta como su única unidad
    // dentro): sus pantallas pasan a ser las pantallas propias del nuevo
    // módulo, directamente. Se pierden `summary`/`status` (campos de unidad sin
    // equivalente en módulo) y cualquier test de unidad que la referenciara por
    // `unit_id` queda huérfano — mismo riesgo, sin aviso, que ya asume
    // `removeUnit` hoy al borrar una unidad con test asociado. (No aplica a
    // bloques sueltos, `unit.loose`: la UI no ofrece «subir de nivel» ahí.)
    // Ninguna portada necesita retipado: `cover` es un único tipo cuyo diseño
    // (banda sólida o degradada) lo decide el contenedor donde vive la
    // pantalla en cada momento, no un campo fijo — ver arquitectura-runtime.md.
    const newModule: Module = { id: newId('m'), title: unit.title, screens: unit.screens, units: [], closing_screens: [] }
    course.modules.splice(mi + 1, 0, newModule)
    set({ course })
  },

  selectScreen: (id) => set({ selectedScreenId: id }),

  locate: (id) => {
    const { course } = get()
    const isi = course.intro_screens.findIndex((s) => s.id === id)
    if (isi >= 0) return { mi: 'intro', ui: null, part: 'main', si: isi }
    for (let mi = 0; mi < course.modules.length; mi++) {
      const mod = course.modules[mi]
      const msi = mod.screens.findIndex((s) => s.id === id)
      if (msi >= 0) return { mi, ui: null, part: 'main', si: msi }
      for (let ui = 0; ui < mod.units.length; ui++) {
        const si = mod.units[ui].screens.findIndex((s) => s.id === id)
        if (si >= 0) return { mi, ui, part: 'main', si }
      }
      const csi = mod.closing_screens.findIndex((s) => s.id === id)
      if (csi >= 0) return { mi, ui: null, part: 'closing', si: csi }
    }
    const osi = course.closing_screens.findIndex((s) => s.id === id)
    if (osi >= 0) return { mi: 'outro', ui: null, part: 'main', si: osi }
    return null
  },

  getScreen: (id) => {
    const loc = get().locate(id)
    if (!loc) return null
    return screensAt(get().course, loc.mi, loc.ui, loc.part)[loc.si]
  },

  updateScreen: (id, patch) => {
    const loc = get().locate(id)
    if (!loc) return
    snapshot(`update:${id}`)
    const course = clone(get().course)
    const screens = screensAt(course, loc.mi, loc.ui, loc.part)
    const next: Screen = { ...screens[loc.si], ...patch }
    // Huella de contenido: se re-sella cada vez que transcript o audio_src
    // cambian, para poder avisar si el contenido/la transcripción se editó
    // DESPUÉS sin volver a tocarlos (ver «Transcripción» en tts-narracion.md).
    if (patch.transcript !== undefined) next.transcript_content_hash = contentHash(buildTranscript(next))
    if (patch.audio_src !== undefined) next.audio_transcript_hash = patch.audio_src ? contentHash(next.transcript) : undefined
    screens[loc.si] = next
    set({ course })
  },

  changeScreenType: (id, type) => {
    const s = get().getScreen(id)
    if (!s) return
    // Congruencia mínima al pasar a Vídeo sin recurso: precarga YouTube (el
    // autor puede cambiarlo; evita una pantalla de vídeo sin vídeo).
    if (type === 'video' && s.visual_resource.kind === 'none')
      get().updateScreen(id, { type, visual_resource: { ...s.visual_resource, kind: 'video_youtube', layout: 'top' } })
    else get().updateScreen(id, { type })
  },

  changeInteractionType: (screenId, type) => {
    const loc = get().locate(screenId)
    if (!loc) return
    const cur = screensAt(get().course, loc.mi, loc.ui, loc.part)[loc.si]
    if (!cur.interaction || cur.interaction.type === type) return
    // snapshot sin clave: el cambio de tipo nunca se coalesce con el tecleo.
    snapshot()
    const course = clone(get().course)
    const s = screensAt(course, loc.mi, loc.ui, loc.part)[loc.si]
    const it = s.interaction!
    const rec = interactionRecipe(type)
    const mig = migrateInteractionData(it, type)
    // Conserva lo común (id, enunciado, instrucciones, feedback, intentos,
    // objetivo, source_refs); la puntuación solo si el tipo nuevo puede puntuar.
    s.interaction = InteractionSchema.parse({
      ...it,
      type,
      options: mig.options,
      config: mig.config,
      scored: rec.gradable ? it.scored : false,
      points: rec.gradable ? it.points : 0,
    })
    set({ course })
  },

  setFinalTest: (test) => {
    snapshot()
    const course = clone(get().course)
    course.assessments = { ...course.assessments, final_test: test }
    set({ course })
  },

  updateScorm: (patch) => {
    snapshot()
    const course = clone(get().course)
    course.scorm = { ...course.scorm, ...patch }
    set({ course })
  },

  updateShell: (patch) => {
    snapshot()
    const course = clone(get().course)
    course.shell = { ...course.shell, ...patch }
    set({ course })
  },

  updateNarration: (patch, coalesceKey) => {
    snapshot(coalesceKey)
    const course = clone(get().course)
    course.narration = { ...course.narration, ...patch }
    set({ course })
  },

  fillMissingTranscripts: (force) => {
    // Solo pantallas con contenido narrable y sin esqueleto (mismo criterio que
    // el aviso NARR_NO_TRANSCRIPT de validators.ts). Un único snapshot: el
    // relleno/refresco masivo se deshace de una vez.
    snapshot()
    const course = clone(get().course)
    let filled = 0
    let refreshed = 0
    for (const s of allScreens(course)) {
      if (s.type === 'content_placeholder' || s.status === 'esqueleto_pendiente_desarrollo') continue
      // Vídeo con voz (su transcripción es la del vídeo) o «Sin transcripción
      // para el alumno»: fuera del relleno masivo, ni siquiera con `force`.
      if (skipsScreenNarration(s)) continue
      if (s.transcript.trim()) {
        if (!force) {
          // Ya tiene texto: solo se toca si está PROBADAMENTE desactualizada
          // (huella sellada que ya no coincide con el contenido actual). Sin
          // huella (transcripción de antes de este mecanismo, o nunca tocada
          // desde el editor) no hay con qué comparar: se deja intacta.
          if (!s.transcript_content_hash) continue
          const live = buildTranscript(s)
          if (s.transcript_content_hash === contentHash(live)) continue
          if (!live.trim()) continue
          s.transcript = live
          s.transcript_content_hash = contentHash(live)
          refreshed++
          continue
        }
        // force: se sobrescribe aunque esté al día o sin huella — es la vía
        // para que un cambio de política de narración (qué entra en
        // buildTranscript) alcance también a las transcripciones que el
        // sistema de huellas no puede marcar solo como desactualizadas.
        const live = buildTranscript(s)
        if (!live.trim()) continue
        s.transcript = live
        s.transcript_content_hash = contentHash(live)
        refreshed++
        continue
      }
      const t = buildTranscript(s).trim()
      if (!t) continue
      s.transcript = t
      s.transcript_content_hash = contentHash(t)
      filled++
    }
    if (filled || refreshed) set({ course })
    return { filled, refreshed }
  },

  setAllMinTime: (seconds) => {
    snapshot()
    const course = clone(get().course)
    for (const s of allScreens(course)) s.min_time_seconds = seconds
    set({ course })
  },

  setAllAttempts: (attempts) => {
    snapshot()
    const course = clone(get().course)
    for (const s of allScreens(course)) {
      if (s.interaction && interactionRecipe(s.interaction.type).supportsAttempts) {
        s.interaction.attempts = attempts
      }
    }
    set({ course })
  },

  // Renombrar/quitar un objetivo actúa sobre TODOS sus usos a la vez para que
  // la vinculación (por texto, comparado normalizado) nunca quede rota a medias.
  renameObjective: (from, to) => {
    const text = to.trim()
    if (text && text !== from.trim()) remapObjective(from, text)
  },

  removeObjective: (text) => remapObjective(text, ''),

  // Los renombrados y la edición de glosario/bibliografía se coalescen por clave
  // (como updateScreen): teclear un título entero = un solo paso de deshacer.
  updateCourseInfo: (patch) => {
    snapshot('courseinfo')
    const course = clone(get().course)
    course.course = { ...course.course, ...patch }
    set({ course })
  },

  updateModule: (id, patch) => {
    if (!get().course.modules.some((x) => x.id === id)) return
    snapshot(`module:${id}`)
    const course = clone(get().course)
    Object.assign(course.modules.find((x) => x.id === id)!, patch)
    set({ course })
  },

  updateUnit: (id, patch) => {
    if (!get().course.modules.some((m) => m.units.some((u) => u.id === id))) return
    snapshot(`unit:${id}`)
    const course = clone(get().course)
    for (const m of course.modules) {
      const u = m.units.find((x) => x.id === id)
      if (u) {
        Object.assign(u, patch)
        break
      }
    }
    set({ course })
  },

  setGlossary: (terms) => {
    snapshot('glossary')
    const course = clone(get().course)
    course.glossary = terms
    set({ course })
  },

  setGlossaryTitle: (title) => {
    snapshot('glossary-title')
    const course = clone(get().course)
    course.glossary_title = title
    set({ course })
  },

  setBibliography: (entries) => {
    snapshot('bibliography')
    const course = clone(get().course)
    course.bibliography = entries
    set({ course })
  },

  setBibliographyTitle: (title) => {
    snapshot('bibliography-title')
    const course = clone(get().course)
    course.bibliography_title = title
    set({ course })
  },

  setAttachments: (docs) => {
    snapshot('attachments')
    const course = clone(get().course)
    course.attachments = docs
    set({ course })
  },

  setAttachmentsTitle: (title) => {
    snapshot('attachments-title')
    const course = clone(get().course)
    course.attachments_title = title
    set({ course })
  },

  setModuleLabel: (label) => {
    snapshot('module-label')
    const course = clone(get().course)
    course.module_label = label
    set({ course })
  },

  setUnitLabel: (label) => {
    snapshot('unit-label')
    const course = clone(get().course)
    course.unit_label = label
    set({ course })
  },

  addScreen: (containerId, afterId, preset, atIndex) => {
    const target = containerScreens(get().course, containerId)
    if (!target) return
    snapshot()
    const course = clone(get().course)
    const screens = containerScreens(course, containerId)!
    const s = blankScreen(preset)
    const idx = atIndex != null
      ? Math.max(0, Math.min(atIndex, screens.length))
      : afterId ? screens.findIndex((x) => x.id === afterId) + 1 : screens.length
    screens.splice(idx, 0, s)
    set({ course, selectedScreenId: s.id })
  },

  duplicateScreen: (id) => {
    const loc = get().locate(id)
    if (!loc) return
    snapshot()
    const course = clone(get().course)
    const screens = screensAt(course, loc.mi, loc.ui, loc.part)
    const copy: Screen = { ...clone(screens[loc.si]), id: newId('s'), title: screens[loc.si].title + ' (copia)' }
    if (copy.interaction) copy.interaction.id = newId('i')
    screens.splice(loc.si + 1, 0, copy)
    set({ course, selectedScreenId: copy.id })
  },

  insertScreens: (containerId, screens, atIndex, glossary = []) => {
    if (!screens.length || !containerScreens(get().course, containerId)) return null
    snapshot()
    const course = clone(get().course)
    const target = containerScreens(course, containerId)!
    const copies = clone(screens).map((s) => {
      s.id = newId('s')
      if (s.interaction) s.interaction.id = newId('i')
      return s
    })
    const idx = atIndex != null ? Math.max(0, Math.min(atIndex, target.length)) : target.length
    target.splice(idx, 0, ...copies)
    course.glossary.push(...clone(glossary))
    set({ course, selectedScreenId: copies[0].id })
    return copies[0].id
  },

  deleteScreen: (id) => {
    const loc = get().locate(id)
    if (!loc) return
    snapshot()
    const course = clone(get().course)
    screensAt(course, loc.mi, loc.ui, loc.part).splice(loc.si, 1)
    pruneIfEmptyLoose(course, loc.mi, loc.ui)
    set({ course, selectedScreenId: get().selectedScreenId === id ? null : get().selectedScreenId })
  },

  moveScreen: (id, toContainerId, toIndex) => {
    const loc = get().locate(id)
    if (!loc || !containerScreens(get().course, toContainerId)) return
    snapshot()
    const course = clone(get().course)
    const [moved] = screensAt(course, loc.mi, loc.ui, loc.part).splice(loc.si, 1)
    const target = containerScreens(course, toContainerId)!
    const clamped = Math.max(0, Math.min(toIndex, target.length))
    target.splice(clamped, 0, moved)
    pruneIfEmptyLoose(course, loc.mi, loc.ui)
    set({ course })
  },

  addAsset: (path, blob) => set({ assets: { ...get().assets, [path]: blob } }),

  removeAsset: (path) => {
    // Seguridad: no se borra el binario si alguna pantalla del curso aún lo
    // referencia (una misma imagen puede reutilizarse en varias diapositivas).
    // Por eso los llamantes deben ACTUALIZAR primero el curso (quitar/sustituir
    // la referencia) y llamar a removeAsset después: si queda algún uso, se
    // conserva; si era el último, se elimina.
    if (isAssetReferenced(get().course, path)) return
    const assets = { ...get().assets }
    if (path in assets) {
      delete assets[path]
      set({ assets })
    }
  },

  pruneOrphanAssets: () => {
    const { course, assets } = get()
    const orphans = orphanAssetPaths(course, assets)
    if (!orphans.length) return 0
    const next = { ...assets }
    for (const p of orphans) delete next[p]
    set({ assets: next })
    return orphans.length
  },

  undo: () => {
    const { past, future, course, selectedScreenId } = get()
    if (past.length === 0) return
    const previous = past[past.length - 1]
    set({
      course: previous.course,
      selectedScreenId: previous.selectedScreenId,
      past: past.slice(0, -1),
      future: [{ course, selectedScreenId }, ...future],
    })
    resetCoalesce()
  },

  redo: () => {
    const { past, future, course, selectedScreenId } = get()
    if (future.length === 0) return
    const nextState = future[0]
    set({
      course: nextState.course,
      selectedScreenId: nextState.selectedScreenId,
      past: [...past, { course, selectedScreenId }],
      future: future.slice(1),
    })
    resetCoalesce()
  },
  }
})
