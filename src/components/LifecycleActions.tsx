'use client'

// BaW OS — Acciones de ciclo de vida reusables (Archivar / Restaurar).
// Uniforme para edificios, unidades, contratos e inquilinos. Habla con /api/lifecycle.
//
// BAW-2 (#169): el borrado físico está deshabilitado en el servidor, así que
// aquí ya no se ofrece "Eliminar": la acción para sacar algo de la operación
// es archivar (reversible, conserva historial).

import { useState, useRef, useEffect } from 'react'
import { MoreHorizontal, Archive, ArchiveRestore, Loader2 } from 'lucide-react'
import { useToast } from '@/components/Toast'

type Entity = 'building' | 'unit' | 'contract' | 'occupant'

export default function LifecycleActions({
  entity,
  id,
  name,
  archived,
  onChanged,
}: {
  entity: Entity
  id: string
  name: string
  archived: boolean
  onChanged: () => void
}) {
  const toast = useToast()
  const [menuOpen, setMenuOpen] = useState(false)
  const [dialog, setDialog] = useState<null | 'archive' | 'restore'>(null)
  const [loading, setLoading] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!menuOpen) return
    const onClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false)
    }
    document.addEventListener('mousedown', onClick)
    return () => document.removeEventListener('mousedown', onClick)
  }, [menuOpen])

  async function post(action: 'archive' | 'restore') {
    setLoading(true)
    try {
      const res = await fetch('/api/lifecycle', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entity, id, action }),
      })
      const json = await res.json()
      if (!res.ok || !json.success) {
        toast.error(json.error || `Error (${res.status})`)
        return
      }
      toast.success(`${cap(LABEL[entity])} ${action === 'archive' ? 'archivado' : 'restaurado'}`)
      close()
      onChanged()
    } catch {
      toast.error('Error de red — intenta de nuevo')
    } finally {
      setLoading(false)
    }
  }

  function close() {
    setDialog(null)
  }

  return (
    <div className="relative inline-block" ref={menuRef}>
      <button
        type="button"
        onClick={() => setMenuOpen((o) => !o)}
        className="p-1.5 rounded-lg transition-colors"
        style={{ color: 'var(--baw-muted)' }}
        title="Acciones"
        aria-label="Acciones"
      >
        {loading && !dialog ? <Loader2 className="w-4 h-4 animate-spin" /> : <MoreHorizontal className="w-4 h-4" />}
      </button>

      {menuOpen && (
        <div
          className="absolute right-0 mt-1 w-44 rounded-lg shadow-lg z-30 overflow-hidden"
          style={{ backgroundColor: 'var(--baw-elevated)', border: '1px solid var(--baw-border)' }}
        >
          {archived ? (
            <MenuItem icon={<ArchiveRestore className="w-4 h-4" />} onClick={() => { setMenuOpen(false); setDialog('restore') }}>
              Restaurar
            </MenuItem>
          ) : (
            <MenuItem icon={<Archive className="w-4 h-4" />} onClick={() => { setMenuOpen(false); setDialog('archive') }}>
              Archivar
            </MenuItem>
          )}
        </div>
      )}

      {/* Diálogo archivar / restaurar */}
      {(dialog === 'archive' || dialog === 'restore') && (
        <Dialog onClose={close}>
          <h3 className="text-[15px] font-semibold mb-2" style={{ color: 'var(--baw-text)' }}>
            {dialog === 'archive' ? 'Archivar' : 'Restaurar'} {LABEL[entity]}
          </h3>
          <p className="text-[13px] mb-4" style={{ color: 'var(--baw-muted)' }}>
            {dialog === 'archive' ? (
              <>
                <strong>{name}</strong> se ocultará de la operación pero conserva todo su historial y
                vínculos. Puedes restaurarlo cuando quieras.
                {entity === 'building' && ' Sus unidades también se archivarán.'}
              </>
            ) : (
              <>
                <strong>{name}</strong> volverá a aparecer en la operación.
                {entity === 'building' && ' Sus unidades archivadas también se restaurarán.'}
              </>
            )}
          </p>
          <DialogButtons>
            <button className="btn-secondary text-[13px] px-4 py-1.5" onClick={close} disabled={loading}>Cancelar</button>
            <button
              className="btn-primary text-[13px] px-4 py-1.5 disabled:opacity-50"
              onClick={() => post(dialog === 'archive' ? 'archive' : 'restore')}
              disabled={loading}
            >
              {loading ? 'Procesando…' : dialog === 'archive' ? 'Archivar' : 'Restaurar'}
            </button>
          </DialogButtons>
        </Dialog>
      )}
    </div>
  )
}

const LABEL: Record<Entity, string> = {
  building: 'edificio',
  unit: 'unidad',
  contract: 'contrato',
  occupant: 'inquilino',
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1)
}

function MenuItem({
  icon,
  children,
  onClick,
}: {
  icon: React.ReactNode
  children: React.ReactNode
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="w-full flex items-center gap-2 px-3 py-2 text-[13px] text-left transition-colors hover:opacity-80"
      style={{ color: 'var(--baw-text)' }}
    >
      {icon}
      {children}
    </button>
  )
}

function Dialog({ children, onClose }: { children: React.ReactNode; onClose: () => void }) {
  return (
    <div className="modal-wrap" onClick={onClose}>
      <div
        className="modal-panel w-full max-w-md p-5"
        style={{ backgroundColor: 'var(--baw-surface)', border: '1px solid var(--baw-border)' }}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>
  )
}

function DialogButtons({ children }: { children: React.ReactNode }) {
  return <div className="flex items-center justify-end gap-2 flex-wrap">{children}</div>
}

export function ArchivedBadge() {
  return (
    <span
      className="text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded-full font-medium"
      style={{ backgroundColor: 'var(--baw-neutral-bg-soft)', color: 'var(--baw-neutral-fg)' }}
    >
      Archivado
    </span>
  )
}
