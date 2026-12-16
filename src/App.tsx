import { useEffect, useMemo, useRef, useState } from 'react'
import { initAutoSave } from './store/autosave'
import { initTabSync } from './store/tabSync'
import { saveCurrentProject } from './cloud/sync'
import { initCloudSession } from './cloud/session'
import { startCloudWatch } from './cloud/watch'
import { forceTakeDocumentLock } from './cloud/locks'
import { cloudErrorMessage } from './cloud/errors'
import { confirmDialog } from './store/confirm'
import { useCourseStore } from './store/courseStore'
import { validateCourse } from './validation/validators'
import { allScreens } from './schema/traverse'
import type { Tab } from './store/courseStore'
import { Toolbar, EditTools, SettingsModals } from './components/Toolbar'
import { CourseTree } from './components/CourseTree'
import { ScreenEditor } from './components/ScreenEditor'
import { FinalTestEditor } from './components/FinalTestEditor'
import { GlossaryEditor, BibliographyEditor, DocumentsEditor } from './components/MaterialsEditor'
import { ValidationPanel } from './components/ValidationPanel'
import { StudentPreview } from './components/StudentPreview'
import { ReportPanel } from './components/ReportPanel'
import { ConfirmModal } from './components/ConfirmModal'
import { GuidedTour, WelcomeTip } from './components/GuidedTour'
import { WelcomeGate } from './components/WelcomeGate'
import { Icon } from './components/Icon'

