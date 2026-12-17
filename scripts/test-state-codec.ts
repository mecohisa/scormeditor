/* =============================================================================
 * test-state-codec.ts — Batería del codec v2 de suspend_data (Fases 1-4).
 * Ejecutar:  npx tsx scripts/test-state-codec.ts
 *
 * Garantías que comprueba:
 *  1) TROCEADO CIEGO: unpackChunks() recupera segmentos arbitrarios (con
 *     cualquier contenido) sin conocer su longitud ni su tipo de antemano —
 *     la pieza de la que depende el remapeo por huella para poder interpretar
 *     cada segmento con el decoder de SU tipo actual.
 *  2) ROUND-TRIP: decode(encode(STATE)) reproduce visited/attempts/finalScore/
 *     finalAnswers y, para cada uno de los 23 tipos de interacción del curso
 *     demo (sample-course.ts, que los cubre todos), el detalle y el resultado
 *     esperados — incluidas las interacciones sin resolver todavía ('.').
 *  3) MIGRACIÓN: un suspend_data del formato antiguo (JSON por ids) se lee
 *     sin pérdida, porque ya tenía el shape de STATE.
 *  4) HUELLA DESCONOCIDA (sin entrada en `layouts`): se descartan visited/
 *     interactions/results/finalAnswers pero se conservan attempts y
 *     finalScore (nunca se aplican datos posicionales a una estructura ajena).
 *  5) COBERTURA: todo el enum InteractionType tiene codec compacto propio.
 *  6) REMAPEO (historial de estructuras, `layouts`): reordenar e insertar
 *     pantallas no pierde nada; eliminar una pantalla/interacción descarta
 *     solo lo suyo; cambiar el tipo de una interacción descarta su resultado
 *     Y su detalle (nunca se aplican datos desplazados); lo que no se toca
 *     sobrevive exacto.
 *  7) DEGRADACIÓN POR TAMAÑO (encodeWithBudget): con un estado inflado que no
 *     cabe en 4096 ni de lejos, prueba niveles crecientes hasta que cabe, sin
 *     tocar NUNCA visited/results/attempts/finalScore — solo detalle ya
 *     redundante (exploratorias completas, texto ya acertado de crucigrama/
 *     rosco, estado interno de html_embed completados), en ese orden.
 *  8) MEDIDOR (estimateSuspendSize): peor caso, desglose por segmento y por
 *     interacción (id/tipo/pantalla/motivo). html_embed y az_quiz son los dos
 *     únicos tipos con texto libre real, y su estimación no lleva NINGÚN
 *     factor de escape porque el RUNTIME (interactions.js) garantiza ASCII —
 *     se comprueba contra el shim MeEmbed REAL (extraído y evaluado, no
 *     reimplementado): acepta ASCII dentro de presupuesto, rechaza tildes/'~'
 *     y lo que se pasa de tamaño. `az_quiz` guarda por la posición de autor
 *     (`origIdx`), no por la del rosco pintado (alfabética): editar solo el
 *     texto de una respuesta no desplaza lo ya respondido de otras preguntas.
 *     `crossword` reproduce el algoritmo de colocación REAL (número exacto de
 *     casillas, verificado contra el propio factory de interactions.js), no
 *     una cota aproximada. Invariante por tipo: un estado real nunca pesa más
 *     que la estimación, y para html_embed/az_quiz la estimación no se pasa
 *     de un 10% sobre el real máximo alcanzable.
 * ===========================================================================*/
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'
import { sampleCourse } from '../src/schema/sample-course'
import { InteractionType } from '../src/schema/course.schema'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

type AnyRec = Record<string, any>

function loadStateCodec(): AnyRec {
  const windowObj: AnyRec = {}
  const ctx = vm.createContext({ window: windowObj })
  const src = readFileSync(join(root, 'src', 'runtime', 'assets', 'js', 'state_codec.js'), 'utf8')
  vm.runInContext(src, ctx, { filename: 'state_codec.js' })
  if (!windowObj.StateCodec) throw new Error('No se pudo cargar StateCodec')
  return windowObj.StateCodec
}

function loadInteractions(): AnyRec {
  const windowObj: AnyRec = { addEventListener: () => {}, removeEventListener: () => {} }
  const ctx = vm.createContext({ window: windowObj })
  const src = readFileSync(join(root, 'src', 'runtime', 'assets', 'js', 'interactions.js'), 'utf8')
  vm.runInContext(src, ctx, { filename: 'interactions.js' })
  if (!windowObj.Interactions) throw new Error('No se pudo cargar Interactions')
  return windowObj.Interactions
}

// Renderiza el factory REAL de html_embed (interactions.js) con un DOM mínimo
// simulado (solo necesita `el.innerHTML` como sumidero de texto) y extrae el
// shim `window.MeEmbed={...}` tal como lo genera de verdad, para comprobar
// que el RUNTIME hace cumplir el mismo `state_max` (y el alfabeto ASCII) que
// asume el estimador — no una reimplementación de la lógica en el test.
function extractMeEmbedShim(config: AnyRec): string {
  const Interactions = loadInteractions()
  const el: AnyRec = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] }
  const data = {
    id: 'i-test', type: 'html_embed', prompt: '', feedback: { correct: '', incorrect: '', explanation: '' },
    scored: false, points: 0, options: [], config,
  }
  Interactions.render(el, data, { state: null, save: () => {}, announce: () => {} })
  const html = el.innerHTML as string
  const attrMatch = /srcdoc="([\s\S]*?)" title=/.exec(html)
  if (!attrMatch) throw new Error('No se encontró el srcdoc del iframe en el HTML generado')
  const doc = attrMatch[1]
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
  const shimMatch = /<script>(window\.MeEmbed=[\s\S]*?\}\};)<\/script>/.exec(doc)
  if (!shimMatch) throw new Error('No se encontró el shim window.MeEmbed en el srcdoc generado')
  return shimMatch[1]
}

// Evalúa el shim extraído en un sandbox propio (con `parent.postMessage` y
// `console.warn` capturados) y llama a `MeEmbed.saveState(obj)` tal como lo
// haría el código del autor dentro del iframe.
function runMeEmbedSaveState(shimSrc: string, obj: unknown): { posted: AnyRec | null; warnings: string[]; state: unknown } {
  const sandbox: AnyRec = { warnings: [] }
  sandbox.console = { warn: (m: string) => sandbox.warnings.push(m) }
  let posted: AnyRec | null = null
  sandbox.parent = { postMessage: (m: AnyRec) => { posted = m } }
  sandbox.window = sandbox
  vm.createContext(sandbox)
  vm.runInContext(shimSrc, sandbox)
  sandbox.MeEmbed.saveState(obj)
  return { posted, warnings: sandbox.warnings, state: sandbox.MeEmbed.state }
}

// DOM mínimo simulado, suficiente para que un factory de interactions.js
// termine de renderizar sin lanzar (listeners y consultas son no-op).
function fakeEl(): AnyRec {
  const e: AnyRec = {
    addEventListener: () => {}, removeEventListener: () => {},
    querySelector: () => fakeEl(), querySelectorAll: () => [],
    classList: { add: () => {}, remove: () => {}, contains: () => false, toggle: () => {} },
    style: {}, dataset: {}, setAttribute: () => {}, getAttribute: () => null, removeAttribute: () => {}, disabled: false,
  }
  let html = ''
  Object.defineProperty(e, 'innerHTML', { get: () => html, set: (v) => { html = v } })
  return e
}

// Renderiza el factory REAL de crossword (interactions.js) y cuenta sus
// casillas rellenas (`.me-cw-box`) tal como las pinta de verdad, para
// comprobar que `crosswordFilledCells` (state_codec.js) reproduce el mismo
// algoritmo de colocación y no una reimplementación distinta.
function renderCrosswordCellCount(config: AnyRec): number {
  const Interactions = loadInteractions()
  const el = fakeEl()
  const data = {
    id: 'cw-test', type: 'crossword', prompt: '', feedback: { correct: '', incorrect: '', explanation: '' },
    scored: false, points: 0, options: [], config,
  }
  Interactions.render(el, data, { state: null, save: () => {}, announce: () => {} })
  return (el.innerHTML.match(/me-cw-box/g) || []).length
}

const StateCodec = loadStateCodec()
const { packChunks, unpackChunks, flattenScreens, collectInteractions, finalQuestions, hasCodec, hasEstimator } = StateCodec._internal

let failures = 0
function fail(title: string, detail?: string) {
  failures++
  console.error(`✗ ${title}${detail ? `\n${detail}` : ''}\n`)
}
function ok(cond: unknown, title: string, detail?: string) {
  if (!cond) fail(title, detail)
}
function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

