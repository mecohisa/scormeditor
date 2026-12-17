import { useMemo, useRef } from 'react'
import { useCourseStore } from '../store/courseStore'
import type { UnitTest, QuizQuestion, InteractionOption } from '../schema/course.schema'
import { uncoveredObjectives } from '../validation/objectives'
import { ObjectiveSelect } from './ObjectiveSelect'
import { ListEditor } from './ListEditor'
import { RichTextArea } from './RichTextArea'
import { Icon } from './Icon'
import { TYPE_COLORS } from '../schema/labels'
import { confirmDialog } from '../store/confirm'
import { allScreens } from '../schema/traverse'

function newId(prefix: string) {
  return `${prefix}-${Math.random().toString(36).slice(2, 7)}`
}

function blankOption(correct = false): InteractionOption {
  return { id: newId('o'), text: '', correct }
}

// `objective`: prerrelleno con el primer objetivo del curso aún sin evaluación
// (se puede cambiar en el desplegable de la pregunta).
function blankQuestion(objective = ''): QuizQuestion {
  return {
    id: newId('q'),
    prompt: '',
    type: 'single_choice',
    options: [blankOption(true), blankOption(false)],
    feedback: { correct: 'Correcto.', incorrect: 'Revisa tu respuesta.', explanation: '' },
    points: 1,
    learning_objective: objective,
    source_refs: [],
    review_screen: '',
  }
}

function blankTest(objective = ''): UnitTest {
  return { id: 'final', unit_id: '', title: 'Test final', instructions: '', pass_score: 70, one_question_per_screen: false, questions: [blankQuestion(objective)] }
}

// Clon para «Duplicar pregunta»: regenera el id de la pregunta Y el de cada
// opción — el grupo de radios usa `correct-${q.id}` y el runtime guarda la
// respuesta por id de opción, así que duplicar identidades los rompería.
function cloneQuestion(q: QuizQuestion): QuizQuestion {
  const c: QuizQuestion = JSON.parse(JSON.stringify(q))
  c.id = newId('q')
  c.options = c.options.map((o) => ({ ...o, id: newId('o') }))
  return c
}

// Cambio de tipo. Al pasar de «Varias respuestas» a un tipo de una sola, se queda
// la primera correcta: si no, el radio del editor mostraría una y el alumno
// acertaría con cualquiera de las que siguieran marcadas.
function withType(q: QuizQuestion, type: QuizQuestion['type']): QuizQuestion {
  if (type === 'multiple_choice') return { ...q, type }
  const first = q.options.findIndex((o) => o.correct)
  return { ...q, type, options: q.options.map((o, i) => ({ ...o, correct: i === first })) }
}