export function App() {
  const tab = useCourseStore((s) => s.activeTab)
  const setTab = useCourseStore((s) => s.setActiveTab)
  const course = useCourseStore((s) => s.course)
  // Con el proyecto cerrado no hay nada que mostrar detrás de WelcomeGate:
  // toolbar/pestañas/árbol/editor se ocultan del todo (pantalla en blanco),
  // en vez de quedar de fondo como si hubiera un proyecto abierto.
  const projectClosed = useCourseStore((s) => s.projectClosed)
  // Recuento para el badge de la pestaña Validación (solo si hay errores/avisos).
  const val = useMemo(() => validateCourse(course), [course])
  // Entradas sintéticas del árbol (no son pantallas): test final y materiales.
  const selectedSynthetic = useCourseStore((s) =>
    s.selectedScreenId === '__final__' || s.selectedScreenId === '__glossary__' || s.selectedScreenId === '__bibliography__' || s.selectedScreenId === '__documents__'
      ? s.selectedScreenId
      : null)

  // Bloqueo estricto: mientras `cloudLockHolderEmail` diga que lo tiene otro,
  // el árbol y el editor de pantallas quedan en solo lectura (ver
  // `src/cloud/watch.ts` para cómo se detecta y se avisa al desposeído).
  const cloudDocumentId = useCourseStore((s) => s.cloudDocumentId)
  const cloudLockHolderEmail = useCourseStore((s) => s.cloudLockHolderEmail)
  const cloudMyRole = useCourseStore((s) => s.cloudMyRole)
  const locked = !!cloudDocumentId && !!cloudLockHolderEmail
  // Solo owner/editor pueden tomar el control (el RPC ya lo exige igual —
  // esto es solo para no ofrecerle el botón a un viewer que nunca podría
  // usarlo con éxito).
  const canTakeControl = cloudMyRole === 'owner' || cloudMyRole === 'editor'
  async function onTakeControl() {
    if (!cloudDocumentId || !cloudLockHolderEmail) return
    const ok = await confirmDialog({
      title: 'Tomar el control',
      message: `${cloudLockHolderEmail} tiene este documento abierto ahora mismo. Si tomas el control, pasará a ver las diapositivas en solo lectura al instante. ¿Continuar?`,
      confirmLabel: 'Tomar el control',
      danger: true,
    })
    if (!ok) return
    try {
      await forceTakeDocumentLock(cloudDocumentId)
      // Optimista: no esperamos a que Realtime (o el respaldo por latido de
      // hasta 25s, ver src/cloud/watch.ts) nos confirme que ya lo tenemos —
      // acabamos de conseguirlo nosotros mismos, así que se refleja al momento.
      useCourseStore.getState().setCloudLockHolder(null)
    } catch (e) {
      // P. ej. un viewer sin permiso de edición (rechazado por la propia
      // función SQL) o un fallo de red: sin este catch quedaba como promesa
      // rechazada sin manejar, en silencio para quien lo pulsaba.
      await confirmDialog({
        title: 'No se pudo tomar el control',
        message: cloudErrorMessage(e),
        confirmLabel: 'Entendido',
        hideCancel: true,
      })
    }
  }

  useEffect(() => {
    initAutoSave()
    void initCloudSession()
    startCloudWatch()
  }, [])

  // Aviso de «mismo proyecto abierto en otra pestaña»: el autoguardado local
  // (IndexedDB, autosave.ts) no coordina entre pestañas — la última en
  // autoguardar puede pisar los cambios de la otra aunque sea la más vieja en
  // memoria. Se reactiva (se limpia `tabWarningDismissed`) si la otra pestaña
  // se cierra y luego se abre otra de nuevo, en vez de quedar silenciado para
  // siempre tras el primer cierre.
  const [otherTabOpen, setOtherTabOpen] = useState(false)
  const [tabWarningDismissed, setTabWarningDismissed] = useState(false)
  useEffect(() => initTabSync((open) => {
    setOtherTabOpen(open)
    if (!open) setTabWarningDismissed(false)
  }), [])

  // Árbol lateral redimensionable (plan UX fase 9): ancho persistido; arrastrar
  // el separador redimensiona (soltar por debajo de ~80px lo pliega) y el doble
  // clic pliega/despliega.
  const [treeW, setTreeW] = useState<number>(() => {
    const raw = localStorage.getItem('ed:treeW')
    if (raw === null) return 320 // ojo: Number(null) === 0 plegaría el árbol
    const v = Number(raw)
    return Number.isFinite(v) && v >= 0 ? v : 320
  })
  useEffect(() => {
    localStorage.setItem('ed:treeW', String(treeW))
  }, [treeW])
  const dragRef = useRef<{ startX: number; startW: number } | null>(null)
  function onSplitDown(e: React.PointerEvent) {
    dragRef.current = { startX: e.clientX, startW: treeW }
    ;(e.target as HTMLElement).setPointerCapture(e.pointerId)
  }
  function onSplitMove(e: React.PointerEvent) {
    if (!dragRef.current) return
    const w = Math.round(dragRef.current.startW + e.clientX - dragRef.current.startX)
    setTreeW(w <= 80 ? 0 : Math.max(200, Math.min(560, w)))
  }
  function onSplitUp() {
    dragRef.current = null
  }

  // Atajos globales: Ctrl/Cmd+Z deshacer, Ctrl/Cmd+Shift+Z o Ctrl+Y rehacer,
  // Ctrl+S guardar, Alt+↑/↓ pantalla anterior/siguiente, F1 o Ctrl+/ ayuda.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'F1') {
        e.preventDefault()
        useCourseStore.getState().setSettingsModal('shortcuts')
        return
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault()
        const st = useCourseStore.getState()
        const ids = allScreens(st.course).map((s) => s.id)
        if (!ids.length) return
        const i = ids.indexOf(st.selectedScreenId ?? '')
        // Sin selección (o nodo sintético): baja al primero / sube al último.
        const id = i === -1
          ? (e.key === 'ArrowDown' ? ids[0] : ids[ids.length - 1])
          : ids[e.key === 'ArrowDown' ? Math.min(ids.length - 1, i + 1) : Math.max(0, i - 1)]
        st.goToScreen(id)
        return
      }
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return
      const key = e.key.toLowerCase()
      if (key === 'z' && !e.shiftKey) {
        e.preventDefault()
        // En solo lectura (otro tiene el control) deshacer/rehacer también
        // mutarían las diapositivas, así que se bloquean igual que el resto.
        if (!useCourseStore.getState().cloudLockHolderEmail) useCourseStore.getState().undo()
      } else if ((key === 'z' && e.shiftKey) || key === 'y') {
        e.preventDefault()
        if (!useCourseStore.getState().cloudLockHolderEmail) useCourseStore.getState().redo()
      } else if (key === 's') {
        e.preventDefault()
        void saveCurrentProject()
      } else if (key === '/') {
        e.preventDefault()
        useCourseStore.getState().setSettingsModal('shortcuts')
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  return (
    <div className="ed-app">
      {!projectClosed && (
        <>
      <Toolbar />
      <div className="ed-tabs" role="tablist" data-tour="tabs">
        {([
          ['editor', 'Editor'],
          ['preview', 'Vista estudiante'],
          ['validation', 'Validación'],
          ['report', 'Informe'],
        ] as [Tab, string][]).map(([id, label]) => (
          <button
            key={id}
            role="tab"
            aria-selected={tab === id}
            className={tab === id ? 'is-active' : ''}
            onClick={() => setTab(id)}
          >
            {label}
            {id === 'validation' && (val.errors > 0 || val.warnings > 0) && (
              <span className={`ed-status ${val.errors > 0 ? 'err' : 'warn'}`}
                title={`${val.errors} error${val.errors === 1 ? '' : 'es'} · ${val.warnings} aviso${val.warnings === 1 ? '' : 's'}`}>
                {val.errors > 0 && <>{val.errors} <Icon name="alert-octagon" size={11} /></>}
                {val.errors > 0 && val.warnings > 0 && ' · '}
                {val.warnings > 0 && <>{val.warnings} <Icon name="alert-triangle" size={11} /></>}
              </span>
            )}
          </button>
        ))}
        <EditTools />
      </div>

      {/* A diferencia del bloqueo de nube, esto no es exclusivo de la pestaña
          Editor: el riesgo de que el autoguardado local se pisen existe
          igual en Vista estudiante/Validación/Informe. */}
      {otherTabOpen && !tabWarningDismissed && (
        <div className="ed-tabs-banner">
          <Icon name="alert-triangle" size={14} />
          <span>Este proyecto está abierto en otra pestaña o ventana de este navegador — el autoguardado de la más reciente puede pisar los cambios de la otra. Cierra la pestaña sobrante.</span>
          <button className="ed-btn-ghost" onClick={() => setTabWarningDismissed(true)} aria-label="Cerrar aviso">
            <Icon name="x" size={14} />
          </button>
        </div>
      )}

      {/* Solo en la pestaña Editor: Vista estudiante/Validación/Informe siguen
          consultables con normalidad aunque otro tenga el control — leer no
          es editar. */}
      {tab === 'editor' && locked && (
        <div className="ed-lock-banner">
          <Icon name="ban" size={14} />
          <span><strong>{cloudLockHolderEmail}</strong> tiene este documento abierto ahora mismo — estás viendo las diapositivas en solo lectura.</span>
          {canTakeControl && (
            <button className="ed-btn-solid ed-danger" onClick={() => void onTakeControl()}>Tomar el control</button>
          )}
        </div>
      )}

      {/* Con el árbol plegado el aside no se renderiza: si siguiera en el grid
          (aunque fuera con display:none) los ítems se recolocarían de columna. */}
      <div className={`ed-main ${tab === 'editor' ? '' : 'ed-main-full'}`}
        style={tab === 'editor' ? { gridTemplateColumns: treeW === 0 ? '6px 1fr' : `${treeW}px 6px 1fr` } : undefined}>
        {tab === 'editor' && locked && <div className="ed-lock-overlay" aria-hidden="true" />}
        {tab === 'editor' && (
          <>
            {treeW > 0 && (
              <aside className="ed-tree" data-tour="tree">
                <CourseTree />
              </aside>
            )}
            <div className="ed-splitter" role="separator" aria-orientation="vertical"
              aria-label="Redimensionar el árbol"
              title="Arrastra para redimensionar el árbol; doble clic lo pliega/despliega"
              onPointerDown={onSplitDown} onPointerMove={onSplitMove} onPointerUp={onSplitUp}
              onDoubleClick={() => setTreeW((w) => (w === 0 ? 320 : 0))} />
          </>
        )}
        <section className="ed-content" data-tour="content">
          {tab === 'editor' && (
            selectedSynthetic === '__final__' ? <FinalTestEditor />
            : selectedSynthetic === '__glossary__' ? <GlossaryEditor />
            : selectedSynthetic === '__bibliography__' ? <BibliographyEditor />
            : selectedSynthetic === '__documents__' ? <DocumentsEditor />
            : <ScreenEditor />
          )}
          {tab === 'preview' && <StudentPreview />}
          {tab === 'validation' && <ValidationPanel />}
          {tab === 'report' && <ReportPanel />}
        </section>
      </div>
        </>
      )}
      <ConfirmModal />
      <GuidedTour />
      <WelcomeTip />
      <WelcomeGate />
      <SettingsModals />
    </div>
  )
}