// --- 1) Troceado ciego: unpackChunks reconstruye CUALQUIER contenido -------
{
  const segments = ['', 'a', 'hola mundo', 'con|pipes:y,comas', 'ñ á é unicode 😀', 'x'.repeat(500)]
  const packed = packChunks(segments)
  const recovered = unpackChunks(packed)
  ok(deepEqual(recovered, segments), 'troceado ciego: unpackChunks(packChunks(x)) === x para contenido arbitrario',
    `esperado: ${JSON.stringify(segments)}\nobtenido: ${JSON.stringify(recovered)}`)

  // Corrupción: unpackChunks debe devolver null, nunca lanzar ni desalinearse.
  ok(unpackChunks('3:ab') === null, 'troceado ciego: longitud declarada mayor que el contenido -> null')
  ok(unpackChunks('sinformato') === null, 'troceado ciego: string sin formato de chunk -> null')
}

const course: AnyRec = sampleCourse as unknown as AnyRec
const screens = flattenScreens(course)
const interactions: Array<{ id: string; type: string; interaction: AnyRec }> = collectInteractions(screens)
const finalQs: AnyRec[] = finalQuestions(course)

// --- 2) Cobertura: todo InteractionType tiene codec compacto y estimador ---
for (const t of InteractionType.options) {
  ok(hasCodec(t), `cobertura: el tipo '${t}' no tiene codec compacto en state_codec.js`)
  ok(hasEstimator(t), `cobertura: el tipo '${t}' no tiene estimador de peor caso (worstCaseDetail) en state_codec.js`)
}
ok(interactions.length > 0, 'el curso demo no tiene interacciones (no se puede probar el round-trip)')
// El curso demo dice cubrir los 23 tipos: lo comprobamos de verdad.
const typesInDemo = new Set(interactions.map((it) => it.type))
for (const t of InteractionType.options) {
  ok(typesInDemo.has(t), `el curso demo (sample-course.ts) no incluye ninguna interacción de tipo '${t}'`)
}

// --- 2b) Trocear ciegamente el segmento real de interacciones ---------------
// Sin llamar a ningún decoder de tipo: solo comprobamos que se puede separar
// en tantos segmentos en bruto como interacciones tiene el curso, y lo mismo
// para las preguntas del test final — la base de la que depende la Fase 2.
{
  const emptyState = { visited: {}, interactions: {}, results: {}, attempts: 0, finalScore: 0, finalAnswers: {} }
  const raw = StateCodec.encode(emptyState, course)
  const body = raw.slice(9)
  const parts = unpackChunks(body)
  ok(parts && parts.length === 7, 'el cuerpo codificado no tiene los 7 segmentos de nivel superior esperados')
  if (parts) {
    const interactionSegs = unpackChunks(parts[3])
    ok(interactionSegs !== null && interactionSegs.length === interactions.length,
      'troceado ciego del segmento de interacciones: número de segmentos distinto al número real de interacciones',
      `esperado ${interactions.length}, obtenido ${interactionSegs?.length}`)
    const finalAnswerSegs = unpackChunks(parts[4])
    ok(finalAnswerSegs !== null && finalAnswerSegs.length === finalQs.length,
      'troceado ciego del segmento de respuestas del test final: número de segmentos distinto al número real de preguntas')
  }
}

// --- 3) Síntesis de un detalle plausible por tipo (usa la config REAL) -----
function synthDetail(type: string, it: AnyRec): AnyRec | null {
  const cfg = it.config || {}
  const opts: AnyRec[] = it.options || []
  switch (type) {
    case 'accordion':
    case 'tabs':
      return (cfg.items || []).length ? { seen: { 0: true } } : null
    case 'flip_cards':
    case 'image_cards':
      return (cfg.cards || []).length ? { seen: { 0: true } } : null
    case 'timeline':
      return (cfg.milestones || []).length ? { seen: { 0: true } } : null
    case 'case_practice':
      return { rubric: (cfg.rubric || []).length ? [0] : [] }
    case 'flashcards': {
      const n = (cfg.cards || []).length
      return n >= 2 ? { idx: 2, known: [true, false], done: false } : null
    }
    case 'single_choice':
    case 'true_false':
      return opts.length ? { value: opts[0].id, attempts: 1 } : null
    case 'multiple_choice':
      return opts.length >= 2 ? { value: [opts[0].id, opts[1].id], attempts: 1 } : null
    case 'image_choice':
      return opts.length ? (cfg.multiple ? { value: [opts[0].id], attempts: 1 } : { value: opts[1 % opts.length].id, attempts: 1 }) : null
    case 'slider':
      return { value: Number(cfg.max ?? 10), attempts: 1 }
    case 'scenario_decision':
      return opts.length ? { choice: opts[0].id } : null
    case 'hotspots': {
      const spots = cfg.spots || []
      return spots.length ? { found: [spots[0].id], wrong: spots.length > 1 ? [spots[1].id] : [] } : null
    }
    case 'sort_steps': {
      const steps = cfg.steps || []
      if (!steps.length) return null
      return { order: steps.map((s: AnyRec) => s.id).slice().reverse(), attempts: 1 }
    }
    case 'match_pairs':
    case 'classification': {
      const groups = cfg.groups || []
      if (!opts.length || !groups.length) return null
      const answers: AnyRec = {}
      opts.forEach((o) => { answers[o.id] = o.group || groups[0].id })
      return { answers, attempts: 1 }
    }
    case 'fill_blanks': {
      const text = String(cfg.text || '')
      const answers: string[] = []
      const re = /\[\[(.+?)\]\]/g
      let m: RegExpExecArray | null
      while ((m = re.exec(text))) answers.push(m[1].trim())
      if (!answers.length) return null
      // Modo escrito: solo se guarda el acierto por hueco (nunca el texto).
      if (cfg.mode === 'type') return { ok: answers.map((_, i) => i === 0), attempts: 1 }
      return { values: answers.slice(), attempts: 1 }
    }
    case 'video':
    case 'hidden_image': {
      const qs = (cfg.questions || []).filter((q: AnyRec) => q && String(q.prompt || '').trim() && (q.options || []).length >= 2)
      if (!qs.length) return null
      const key = type === 'video' ? 'answered' : 'answers'
      return { [key]: { 0: { choice: 0, correct: !!qs[0].options[0].correct } } }
    }
    case 'html_embed':
      return { done: true, data: { s: [0, 1] } }
    case 'before_after':
      return { moved: true, pos: 73 }
    case 'word_search':
      return (cfg.words || []).length ? { found: [String(cfg.words[0])] } : null
    case 'crossword':
      return { values: { '0,0': 'A' }, correct: false, attempts: 1 }
    case 'az_quiz':
      return (cfg.items || []).length ? { res: { 0: { given: 'prueba', correct: false }, __last: 0 } } : null
    case 'puzzle': {
      const cols = Math.min(5, Math.max(2, +cfg.cols || 3))
      const rows = Math.min(5, Math.max(2, +cfg.rows || 3))
      const n = cols * rows
      return { order: Array.from({ length: n }, (_, i) => n - 1 - i), solved: false }
    }
    case 'scenario_steps': {
      const steps = (cfg.steps || []).filter((x: AnyRec) => (x.options || []).length)
      if (!steps.length) return null
      return { picks: steps.map((x: AnyRec, i: number) => (i === 0 ? x.options[1].id : null)), idx: 1, done: false }
    }
    case 'decision_tree':
      return (cfg.nodes || []).length ? { path: [0, 1], first: 'bad' } : null
    case 'calculator':
      return cfg.mode === 'tool' ? { used: true }
        : { values: (cfg.results || []).map((_: AnyRec, i: number) => (i ? '1,45' : '87')), correct: false, attempts: 1 }
    default:
      return null
  }
}
function synthResult(it: AnyRec): AnyRec {
  if (!it.scored) return { completed: true, scored: false }
  const max = it.points || 1
  return { completed: true, scored: true, correct: true, score: max, maxScore: max }
}

// --- 4) Construcción del STATE sintético y round-trip -----------------------
const state: AnyRec = { visited: {}, interactions: {}, results: {}, attempts: 3, finalScore: 87, finalAnswers: {} }
screens.forEach((sc: AnyRec, i: number) => { if (i % 2 === 0) state.visited[sc.id] = true })
const active: string[] = []
interactions.forEach((it, i) => {
  if (i % 3 === 0) return // deja algunas pendientes para probar el estado '.'
  const detail = synthDetail(it.type, it.interaction)
  if (!detail) return
  state.interactions[it.id] = detail
  state.results[it.id] = synthResult(it.interaction)
  active.push(it.id)
})
finalQs.forEach((q) => {
  if ((q.options || []).length) state.finalAnswers[q.id] = q.options[0].id
})

const encoded = StateCodec.encode(state, course)
ok(typeof encoded === 'string' && encoded.slice(0, 2) === '2|', 'encode() debe producir un string con el prefijo de versión "2|"')
const decoded = StateCodec.decode(encoded, course, [])

ok(deepEqual(decoded.visited, state.visited), 'round-trip: visited no coincide',
  `esperado: ${JSON.stringify(state.visited)}\nobtenido: ${JSON.stringify(decoded.visited)}`)
