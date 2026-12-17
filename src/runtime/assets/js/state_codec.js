/* =============================================================================
 * state_codec.js — Codec v2 de cmi.suspend_data (posicional, compacto)
 *
 * Sustituye el JSON.stringify(STATE) plano (que en un curso grande supera con
 * facilidad el límite de 4096 caracteres de SCORM 1.2) por una codificación
 * por POSICIÓN: en vez de guardar ids largos, cada dato se guarda en el hueco
 * que le corresponde según el orden de pantallas/interacciones/preguntas del
 * curso empaquetado, y se reinterpreta contra la config ACTUAL al decodificar.
 *
 * API: encode(STATE, course) -> string ; decode(raw, course, layouts) -> STATE
 * ; encodeWithBudget(STATE, course, limit=4096) -> { raw, fits, degraded,
 * size, breakdown } (degrada el detalle ya redundante hasta que quepa, ver
 * degradeDetail más abajo; la usa app.js en persist()).
 * STATE es el MISMO objeto que usa app.js (visited/interactions/results/
 * attempts/finalScore/finalAnswers) — este módulo no cambia ese contrato,
 * solo cómo se serializa.
 *
 * Formato del string: "2|" + huella(6) + "|" + 7 segmentos autodelimitados
 * por longitud (packChunks/unpackChunks: "<len>:<contenido>", sin límite de
 * caracteres dentro del contenido — no se rompe el troceado pase lo que pase
 * dentro). Si el string no empieza por "2|", se trata como el formato antiguo
 * (JSON.stringify(STATE) por ids) y se migra sin pérdida, porque ese formato
 * ya tenía exactamente el shape de STATE.
 *
 * La huella es un hash corto del orden de ids de pantallas/interacciones/
 * preguntas del test final tal como está empaquetado el curso. decode() no
 * distingue "huella igual" de "huella distinta pero conocida": en ambos
 * casos resuelve una lista de referencia (ids de pantallas, {id,type} de
 * interacciones, ids de preguntas) — la del curso ACTUAL si la huella
 * coincide, o la de la entrada de `layouts` (historial de estructuras
 * publicadas, ver course.schema.ts `scorm.layouts`) que coincida si no — y
 * decodifica cada posición contra esa lista: si el id ya no existe en el
 * curso actual, o su tipo cambió, se descarta (nunca se aplican datos
 * desplazados); si sigue existiendo con el mismo tipo, se decodifica con el
 * decoder de ese tipo contra la config ACTUAL (la validación de la Fase 1).
 * Huella desconocida (ni coincide ni está en `layouts`) → se descarta todo lo
 * posicional (visited/interactions/results/finalAnswers) pero se conservan
 * attempts y finalScore, que no dependen de la posición, y se registra un
 * aviso en consola.
 *
 * Convención del proyecto: los ficheros de src/runtime/assets/js/ son scripts
 * planos que se cargan con <script src> (no hay bundler en el paquete SCORM),
 * así que este fichero sigue el mismo patrón que sus hermanos
 * (interactions.js, app.js…): una IIFE que cuelga un único global. El editor
 * (TypeScript, sin `allowJs`) no puede hacer `import` directo de un .js
 * plano — para reutilizar esta lógica en Node/TS, la forma que ya usa este
 * repo (ver scripts/test-md-dialect.ts) es evaluar el texto crudo del
 * fichero en un sandbox de `vm` con un objeto `window`, exactamente igual que
 * para interactions.js/renderer.js. scripts/test-state-codec.ts hace eso.
 * ===========================================================================*/