export function FinalTestEditor() {
  const test = useCourseStore((s) => s.course.assessments.final_test)
  const setFinalTest = useCourseStore((s) => s.setFinalTest)
  const course = useCourseStore((s) => s.course)
  const titleRef = useRef<HTMLInputElement>(null)
  // Primer objetivo declarado que ninguna evaluación cubre: al añadir preguntas
  // se va avanzando solo por los objetivos pendientes.
  const nextObjective = useMemo(() => uncoveredObjectives(course)[0] ?? '', [course])

  if (!test) {
    return (
      <div className="ed-form">
        <h2>Test final</h2>
        <p className="ed-empty">Este curso no tiene test final. El test calificable se muestra al estudiante y genera la nota final.</p>
        <button className="ed-primary" onClick={() => setFinalTest(blankTest(nextObjective))}><Icon name="plus" size={13} /> Crear test final</button>
      </div>
    )
  }

  const patch = (p: Partial<UnitTest>) => setFinalTest({ ...test, ...p })
  const setQuestions = (questions: QuizQuestion[]) => patch({ questions })
  const totalPoints = test.questions.reduce((a, q) => a + (q.points || 0), 0)

  async function onDeleteTest() {
    const ok = await confirmDialog({
      title: 'Eliminar test final',
      message: `Se eliminará el test final «${test!.title || '(sin título)'}» con sus ${test!.questions.length} pregunta${test!.questions.length === 1 ? '' : 's'} y no podrá recuperarse (salvo con Deshacer). ¿Deseas continuar?`,
      confirmLabel: 'Eliminar',
      danger: true,
    })
    if (ok) setFinalTest(null)
  }

  return (
    <div className="ed-form">
      {/* Cabecera con el título del test editable in situ, como en ScreenEditor */}
      <h2 className="ed-form-head">
        <input ref={titleRef} className="ed-title-input"
          value={test.title} placeholder="(sin título)" aria-label="Título del test final"
          onChange={(e) => patch({ title: e.target.value })} />
        <button type="button" className="ed-title-pencil" title="Editar título" aria-label="Editar título"
          onClick={() => { titleRef.current?.focus(); titleRef.current?.select() }}>
          <Icon name="pencil" size={14} />
        </button>
        <span className="ed-form-type"><Icon name="clipboard-check" size={12} color={TYPE_COLORS.evaluacion} /> Test final</span>
      </h2>

      <div className="ed-row">
        <label className="ed-check" title="El estudiante ve las preguntas de una en una, con navegador de preguntas; los botones Anterior/Siguiente del curso avanzan por ellas">
          <input type="checkbox" checked={!!test.one_question_per_screen}
            onChange={(e) => patch({ one_question_per_screen: e.target.checked })} />
          <span>Una pregunta por pantalla</span>
        </label>
        <span className="ed-hint">
          {test.questions.length === 1 ? '1 pregunta' : `${test.questions.length} preguntas`} ·{' '}
          {totalPoints === 1 ? '1 punto' : `${totalPoints} puntos`} ·{' '}
          la nota mínima para aprobar se fija en Ajustes del curso
        </span>
      </div>

      <label className="ed-field">
        <span>Instrucciones (opcional, se muestran antes de las preguntas)</span>
        <RichTextArea rows={2} value={test.instructions}
          onChange={(v) => patch({ instructions: v })} />
      </label>

      {/* Preguntas sobre ListEditor (plan UX fase 6): plegadas por defecto con
          resumen (aviso si ninguna opción es correcta), reordenar y duplicar. */}
      <ListEditor
        title="Preguntas"
        items={test.questions}
        onChange={setQuestions}
        addLabel="+ Añadir pregunta"
        collapseFrom={1}
        summary={(q) =>
          `${q.options.some((o) => o.correct) ? '' : '[sin opción correcta] · '}${q.prompt.trim() || '(sin enunciado)'}`}
        create={() => blankQuestion(nextObjective)}
        clone={cloneQuestion}
        confirmRemove={(q) =>
          q.prompt.trim() || q.options.some((o) => o.text.trim())
            ? `Se eliminará la pregunta «${q.prompt.trim() || '(sin enunciado)'}» con sus opciones y feedback.`
            : null}
        render={(q, uq) => (
          <div className="ed-stack">
            <div className="ed-row">
              <label className="ed-field">
                <span>Tipo</span>
                <select value={q.type} onChange={(e) => uq(withType(q, e.target.value as QuizQuestion['type']))}>
                  <option value="single_choice">Opción única</option>
                  <option value="multiple_choice">Varias respuestas</option>
                  <option value="true_false">Verdadero / Falso</option>
                </select>
              </label>
              <label className="ed-field ed-field-narrow">
                <span>Puntos</span>
                <input type="number" min={0} value={q.points}
                  onChange={(e) => uq({ ...q, points: Number(e.target.value) })} />
              </label>
            </div>

            <label className="ed-field"><span>Enunciado</span>
              <input value={q.prompt} onChange={(e) => uq({ ...q, prompt: e.target.value })} /></label>

            <label className="ed-field"><span>Objetivo vinculado</span>
              <ObjectiveSelect value={q.learning_objective} onChange={(v) => uq({ ...q, learning_objective: v })} /></label>

            <label className="ed-field" title="Si el alumno falla la pregunta, el resultado le ofrece volver a esta pantalla («Repasa: …»). Es la remisión a la parte no superada que piden las autoevaluaciones de teleformación.">
              <span>Pantalla para repasar si se falla</span>
              <select value={q.review_screen || ''} onChange={(e) => uq({ ...q, review_screen: e.target.value })}>
                <option value="">— Sin remisión —</option>
                {allScreens(course).map((s) => <option key={s.id} value={s.id}>{s.title || s.id}</option>)}
              </select>
            </label>

            <ListEditor
              title={q.type === 'multiple_choice' ? 'Opciones (marca todas las correctas)' : 'Opciones (marca la correcta)'}
              items={q.options}
              onChange={(options) => uq({ ...q, options })}
              addLabel="+ Añadir opción"
              create={() => blankOption()}
              clone={(o) => ({ ...o, id: newId('o'), correct: false })}
              render={(o) => (
                <>
                  <label className="ed-check" title="Correcta">
                    {q.type === 'multiple_choice' ? (
                      <input type="checkbox" checked={!!o.correct}
                        onChange={(e) => uq({ ...q, options: q.options.map((x) => (x.id === o.id ? { ...x, correct: e.target.checked } : x)) })} />
                    ) : (
                      <input type="radio" name={`correct-${q.id}`} checked={!!o.correct}
                        onChange={() => uq({ ...q, options: q.options.map((x) => ({ ...x, correct: x.id === o.id })) })} />
                    )}
                  </label>
                  <input className="ed-grow" value={o.text} placeholder="Texto de la opción"
                    onChange={(e) => uq({ ...q, options: q.options.map((x) => (x.id === o.id ? { ...x, text: e.target.value } : x)) })} />
                </>
              )}
            />

            <label className="ed-field"><span>Feedback acierto</span>
              <input value={q.feedback.correct} onChange={(e) => uq({ ...q, feedback: { ...q.feedback, correct: e.target.value } })} /></label>
            <label className="ed-field"><span>Feedback error</span>
              <input value={q.feedback.incorrect} onChange={(e) => uq({ ...q, feedback: { ...q.feedback, incorrect: e.target.value } })} /></label>
            <label className="ed-field"><span>Explicación</span>
              <input value={q.feedback.explanation} onChange={(e) => uq({ ...q, feedback: { ...q.feedback, explanation: e.target.value } })} /></label>
          </div>
        )}
      />

      <div className="ed-row">
        <button className="ed-danger" onClick={() => void onDeleteTest()}>Eliminar test final</button>
      </div>
    </div>
  )
}