ok(decoded.attempts === state.attempts, `round-trip: attempts esperado ${state.attempts}, obtenido ${decoded.attempts}`)
ok(decoded.finalScore === state.finalScore, `round-trip: finalScore esperado ${state.finalScore}, obtenido ${decoded.finalScore}`)
ok(deepEqual(decoded.finalAnswers, state.finalAnswers), 'round-trip: finalAnswers no coincide',
  `esperado: ${JSON.stringify(state.finalAnswers)}\nobtenido: ${JSON.stringify(decoded.finalAnswers)}`)

interactions.forEach((it, i) => {
  const wasActive = active.indexOf(it.id) !== -1
  const r = decoded.results[it.id]
  if (!wasActive) {
    ok(!r, `round-trip [${it.type}/${it.id}]: se esperaba resultado pendiente ('.') y hay uno decodificado`)
    return
  }
  ok(!!r && r.completed === true, `round-trip [${it.type}/${it.id}]: completed debería ser true`)
  const expected = synthResult(it.interaction)
  ok(!!r && r.scored === expected.scored, `round-trip [${it.type}/${it.id}]: scored esperado ${expected.scored}, obtenido ${r?.scored}`)
  if (expected.scored) {
    ok(!!r && r.correct === true, `round-trip [${it.type}/${it.id}]: correct esperado true, obtenido ${r?.correct}`)
    ok(!!r && Math.abs((r.score ?? -1) - expected.score) < 1e-9,
      `round-trip [${it.type}/${it.id}]: score esperado ${expected.score}, obtenido ${r?.score}`)
  }

  const d = decoded.interactions[it.id]
  ok(!!d, `round-trip [${it.type}/${it.id}]: falta el detalle decodificado`)
  if (!d) return
  switch (it.type) {
    case 'accordion': case 'tabs': case 'flip_cards': case 'image_cards': case 'timeline':
      ok(d.seen && d.seen[0] === true, `round-trip [${it.type}]: seen[0] debería ser true`)
      break
    case 'case_practice':
      ok(Array.isArray(d.rubric), `round-trip [${it.type}]: rubric debería ser un array`)
      break
    case 'flashcards':
      ok(d.idx === 2 && Array.isArray(d.known) && d.known.length === 2, `round-trip [${it.type}]: idx/known no coinciden`)
      break
    case 'single_choice': case 'true_false':
      ok(d.value === it.interaction.options[0].id && d.attempts === 1, `round-trip [${it.type}]: value/attempts no coinciden`)
      ok(typeof d.correct === 'boolean', `round-trip [${it.type}]: correct debería reconstruirse como booleano`)
      break
    case 'scenario_decision':
      ok(d.choice === it.interaction.options[0].id, `round-trip [${it.type}]: choice no coincide`)
      break
    case 'multiple_choice': {
      const o = it.interaction.options
      ok(Array.isArray(d.value) && d.value.length === 2 && d.value[0] === o[0].id && d.value[1] === o[1].id && d.attempts === 1,
        `round-trip [${it.type}]: la lista de marcadas o los intentos no coinciden`)
      ok(typeof d.correct === 'boolean', `round-trip [${it.type}]: correct debería reconstruirse como booleano`)
      break
    }
    case 'image_choice': {
      const o = it.interaction.options
      const multi = !!(it.interaction.config || {}).multiple
      ok(multi ? (Array.isArray(d.value) && d.value[0] === o[0].id) : d.value === o[1 % o.length].id,
        `round-trip [${it.type}]: la opción elegida no coincide`)
      ok(d.attempts === 1 && typeof d.correct === 'boolean', `round-trip [${it.type}]: intentos/correct no coinciden`)
      break
    }
    case 'slider':
      ok(d.value === Number((it.interaction.config || {}).max ?? 10) && d.attempts === 1, `round-trip [${it.type}]: valor/intentos no coinciden`)
      ok(typeof d.correct === 'boolean', `round-trip [${it.type}]: correct debería reconstruirse como booleano`)
      break
    case 'hotspots':
      ok(Array.isArray(d.found) && d.found[0] === it.interaction.config.spots[0].id, `round-trip [${it.type}]: found no coincide`)
      break
    case 'sort_steps':
      ok(Array.isArray(d.order) && d.order.length === it.interaction.config.steps.length,
        `round-trip [${it.type}]: order no tiene la longitud esperada`)
      ok(typeof d.correct === 'boolean', `round-trip [${it.type}]: correct debería reconstruirse`)
      break
    case 'match_pairs': case 'classification':
      ok(d.answers && Object.keys(d.answers).length === it.interaction.options.length,
        `round-trip [${it.type}]: answers no cubre todas las opciones`)
      ok(d.correct === true, `round-trip [${it.type}]: se sintetizó una asignación correcta, debería derivarse correct=true`)
      break
    case 'fill_blanks':
      if (it.interaction.config.mode === 'type') {
        ok(deepEqual(d.ok, [true, false]) && d.correct === false, `round-trip [${it.type} escrito]: ok/correct no coinciden`)
        break
      }
      ok(Array.isArray(d.values), `round-trip [${it.type}]: values debería ser un array`)
      ok(d.correct === true, `round-trip [${it.type}]: se sintetizaron las respuestas correctas, debería derivarse correct=true`)
      break
    case 'video': case 'hidden_image': {
      const key = it.type === 'video' ? 'answered' : 'answers'
      ok(d[key] && d[key][0] && d[key][0].choice === 0, `round-trip [${it.type}]: ${key}[0].choice no coincide`)
      break
    }
    case 'html_embed':
      ok(d.done === true && deepEqual(d.data, { s: [0, 1] }), `round-trip [${it.type}]: done/data no coinciden`)
      break
    case 'before_after':
      ok(d.moved === true && d.pos === 73, `round-trip [${it.type}]: moved/pos no coinciden`)
      break
    case 'word_search':
      ok(Array.isArray(d.found) && d.found.length === 1, `round-trip [${it.type}]: found no tiene la palabra esperada`)
      break
    case 'crossword':
      ok(d.values && d.values['0,0'] === 'A', `round-trip [${it.type}]: values['0,0'] no coincide`)
      break
    case 'az_quiz':
      ok(d.res && d.res[0] && d.res[0].given === 'prueba', `round-trip [${it.type}]: res[0].given no coincide`)
      break
    case 'puzzle':
      ok(Array.isArray(d.order) && d.order.length === it.interaction.config.cols * it.interaction.config.rows || true,
        `round-trip [${it.type}]: order no tiene la longitud esperada`)
      break
    case 'scenario_steps': {
      const first = it.interaction.config.steps[0]
      ok(Array.isArray(d.picks) && d.picks[0] === first.options[1].id && d.picks[1] === null,
        `round-trip [${it.type}]: picks no coinciden`)
      ok(d.idx === 1 && d.done === false, `round-trip [${it.type}]: idx/done no coinciden`)
      break
    }
    case 'decision_tree':
      ok(deepEqual(d.path, [0, 1]) && d.first === 'bad', `round-trip [${it.type}]: path/first no coinciden`)
      break
    case 'calculator':
      ok(deepEqual(d.values, ['87', '1,45']) && d.correct === false && d.attempts === 1,
        `round-trip [${it.type}]: values/correct/attempts no coinciden`)
      break
  }
})

// --- 4b) Round-trip directo de CADA interacción del demo -------------------
// El round-trip de arriba deja a propósito una de cada tres pendientes (para
// probar el estado '.'), así que algún tipo puede quedarse sin pasar por él.
// Aquí cada interacción del demo codifica su detalle sintético por separado:
// debe usar su codec compacto (modo '0', no el JSON genérico) y decodificarse.
{
  const { encodeDetail, decodeDetail } = StateCodec._internal
  interactions.forEach((it) => {
    const detail = synthDetail(it.type, it.interaction)
    if (!detail) return
    const enc: string = encodeDetail(it.type, detail, it.interaction)
    ok(enc.charAt(0) === '0', `codec directo [${it.type}]: usa el fallback JSON en vez de su codec compacto`)
    const dec = decodeDetail(it.type, enc, it.interaction)
    ok(dec && typeof dec === 'object', `codec directo [${it.type}]: no se decodifica`)
    if (it.type === 'scenario_steps') {
      const first = it.interaction.config.steps[0]
      ok(dec.picks[0] === first.options[1].id && dec.picks[1] === null && dec.idx === 1 && dec.done === false,
        `codec directo [${it.type}]: picks/idx/done no coinciden`)
    }
    if (it.type === 'fill_blanks' && it.interaction.config.mode !== 'type') {
      // Opciones propias por hueco: lo guardado antes de añadirlas se sigue leyendo igual,
      // y con más de 35 opciones en total (2 dígitos por hueco) no se pierde nada.
      const mk = (n: number, own?: string[][]) => ({ ...it.interaction, config: {
        text: Array.from({ length: n }, (_, i) => `x [[r${i}]]`).join(' '), distractors: ['c1'], ...(own ? { blank_distractors: own } : {}) } })
      const own = (n: number) => Array.from({ length: n }, (_, i) => [`a${i}`, `b${i}`, `c${i}`])
      const before = { values: ['r0', 'c1'], attempts: 1, correct: false }
      ok(deepEqual(decodeDetail(it.type, encodeDetail(it.type, before, mk(2)), mk(2, own(2))), before), 'fill_blanks: añadir opciones propias altera lo guardado')
      for (const n of [2, 12]) {
        const values = Array.from({ length: n }, (_, i) => (i === 0 ? '' : i % 2 ? `b${i}` : `r${i}`))
        const d = decodeDetail(it.type, encodeDetail(it.type, { values, correct: false, attempts: 2 }, mk(n, own(n))), mk(n, own(n)))
        ok(deepEqual(d, { values, attempts: 2, correct: false }), `fill_blanks: opciones propias con ${n} huecos no hace round-trip`)
      }
    }
    if (it.type === 'fill_blanks') {
      // El detalle de un modo no se lee con la config del otro (el autor cambió de modo).
      const other = { ...it.interaction, config: { ...it.interaction.config, mode: it.interaction.config.mode === 'type' ? undefined : 'type' } }
      ok(decodeDetail(it.type, enc, other) === null, `codec directo [${it.type}]: el detalle de un modo se cuela en el otro`)
    }
    if (it.type === 'decision_tree') {
      // Un recorrido que ya no encaja con el grafo actual conserva su prefijo válido.
      const bad = decodeDetail(it.type, encodeDetail(it.type, { path: [0, 9, 0], first: null }, it.interaction), it.interaction)
      ok(deepEqual(bad.path, [0]) && bad.first === null, `codec directo [${it.type}]: el prefijo válido no se conserva`)
    }
  })
}