(function (global) {
  'use strict';

  // ---- Utilidades base --------------------------------------------------

  var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

  function packBits(bits) {
    var out = '';
    for (var i = 0; i < bits.length; i += 6) {
      var v = 0;
      for (var j = 0; j < 6; j++) v = (v << 1) | (bits[i + j] ? 1 : 0);
      out += B64.charAt(v);
    }
    return out;
  }
  function unpackBits(str) {
    var bits = [];
    for (var i = 0; i < str.length; i++) {
      var v = B64.indexOf(str.charAt(i));
      if (v < 0) v = 0;
      for (var j = 5; j >= 0; j--) bits.push((v >> j) & 1);
    }
    return bits;
  }

  function b36(n) {
    n = Math.round(n || 0);
    if (n < 0) n = 0;
    return n.toString(36);
  }
  function fromB36(s) {
    var n = parseInt(s, 36);
    return isNaN(n) ? 0 : n;
  }

  // Segmentos autodelimitados por longitud: "<len_base36>:<contenido>"
  // concatenados. No usa caracteres delimitadores dentro del contenido (se
  // trocea por longitud, no por escaneo), así que cualquier contenido —
  // incluidos '|', ':' o Unicode — es seguro. Es la pieza que permite trocear
  // el estado en "segmento nº k" sin conocer su tipo ni su config (ver
  // scripts/test-state-codec.ts, prueba de troceado ciego).
  function packChunks(arr) {
    var out = '';
    for (var i = 0; i < arr.length; i++) {
      var s = String(arr[i]);
      out += s.length.toString(36) + ':' + s;
    }
    return out;
  }
  function unpackChunks(str) {
    var out = [];
    var i = 0;
    var n = str.length;
    while (i < n) {
      var colon = str.indexOf(':', i);
      if (colon < 0) return null;
      var len = parseInt(str.slice(i, colon), 36);
      if (isNaN(len) || len < 0) return null;
      var start = colon + 1;
      var end = start + len;
      if (end > n) return null;
      out.push(str.slice(start, end));
      i = end;
    }
    return out;
  }

  // Escapa cualquier carácter fuera de ASCII imprimible (y el propio '~',
  // que es el marcador de escape) como "~" + 4 dígites hex. Solo hace falta
  // en los pocos puntos donde puede viajar texto libre real: lo que escribe
  // el alumno en az_quiz, el JSON de estado de html_embed y el fallback JSON
  // genérico. El resto del formato son índices/ids ya ASCII por construcción.
  function asciiEscape(s) {
    var out = '';
    var str = String(s);
    for (var i = 0; i < str.length; i++) {
      var code = str.charCodeAt(i);
      var ch = str.charAt(i);
      if (ch === '~' || code < 0x20 || code > 0x7e) {
        var h = code.toString(16);
        while (h.length < 4) h = '0' + h;
        out += '~' + h;
      } else {
        out += ch;
      }
    }
    return out;
  }
  function asciiUnescape(s) {
    var out = '';
    for (var i = 0; i < s.length; i++) {
      if (s.charAt(i) === '~' && i + 4 < s.length) {
        var code = parseInt(s.substr(i + 1, 4), 16);
        if (!isNaN(code)) {
          out += String.fromCharCode(code);
          i += 4;
          continue;
        }
      }
      out += s.charAt(i);
    }
    return out;
  }

  function indexOfById(arr, id) {
    for (var i = 0; i < arr.length; i++) if (arr[i] && arr[i].id === id) return i;
    return -1;
  }

  function hash32(s) {
    var h = 0;
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return h >>> 0;
  }

  // ---- Estructura del curso: mismo orden que flatten() en app.js ---------
  // Única diferencia deliberada: en modo «screens» sin nada calificable app.js
  // añade igualmente `__results__` (cierre «¡Enhorabuena!»), y aquí no entra,
  // para no cambiar la huella de los paquetes ya publicados (ver app.js).

  function flattenScreens(course) {
    var out = [];
    (course.intro_screens || []).forEach(function (sc) { out.push(sc); });
    (course.modules || []).forEach(function (m) {
      (m.screens || []).forEach(function (sc) { out.push(sc); });
      (m.units || []).forEach(function (u) {
        (u.screens || []).forEach(function (sc) { out.push(sc); });
      });
      (m.closing_screens || []).forEach(function (sc) { out.push(sc); });
    });
    var hasFinal = !!(course.assessments && course.assessments.final_test &&
      (course.assessments.final_test.questions || []).length);
    if (hasFinal) out.push({ id: '__final__', __synthetic: true });
    var hasScoredInter = out.some(function (sc) { return sc.interaction && sc.interaction.scored; });
    if (hasFinal || hasScoredInter) out.push({ id: '__results__', __synthetic: true });
    (course.closing_screens || []).forEach(function (sc) { out.push(sc); });
    return out;
  }

  function collectInteractions(screens) {
    var out = [];
    for (var i = 0; i < screens.length; i++) {
      var sc = screens[i];
      if (!sc.__synthetic && sc.interaction) {
        out.push({ id: sc.interaction.id, type: sc.interaction.type, interaction: sc.interaction, screenId: sc.id, screenTitle: sc.title || '' });
      }
    }
    return out;
  }

  function finalQuestions(course) {
    return (course.assessments && course.assessments.final_test && course.assessments.final_test.questions) || [];
  }

  function fingerprint(screens, interactions, finalQs) {
    var parts = [];
    var i;
    for (i = 0; i < screens.length; i++) parts.push(screens[i].id);
    parts.push('|');
    for (i = 0; i < interactions.length; i++) parts.push(interactions[i].id + ':' + interactions[i].type);
    parts.push('|');
    for (i = 0; i < finalQs.length; i++) parts.push(finalQs[i].id);
    var s = hash32(parts.join(',')).toString(36);
    while (s.length < 6) s = '0' + s;
    return s.slice(-6);
  }

  // ---- Codec compacto por tipo de interacción ----------------------------
  // Cada entrada: encode(detalle, interaction) -> string | null (null = no se
  // puede codificar de forma compacta, se usa el fallback JSON genérico),
  // decode(payload, interaction) -> objeto de detalle | null (null = el
  // segmento no encaja con la config actual, se descarta SOLO el detalle,
  // el result ya decodificado aparte se conserva).

  var TYPE_CODECS = {};

  // accordion/tabs/flip_cards/timeline/image_cards: exploración de N ítems,
  // detalle = { seen: { índice: true } } → máscara de bits.
  function seenCodec(countFn) {
    return {
      encode: function (detail, it) {
        if (!detail || !detail.seen) return null;
        var n = countFn(it);
        var bits = [];
        for (var i = 0; i < n; i++) bits.push(detail.seen[i] ? 1 : 0);
        return packBits(bits);
      },
      decode: function (payload, it) {
        var n = countFn(it);
        var bits = unpackBits(payload);
        var seen = {};
        for (var i = 0; i < n; i++) if (bits[i]) seen[i] = true;
        return { seen: seen };
      },
    };
  }
  TYPE_CODECS.accordion = seenCodec(function (it) { return ((it.config || {}).items || []).length; });
  TYPE_CODECS.tabs = seenCodec(function (it) { return ((it.config || {}).items || []).length; });
  TYPE_CODECS.flip_cards = seenCodec(function (it) { return ((it.config || {}).cards || []).length; });
  TYPE_CODECS.timeline = seenCodec(function (it) { return ((it.config || {}).milestones || []).length; });
  TYPE_CODECS.image_cards = seenCodec(function (it) { return ((it.config || {}).cards || []).length; });

  // case_practice: rúbrica autoevaluada, detalle = { rubric: [índices marcados] }.
  TYPE_CODECS.case_practice = {
    encode: function (detail, it) {
      if (!detail || !detail.rubric) return null;
      var n = ((it.config || {}).rubric || []).length;
      var bits = [];
      for (var i = 0; i < n; i++) bits.push(detail.rubric.indexOf(i) !== -1 ? 1 : 0);
      return packBits(bits);
    },
    decode: function (payload, it) {
      var n = ((it.config || {}).rubric || []).length;
      var bits = unpackBits(payload);
      var marked = [];
      for (var i = 0; i < n; i++) if (bits[i]) marked.push(i);
      return { rubric: marked };
    },
  };

  // flashcards: detalle = { idx, known: [bool], done }.
  TYPE_CODECS.flashcards = {
    encode: function (detail, it) {
      if (!detail) return null;
      var n = ((it.config || {}).cards || []).length;
      var idx = detail.idx || 0;
      var known = detail.known || [];
      var bits = [];
      for (var i = 0; i < n; i++) bits.push(known[i] ? 1 : 0);
      return packChunks([detail.done ? '1' : '0', b36(idx), packBits(bits)]);
    },
    decode: function (payload, it) {
      var n = ((it.config || {}).cards || []).length;
      var p = unpackChunks(payload);
      if (!p || p.length !== 3) return null;
      var idx = fromB36(p[1]);
      if (idx < 0 || idx > n) return null;
      var bits = unpackBits(p[2]);
      var known = [];
      for (var i = 0; i < idx; i++) known.push(!!bits[i]);
      return { idx: idx, known: known, done: p[0] === '1' };
    },
  };

  // single_choice/true_false: detalle = { value, correct, attempts }. `value`
  // se guarda como índice en `interaction.options` (orden de autor, estable
  // aunque la vista baraje su orden); `correct` se recalcula desde la config
  // actual — pero SE INCLUYE en el objeto devuelto porque choiceFactory lee
  // `ctx.state.correct` directamente en la restauración para decidir si la
  // interacción queda bloqueada (no lo vuelve a derivar de `value`).
  var choiceCodec = {
    encode: function (detail, it) {
      if (!detail || detail.value == null) return null;
      var idx = indexOfById(it.options || [], detail.value);
      if (idx < 0 || idx > 35) return null;
      return packChunks([b36(idx), b36(detail.attempts || 0)]);
    },
    decode: function (payload, it) {
      var p = unpackChunks(payload);
      if (!p || p.length !== 2) return null;
      var opt = (it.options || [])[fromB36(p[0])];
      if (!opt) return null;
      return { value: opt.id, attempts: fromB36(p[1]), correct: !!opt.correct };
    },
  };
  TYPE_CODECS.single_choice = choiceCodec;
  TYPE_CODECS.true_false = choiceCodec;

  // multiple_choice / image_choice: detalle = { value, correct, attempts }, con
  // `value` = id (una respuesta) o lista de ids (varias). Se guarda como bits sobre
  // `interaction.options` (orden de autor) + intentos; `correct` se recalcula con
  // la config actual (como choiceCodec, choiceFactory lo lee al restaurar).
  function isMultiIt(it) { return it.type === 'multiple_choice' || !!(it.config || {}).multiple; }
  function multiChoiceCorrect(opts, ids) {
    var good = opts.filter(function (o) { return o.correct; }).map(function (o) { return o.id; });
    return ids.length === good.length && ids.every(function (id) { return good.indexOf(id) >= 0; });
  }
  var multiChoiceCodec = {
    encode: function (detail, it) {
      if (!detail || detail.value == null) return null;
      var opts = it.options || [], ids = [].concat(detail.value);
      var bits = opts.map(function (o) { return ids.indexOf(o.id) >= 0 ? 1 : 0; });
      if (!bits.some(Boolean)) return null;
      return packChunks([packBits(bits), b36(detail.attempts || 0)]);
    },
    decode: function (payload, it) {
      var p = unpackChunks(payload);
      if (!p || p.length !== 2) return null;
      var opts = it.options || [], bits = unpackBits(p[0]);
      var ids = opts.filter(function (o, i) { return !!bits[i]; }).map(function (o) { return o.id; });
      if (!ids.length) return null;
      if (isMultiIt(it)) return { value: ids, attempts: fromB36(p[1]), correct: multiChoiceCorrect(opts, ids) };
      var opt = opts.filter(function (o) { return o.id === ids[0]; })[0];
      return { value: ids[0], attempts: fromB36(p[1]), correct: !!(opt && opt.correct) };
    },
  };
  TYPE_CODECS.multiple_choice = multiChoiceCodec;
  TYPE_CODECS.image_choice = multiChoiceCodec;

  // slider: detalle = { value, correct, attempts }. El valor se guarda como número
  // de pasos desde `min` (entero en base 36); `correct` se recalcula con la clave y
  // la tolerancia actuales (sin clave = escala de opinión: siempre «correcto»).
  function sliderMeta(it) {
    var c = it.config || {};
    var min = isFinite(+c.min) ? +c.min : 0, max = isFinite(+c.max) ? +c.max : 10;
    if (max <= min) max = min + 1;
    var hasKey = c.correct !== '' && c.correct != null && isFinite(+c.correct);
    return { min: min, max: max, step: +c.step > 0 ? +c.step : 1, key: hasKey ? +c.correct : null, tol: Math.abs(+c.tolerance || 0) };
  }
  TYPE_CODECS.slider = {
    encode: function (detail, it) {
      if (!detail || typeof detail.value !== 'number') return null;
      var m = sliderMeta(it);
      var n = Math.round((detail.value - m.min) / m.step);
      if (n < 0) return null;
      return packChunks([b36(n), b36(detail.attempts || 0)]);
    },
    decode: function (payload, it) {
      var p = unpackChunks(payload);
      if (!p || p.length !== 2) return null;
      var m = sliderMeta(it);
      var v = Math.min(m.max, m.min + fromB36(p[0]) * m.step);
      v = Math.round(v * 1e6) / 1e6;
      return { value: v, attempts: fromB36(p[1]), correct: m.key == null ? true : Math.abs(v - m.key) <= m.tol + 1e-9 };
    },
  };

  // scenario_decision: detalle = { choice, correct }. La propia interacción
  // recalcula `correct` desde `choice` al restaurar, así que basta con la
  // elección — no hace falta guardar ni derivar `correct` aquí.
  TYPE_CODECS.scenario_decision = {
    encode: function (detail, it) {
      if (!detail || detail.choice == null) return null;
      var idx = indexOfById(it.options || [], detail.choice);
      if (idx < 0 || idx > 35) return null;
      return b36(idx);
    },
    decode: function (payload, it) {
      var opt = (it.options || [])[fromB36(payload)];
      if (!opt) return null;
      return { choice: opt.id };
    },
  };

  // hotspots: detalle = { found:[ids de zonas correctas halladas], wrong:[ids de zonas
  // erróneas pulsadas], correct }. Payload: dos máscaras de bits contra config.spots
  // ("<bitsFound>" y "<bitsWrong>" en packChunks; lleva ':'). El formato antiguo era el
  // índice base36 de la única zona elegida (sin ':'): se decodifica como { choice } y la
  // interacción lo traduce a found/wrong. `correct` lo recalcula la interacción.
  TYPE_CODECS.hotspots = {
    encode: function (detail, it) {
      if (!detail) return null;
      var spots = (it.config || {}).spots || [];
      if (!spots.length) return null;
      var f = {}, w = {};
      (detail.found || []).forEach(function (id) { f[id] = true; });
      (detail.wrong || []).forEach(function (id) { w[id] = true; });
      var fb = [], wb = [], any = false;
      spots.forEach(function (sp) {
        fb.push(f[sp.id] ? 1 : 0); wb.push(w[sp.id] ? 1 : 0);
        if (f[sp.id] || w[sp.id]) any = true;
      });
      if (!any) return null;
      return packChunks([packBits(fb), packBits(wb)]);
    },
    decode: function (payload, it) {
      var spots = (it.config || {}).spots || [];
      if (payload.indexOf(':') < 0) {
        var spot = spots[fromB36(payload)];
        return spot ? { choice: spot.id } : null;
      }
      var p = unpackChunks(payload);
      if (!p || p.length !== 2) return null;
      var fb = unpackBits(p[0]), wb = unpackBits(p[1]);
      var found = [], wrong = [];
      spots.forEach(function (sp, i) { if (fb[i]) found.push(sp.id); if (wb[i]) wrong.push(sp.id); });
      return { found: found, wrong: wrong };
    },
  };

  // sort_steps: detalle = { order: [ids en el orden actual], correct, attempts }.
  // Se guarda la permutación de índices contra `config.steps` (orden de
  // autor); `correct` se deriva comparando con el orden correcto (steps
  // ordenados por su campo `order`) porque el restore de sort_steps SÍ lee
  // `ctx.state.correct` directamente para bloquear el intento agotado.
  TYPE_CODECS.sort_steps = {
    encode: function (detail, it) {
      var steps = (it.config || {}).steps || [];
      if (!detail || !detail.order || detail.order.length !== steps.length) return null;
      var digits = '';
      for (var i = 0; i < detail.order.length; i++) {
        var idx = indexOfById(steps, detail.order[i]);
        if (idx < 0 || idx > 35) return null;
        digits += b36(idx);
      }
      return packChunks([digits, b36(detail.attempts || 0)]);
    },
    decode: function (payload, it) {
      var steps = (it.config || {}).steps || [];
      var p = unpackChunks(payload);
      if (!p || p.length !== 2 || p[0].length !== steps.length) return null;
      var order = [];
      var used = {};
      for (var i = 0; i < p[0].length; i++) {
        var idx = fromB36(p[0].charAt(i));
        if (!steps[idx] || used[idx]) return null;
        used[idx] = true;
        order.push(steps[idx].id);
      }
      var expected = steps.slice().sort(function (a, b) { return (a.order || 0) - (b.order || 0); })
        .map(function (s) { return s.id; });
      return { order: order, attempts: fromB36(p[1]), correct: order.join(',') === expected.join(',') };
    },
  };

  // match_pairs/classification: detalle = { answers: {optId: groupId}, correct,
  // attempts }. Un dígito por opción (orden de autor) con el índice del grupo
  // asignado (sentinela = groups.length si no se asignó); `correct` se deriva
  // comparando con `option.group` (el grupo correcto de cada opción) porque
  // el restore también lee `ctx.state.correct` directamente.
  var dragAssignCodec = {
    encode: function (detail, it) {
      var groups = (it.config || {}).groups || [];
      var opts = it.options || [];
      if (!detail || !detail.answers) return null;
      if (groups.length > 35) return null;
      var digits = '';
      for (var i = 0; i < opts.length; i++) {
        var g = detail.answers[opts[i].id];
        var gi = g ? indexOfById(groups, g) : -1;
        digits += b36(gi < 0 ? groups.length : gi);
      }
      return packChunks([digits, b36(detail.attempts || 0)]);
    },
    decode: function (payload, it) {
      var groups = (it.config || {}).groups || [];
      var opts = it.options || [];
      var p = unpackChunks(payload);
      if (!p || p.length !== 2 || p[0].length !== opts.length) return null;
      var answers = {};
      var allCorrect = opts.length > 0;
      for (var i = 0; i < opts.length; i++) {
        var gi = fromB36(p[0].charAt(i));
        if (gi < groups.length && groups[gi]) {
          answers[opts[i].id] = groups[gi].id;
          if (groups[gi].id !== opts[i].group) allCorrect = false;
        } else {
          allCorrect = false;
        }
      }
      return { answers: answers, attempts: fromB36(p[1]), correct: allCorrect };
    },
  };
  TYPE_CODECS.match_pairs = dragAssignCodec;
  TYPE_CODECS.classification = dragAssignCodec;

  // fill_blanks: detalle = { values: [texto elegido por hueco], correct,
  // attempts }. El "pool" (respuestas + distractores, sin duplicados, orden
  // de autor — la vista lo baraja, pero el valor guardado no depende de ese
  // barajado) da un índice compacto por hueco. `correct` se deriva comparando
  // con la respuesta correcta de cada hueco (extraída del propio texto).
  function fillBlanksMeta(it) {
    var text = String((it.config || {}).text || '');
    var answers = [];
    var re = /\[\[(.+?)\]\]/g;
    var m;
    while ((m = re.exec(text)) !== null) answers.push(m[1].trim());
    var pool = [];
    // Las opciones propias de cada hueco (blank_distractors) van al FINAL: así
    // añadirlas a una actividad ya publicada no mueve los índices guardados.
    var own = (it.config || {}).blank_distractors;
    own = Array.isArray(own) ? own : [];
    answers.concat((it.config || {}).distractors || [], Array.prototype.concat.apply([], own)).forEach(function (t) {
      t = String(t == null ? '' : t).trim();
      if (t && pool.indexOf(t) === -1) pool.push(t);
    });
    // Dígitos base36 por hueco: con opciones propias el pool puede pasar de 35.
    return { answers: answers, pool: pool, width: own.length && pool.length > 35 ? 2 : 1 };
  }
  // Modo escrito (config.mode === 'type'): detalle = { ok: [acierto por hueco],
  // correct, attempts } — nunca el texto del alumno. Primer trozo '!' + un
  // '1'/'0' por hueco, para distinguirlo sin ambigüedad del formato de
  // desplegables: si el autor cambia de modo, el detalle del otro se descarta.
  function fillBlanksTyped(it) { return (it.config || {}).mode === 'type'; }
  TYPE_CODECS.fill_blanks = {
    encode: function (detail, it) {
      var meta = fillBlanksMeta(it);
      if (fillBlanksTyped(it)) {
        if (!detail || !detail.ok || detail.ok.length !== meta.answers.length) return null;
        return packChunks(['!' + detail.ok.map(function (x) { return x ? '1' : '0'; }).join(''), b36(detail.attempts || 0)]);
      }
      if (!detail || !detail.values || detail.values.length !== meta.answers.length) return null;
      if (meta.pool.length > (meta.width === 2 ? 1295 : 35)) return null;
      var digits = '';
      for (var i = 0; i < detail.values.length; i++) {
        var idx = meta.pool.indexOf(detail.values[i]);
        var d = idx < 0 ? '.' : b36(idx);
        digits += meta.width === 2 && d.length < 2 ? (idx < 0 ? '.' : '0') + d : d;
      }
      return packChunks([digits, b36(detail.attempts || 0)]);
    },
    decode: function (payload, it) {
      var meta = fillBlanksMeta(it);
      var p = unpackChunks(payload);
      if (!p || p.length !== 2) return null;
      var isTyped = p[0].charAt(0) === '!'; // '!' nunca es dígito base36 ni '.'
      if (isTyped !== fillBlanksTyped(it)) return null;
      if (isTyped) {
        var bits = p[0].slice(1);
        if (bits.length !== meta.answers.length || /[^01]/.test(bits)) return null;
        var ok = bits.split('').map(function (c) { return c === '1'; });
        return { ok: ok, attempts: fromB36(p[1]), correct: ok.length > 0 && ok.every(Boolean) };
      }
      if (p[0].length !== meta.answers.length * meta.width) return null;
      var values = [];
      var correct = meta.answers.length > 0;
      for (var i = 0; i < meta.answers.length; i++) {
        var c = p[0].substr(i * meta.width, meta.width);
        var v = c.charAt(0) === '.' ? '' : (meta.pool[fromB36(c)] || '');
        values.push(v);
        if (v !== meta.answers[i]) correct = false;
      }
      return { values: values, attempts: fromB36(p[1]), correct: correct };
    },
  };

  // video/hidden_image: preguntas de opción única sobre el mismo shape
  // { prompt, options }, filtradas igual que en interactions.js. Detalle =
  // { answered|answers: { índice: {choice, correct} } }, un carácter por
  // pregunta (índice de opción elegida, o '.' sin responder).
  function filteredQuestions(it) {
    return ((it.config || {}).questions || []).filter(function (q) {
      return q && String(q.prompt || '').trim() && (q.options || []).length >= 2;
    });
  }
  function questionSetCodec(key) {
    return {
      encode: function (detail, it) {
        if (!detail) return null;
        var questions = filteredQuestions(it);
        var answered = detail[key] || {};
        var out = '';
        for (var i = 0; i < questions.length; i++) {
          var a = answered[i];
          if (!a || a.choice == null || a.choice < 0 || a.choice > 35) out += '.';
          else out += b36(a.choice);
        }
        return out;
      },
      decode: function (payload, it) {
        var questions = filteredQuestions(it);
        if (payload.length !== questions.length) return null;
        var answered = {};
        for (var i = 0; i < questions.length; i++) {
          var c = payload.charAt(i);
          if (c === '.') continue;
          var choice = fromB36(c);
          var opt = (questions[i].options || [])[choice];
          if (!opt) continue;
          answered[i] = { choice: choice, correct: !!opt.correct };
        }
        var out = {};
        out[key] = answered;
        return out;
      },
    };
  }
  TYPE_CODECS.video = questionSetCodec('answered');
  TYPE_CODECS.hidden_image = questionSetCodec('answers');

  // html_embed: detalle = { done, data }. `data` es el JSON libre del propio
  // autor (contrato MeEmbed v1), ya acotado en runtime por `state_max`.
  TYPE_CODECS.html_embed = {
    encode: function (detail) {
      if (!detail) return null;
      var flag = detail.done ? '1' : '0';
      var dataStr = detail.data == null ? '' : asciiEscape(JSON.stringify(detail.data));
      return flag + dataStr;
    },
    decode: function (payload) {
      if (!payload) return null;
      var flag = payload.charAt(0) === '1';
      var rest = payload.slice(1);
      var data = null;
      if (rest) {
        try { data = JSON.parse(asciiUnescape(rest)); } catch (e) { data = null; }
      }
      return { done: flag, data: data };
    },
  };

  // before_after: detalle = { moved, pos } — pos 0-100, moved siempre true
  // (solo se guarda tras el primer movimiento del slider).
  TYPE_CODECS.before_after = {
    encode: function (detail) {
      if (!detail) return null;
      var pos = Math.max(0, Math.min(100, Math.round(detail.pos != null ? detail.pos : 50)));
      var s = pos.toString(36);
      while (s.length < 2) s = '0' + s;
      return s;
    },
    decode: function (payload) {
      var pos = parseInt(payload, 36);
      if (isNaN(pos) || pos < 0 || pos > 100) pos = 50;
      return { moved: true, pos: pos };
    },
  };

  // word_search: detalle = { found: [palabras normalizadas] }. Se codifica
  // como máscara de bits sobre la lista de palabras TAL COMO LA ESCRIBIÓ EL
  // AUTOR (config.words, sin barajar ni colocar en el tablero — eso es
  // responsabilidad del propio interactivo, que ya filtra `found` contra su
  // colocación real al restaurar), así no hace falta reproducir aquí el PRNG
  // de colocación.
  function normWord(w) {
    var NTILDE = String.fromCharCode(209);
    var MARK = String.fromCharCode(1);
    var DIACRITICS = new RegExp('[' + String.fromCharCode(0x300) + '-' + String.fromCharCode(0x36f) + ']', 'g');
    return String(w || '').toUpperCase()
      .split(NTILDE).join(MARK)
      .normalize('NFD').replace(DIACRITICS, '')
      .split(MARK).join(NTILDE)
      .replace(new RegExp('[^A-Z' + NTILDE + ']', 'g'), '');
  }

  // Reproduce EXACTAMENTE el algoritmo de colocación de crossword en
  // interactions.js — determinista, sin PRNG: ordena por longitud
  // descendente, coloca la más larga en (0,0) horizontal y cada una de las
  // demás en el primer cruce válido con las ya colocadas (o la descarta si
  // no encaja) — para poder dar el número REAL de casillas del peor caso en
  // vez de una cota aproximada (la suma de longitudes, que ignora los
  // cruces). Si ese algoritmo cambia alguna vez en interactions.js, hay que
  // replicar el cambio aquí también.
  function crosswordFilledCells(cfg) {
    var seenW = {};
    var entries = (cfg.entries || []).map(function (en) { return normWord(en.word || ''); })
      .filter(function (w) { return w.length >= 3 && w.length <= 12; })
      .filter(function (w) { if (seenW[w]) return false; seenW[w] = 1; return true; });
    if (!entries.length) return 0;

    var grid = {};
    var placed = [];
    function fits(word, r, c, dr, dc) {
      if (grid[(r - dr) + ',' + (c - dc)] != null) return false;
      if (grid[(r + dr * word.length) + ',' + (c + dc * word.length)] != null) return false;
      var crosses = 0;
      for (var k = 0; k < word.length; k++) {
        var rr = r + dr * k, cc = c + dc * k;
        var cur = grid[rr + ',' + cc];
        if (cur != null) {
          if (cur !== word.charAt(k)) return false;
          crosses++;
        } else {
          if (grid[(rr + dc) + ',' + (cc + dr)] != null) return false;
          if (grid[(rr - dc) + ',' + (cc - dr)] != null) return false;
        }
      }
      return placed.length === 0 || crosses > 0;
    }
    function put(word, r, c, dr, dc) {
      for (var k = 0; k < word.length; k++) grid[(r + dr * k) + ',' + (c + dc * k)] = word.charAt(k);
      placed.push({ word: word, r: r, c: c, dr: dr, dc: dc });
    }

    var sorted = entries.slice().sort(function (a, b) { return b.length - a.length; });
    put(sorted[0], 0, 0, 0, 1);
    sorted.slice(1).forEach(function (w) {
      for (var pi = 0; pi < placed.length; pi++) {
        var p = placed[pi];
        var pdr = p.dr === 0 ? 1 : 0, pdc = p.dc === 0 ? 1 : 0;
        for (var k = 0; k < w.length; k++) {
          for (var m = 0; m < p.word.length; m++) {
            if (p.word.charAt(m) !== w.charAt(k)) continue;
            var cr = p.r + p.dr * m, cc = p.c + p.dc * m;
            var r0 = cr - pdr * k, c0 = cc - pdc * k;
            if (fits(w, r0, c0, pdr, pdc)) { put(w, r0, c0, pdr, pdc); return; }
          }
        }
      }
      // sin encaje: descartada (igual que en interactions.js)
    });

    return Object.keys(grid).length;
  }

  TYPE_CODECS.word_search = {
    encode: function (detail, it) {
      if (!detail || !detail.found) return null;
      var words = (it.config || {}).words || [];
      var normFound = detail.found.map(normWord);
      var bits = [];
      for (var i = 0; i < words.length; i++) bits.push(normFound.indexOf(normWord(words[i])) !== -1 ? 1 : 0);
      return packBits(bits);
    },
    decode: function (payload, it) {
      var words = (it.config || {}).words || [];
      var bits = unpackBits(payload);
      var found = [];
      for (var i = 0; i < words.length; i++) {
        if (bits[i]) {
          var w = normWord(words[i]);
          if (found.indexOf(w) === -1) found.push(w);
        }
      }
      return { found: found };
    },
  };

  // crossword: detalle = { values: {'r,c': letra}, correct, attempts }. No
  // reproduce el algoritmo de colocación (PRNG + cruces): guarda las celdas
  // rellenas tal cual (pares clave=valor, cantidad variable) y dos campos
  // fijos al final; las celdas que ya no existan en la rejilla actual
  // simplemente no se pintan (el propio interactivo solo lee por clave).
  TYPE_CODECS.crossword = {
    encode: function (detail) {
      if (!detail || !detail.values) return null;
      var keys = Object.keys(detail.values);
      var pairs = [];
      for (var i = 0; i < keys.length; i++) {
        if (!/^\d+,\d+$/.test(keys[i])) continue;
        pairs.push(keys[i] + '=' + asciiEscape(String(detail.values[keys[i]] || '')));
      }
      pairs.push(detail.correct ? '1' : '0');
      pairs.push(b36(detail.attempts || 0));
      return packChunks(pairs);
    },
    decode: function (payload) {
      var arr = unpackChunks(payload);
      if (!arr || arr.length < 2) return null;
      var attempts = fromB36(arr[arr.length - 1]);
      var correct = arr[arr.length - 2] === '1';
      var values = {};
      for (var i = 0; i < arr.length - 2; i++) {
        var eq = arr[i].indexOf('=');
        if (eq < 0) continue;
        values[arr[i].slice(0, eq)] = asciiUnescape(arr[i].slice(eq + 1));
      }
      return { values: values, correct: correct, attempts: attempts };
    },
  };

  // az_quiz: detalle = { res: { índice: {given?, correct}, __last } }. Desde
  // que interactions.js normaliza lo que guarda: una respuesta CORRECTA no
  // lleva `given` (nunca se reexpone al alumno); una INCORRECTA lleva la
  // forma normalizada y ASCII de lo tecleado, recortada a su `maxlength` —
  // ambas cotas ya conocidas por el runtime, sin necesitar el factor de
  // escape de `asciiEscape` en el caso normal (solo entra en juego si algún
  // día ese supuesto deja de cumplirse, o al leer suspend_data del formato
  // antiguo).
  function normLettersLite(s) {
    var NTILDE = String.fromCharCode(209);
    var MARK = String.fromCharCode(1);
    var DIACRITICS = new RegExp('[' + String.fromCharCode(0x300) + '-' + String.fromCharCode(0x36f) + ']', 'g');
    return String(s || '').toUpperCase()
      .split(NTILDE).join(MARK)
      .normalize('NFD').replace(DIACRITICS, '')
      .split(MARK).join(NTILDE)
      .replace(new RegExp('[^A-Z' + NTILDE + '0-9 ]', 'g'), '')
      .replace(/\s+/g, ' ').trim();
  }
  // Orden de AUTOR (filtrado, SIN ordenar por letra): es la base estable de
  // las posiciones que se codifican (slot i == origIdx en interactions.js).
  // El orden alfabético del rosco es cosa de PINTADO en el runtime, no de
  // almacenamiento — si aquí se ordenara por letra (como antes), editar el
  // texto de una respuesta y que le cambiara la inicial desplazaría lo ya
  // respondido de OTRAS preguntas al decodificar.
  function azQuizItems(it) {
    return ((it.config || {}).items || []).map(function (q) {
      var answer = String(q.answer || '').trim();
      return { answer: answer, letter: normLettersLite(answer).charAt(0), clue: String(q.clue || '').trim() };
    }).filter(function (q) { return q.clue && q.answer && q.letter; });
  }
  // Marcador de formato nuevo: '~_' no lo produce nunca asciiEscape() sobre
  // texto real (tras un '~' literal siempre escribe 4 digitos hex en
  // minuscula, y '_' no es uno), asi que es distinguible sin ambiguedad del
  // formato antiguo (texto en bruto escapado) -- necesario porque
  // interactions.js ya NO guarda el texto de una respuesta CORRECTA (nunca
  // se reexpone al alumno, el feedback siempre usa la respuesta correcta del
  // propio contenido) y solo guarda la forma normalizada y ASCII de una
  // INCORRECTA, recortada a su `maxlength` -- un curso ya publicado con
  // suspend_data en el formato antiguo (texto en bruto, correct derivado por
  // comparacion) se sigue leyendo igual; se reescribe en el nuevo formato en
  // el siguiente guardado.
  var AZ_NEW_MARK = '~_'; // '~_'
  TYPE_CODECS.az_quiz = {
    encode: function (detail, it) {
      if (!detail || !detail.res) return null;
      var items = azQuizItems(it);
      var slots = [];
      for (var i = 0; i < items.length; i++) {
        var r = detail.res[i];
        if (!r) { slots.push(''); continue; }
        if (r.correct) { slots.push(AZ_NEW_MARK + '1'); continue; }
        slots.push(AZ_NEW_MARK + '0' + asciiEscape(String(r.given || '')));
      }
      var last = detail.res.__last;
      slots.push(last == null ? '' : b36(last));
      return packChunks(slots);
    },
    decode: function (payload, it) {
      var items = azQuizItems(it);
      var arr = unpackChunks(payload);
      if (!arr || arr.length !== items.length + 1) return null;
      var res = {};
      for (var i = 0; i < items.length; i++) {
        var slot = arr[i];
        if (!slot) continue;
        if (slot.charAt(0) === '~' && slot.charAt(1) === '_') {
          if (slot.charAt(2) === '1') { res[i] = { correct: true }; continue; }
          var givenText = asciiUnescape(slot.slice(3));
          // Degradado (Fase 3): sin texto, solo el acierto — misma forma que
          // una respuesta correcta, sin `given` en absoluto.
          res[i] = givenText ? { given: givenText, correct: false } : { correct: false };
          continue;
        }
        var given = asciiUnescape(slot);
        res[i] = { given: given, correct: normLettersLite(given) === normLettersLite(items[i].answer) };
      }
      if (arr[items.length]) res.__last = fromB36(arr[items.length]);
      return { res: res };
    },
  };

  // puzzle: detalle = { order: [permutación de piezas], solved }.
  TYPE_CODECS.puzzle = {
    encode: function (detail, it) {
      if (!detail || !detail.order) return null;
      var c = it.config || {};
      var cols = Math.min(5, Math.max(2, +c.cols || 3));
      var rows = Math.min(5, Math.max(2, +c.rows || 3));
      var n = cols * rows;
      if (detail.order.length !== n) return null;
      var digits = '';
      var used = {};
      for (var i = 0; i < n; i++) {
        var v = detail.order[i];
        if (v < 0 || v >= n || v > 35 || used[v]) return null;
        used[v] = true;
        digits += b36(v);
      }
      return digits + (detail.solved ? '1' : '0');
    },
    decode: function (payload, it) {
      var c = it.config || {};
      var cols = Math.min(5, Math.max(2, +c.cols || 3));
      var rows = Math.min(5, Math.max(2, +c.rows || 3));
      var n = cols * rows;
      if (payload.length !== n + 1) return null;
      var order = [];
      var used = {};
      for (var i = 0; i < n; i++) {
        var v = fromB36(payload.charAt(i));
        if (v < 0 || v >= n || used[v]) return null;
        used[v] = true;
        order.push(v);
      }
      return { order: order, solved: payload.charAt(n) === '1' };
    },
  };

  // scenario_steps: detalle = { picks: [id de opción | null por paso], idx, done }.
  // Pasos filtrados igual que interactions.js (solo los que tienen opciones);
  // un carácter por paso con el índice de la opción en orden de autor ('.' sin
  // responder), luego idx y done.
  function stepsOf(it) {
    return ((it.config || {}).steps || []).filter(function (s) { return s && (s.options || []).length; });
  }
  TYPE_CODECS.scenario_steps = {
    encode: function (detail, it) {
      var steps = stepsOf(it);
      if (!detail || !detail.picks || detail.picks.length !== steps.length) return null;
      var digits = '';
      for (var i = 0; i < steps.length; i++) {
        if (detail.picks[i] == null) { digits += '.'; continue; }
        var k = indexOfById(steps[i].options, detail.picks[i]);
        if (k < 0 || k > 35) return null;
        digits += b36(k);
      }
      return packChunks([digits, b36(detail.idx || 0), detail.done ? '1' : '0']);
    },
    decode: function (payload, it) {
      var steps = stepsOf(it);
      var p = unpackChunks(payload);
      if (!p || p.length !== 3 || p[0].length !== steps.length) return null;
      var picks = [];
      for (var i = 0; i < steps.length; i++) {
        var c = p[0].charAt(i);
        if (c === '.') { picks.push(null); continue; }
        var o = steps[i].options[fromB36(c)];
        if (!o) return null;
        picks.push(o.id);
      }
      var idx = fromB36(p[1]);
      if (!(idx >= 0 && idx <= steps.length)) return null;
      return { picks: picks, idx: idx, done: p[2] === '1' };
    },
  };

  // decision_tree: detalle = { path: [índice de respuesta en cada nodo], first }.
  // Respuestas filtradas igual que interactions.js (solo las que llevan a un nodo
  // existente). Al decodificar se rehace el recorrido contra la config ACTUAL y
  // se conserva el prefijo válido. first: g/b/n o vacío.
  function treeOf(it) {
    var nodes = (it.config || {}).nodes || [];
    var byId = {};
    nodes.forEach(function (nd) { if (nd && nd.id) byId[nd.id] = nd; });
    return {
      nodes: nodes, byId: byId,
      choicesOf: function (nd) { return (nd.choices || []).filter(function (c) { return c && byId[c.to]; }); },
    };
  }
  var TREE_FIRST = { good: 'g', bad: 'b', neutral: 'n' };
  TYPE_CODECS.decision_tree = {
    encode: function (detail, it) {
      if (!detail || !detail.path) return null;
      var digits = '';
      for (var i = 0; i < detail.path.length; i++) {
        var k = detail.path[i];
        if (!(k >= 0 && k <= 35)) return null;
        digits += b36(k);
      }
      return packChunks([digits, TREE_FIRST[detail.first] || '']);
    },
    decode: function (payload, it) {
      var t = treeOf(it);
      var p = unpackChunks(payload);
      if (!p || p.length !== 2) return null;
      var cur = t.nodes[0], path = [];
      for (var i = 0; i < p[0].length && cur && path.length < t.nodes.length; i++) {
        var k = fromB36(p[0].charAt(i));
        var ch = t.choicesOf(cur)[k];
        if (!ch) break;
        path.push(k);
        cur = t.byId[ch.to];
      }
      var first = null;
      Object.keys(TREE_FIRST).forEach(function (key) { if (TREE_FIRST[key] === p[1]) first = key; });
      return { path: path, first: first };
    },
  };
  // Recorrido más largo desde el primer nodo (nº de respuestas): peor caso de
  // `path`. Un ciclo (proyecto mal formado, DT_CYCLE) se corta como el runtime.
  function treeLongestPath(it) {
    var t = treeOf(it);
    if (!t.nodes.length) return 0;
    var memo = {}, onStack = {};
    function depth(nd) {
      if (memo[nd.id] != null) return memo[nd.id];
      if (onStack[nd.id]) return t.nodes.length;
      onStack[nd.id] = true;
      var best = 0;
      t.choicesOf(nd).forEach(function (c) { best = Math.max(best, 1 + depth(t.byId[c.to])); });
      onStack[nd.id] = false;
      memo[nd.id] = Math.min(best, t.nodes.length);
      return memo[nd.id];
    }
    return depth(t.nodes[0]);
  }

  // calculator: reto = { values: [texto por resultado], correct, attempts };
  // calculadora libre = { used: true }. El runtime ya sanea cada valor a
  // dígitos y , . + - (máx. 16), así que es ASCII acotado. Payload del reto:
  // packChunks([flag correct ('1'/'0'/'' si no se ha comprobado), attempts,
  // ...valores]); el de la calculadora libre es 'u'.
  function calcResults(it) {
    return ((it.config || {}).results || []).filter(function (r) { return r && r.id; });
  }
  TYPE_CODECS.calculator = {
    encode: function (detail, it) {
      if (!detail) return null;
      if (detail.used) return 'u';
      if (!detail.values || detail.values.length !== calcResults(it).length) return null;
      var vals = detail.values.map(function (v) { return String(v || '').replace(/[^0-9.,+-]/g, '').slice(0, 16); });
      var flag = typeof detail.correct === 'boolean' ? (detail.correct ? '1' : '0') : '';
      return packChunks([flag, b36(detail.attempts || 0)].concat(vals));
    },
    decode: function (payload, it) {
      if (payload === 'u') return { used: true };
      var p = unpackChunks(payload);
      var n = calcResults(it).length;
      if (!p || p.length !== n + 2) return null;
      var out = { values: p.slice(2), attempts: fromB36(p[1]) };
      if (p[0] === '1' || p[0] === '0') out.correct = p[0] === '1';
      return out;
    },
  };

  // ---- Envoltorio de detalle: compacto por tipo, con fallback JSON --------
  // Cada segmento empieza por un carácter de modo: '' (vacío) = sin detalle,
  // '0' = codec compacto del tipo, '1' = JSON genérico (escapado a ASCII).

  function encodeDetail(type, detail, it) {
    if (detail == null) return '';
    var codec = TYPE_CODECS[type];
    if (codec) {
      var compact = null;
      try { compact = codec.encode(detail, it); } catch (e) { compact = null; }
      if (typeof compact === 'string') return '0' + compact;
    }
    try { return '1' + asciiEscape(JSON.stringify(detail)); } catch (e) { return ''; }
  }
  function decodeDetail(type, payload, it) {
    if (!payload) return null;
    var mode = payload.charAt(0);
    var rest = payload.slice(1);
    if (mode === '0') {
      var codec = TYPE_CODECS[type];
      if (!codec) return null;
      try {
        var d = codec.decode(rest, it);
        return d && typeof d === 'object' ? d : null;
      } catch (e) { return null; }
    }
    if (mode === '1') {
      try {
        var v = JSON.parse(asciiUnescape(rest));
        return v && typeof v === 'object' ? v : null;
      } catch (e2) { return null; }
    }
    return null;
  }

  // ---- Resultados: un carácter + puntuación opcional ----------------------
  // '.' pendiente · 'd' completada sin nota · 'c' acierto (nota = máxima,
  // no hace falta guardarla) · 'f' completada evaluable sin acierto pleno
  // (necesita la puntuación real, porque puede ser parcial). El test final
  // es la única excepción: su "correct" es un apto/no-apto por nota mínima,
  // no "nota perfecta", así que SIEMPRE guarda la puntuación cuando completa.

  function classify(r) {
    if (!r || !r.completed) return '.';
    if (!r.scored) return 'd';
    return r.correct ? 'c' : 'f';
  }
  function encodeScore(r, ch, isFinal) {
    if (ch === '.' || ch === 'd') return '';
    if (isFinal) return b36(r.score || 0);
    if (ch === 'c') return '';
    return b36(Math.round((r.score || 0) * 100));
  }
  function decodeResultSlot(ch, scoreChunk, maxScore, isFinal) {
    if (ch === '.') return null;
    if (ch === 'd') return { completed: true, scored: false };
    if (isFinal) {
      var got = scoreChunk !== '' ? fromB36(scoreChunk) : (ch === 'c' ? maxScore : 0);
      return { completed: true, scored: true, correct: ch === 'c', score: got, maxScore: maxScore };
    }
    if (ch === 'c') return { completed: true, scored: true, correct: true, score: maxScore, maxScore: maxScore };
    var raw = scoreChunk !== '' ? fromB36(scoreChunk) / 100 : 0;
    return { completed: true, scored: true, correct: false, score: raw, maxScore: maxScore };
  }

  // ---- Degradación por tamaño (Fase 3, ver scorm_api.js/app.js) -----------
  // El `result` de cada interacción (results/attempts/finalScore) NUNCA se
  // toca: solo se recorta el DETALLE (`STATE.interactions[id]`), y solo
  // cuando ya no hace falta para que el runtime se comporte igual. Orden,
  // de menos a más agresivo (encodeWithBudget prueba niveles 0..3 hasta que
  // quepa):
  //  1. Interacciones exploratorias (sin nota) ya completadas: su detalle
  //     (qué se ha abierto/marcado) es redundante una vez completas — todo
  //     estaba visto/marcado, si no no estarían completas.
  //  2. Respuestas ESCRITAS ya acertadas del todo (crucigrama, rosco): el
  //     texto en sí ya no hace falta para nada — ni se vuelve a mostrar
  //     (el rosco nunca reexpone lo tecleado) ni afecta al bloqueo, que lee
  //     `correct`/`attempts` directamente. Se conservan esos dos campos
  //     (vacíos, el bloqueo por intentos agotados de un crucigrama YA
  //     correcto es irrelevante) para que la interacción siga quedando
  //     bloqueada al restaurar.
  //  3. `data` de `html_embed` ya completados: se pierde el estado interno
  //     del interactivo del autor (MeEmbed.state), pero `done` (y por tanto
  //     el bloqueo de navegación) se conserva intacto.
  var EXPLORATORY_TYPES = {
    accordion: 1, tabs: 1, flip_cards: 1, timeline: 1, image_cards: 1, case_practice: 1,
  };
  function degradeDetail(type, detail, resultChar, level) {
    if (detail == null || level <= 0) return detail;
    if (level >= 1 && EXPLORATORY_TYPES[type] && resultChar !== '.') return null;
    if (level >= 2 && type === 'crossword' && resultChar === 'c') {
      return { correct: true, attempts: detail.attempts || 0, values: {} };
    }
    if (level >= 2 && type === 'az_quiz' && detail.res) {
      // Ya no hace falta un marcador especial: el codec de az_quiz nunca
      // guarda texto para una respuesta correcta, y quitar el de una
      // incorrecta (dejando solo su acierto) es una degradacion valida.
      var res2 = {};
      Object.keys(detail.res).forEach(function (k) {
        if (k === '__last') { res2.__last = detail.res.__last; return; }
        var r = detail.res[k];
        if (r) res2[k] = { correct: r.correct };
      });
      return { res: res2 };
    }
    if (level >= 3 && type === 'html_embed' && detail.done) {
      return { done: true, data: null };
    }
    return detail;
  }

  // ---- API pública ---------------------------------------------------------

  function defaultState() {
    return { visited: {}, interactions: {}, results: {}, attempts: 0, finalScore: 0, finalAnswers: {} };
  }

  // Construye los 7 segmentos de nivel superior (sin unirlos) contra un
  // nivel de degradación dado. La usan tanto encode() como encodeWithBudget()
  // (que además necesita el tamaño de cada segmento por separado para el log).
  function encodeParts(state, course, level) {
    state = state || {};
    level = level || 0;
    var screens = flattenScreens(course);
    var interactions = collectInteractions(screens);
    var finalQs = finalQuestions(course);
    var fp = fingerprint(screens, interactions, finalQs);

    var i;
    var visitedBits = [];
    for (i = 0; i < screens.length; i++) visitedBits.push(state.visited && state.visited[screens[i].id] ? 1 : 0);
    var visitedB64 = packBits(visitedBits);

    var results = state.results || {};
    var hasFinal = finalQs.length > 0;
    var stateChars = '';
    var scoreList = [];
    var resultChars = [];
    for (i = 0; i < interactions.length; i++) {
      var r = results[interactions[i].id];
      var ch = classify(r);
      stateChars += ch;
      resultChars.push(ch);
      scoreList.push(encodeScore(r, ch, false));
    }
    if (hasFinal) {
      var fr = results.__final__;
      var chf = classify(fr);
      stateChars += chf;
      scoreList.push(encodeScore(fr, chf, true));
    }

    var detailsIn = state.interactions || {};
    var interactionChunks = [];
    for (i = 0; i < interactions.length; i++) {
      var degraded = degradeDetail(interactions[i].type, detailsIn[interactions[i].id], resultChars[i], level);
      interactionChunks.push(encodeDetail(interactions[i].type, degraded, interactions[i].interaction));
    }

    var faIn = state.finalAnswers || {};
    var faChunks = [];
    for (i = 0; i < finalQs.length; i++) {
      var chosen = faIn[finalQs[i].id];
      if (chosen == null) { faChunks.push(''); continue; }
      faChunks.push(encodeFinalAnswer(finalQs[i], chosen));
    }

    return {
      fp: fp,
      visited: visitedB64,
      results: stateChars,
      scores: packChunks(scoreList),
      interactions: packChunks(interactionChunks),
      finalAnswers: packChunks(faChunks),
      attempts: b36(state.attempts || 0),
      finalScore: b36(state.finalScore || 0),
    };
  }

  // Respuesta de una pregunta del test final. Una respuesta: índice de la opción
  // en base 36. Varias (multiple_choice, lista de ids): '*' + un bit por opción;
  // el '*' no es un dígito base 36, así que un progreso guardado antes de que el
  // test admitiera varias respuestas (índice suelto) se sigue leyendo.
  function encodeFinalAnswer(q, chosen) {
    var opts = q.options || [];
    if (q.type === 'multiple_choice') {
      var ids = [].concat(chosen);
      var bits = opts.map(function (o) { return ids.indexOf(o.id) >= 0 ? 1 : 0; });
      return bits.some(Boolean) ? '*' + packBits(bits) : '';
    }
    var oi = indexOfById(opts, chosen);
    return oi < 0 ? '' : b36(oi);
  }
  function decodeFinalAnswer(q, raw) {
    var opts = q.options || [], ids;
    if (raw.charAt(0) === '*') {
      var bits = unpackBits(raw.slice(1));
      ids = opts.filter(function (o, i) { return !!bits[i]; }).map(function (o) { return o.id; });
    } else {
      var opt = opts[fromB36(raw)];
      ids = opt ? [opt.id] : [];
    }
    if (!ids.length) return null;
    if (q.type === 'multiple_choice') return ids;
    return ids.length === 1 ? ids[0] : null;
  }

  function joinParts(parts) {
    return '2|' + parts.fp + '|' + packChunks([
      parts.visited, parts.results, parts.scores, parts.interactions,
      parts.finalAnswers, parts.attempts, parts.finalScore,
    ]);
  }

  function encode(state, course, level) {
    return joinParts(encodeParts(state, course, level || 0));
  }

  // Prueba niveles de degradación 0..3 (ver degradeDetail) hasta que el
  // string codificado quepa en `limit` (4096 por defecto, el límite real de
  // cmi.suspend_data en SCORM 1.2). Nunca toca visited/results/attempts/
  // finalScore — solo recorta detalle de interacciones ya resuelto.
  // Devuelve { raw, fits, degraded, size, breakdown } — si `fits` es false
  // ni siquiera el nivel más agresivo cupo: `raw` es igualmente el mejor
  // intento (el más pequeño posible), para que quien llama decida si
  // arriesgarse a escribirlo o conservar lo que ya hubiera en el LMS.
  function encodeWithBudget(state, course, limit) {
    limit = limit || 4096;
    var best = null;
    for (var level = 0; level <= 3; level++) {
      var parts = encodeParts(state, course, level);
      var raw = joinParts(parts);
      var breakdown = {
        visited: parts.visited.length,
        results: parts.results.length + parts.scores.length,
        interactions: parts.interactions.length,
        finalAnswers: parts.finalAnswers.length,
        attempts: parts.attempts.length,
        finalScore: parts.finalScore.length,
      };
      best = { raw: raw, fits: raw.length <= limit, degraded: level, size: raw.length, breakdown: breakdown };
      if (best.fits) return best;
    }
    return best;
  }

  // ---- Medidor del editor (Fase 4) -----------------------------------------
  // estimateSuspendSize(course) simula el PEOR CASO plausible (todo visto,
  // toda interacción resuelta con el detalle más grande que su tipo permite)
  // y lo pasa por el MISMO encode() (nivel 0, sin degradar: el medidor avisa
  // del tamaño real del contenido, la degradación de la Fase 3 es la red de
  // seguridad en tiempo de ejecución, no la referencia para diseñar el curso).
  // Cada tipo con codec compacto tiene ya un tamaño acotado por su propia
  // config (índices, permutaciones, máscaras de bits — el "peor caso" es
  // básicamente su tamaño real, no depende del contenido del alumno) excepto:
  //  - `crossword`: no se reproduce aquí el algoritmo de colocación (Fase 1),
  //    así que se usa una cota honesta: la suma de las longitudes de sus
  //    palabras es un límite superior real del número de casillas (los
  //    cruces solo pueden REDUCIR ese número, nunca aumentarlo).
  //  - `az_quiz`: el texto que teclea el alumno solo está acotado porque
  //    interactions.js le pone un `maxlength` (misma fórmula aquí).
  //  - `html_embed`: acotado por `state_max`, con el peor caso de escape
  //    ASCII (todo el contenido no-ASCII, que se expande a 5 caracteres).
  // Un tipo sin entrada aquí (futuro, sin estimador todavía) usa una cota
  // conservadora fija y se lista en `missingEstimator` para avisar en la UI.
  var UNKNOWN_TYPE_FALLBACK_CHARS = 500;

  function allTrueObj(n) {
    var o = {};
    for (var i = 0; i < n; i++) o[i] = true;
    return o;
  }
  function worstCaseDetail(type, it) {
    var cfg = it.config || {};
    var opts = it.options || [];
    switch (type) {
      case 'accordion': case 'tabs':
        return { seen: allTrueObj((cfg.items || []).length) };
      case 'flip_cards': case 'image_cards':
        return { seen: allTrueObj((cfg.cards || []).length) };
      case 'timeline':
        return { seen: allTrueObj((cfg.milestones || []).length) };
      case 'case_practice':
        return { rubric: (cfg.rubric || []).map(function (_, i) { return i; }) };
      case 'flashcards': {
        var n = (cfg.cards || []).length;
        var known = []; for (var i = 0; i < n; i++) known.push(true);
        return { idx: n, known: known, done: true };
      }
      case 'single_choice': case 'true_false':
        return opts.length ? { value: opts[0].id, attempts: 999 } : null;
      case 'multiple_choice': case 'image_choice':
        return opts.length ? { value: opts.map(function (o) { return o.id; }), attempts: 999 } : null;
      case 'slider': {
        var sm = sliderMeta(it);
        return { value: sm.max, attempts: 999 };
      }
      case 'scenario_decision':
        return opts.length ? { choice: opts[0].id } : null;
      case 'hotspots': {
        var spots = cfg.spots || [];
        return spots.length ? { found: spots.map(function (x) { return x.id; }), wrong: [] } : null;
      }
      case 'sort_steps': {
        var steps = cfg.steps || [];
        return steps.length ? { order: steps.map(function (s) { return s.id; }), attempts: 999 } : null;
      }
      case 'match_pairs': case 'classification': {
        var groups = cfg.groups || [];
        if (!opts.length) return null;
        var answers = {};
        opts.forEach(function (o) { answers[o.id] = groups[0] ? groups[0].id : ''; });
        return { answers: answers, attempts: 999 };
      }
      case 'fill_blanks': {
        var meta = fillBlanksMeta(it);
        if (!meta.answers.length) return null;
        if (fillBlanksTyped(it)) return { ok: meta.answers.map(function () { return true; }), attempts: 999 };
        return { values: meta.answers.slice(), attempts: 999 };
      }
      case 'video': case 'hidden_image': {
        var qs = filteredQuestions(it);
        if (!qs.length) return null;
        var ans = {};
        qs.forEach(function (q, i) { ans[i] = { choice: 0, correct: false }; });
        var out = {};
        out[type === 'video' ? 'answered' : 'answers'] = ans;
        return out;
      }
      case 'html_embed': {
        // El runtime garantiza que `data` (JSON.stringify de lo que guarda
        // MeEmbed.saveState) sea ASCII imprimible y sin '~' — lo rechaza con
        // console.warn si no (ver el propio register('html_embed', ...)) — así
        // que el peor caso es exactamente `stateMax` caracteres ASCII, sin
        // ningún factor de escape: asciiEscape() no expande ASCII.
        var stateMax = Math.max(0, Math.min(300, typeof cfg.state_max === 'number' ? cfg.state_max : 100));
        if (!stateMax) return { done: true, data: null };
        var contentLen = Math.max(0, stateMax - 2); // JSON.stringify(cadena) añade las 2 comillas
        var s = '';
        for (var k = 0; k < contentLen; k++) s += 'x';
        return { done: true, data: s };
      }
      case 'before_after':
        return { moved: true, pos: 100 };
      case 'word_search':
        return { found: (cfg.words || []).slice() };
      case 'crossword': {
        var totalCells = crosswordFilledCells(cfg);
        var values = {};
        for (var c = 0; c < totalCells; c++) values[c + ',0'] = 'A';
        return { values: values, correct: false, attempts: 999 };
      }
      case 'az_quiz': {
        // El runtime solo guarda texto para respuestas INCORRECTAS, y ya
        // normalizado a ASCII (normLetters + filtro de no-ASCII) y recortado
        // a `maxlength` — el peor caso es TODAS incorrectas, con el texto
        // completo de ese límite, sin factor de escape (ya es ASCII).
        var items = azQuizItems(it);
        if (!items.length) return null;
        var res = {};
        items.forEach(function (q, i) {
          var len = Math.min(120, Math.max(40, (q.answer || '').length + 10)); // misma fórmula que interactions.js
          var given = '';
          for (var g = 0; g < len; g++) given += 'x';
          res[i] = { given: given, correct: false };
        });
        return { res: res };
      }
      case 'puzzle': {
        var cols = Math.min(5, Math.max(2, +cfg.cols || 3));
        var rows = Math.min(5, Math.max(2, +cfg.rows || 3));
        var n2 = cols * rows;
        var order = []; for (var p = 0; p < n2; p++) order.push(p);
        return { order: order, solved: false };
      }
      case 'scenario_steps': {
        var ss = stepsOf(it);
        if (!ss.length) return null;
        return { picks: ss.map(function (x) { return x.options[0].id; }), idx: ss.length, done: true };
      }
      case 'decision_tree': {
        var len = treeLongestPath(it);
        var path = []; for (var d = 0; d < len; d++) path.push(0);
        return { path: path, first: 'neutral' };
      }
      case 'calculator': {
        if (cfg.mode === 'tool') return { used: true };
        var rs = calcResults(it);
        if (!rs.length) return null;
        return { values: rs.map(function () { return '-000000000000000'; }), correct: false, attempts: 999 };
      }
      default:
        return undefined; // tipo sin estimador: lo distingue de null (sin detalle aplicable)
    }
  }

  // Cuánto pesa un contenido dentro de una lista empaquetada con packChunks:
  // su propio prefijo de longitud + los dos puntos + el contenido.
  function packedLen(s) {
    return Math.max(1, s.length.toString(36).length) + 1 + s.length;
  }

  // Motivo legible del peor caso de una interacción, para el desglose del
  // medidor («elementos que más consumen»). No pretende ser el desglose
  // exacto carácter a carácter (eso ya lo da `chars`), solo explicar DE QUÉ
  // depende: cuantos elementos tiene, o qué presupuesto de texto usa.
  function motivoFor(it) {
    var type = it.type;
    var cfg = it.interaction.config || {};
    switch (type) {
      case 'html_embed':
        return typeof cfg.state_max === 'number'
          ? ('html_embed: state_max ' + cfg.state_max)
          : 'html_embed: state_max no definido (100 por defecto)';
      case 'az_quiz': {
        var items = azQuizItems(it.interaction);
        var maxLen = 0;
        items.forEach(function (q) { maxLen = Math.max(maxLen, Math.min(120, Math.max(40, (q.answer || '').length + 10))); });
        return 'az_quiz: ' + items.length + ' preguntas × hasta ' + maxLen + ' caracteres';
      }
      case 'crossword':
        return 'crossword: ' + crosswordFilledCells(cfg) + ' casillas';
      case 'accordion': case 'tabs':
        return type + ': ' + ((cfg.items || []).length) + ' elementos';
      case 'flip_cards': case 'image_cards':
        return type + ': ' + ((cfg.cards || []).length) + ' tarjetas';
      case 'timeline':
        return 'timeline: ' + ((cfg.milestones || []).length) + ' hitos';
      case 'case_practice':
        return 'case_practice: ' + ((cfg.rubric || []).length) + ' criterios';
      case 'flashcards':
        return 'flashcards: ' + ((cfg.cards || []).length) + ' tarjetas';
      case 'single_choice': case 'true_false': case 'scenario_decision':
        return type + ': una opción elegida';
      case 'multiple_choice': case 'image_choice':
        return type + ': ' + ((it.interaction.options || []).length) + ' opciones marcables';
      case 'slider':
        return 'slider: un valor de la escala';
      case 'hotspots':
        return 'hotspots: zonas encontradas y falladas';
      case 'sort_steps':
        return 'sort_steps: ' + ((cfg.steps || []).length) + ' pasos';
      case 'match_pairs': case 'classification':
        return type + ': ' + ((it.interaction.options || []).length) + ' elementos';
      case 'fill_blanks':
        return 'fill_blanks: ' + fillBlanksMeta(it.interaction).answers.length + ' huecos';
      case 'video': case 'hidden_image':
        return type + ': ' + filteredQuestions(it.interaction).length + ' preguntas';
      case 'before_after':
        return 'before_after: posición del control';
      case 'word_search':
        return 'word_search: ' + ((cfg.words || []).length) + ' palabras';
      case 'puzzle': {
        var cols = Math.min(5, Math.max(2, +cfg.cols || 3));
        var rows = Math.min(5, Math.max(2, +cfg.rows || 3));
        return 'puzzle: ' + (cols * rows) + ' piezas';
      }
      case 'scenario_steps':
        return 'scenario_steps: ' + stepsOf(it.interaction).length + ' decisiones';
      case 'decision_tree':
        return 'decision_tree: recorrido de hasta ' + treeLongestPath(it.interaction) + ' respuestas';
      case 'calculator':
        return cfg.mode === 'tool' ? 'calculator: calculadora libre (sin datos)'
          : 'calculator: ' + calcResults(it.interaction).length + ' resultados × hasta 16 caracteres';
      default:
        return type + ': tipo sin estimador preciso (cota conservadora)';
    }
  }

  function estimateSuspendSize(course) {
    var screens = flattenScreens(course);
    var interactions = collectInteractions(screens);
    var finalQs = finalQuestions(course);

    var state = { visited: {}, interactions: {}, results: {}, attempts: 999, finalScore: 100, finalAnswers: {} };
    var i;
    for (i = 0; i < screens.length; i++) state.visited[screens[i].id] = true;

    var missingEstimator = [];
    var detailsByInteraction = {}; // id -> segmento de detalle ya codificado, para el desglose
    var scoresByInteraction = {}; // id -> segmento de puntuación ya codificado
    for (i = 0; i < interactions.length; i++) {
      var it = interactions[i];
      var maxScore = it.interaction.points || 1;
      // Peor caso de resultado: evaluable y NO perfecto ('f'), que es el único
      // estado que necesita guardar la puntuación explícita (el más caro).
      var r = it.interaction.scored
        ? { completed: true, scored: true, correct: false, score: Math.max(0, maxScore - 0.33), maxScore: maxScore }
        : { completed: true, scored: false };
      state.results[it.id] = r;
      var detail = worstCaseDetail(it.type, it.interaction);
      if (detail === undefined) {
        missingEstimator.push({ id: it.id, type: it.type });
        var fallback = '';
        for (var f = 0; f < UNKNOWN_TYPE_FALLBACK_CHARS; f++) fallback += 'x';
        detail = { __sin_estimador__: fallback };
      }
      if (detail != null) state.interactions[it.id] = detail;
      var ch = classify(r);
      detailsByInteraction[it.id] = encodeDetail(it.type, detail, it.interaction);
      scoresByInteraction[it.id] = encodeScore(r, ch, false);
    }
    if (finalQs.length > 0) {
      var maxFinal = 0;
      for (i = 0; i < finalQs.length; i++) maxFinal += finalQs[i].points || 1;
      state.results.__final__ = { completed: true, scored: true, correct: false, score: Math.max(0, maxFinal - 1), maxScore: maxFinal };
    }
    for (i = 0; i < finalQs.length; i++) {
      var qOpts = finalQs[i].options || [];
      if (qOpts.length) {
        state.finalAnswers[finalQs[i].id] = finalQs[i].type === 'multiple_choice'
          ? qOpts.map(function (o) { return o.id; })
          : qOpts[qOpts.length - 1].id;
      }
    }

    var parts = encodeParts(state, course, 0);
    var raw = joinParts(parts);

    // Desglose por interacción: 1 carácter fijo de resultado + lo que pese su
    // puntuación y su detalle YA empaquetados (packChunks añade su propio
    // prefijo de longitud a cada uno dentro de la lista de resultados y de
    // detalles). No es una fracción del total con redondeos: es exactamente
    // lo que ese interacción aporta al total — sumarlo todo más
    // visited/finalAnswers/attempts/finalScore da el mismo `worstCase`.
    var perInteraction = interactions.map(function (it2) {
      var chars = 1 + packedLen(scoresByInteraction[it2.id]) + packedLen(detailsByInteraction[it2.id]);
      return {
        id: it2.id, type: it2.type, screenId: it2.screenId, screenTitle: it2.screenTitle,
        chars: chars, motivo: motivoFor(it2),
      };
    }).sort(function (a, b) { return b.chars - a.chars; });

    return {
      worstCase: raw.length,
      limit: 4096,
      breakdown: {
        visited: parts.visited.length,
        results: parts.results.length + parts.scores.length,
        interactions: parts.interactions.length,
        finalAnswers: parts.finalAnswers.length,
        attempts: parts.attempts.length,
        finalScore: parts.finalScore.length,
      },
      perInteraction: perInteraction,
      missingEstimator: missingEstimator,
    };
  }

  function findLayout(layouts, fp) {
    if (!layouts) return null;
    for (var i = 0; i < layouts.length; i++) if (layouts[i] && layouts[i].fp === fp) return layouts[i];
    return null;
  }

  function decode(raw, course, layouts) {
    var screens = flattenScreens(course);
    var interactions = collectInteractions(screens);
    var finalQs = finalQuestions(course);
    var st = defaultState();
    if (typeof raw !== 'string' || !raw) return st;

    if (raw.charAt(0) === '2' && raw.charAt(1) === '|') {
      var fp = raw.slice(2, 8);
      var body = raw.slice(9);
      var parts = unpackChunks(body);
      if (!parts || parts.length !== 7) return st; // corrupto: defaults seguros

      st.attempts = fromB36(parts[5]);
      st.finalScore = fromB36(parts[6]);

      var currentFp = fingerprint(screens, interactions, finalQs);

      // Lista de referencia contra la que interpretar cada posición: la del
      // curso actual si la huella coincide, o la de la entrada de `layouts`
      // que coincida si no (remapeo). Huella desconocida → nada posicional.
      var refScreenIds, refInteractions, refFinalQIds;
      if (fp === currentFp) {
        refScreenIds = screens.map(function (sc) { return sc.id; });
        refInteractions = interactions.map(function (it) { return { id: it.id, type: it.type }; });
        refFinalQIds = finalQs.map(function (q) { return q.id; });
      } else {
        var oldLayout = findLayout(layouts, fp);
        if (!oldLayout) {
          if (global.console && global.console.warn) {
            global.console.warn('[StateCodec] huella de suspend_data desconocida (' + fp +
              '): se descarta el progreso posicional (pantallas vistas, interacciones, ' +
              'resultados, respuestas del test final) y se conservan intentos y nota.');
          }
          return st;
        }
        refScreenIds = oldLayout.screens || [];
        refInteractions = oldLayout.interactions || [];
        refFinalQIds = oldLayout.final_questions || [];
      }

      var i;
      var currentScreenIdSet = {};
      for (i = 0; i < screens.length; i++) currentScreenIdSet[screens[i].id] = true;
      var currentInteractionById = {};
      for (i = 0; i < interactions.length; i++) currentInteractionById[interactions[i].id] = interactions[i];
      var currentFinalQById = {};
      for (i = 0; i < finalQs.length; i++) currentFinalQById[finalQs[i].id] = finalQs[i];

      // visited: solo se propaga lo que sigue existiendo en el curso actual.
      var visitedBits = unpackBits(parts[0]);
      st.visited = {};
      for (i = 0; i < refScreenIds.length; i++) {
        if (visitedBits[i] && currentScreenIdSet[refScreenIds[i]]) st.visited[refScreenIds[i]] = true;
      }

      // resultados: por id, solo si la interacción sigue existiendo con el
      // MISMO tipo (si cambió de tipo, ni su resultado ni su detalle son de
      // fiar — se descartan los dos, nunca se aplican datos desplazados).
      var stateChars = parts[1];
      var scoreList = unpackChunks(parts[2]) || [];
      var refHasFinal = refFinalQIds.length > 0;
      var expectedSlots = refInteractions.length + (refHasFinal ? 1 : 0);
      st.results = {};
      if (stateChars.length === expectedSlots && scoreList.length === expectedSlots) {
        for (i = 0; i < refInteractions.length; i++) {
          var cur = currentInteractionById[refInteractions[i].id];
          if (!cur || cur.type !== refInteractions[i].type) continue;
          var maxScore = cur.interaction.points || 1;
          var r = decodeResultSlot(stateChars.charAt(i), scoreList[i], maxScore, false);
          if (r) st.results[cur.id] = r;
        }
        if (refHasFinal) {
          var maxFinal = 0;
          for (i = 0; i < finalQs.length; i++) maxFinal += finalQs[i].points || 1;
          var rf = decodeResultSlot(stateChars.charAt(refInteractions.length), scoreList[refInteractions.length], maxFinal, true);
          if (rf) st.results.__final__ = rf;
        }
      }

      // detalle de interacciones: misma condición (id vivo + tipo sin cambiar),
      // decodificado con el codec de ese tipo contra la config ACTUAL.
      var detailRaw = unpackChunks(parts[3]);
      st.interactions = {};
      if (detailRaw && detailRaw.length === refInteractions.length) {
        for (i = 0; i < refInteractions.length; i++) {
          var cur2 = currentInteractionById[refInteractions[i].id];
          if (!cur2 || cur2.type !== refInteractions[i].type) continue;
          var det = decodeDetail(cur2.type, detailRaw[i], cur2.interaction);
          if (det != null) st.interactions[cur2.id] = det;
        }
      }

      // respuestas del test final: por id de pregunta; el índice de opción se
      // reinterpreta contra las opciones ACTUALES de esa pregunta.
      var faRaw = unpackChunks(parts[4]);
      st.finalAnswers = {};
      if (faRaw && faRaw.length === refFinalQIds.length) {
        for (i = 0; i < refFinalQIds.length; i++) {
          if (!faRaw[i]) continue;
          var curQ = currentFinalQById[refFinalQIds[i]];
          if (!curQ) continue;
          var ans = decodeFinalAnswer(curQ, faRaw[i]);
          if (ans != null) st.finalAnswers[curQ.id] = ans;
        }
      }
      return st;
    }

    // Formato antiguo (JSON.stringify(STATE) por ids) o dato corrupto:
    // migración directa, porque ese formato ya tenía el shape de destino.
    try {
      var legacy = JSON.parse(raw);
      if (legacy && typeof legacy === 'object') {
        st.visited = legacy.visited || {};
        st.interactions = legacy.interactions || {};
        st.results = legacy.results || {};
        st.attempts = legacy.attempts || 0;
        st.finalScore = legacy.finalScore || 0;
        st.finalAnswers = legacy.finalAnswers || {};
      }
    } catch (e) { /* raw corrupto: se devuelven los valores por defecto */ }
    return st;
  }

  // Entrada de `course.scorm.layouts` para la estructura ACTUAL del curso
  // (sin `exported_at`: lo añade quien exporta, es un dato de reloj, no de
  // codec). La usa el flujo de exportación del editor para registrar cada
  // estructura publicada — nunca se genera en la Vista previa.
  function buildLayoutEntry(course) {
    var screens = flattenScreens(course);
    var interactions = collectInteractions(screens);
    var finalQs = finalQuestions(course);
    return {
      fp: fingerprint(screens, interactions, finalQs),
      screens: screens.map(function (sc) { return sc.id; }),
      interactions: interactions.map(function (it) { return { id: it.id, type: it.type }; }),
      final_questions: finalQs.map(function (q) { return q.id; }),
    };
  }

  global.StateCodec = {
    VERSION: 2,
    encode: encode,
    decode: decode,
    encodeWithBudget: encodeWithBudget,
    estimateSuspendSize: estimateSuspendSize,
    buildLayoutEntry: buildLayoutEntry,
    // Expuesto solo para scripts/test-state-codec.ts (Fase 1: demostrar que
    // el estado se puede trocear en segmentos sin conocer tipo ni config).
    _internal: {
      packChunks: packChunks,
      unpackChunks: unpackChunks,
      packBits: packBits,
      unpackBits: unpackBits,
      flattenScreens: flattenScreens,
      collectInteractions: collectInteractions,
      finalQuestions: finalQuestions,
      fingerprint: fingerprint,
      encodeDetail: encodeDetail,
      decodeDetail: decodeDetail,
      hasCodec: function (type) { return !!TYPE_CODECS[type]; },
      isExploratoryType: function (type) { return !!EXPLORATORY_TYPES[type]; },
      hasEstimator: function (type) { return worstCaseDetail(type, { config: {}, options: [] }) !== undefined; },
    },
  };
})(typeof window !== 'undefined' ? window : this);
