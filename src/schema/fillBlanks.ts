/**
 * Opciones de los desplegables de `fill_blanks`: la correcta + 3 falsas como mucho. Salen
 * de la lista propia del hueco (`config.blank_distractors`: una lista por hueco, en el orden
 * del texto) o, si no tiene, de la común (`config.distractors` + las otras respuestas).
 * La carcasa aplica la misma regla en `blankOptions` (`interactions.js`).
 */

/** Opciones falsas por hueco: con la correcta, nunca más de 4 en el desplegable. */
export const MAX_BLANK_DISTRACTORS = 3

export const blankAnswers = (text: string): string[] =>
  [...String(text || '').matchAll(/\[\[(.+?)\]\]/g)].map((m) => m[1].trim())

/** Opciones falsas de cada hueco: las propias o, si no tiene, hasta 3 de la común (primero
 *  las de su misma clase —cifras con cifras—; distractores antes que otras respuestas; cada
 *  hueco empieza por un sitio distinto para no repetir siempre las mismas). */
export function blankDistractors(text: string, own: string[][], common: string[]): string[][] {
  const answers = blankAnswers(text)
  return answers.map((answer, i) => {
    const clean = (list: string[]) =>
      [...new Set(list.map((t) => String(t ?? '').trim()))].filter((t) => t && t !== answer)
    const mine = clean(own[i] || [])
    if (mine.length) return mine.slice(0, MAX_BLANK_DISTRACTORS)
    const from = (list: string[]) => {
      const k = i % (list.length || 1)
      return [...list.slice(k), ...list.slice(0, k)]
    }
    const sameKind = (t: string) => /\d/.test(t) === /\d/.test(answer)
    const rest = clean([...from(common), ...from(answers)])
    return [...rest.filter(sameKind), ...rest.filter((t) => !sameKind(t))].slice(0, MAX_BLANK_DISTRACTORS)
  })
}

/** Al editar el texto, conserva la lista de cada hueco aunque se añada o quite otro en medio. */
export function realignBlankLists(oldText: string, newText: string, lists: string[][]): string[][] {
  const a = blankAnswers(oldText)
  const b = blankAnswers(newText)
  if (a.length === b.length) return lists
  const min = Math.min(a.length, b.length)
  let start = 0
  while (start < min && a[start] === b[start]) start++
  let end = 0
  while (end < min - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++
  return b.map((_, i) => {
    if (i < start) return lists[i] || []
    if (i >= b.length - end) return lists[i - b.length + a.length] || []
    return []
  })
}