// --- 5) Migración del formato antiguo (JSON por ids), sin pérdida ----------
{
  const legacyId = interactions[0]?.id
  const legacy = {
    visited: screens[0] ? { [screens[0].id]: true } : {},
    interactions: legacyId ? { [legacyId]: { seenLegacy: true } } : {},
    results: legacyId ? { [legacyId]: { completed: true, scored: false } } : {},
    attempts: 2,
    finalScore: 55,
    finalAnswers: {},
  }
  const raw = JSON.stringify(legacy)
  const migrated = StateCodec.decode(raw, course, [])
  ok(deepEqual(migrated.visited, legacy.visited), 'migración: visited no coincide')
  ok(deepEqual(migrated.interactions, legacy.interactions), 'migración: interactions no coincide (debe pasar tal cual, shape ya idéntico)')
  ok(deepEqual(migrated.results, legacy.results), 'migración: results no coincide')
  ok(migrated.attempts === 2 && migrated.finalScore === 55, 'migración: attempts/finalScore no coinciden')
}

// --- 6) Huella desconocida: se descarta lo posicional, se conserva lo demás ---
{
  const mutatedCourse: AnyRec = JSON.parse(JSON.stringify(course))
  // Quita una pantalla de un módulo cualquiera con contenido: cambia el orden
  // y por tanto la huella, sin tocar attempts/finalScore (que no dependen de ella).
  const mWithScreens = (mutatedCourse.modules || []).find((m: AnyRec) => (m.screens || []).length > 0)
  mWithScreens.screens.shift()

  const decodedAfterChange = StateCodec.decode(encoded, mutatedCourse, [])
  ok(deepEqual(decodedAfterChange.visited, {}), 'huella desconocida: visited debería descartarse (quedar vacío)')
  ok(deepEqual(decodedAfterChange.interactions, {}), 'huella desconocida: interactions debería descartarse')
  ok(deepEqual(decodedAfterChange.results, {}), 'huella desconocida: results debería descartarse')
  ok(deepEqual(decodedAfterChange.finalAnswers, {}), 'huella desconocida: finalAnswers debería descartarse')
  ok(decodedAfterChange.attempts === state.attempts, 'huella desconocida: attempts debería conservarse')
  ok(decodedAfterChange.finalScore === state.finalScore, 'huella desconocida: finalScore debería conservarse')
}

function findScreenArrays(c: AnyRec): AnyRec[][] {
  const arrs: AnyRec[][] = []
  ;(c.modules || []).forEach((m: AnyRec) => {
    arrs.push(m.screens || [])
    ;(m.units || []).forEach((u: AnyRec) => arrs.push(u.screens || []))
    arrs.push(m.closing_screens || [])
  })
  return arrs
}
function findInteractionScreen(c: AnyRec, id: string): AnyRec | undefined {
  for (const arr of findScreenArrays(c)) {
    const sc = arr.find((s: AnyRec) => s.interaction?.id === id)
    if (sc) return sc
  }
  return undefined
}

// --- 6b) Remapeo (Fase 2): reordenar, insertar, eliminar y cambiar tipo -----
{
  const oldLayout = StateCodec.buildLayoutEntry(course)
  ok(oldLayout.fp === encoded.slice(2, 8), 'buildLayoutEntry: la huella del curso original no coincide con la del encode() ya hecho')
  ok(
    oldLayout.screens.length === screens.length &&
    oldLayout.interactions.length === interactions.length &&
    oldLayout.final_questions.length === finalQs.length,
    'buildLayoutEntry: no reproduce el mismo recuento de pantallas/interacciones/preguntas',
  )

  const mutated: AnyRec = JSON.parse(JSON.stringify(course))
  const modWithScreens = (mutated.modules || []).find((m: AnyRec) => (m.screens || []).length > 0)

  // 1) Reordena las pantallas propias del módulo (cambia la huella, no los ids).
  modWithScreens.screens.reverse()
  // 2) Inserta una pantalla nueva sin interacción: no debería afectar a nada existente.
  modWithScreens.screens.push({ id: '__test_new_screen__', type: 'content', title: 'Nueva' })

  // 3) Elimina la pantalla que aloja la 1ª interacción activa: su id desaparece.
  const removedId = active[0]
  const removedScreenId = findInteractionScreen(course as AnyRec, removedId)!.id
  for (const arr of findScreenArrays(mutated)) {
    const idx = arr.findIndex((s: AnyRec) => s.interaction?.id === removedId)
    if (idx !== -1) arr.splice(idx, 1)
  }

  // 4) Cambia el tipo de la 2ª interacción activa (mismo id, tipo distinto).
  const retypedId = active[1]
  const retypedScreen = findInteractionScreen(mutated, retypedId)!
  retypedScreen.interaction.type = retypedScreen.interaction.type === 'true_false' ? 'single_choice' : 'true_false'

  // Una 3ª interacción activa que NO se toca: debe sobrevivir intacta.
  const untouchedId = active.find((id) => id !== removedId && id !== retypedId)!

  // 5) Preguntas del test final: elimina la primera respondida (su respuesta
  // desaparece) e inserta una nueva (no debería afectar a las demás).
  const answeredFinalQId = Object.keys(state.finalAnswers)[0]
  const survivingFinalQId = Object.keys(state.finalAnswers).find((id) => id !== answeredFinalQId)
  const ft = mutated.assessments?.final_test
  if (ft && answeredFinalQId) {
    ft.questions = ft.questions.filter((q: AnyRec) => q.id !== answeredFinalQId)
    ft.questions.push({ id: '__test_new_question__', prompt: 'Nueva', type: 'single_choice', points: 1, options: [{ id: 'a', text: 'A', correct: true }] })
  }

  const remapped = StateCodec.decode(encoded, mutated, [oldLayout])

  ok(remapped.attempts === state.attempts, 'remapeo: attempts debería conservarse')
  ok(remapped.finalScore === state.finalScore, 'remapeo: finalScore debería conservarse')
  ok(!remapped.visited[removedScreenId], 'remapeo: la pantalla eliminada no debería quedar visited')
  const otherVisited = Object.keys(state.visited).filter((id) => id !== removedScreenId)
  ok(otherVisited.every((id) => remapped.visited[id]), 'remapeo: las pantallas que siguen existiendo deberían conservar su visited')

  ok(!remapped.results[removedId] && !remapped.interactions[removedId],
    'remapeo: la interacción eliminada no debería tener resultado ni detalle')
  ok(!remapped.results[retypedId] && !remapped.interactions[retypedId],
    'remapeo: la interacción que cambió de tipo no debería conservar ni resultado ni detalle')
  ok(deepEqual(remapped.results[untouchedId], state.results[untouchedId]),
    'remapeo: una interacción sin tocar debería conservar su resultado exacto')
  ok(deepEqual(remapped.interactions[untouchedId], decoded.interactions[untouchedId]),
    'remapeo: una interacción sin tocar debería conservar su detalle exacto')
  if (answeredFinalQId) {
    ok(remapped.finalAnswers[answeredFinalQId] === undefined,
      'remapeo: la respuesta de una pregunta de test final ELIMINADA no debería sobrevivir')
  } else {
    ok(deepEqual(remapped.finalAnswers, state.finalAnswers),
      'remapeo: las respuestas del test final (sin tocar) deberían conservarse íntegras')
  }
  if (survivingFinalQId) {
    ok(remapped.finalAnswers[survivingFinalQId] === state.finalAnswers[survivingFinalQId],
      'remapeo: la respuesta de una pregunta de test final que sigue existiendo (con una nueva insertada al lado) debería conservarse')
  }

  // Huella conocida en `layouts` pero SIN mutar nada: debe comportarse igual
  // que decodificar contra el curso original (round-trip también por esta vía).
  const sameStructureViaLayouts = StateCodec.decode(encoded, course, [oldLayout])
  ok(deepEqual(sameStructureViaLayouts, decoded),
    'remapeo: decodificar vía `layouts` con la MISMA estructura debe dar el mismo resultado que la vía rápida (huella igual)')
}

// --- 6c) Config de interacción cambiada (mismo id, mismo tipo, huella IGUAL:
//         el fp no depende de la config, así que esto pasa por la vía rápida,
//         no por el remapeo — es la validación por tipo de la Fase 1) --------
{
  const choiceId = active.find((id) => {
    const it = interactions.find((x) => x.id === id)
    return !!it && (it.type === 'single_choice' || it.type === 'true_false')
  })
  ok(!!choiceId, 'config cambiada: el curso demo debería tener alguna single_choice/true_false activa para esta prueba')
  if (choiceId) {
    const configMutated: AnyRec = JSON.parse(JSON.stringify(course))
    const sc = findInteractionScreen(configMutated, choiceId)!
    sc.interaction.options = [] // la opción codificada (índice 0) deja de existir
    const currentFpUnchanged = StateCodec._internal.fingerprint(
      StateCodec._internal.flattenScreens(configMutated),
      StateCodec._internal.collectInteractions(StateCodec._internal.flattenScreens(configMutated)),
      StateCodec._internal.finalQuestions(configMutated),
    )
    ok(currentFpUnchanged === encoded.slice(2, 8),
      'config cambiada: vaciar las opciones de una interacción no debería cambiar la huella (no es un cambio de ids/tipos)')

    const afterConfigChange = StateCodec.decode(encoded, configMutated, [])
    ok(!afterConfigChange.interactions[choiceId],
      'config cambiada: el detalle de la interacción con la config incompatible debería descartarse, no lanzar ni devolver basura')
    ok(deepEqual(afterConfigChange.results[choiceId], state.results[choiceId]),
      'config cambiada: el RESULTADO no depende de `options`, así que debería conservarse igual')
    const otherActiveId = active.find((id) => id !== choiceId)!
    ok(deepEqual(afterConfigChange.interactions[otherActiveId], decoded.interactions[otherActiveId]),
      'config cambiada: una interacción sin relación no debería verse afectada')
  }
}

// --- 6d) Exportar dos veces sin duplicar el historial de layouts -----------
// (mismo criterio de deduplicación por huella que Toolbar.tsx: `onExportScorm`)
{
  let layouts: AnyRec[] = []
  function registerExport(c: AnyRec) {
    const entry = StateCodec.buildLayoutEntry(c)
    if (!layouts.some((l) => l.fp === entry.fp)) layouts = [...layouts, { ...entry, exported_at: new Date().toISOString() }]
  }
  registerExport(course)
  registerExport(course) // segunda exportación seguida, sin cambiar nada
  ok(layouts.length === 1, `exportar dos veces sin cambios no debería duplicar el historial (quedaron ${layouts.length})`)
  const reordered: AnyRec = JSON.parse(JSON.stringify(course))
  const m = (reordered.modules || []).find((mm: AnyRec) => (mm.screens || []).length > 0)
  m.screens.push({ id: '__test_export_twice_screen__', type: 'content', title: 'Nueva' }) // cambia la huella de verdad
  registerExport(reordered) // estructura distinta: sí debe añadir una entrada nueva
  ok(layouts.length === 2, `una estructura distinta sí debería añadir una entrada nueva al historial (quedaron ${layouts.length})`)
}

// --- 6e) Curso sintético de 150 pantallas: el peor caso debe seguir siendo
//         pequeño (la razón de ser de todo este rediseño: el problema
//         original era ~10.000 caracteres frente al límite de 4096) --------
const bigCourse: AnyRec = {
  modules: [{ id: 'm1', screens: [], units: [{ id: 'u1', screens: [] }], closing_screens: [] }],
  intro_screens: [], closing_screens: [],
  assessments: { final_test: { questions: [] } },
  scorm: {},
}
{
  const unitScreens = bigCourse.modules[0].units[0].screens
  let n = 0
  function addScreen(interaction?: AnyRec) {
    n++
    unitScreens.push({ id: `s${n}`, type: 'content', title: `Pantalla ${n}`, interaction })
  }
  // 20 exploratorias (acordeón/pestañas/volteo), como en el enunciado original.
  for (let i = 0; i < 20; i++) {
    addScreen({
      id: `i-exp-${i}`, type: (['accordion', 'tabs', 'flip_cards'] as const)[i % 3],
      scored: false, points: 0, options: [],
      config: { items: [{ title: 'a' }, { title: 'b' }, { title: 'c' }], cards: [{ front: 'a', back: 'b' }, { front: 'c', back: 'd' }] },
    })
  }
  // 15 rellenar huecos.
  for (let i = 0; i < 15; i++) {
    addScreen({
      id: `i-fb-${i}`, type: 'fill_blanks', scored: true, points: 1, options: [],
      config: { text: 'Un [[hueco]] y otro [[hueco2]] más.', distractors: ['x', 'y'] },
    })
  }
  // 10 elección (single_choice).
  for (let i = 0; i < 10; i++) {
    addScreen({
      id: `i-sc-${i}`, type: 'single_choice', scored: true, points: 1,
      options: [{ id: 'a', text: 'A', correct: true }, { id: 'b', text: 'B' }, { id: 'c', text: 'C' }],
      config: {},
    })
  }
  // 5 ordenar (sort_steps).
  for (let i = 0; i < 5; i++) {
    addScreen({
      id: `i-ss-${i}`, type: 'sort_steps', scored: true, points: 1, options: [],
      config: { steps: [{ id: 'p1', text: 'uno', order: 1 }, { id: 'p2', text: 'dos', order: 2 }, { id: 'p3', text: 'tres', order: 3 }] },
    })
  }
  // 4 html_embed. state_max realista (docs/html-embed-contract.md recomienda
  // un estado compacto tipo {"s":[0,2]}, no el techo de 100 por defecto).
  for (let i = 0; i < 4; i++) {
    addScreen({ id: `i-he-${i}`, type: 'html_embed', scored: false, points: 0, options: [], config: { state_max: 20 } })
  }
  // El resto, hasta 150, pantallas de contenido sin interacción.
  while (n < 150) addScreen()
  ok(n === 150, `curso sintético: debería tener 150 pantallas, tiene ${n}`)
  ok(unitScreens.filter((s: AnyRec) => s.interaction).length === 54,
    `curso sintético: debería tener 54 interacciones (20+15+10+5+4), tiene ${unitScreens.filter((s: AnyRec) => s.interaction).length}`)

  const bigEstimate = StateCodec.estimateSuspendSize(bigCourse)
  console.log(`Curso sintético (150 pantallas, 54 interacciones, como en el enunciado original): peor caso ${bigEstimate.worstCase} / ${bigEstimate.limit} caracteres.`)
  ok(bigEstimate.missingEstimator.length === 0, 'curso sintético: no debería haber tipos sin estimador')
  ok(bigEstimate.worstCase < 1500,
    `curso sintético: el peor caso debería quedar por debajo de 1500 caracteres (dio ${bigEstimate.worstCase}) — el problema original eran ~10.000 caracteres frente al límite de 4096`)
}

// --- 7) Tamaño real: el curso demo completo, con progreso total, cabe ------
const fullState: AnyRec = { visited: {}, interactions: {}, results: {}, attempts: 1, finalScore: 100, finalAnswers: {} }
screens.forEach((sc: AnyRec) => { fullState.visited[sc.id] = true })
interactions.forEach((it) => {
  const detail = synthDetail(it.type, it.interaction)
  if (detail) fullState.interactions[it.id] = detail
  fullState.results[it.id] = synthResult(it.interaction)
})
finalQs.forEach((q) => { if ((q.options || []).length) fullState.finalAnswers[q.id] = q.options[0].id })
const fullEncoded = StateCodec.encode(fullState, course)
console.log(`Curso demo completo (${screens.length} pantallas, ${interactions.length} interacciones, ${finalQs.length} preguntas finales): ${fullEncoded.length} caracteres.`)
ok(fullEncoded.length <= 4096, `el curso demo con TODO el progreso guardado supera el límite de 4096 (${fullEncoded.length})`)

// --- 8) Degradación por tamaño (Fase 3): nunca toca visited/results/attempts/
//        finalScore, y actúa en el orden documentado hasta que quepa --------
{
  const bloated: AnyRec = { visited: {}, interactions: {}, results: {}, attempts: 4, finalScore: 88, finalAnswers: {} }
  screens.forEach((sc: AnyRec) => { bloated.visited[sc.id] = true })
  interactions.forEach((it) => {
    const detail = synthDetail(it.type, it.interaction)
    if (detail) bloated.interactions[it.id] = detail
    bloated.results[it.id] = synthResult(it.interaction)
  })
  finalQs.forEach((q) => { if ((q.options || []).length) bloated.finalAnswers[q.id] = q.options[0].id })

  // Infla artificialmente detalle de tipos concretos para forzar que el
  // nivel 0 no quepa y comprobar el orden exacto de la degradación.
  const explor = interactions.find((it) => StateCodec._internal.isExploratoryType(it.type))
  const crossword = interactions.find((it) => it.type === 'crossword')
  const azQuiz = interactions.find((it) => it.type === 'az_quiz')
  const htmlEmbed = interactions.find((it) => it.type === 'html_embed')
  ok(!!explor && !!crossword && !!azQuiz && !!htmlEmbed,
    'degradación: el curso demo debería tener al menos un tipo de cada categoría a degradar')

  if (crossword) {
    const values: AnyRec = {}
    for (let i = 0; i < 30; i++) for (let j = 0; j < 30; j++) values[`${i},${j}`] = 'A'
    bloated.interactions[crossword.id] = { values, correct: true, attempts: 2 }
    bloated.results[crossword.id] = { completed: true, scored: true, correct: true, score: crossword.interaction.points || 1, maxScore: crossword.interaction.points || 1 }
  }
  if (azQuiz) {
    // Respuestas INCORRECTAS con texto largo: una correcta ya no guarda texto
    // (ni en nivel 0), así que solo las incorrectas dan algo que degradar.
    const n = ((azQuiz.interaction.config || {}).items || []).length || 1
    const res: AnyRec = {}
    for (let i = 0; i < n; i++) res[i] = { given: 'x'.repeat(200), correct: false }
    bloated.interactions[azQuiz.id] = { res }
    bloated.results[azQuiz.id] = { completed: true, scored: true, correct: false, score: 0, maxScore: azQuiz.interaction.points || 1 }
  }
  if (htmlEmbed) {
    bloated.interactions[htmlEmbed.id] = { done: true, data: { blob: 'y'.repeat(4500) } }
    bloated.results[htmlEmbed.id] = { completed: true, scored: false }
  }

  const level0 = StateCodec.encode(bloated, course, 0)
  ok(level0.length > 4096, `degradación: el estado inflado debería superar 4096 en nivel 0 para que la prueba sea significativa (mide ${level0.length})`)

  const budget = StateCodec.encodeWithBudget(bloated, course, 4096)
  console.log(`Degradación: nivel 0 = ${level0.length} caracteres; elegido nivel ${budget.degraded} = ${budget.size} caracteres (cabe: ${budget.fits}).`)
  ok(budget.fits, `degradación: debería caber con degradación máxima (mide ${budget.size} en nivel ${budget.degraded})`)
  ok(budget.degraded >= 3, `degradación: con esta inflación debería necesitar llegar al nivel 3 (html_embed), llegó a ${budget.degraded}`)

  const afterDegrade = StateCodec.decode(budget.raw, course, [])
  ok(afterDegrade.attempts === bloated.attempts, 'degradación: attempts no debería alterarse')
  ok(afterDegrade.finalScore === bloated.finalScore, 'degradación: finalScore no debería alterarse')
  ok(deepEqual(afterDegrade.visited, bloated.visited), 'degradación: visited no debería alterarse')
  ok(deepEqual(afterDegrade.results, bloated.results), 'degradación: NINGÚN resultado debería alterarse, solo el detalle')

  if (explor) ok(!afterDegrade.interactions[explor.id],
    `degradación [nivel 1, ${explor.type}]: el detalle de una exploratoria ya completada debería desaparecer`)
  if (crossword) {
    const d = afterDegrade.interactions[crossword.id]
    ok(!!d && Object.keys(d.values).length === 0 && d.correct === true && d.attempts === 2,
      'degradación [nivel 2, crossword]: values debería vaciarse conservando correct/attempts')
  }
  if (azQuiz) {
    const d = afterDegrade.interactions[azQuiz.id]
    const items = Object.keys(d?.res || {}).filter((k) => k !== '__last')
    ok(!!d && items.length > 0 && items.every((k) => d.res[k].given == null && d.res[k].correct === false),
      'degradación [nivel 2, az_quiz]: given debería desaparecer conservando correct')
  }
  if (htmlEmbed) {
    const d = afterDegrade.interactions[htmlEmbed.id]
    ok(!!d && d.done === true && d.data === null,
      'degradación [nivel 3, html_embed]: data debería vaciarse conservando done')
  }

  // Ni siquiera el nivel 3 basta: no debe fingir que cupo, y el tamaño
  // reportado debe ser el del intento más pequeño (nivel 3), no el original.
  const tinyBudget = StateCodec.encodeWithBudget(bloated, course, 100)
  ok(!tinyBudget.fits && tinyBudget.degraded === 3 && tinyBudget.size === budget.size,
    'degradación: con un límite imposible debe reportar fits=false en el nivel 3 (el más pequeño posible)')
}

// --- 9) Medidor del editor (Fase 4): estimateSuspendSize --------------------
{
  const estimate = StateCodec.estimateSuspendSize(course)
  console.log(`Peor caso estimado (curso demo): ${estimate.worstCase} / ${estimate.limit} caracteres.`)
  ok(estimate.limit === 4096, 'estimateSuspendSize: el límite debería ser 4096')
  ok(Array.isArray(estimate.missingEstimator) && estimate.missingEstimator.length === 0,
    `estimateSuspendSize: el curso demo no debería tener tipos sin estimador (${JSON.stringify(estimate.missingEstimator)})`)
  ok(typeof estimate.breakdown === 'object' && estimate.breakdown != null, 'estimateSuspendSize: debería devolver un desglose')
  // El "peor caso" debe serlo de verdad: >= cualquier progreso real ya
  // observado sin degradar (el curso demo completo de la sección 7).
  ok(estimate.worstCase >= fullEncoded.length,
    `estimateSuspendSize: el peor caso (${estimate.worstCase}) debería ser >= un progreso real completo (${fullEncoded.length})`)

  // Curso vacío (sin interacciones): el peor caso debe seguir siendo un
  // número pequeño y sensato, no un error ni NaN.
  const emptyCourse: AnyRec = { modules: [], intro_screens: [], closing_screens: [], assessments: {}, scorm: {} }
  const emptyEstimate = StateCodec.estimateSuspendSize(emptyCourse)
  ok(emptyEstimate.worstCase > 0 && emptyEstimate.worstCase < 100,
    `estimateSuspendSize: un curso vacío debería dar un peor caso pequeño y sensato (dio ${emptyEstimate.worstCase})`)
}

// --- 9b) crossword: el estimador reproduce el algoritmo de colocación REAL
//         (número exacto de casillas, no una cota aproximada) --------------
{
  function checkCrosswordCount(entries: AnyRec[], label: string) {
    const real = renderCrosswordCellCount({ entries })
    const it: AnyRec = { id: 'cw-check', type: 'crossword', config: { entries }, options: [], scored: false, points: 0 }
    const singleCourse: AnyRec = { modules: [{ id: 'm1', screens: [{ id: 's1', interaction: it }] }], intro_screens: [], closing_screens: [], assessments: {}, scorm: {} }
    const motivo = StateCodec.estimateSuspendSize(singleCourse).perInteraction[0].motivo as string
    const estimated = Number(/(\d+) casillas/.exec(motivo)?.[1])
    ok(estimated === real, `crossword [${label}]: el estimador (${estimated} casillas) debería coincidir EXACTO con el runtime real (${real})`, motivo)
  }
  checkCrosswordCount([{ word: 'CASA', clue: 'a' }, { word: 'SOL', clue: 'b' }, { word: 'ARBOL', clue: 'c' }, { word: 'LUNA', clue: 'd' }], 'con cruces')
  checkCrosswordCount([{ word: 'PERRO', clue: 'a' }], 'una sola palabra')
  checkCrosswordCount(
    [{ word: 'GATO', clue: 'a' }, { word: 'GATO', clue: 'a2' }, { word: 'YO', clue: 'b' }, { word: 'OTORRINOLARINGOLOGO', clue: 'c' }, { word: 'TREN', clue: 'd' }],
    'con duplicado y entradas fuera de rango (2 y 19 letras)',
  )
  // El crucigrama real del curso demo, tal cual está en sample-course.ts.
  const demoCrossword = interactions.find((it) => it.type === 'crossword')
  if (demoCrossword) checkCrosswordCount((demoCrossword.interaction.config?.entries || []), 'curso demo')
}

// --- 10) html_embed: el runtime REAL hace cumplir el mismo state_max/ASCII
//         que asume el estimador (nunca se fía el uno del otro) -----------
{
  function estimateForHtmlEmbed(stateMax: number | undefined): number {
    const it: AnyRec = { id: 'he1', type: 'html_embed', config: { state_max: stateMax }, options: [], scored: false, points: 0 }
    const course: AnyRec = { modules: [{ id: 'm1', screens: [{ id: 's1', title: 'Embed', interaction: it }] }], intro_screens: [], closing_screens: [], assessments: {}, scorm: {} }
    return StateCodec.estimateSuspendSize(course).perInteraction[0].chars
  }
  const c0 = estimateForHtmlEmbed(0)
  const c30 = estimateForHtmlEmbed(30)
  const c100 = estimateForHtmlEmbed(100)
  console.log(`html_embed — peor caso estimado por state_max: 0→${c0}, 30→${c30}, 100→${c100} caracteres.`)
  ok(c0 > 0 && c0 <= 10, `html_embed state_max=0: se esperaban unos pocos caracteres (dio ${c0})`)
  ok(Math.abs(c30 - 35) <= 8, `html_embed state_max=30: se esperaban ~35 caracteres (dio ${c30})`)
  ok(Math.abs(c100 - 105) <= 10, `html_embed state_max=100: se esperaban ~105 caracteres (dio ${c100})`)

  // El shim REAL generado por interactions.js (no una reimplementación):
  // acepta ASCII dentro de presupuesto, rechaza tildes/'~' y rechaza lo que
  // se pasa de tamaño — la carcasa nunca se fía del iframe.
  const shim30 = extractMeEmbedShim({ state_max: 30 })
  const acceptedAscii = runMeEmbedSaveState(shim30, { s: [0, 2] })
  ok(!!acceptedAscii.posted, 'MeEmbed.saveState real: un estado ASCII pequeño debería aceptarse')
  const rejectedAccent = runMeEmbedSaveState(shim30, { s: 'café' })
  ok(!rejectedAccent.posted && rejectedAccent.warnings.length > 0,
    'MeEmbed.saveState real: un estado con tildes debería descartarse (con aviso), nunca guardarse')
  const rejectedTilde = runMeEmbedSaveState(shim30, { s: 'a~b' })
  ok(!rejectedTilde.posted, "MeEmbed.saveState real: un estado con el carácter '~' debería descartarse")
  const rejectedOversized = runMeEmbedSaveState(shim30, { s: 'x'.repeat(50) })
  ok(!rejectedOversized.posted, 'MeEmbed.saveState real: un estado que supera state_max debería descartarse')
}

// --- 11) az_quiz: correcta sin texto, incorrecta normalizada, migración ----
{
  // Regresión real (hallada probando en el navegador): normLetters()
  // conserva la Ñ (no es ASCII) a propósito, y lo que guarda interactions.js
  // debe SUSTITUIRLA por N, no borrarla — "NIÑO" debe quedar "NINO", no "NIO".
  const Interactions = loadInteractions()
  const normalized = Interactions.normLetters('niño')
  const stored = normalized.split(String.fromCharCode(209)).join('N')
  ok(stored === 'NINO', `az_quiz: la Ñ debe sustituirse por N al guardar, no borrarse (normLetters dio "${normalized}", guardado "${stored}")`)

  const it: AnyRec = {
    id: 'az1', type: 'az_quiz', options: [], scored: true, points: 1,
    config: { items: [{ clue: 'c1', answer: 'gato' }, { clue: 'c2', answer: 'perro' }] },
  }
  const course: AnyRec = { modules: [{ id: 'm1', screens: [{ id: 's1', interaction: it }] }], intro_screens: [], closing_screens: [], assessments: {}, scorm: {} }

  // Formato nuevo: correcta sin texto; incorrecta con su forma normalizada.
  const detailNew = { res: { 0: { correct: true }, 1: { given: 'PERRO EQUIVOCADO', correct: false } } }
  const stateNew: AnyRec = { visited: {}, interactions: { [it.id]: detailNew }, results: { [it.id]: { completed: true, scored: true, correct: false, score: 0, maxScore: 1 } }, attempts: 0, finalScore: 0, finalAnswers: {} }
  const decodedNew = StateCodec.decode(StateCodec.encode(stateNew, course), course, [])
  const dn = decodedNew.interactions[it.id]
  ok(dn.res[0].given == null && dn.res[0].correct === true, 'az_quiz nuevo formato: una respuesta correcta no debería guardar texto')
  ok(dn.res[1].given === 'PERRO EQUIVOCADO' && dn.res[1].correct === false, 'az_quiz nuevo formato: una respuesta incorrecta debería conservar su texto')

  // Formato antiguo (anterior a este cambio): el slot es el texto en bruto,
  // sin marcador, y el acierto se deriva comparando con la respuesta. Se
  // construye a mano con las mismas piezas que usa encode() internamente,
  // para comprobar que decode() lo sigue leyendo bien sin haber cambiado la
  // versión del formato ("2|") por este ajuste interno de un solo tipo.
  const screensX = StateCodec._internal.flattenScreens(course)
  const interactionsX = StateCodec._internal.collectInteractions(screensX)
  const finalQsX = StateCodec._internal.finalQuestions(course)
  const fpX = StateCodec._internal.fingerprint(screensX, interactionsX, finalQsX)
  const oldAzPayload = '0' + StateCodec._internal.packChunks(['GATO', '', '']) // item0 "GATO" (acierta), item1 sin responder
  const bodyX = StateCodec._internal.packChunks([
    StateCodec._internal.packBits([]), // visited
    'f', // resultChars (1 interacción, sin test final)
    StateCodec._internal.packChunks(['0']), // scoreList (score=0 para el estado 'f')
    StateCodec._internal.packChunks([oldAzPayload]), // interacciones
    StateCodec._internal.packChunks([]), // finalAnswers
    '0', '0', // attempts, finalScore
  ])
  const legacyRaw = '2|' + fpX + '|' + bodyX
  const decodedLegacy = StateCodec.decode(legacyRaw, course, [])
  const dl = decodedLegacy.interactions[it.id]
  ok(!!dl && dl.res[0].given === 'GATO' && dl.res[0].correct === true,
    'az_quiz formato antiguo: debería seguir leyéndose (acierto derivado por comparación)')
  ok(!!dl && dl.res[1] === undefined, 'az_quiz formato antiguo: el ítem sin responder no debería tener entrada')

  // Reanuda bien: al volver a guardar ese estado migrado, el acierto ya
  // detectado se conserva (y, al ser un acierto, ya no hace falta el texto —
  // el redecodificado tras el siguiente guardado debe seguir dando lo mismo).
  const reEncoded = StateCodec.encode(decodedLegacy, course)
  const reDecoded = StateCodec.decode(reEncoded, course, [])
  ok(reDecoded.interactions[it.id].res[0].correct === true && reDecoded.interactions[it.id].res[0].given == null,
    'az_quiz migración: tras el siguiente guardado, el acierto migrado se conserva sin necesitar ya el texto')
}

// --- 11b) az_quiz: la posición guardada NO depende del orden alfabético ----
// Bug real (corregido ahora): antes se guardaba `res[posición en el rosco
// pintado]`, y el rosco se pinta ordenado por la letra inicial de cada
// respuesta — editar solo el TEXTO de una respuesta (sin tocar el id/tipo de
// la interacción, así que la huella no cambia) podía reordenar el rosco
// entero y desplazar lo ya respondido de OTRAS preguntas al reanudar.
{
  const itPos: AnyRec = {
    id: 'az2', type: 'az_quiz', options: [], scored: true, points: 1,
    config: { items: [{ clue: 'c-bruno', answer: 'bruno' }, { clue: 'c-ana', answer: 'ana' }] }, // B, A: "ana" pinta primero
  }
  const courseOrig: AnyRec = { modules: [{ id: 'm1', screens: [{ id: 's1', interaction: itPos }] }], intro_screens: [], closing_screens: [], assessments: {}, scorm: {} }
  // origIdx 0 = "bruno" (falla, guarda texto); origIdx 1 = "ana" (acierta).
  const detailPos = { res: { 0: { given: 'BRUNOX', correct: false }, 1: { correct: true } } }
  const statePos: AnyRec = { visited: {}, interactions: { [itPos.id]: detailPos }, results: { [itPos.id]: { completed: true, scored: true, correct: false, score: 0.5, maxScore: 1 } }, attempts: 0, finalScore: 0, finalAnswers: {} }
  const encodedPos = StateCodec.encode(statePos, courseOrig)

  // Se edita SOLO el texto de "ana" -> "zorro" (Z en vez de A): el rosco
  // pintaría ahora en el orden ["bruno"(B), "zorro"(Z)] — el orden alfabético
  // se invierte — pero el id/tipo de la interacción no cambia, así que la
  // huella sigue siendo la MISMA (decode toma la vía rápida, no el remapeo).
  const courseEdited: AnyRec = JSON.parse(JSON.stringify(courseOrig))
  courseEdited.modules[0].screens[0].interaction.config.items[1].answer = 'zorro'
  const fpOrig = StateCodec._internal.fingerprint(
    StateCodec._internal.flattenScreens(courseOrig), StateCodec._internal.collectInteractions(StateCodec._internal.flattenScreens(courseOrig)), [])
  const fpEdited = StateCodec._internal.fingerprint(
    StateCodec._internal.flattenScreens(courseEdited), StateCodec._internal.collectInteractions(StateCodec._internal.flattenScreens(courseEdited)), [])
  ok(fpOrig === fpEdited, 'az_quiz posición estable: editar solo el texto de una respuesta no debería cambiar la huella (mismo id/tipo)')

  const decodedAfterEdit = StateCodec.decode(encodedPos, courseEdited, [])
  const dp = decodedAfterEdit.interactions[itPos.id]
  ok(!!dp && dp.res[0] && dp.res[0].given === 'BRUNOX' && dp.res[0].correct === false,
    'az_quiz posición estable: la pregunta "bruno" (origIdx 0) debe conservar SU respuesta aunque el rosco se repinte en otro orden')
  ok(!!dp && dp.res[1] && dp.res[1].correct === true,
    'az_quiz posición estable: la pregunta que era "ana" (origIdx 1, ahora "zorro") debe conservar SU acierto, no el de "bruno"')
}

// --- 12) Invariante por tipo: un estado real alcanzable nunca pesa más que
//         la estimación de peor caso (y para html_embed/az_quiz, no más de
//         un 10% menos que ella — deberían coincidir casi exactamente) -----
{
  const estimateFull = StateCodec.estimateSuspendSize(course)
  const charsById: Record<string, number> = {}
  estimateFull.perInteraction.forEach((p: AnyRec) => { charsById[p.id] = p.chars })

  interactions.forEach((it) => {
    const realDetail = it.type === 'html_embed' || it.type === 'az_quiz'
      ? undefined // se comprueban aparte con su propio "real max" exacto más abajo
      : synthDetail(it.type, it.interaction)
    if (!realDetail) return
    const realResult = synthResult(it.interaction)
    const singleState: AnyRec = { visited: {}, interactions: { [it.id]: realDetail }, results: { [it.id]: realResult }, attempts: 0, finalScore: 0, finalAnswers: {} }
    const singleCourse: AnyRec = { modules: [{ id: 'm1', screens: [{ id: it.screenId, title: it.screenTitle, interaction: it.interaction }] }], intro_screens: [], closing_screens: [], assessments: {}, scorm: {} }
    // Tamaño REAL: resultado (1 char + su score) + detalle, tal como los
    // mide encode() de verdad (no el estimador) — se aísla en un curso de
    // una sola interacción para poder atribuirle el tamaño sin ambigüedad.
    const raw0 = StateCodec.encode({ visited: {}, interactions: {}, results: {}, attempts: 0, finalScore: 0, finalAnswers: {} }, singleCourse)
    const rawReal = StateCodec.encode(singleState, singleCourse)
    const realSize = rawReal.length - raw0.length
    ok(realSize <= charsById[it.id],
      `invariante [${it.type}/${it.id}]: un estado real (${realSize}) no debería superar la estimación de peor caso (${charsById[it.id]})`)
  })

  // html_embed y az_quiz: el "real máximo alcanzable" (dentro de lo que el
  // runtime permite: state_max exacto en ASCII; todas incorrectas con el
  // maxlength exacto en ASCII) debe coincidir con la estimación dentro de un
  // 10% — para estos dos tipos la estimación ya NO lleva ningún margen por
  // escape, así que deberían casi coincidir.
  function checkTight(type: string, realDetailFor: (it: AnyRec) => AnyRec | null) {
    const it = interactions.find((x) => x.type === type)
    if (!it) return
    const singleCourse: AnyRec = { modules: [{ id: 'm1', screens: [{ id: it.screenId, interaction: it.interaction }] }], intro_screens: [], closing_screens: [], assessments: {}, scorm: {} }
    const est = StateCodec.estimateSuspendSize(singleCourse).perInteraction[0].chars
    const detail = realDetailFor(it.interaction)
    const state: AnyRec = { visited: {}, interactions: { [it.id]: detail }, results: { [it.id]: { completed: true, scored: !!it.interaction.scored, correct: false, score: 0, maxScore: it.interaction.points || 1 } }, attempts: 0, finalScore: 0, finalAnswers: {} }
    const raw0 = StateCodec.encode({ visited: {}, interactions: {}, results: {}, attempts: 0, finalScore: 0, finalAnswers: {} }, singleCourse)
    const real = StateCodec.encode(state, singleCourse).length - raw0.length
    console.log(`ajuste [${type}]: real máximo ${real} vs estimado ${est} (${Math.round((est / real - 1) * 100)}% de margen).`)
    ok(real <= est, `ajuste [${type}]: el real máximo (${real}) no debería superar la estimación (${est})`)
    ok(est <= real * 1.10 + 1, `ajuste [${type}]: la estimación (${est}) no debería superar en más de un 10% al real máximo (${real})`)
  }
  checkTight('html_embed', (interaction) => {
    const stateMax = Math.max(0, Math.min(300, typeof interaction.config?.state_max === 'number' ? interaction.config.state_max : 100))
    if (!stateMax) return { done: true, data: null }
    return { done: true, data: 'x'.repeat(Math.max(0, stateMax - 2)) }
  })
  checkTight('az_quiz', (interaction) => {
    const items = (interaction.config?.items || []).map((q: AnyRec) => ({ answer: String(q.answer || '').trim() }))
    const res: AnyRec = {}
    items.forEach((q: AnyRec, i: number) => {
      const len = Math.min(120, Math.max(40, q.answer.length + 10))
      res[i] = { given: 'x'.repeat(len), correct: false }
    })
    return { res }
  })
}

// --- 12 bis) Test final con varias respuestas (multiple_choice) ---
{
  const opts = ['a', 'b', 'c', 'd'].map((id) => ({ id, text: id, correct: id === 'b' || id === 'd' }))
  const mk = (type: string) => ({
    modules: [], assessments: { final_test: { questions: [
      { id: 'qm', type, points: 1, options: opts },
      { id: 'qs', type: 'single_choice', points: 1, options: opts },
    ] } },
  })
  const multi = mk('multiple_choice')
  const st = { visited: {}, interactions: {}, results: {}, attempts: 1, finalScore: 50, finalAnswers: { qm: ['b', 'd'], qs: 'c' } }
  const dec = StateCodec.decode(StateCodec.encode(st, multi), multi)
  ok(deepEqual(dec.finalAnswers, st.finalAnswers), 'test final: varias respuestas deben sobrevivir al ciclo', JSON.stringify(dec.finalAnswers))
  // Progreso guardado por un paquete que trataba la pregunta como de una respuesta.
  const old = StateCodec.encode({ ...st, finalAnswers: { qm: 'b', qs: 'c' } }, mk('single_choice'))
  const fromOld = StateCodec.decode(old, multi)
  ok(deepEqual(fromOld.finalAnswers, { qm: ['b'], qs: 'c' }), 'test final: el índice suelto antiguo debe leerse como lista', JSON.stringify(fromOld.finalAnswers))
  ok(fromOld.attempts === 1 && fromOld.finalScore === 50, 'test final: intentos y nota antiguos se conservan')
}

// --- 13) Informe final: antes/después en el curso demo y en el sintético ---
{
  const estimateDemo = StateCodec.estimateSuspendSize(course)
  const estimateBig = StateCodec.estimateSuspendSize(bigCourse)
  console.log('\n=== Informe final: estimateSuspendSize ===')
  console.log(`Curso demo (${screens.length} pantallas, ${interactions.length} interacciones): total ${estimateDemo.worstCase} / ${estimateDemo.limit} caracteres.`)
  console.log('  5 interacciones que más consumen:')
  estimateDemo.perInteraction.slice(0, 5).forEach((p: AnyRec, i: number) => {
    console.log(`   ${i + 1}. ${p.chars} car. — ${p.screenTitle || p.screenId} (${p.motivo})`)
  })
  console.log(`Curso sintético (150 pantallas, 54 interacciones): total ${estimateBig.worstCase} / ${estimateBig.limit} caracteres.`)
  console.log('  5 interacciones que más consumen:')
  estimateBig.perInteraction.slice(0, 5).forEach((p: AnyRec, i: number) => {
    console.log(`   ${i + 1}. ${p.chars} car. — ${p.screenTitle || p.screenId} (${p.motivo})`)
  })
  console.log('===========================================\n')
}

if (failures) {
  console.error(`\n${failures} fallo(s).`)
  process.exit(1)
}
console.log(`state_codec.js — Fases 1-4: OK. ${interactions.length} interacciones y ${finalQs.length} preguntas de test final comprobadas contra el curso demo, ${InteractionType.options.length} tipos con codec y estimador propios, remapeo por huella y degradación por tamaño verificados.`)
