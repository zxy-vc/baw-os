'use client'

// BaW OS — Panel de chat reusable (lo usan la página /chat y el dock lateral).
// Layout en una columna (stack): lista de conversaciones ↔ hilo, con el composer
// SIEMPRE visible (flex + min-h-0). Soporta tema claro u oscuro (dock).

import { useCallback, useEffect, useRef, useState } from 'react'
import { Plus, Send, Loader2, MessageSquare, ChevronLeft, X } from 'lucide-react'
import { useToast } from '@/components/Toast'
import { ActorAvatar } from '@/components/ui/status'
import { noResponseMessage } from '@/lib/agents/chat-status'

// Mismo texto que MCP_ONLY_MESSAGE (chat-agents.ts, módulo de servidor): el
// servidor lo manda en chat_unavailable_reason; este es el respaldo.
const MCP_ONLY_FALLBACK = 'Solo opera desde su propia app (MCP). Háblale ahí.'

const STALE_MS = 45000 // si el agente no responde en 45s, lo marcamos como sin respuesta
// No hay indicador de "conectado": que exista credencial no dice si el conector
// está encendido. Solo reportamos lo observable: esperando / respondió / no respondió.

interface AgentLite { id: string; display_name: string; full_name: string; role_label?: string | null; domain?: string | null; chateable?: boolean; chat_unavailable_reason?: string | null }
interface Conversation { id: string; agent_id: string; agent_name?: string; agent_short_name?: string; agent_role?: string | null; agent_chateable?: boolean; agent_chat_unavailable_reason?: string | null; title: string | null; last_message_at: string }
interface Message { id: string; user_text: string; agent_text: string | null; status: string; error?: string | null; created_at: string }

function palette(dark: boolean) {
  return dark
    ? {
        bg: 'var(--baw-sidebar-bg, #0b0b0c)',
        border: 'rgba(255,255,255,0.10)',
        text: '#f4f4f5',
        muted: 'rgba(255,255,255,0.55)',
        elevated: 'rgba(255,255,255,0.06)',
        hover: 'rgba(255,255,255,0.08)',
        agentBubble: 'rgba(255,255,255,0.08)',
      }
    : {
        bg: 'var(--baw-surface)',
        border: 'var(--baw-border)',
        text: 'var(--baw-text)',
        muted: 'var(--baw-muted)',
        elevated: 'var(--baw-elevated)',
        hover: 'var(--baw-elevated)',
        agentBubble: 'var(--baw-elevated)',
      }
}

export default function ChatPanel({ dark = false, onClose }: { dark?: boolean; onClose?: () => void }) {
  const toast = useToast()
  const c = palette(dark)
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [agents, setAgents] = useState<AgentLite[]>([])
  const [canSend, setCanSend] = useState(true)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState('')
  const [loadingList, setLoadingList] = useState(true)
  const [sending, setSending] = useState(false)
  const [picking, setPicking] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)

  const [pinnedConv, setPinnedConv] = useState<Conversation | null>(null)
  const selectedIdRef = useRef<string | null>(null)
  selectedIdRef.current = selectedId
  const conversationsRef = useRef<Conversation[]>([])
  conversationsRef.current = conversations

  const loadConversations = useCallback(async () => {
    try {
      const res = await fetch('/api/chat/conversations')
      const json = await res.json()
      if (json.success) {
        // La API devuelve solo los 100 hilos más recientes: si el hilo abierto
        // sale de esa ventana, conservamos su último estado conocido (si no, su
        // ausencia se leería como «disponible» y reaparecería el composer).
        // Va aparte de la lista (no se mezcla con los hilos listados) y se
        // descarta al salir del hilo.
        const next: Conversation[] = json.data.conversations
        const open = selectedIdRef.current
        setPinnedConv((prev) =>
          open && !next.some((cv) => cv.id === open)
            ? conversationsRef.current.find((cv) => cv.id === open) ?? (prev?.id === open ? prev : null)
            : null
        )
        setConversations(next)
        setAgents(json.data.agents)
        setCanSend(json.data.can_send !== false)
      }
    } catch {
      /* noop */
    } finally {
      setLoadingList(false)
    }
  }, [])

  const loadThread = useCallback(async (id: string) => {
    try {
      const res = await fetch(`/api/chat/conversations/${id}`)
      const json = await res.json()
      if (json.success) setMessages(json.data.messages)
    } catch {
      /* noop */
    }
  }, [])

  useEffect(() => { loadConversations() }, [loadConversations])

  // Polling del hilo abierto (para ver la respuesta del agente y refrescar staleness).
  useEffect(() => {
    if (!selectedId) return
    loadThread(selectedId)
    const t = setInterval(() => loadThread(selectedId), 3000)
    return () => clearInterval(t)
  }, [selectedId, loadThread])

  // Al abrir un hilo refrescamos la disponibilidad del agente; si el hilo está en
  // solo-lectura (agente sin conector de chat) la revisamos cada 15s por si
  // renuevan la credencial con el panel abierto.
  const unavailableOpen = (conversations.find((cv) => cv.id === selectedId) ?? (pinnedConv?.id === selectedId ? pinnedConv : undefined))?.agent_chateable === false
  useEffect(() => {
    if (!selectedId) return
    loadConversations()
    if (!unavailableOpen) return
    const t = setInterval(loadConversations, 15000)
    return () => clearInterval(t)
  }, [selectedId, unavailableOpen, loadConversations])

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' })
  }, [messages])

  async function startConversation(agentId: string) {
    setPicking(false)
    try {
      const res = await fetch('/api/chat/conversations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agent_id: agentId }),
      })
      const json = await res.json()
      if (!json.success) {
        toast.error(json.error || 'No se pudo crear')
        loadConversations() // la disponibilidad pudo cambiar: no dejar el agente habilitado
        return
      }
      await loadConversations()
      setSelectedId(json.data.id)
      setMessages([])
    } catch {
      toast.error('Error de red')
    }
  }

  async function send() {
    const text = input.trim()
    if (!text || !selectedId || sending) return
    setSending(true)
    setInput('')
    const tmpId = `tmp-${Date.now()}`
    setMessages((prev) => [
      ...prev,
      { id: tmpId, user_text: text, agent_text: null, status: 'deferred', created_at: new Date().toISOString() },
    ])
    try {
      const res = await fetch(`/api/chat/conversations/${selectedId}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
      })
      const json = await res.json()
      if (!json.success) {
        // El servidor lo rechazó (p.ej. agente solo-MCP): no dejamos un mensaje fantasma "esperando".
        setMessages((prev) => prev.filter((m) => m.id !== tmpId))
        toast.error(json.error || 'No se pudo enviar')
        // Puede haber cambiado la disponibilidad (credencial vencida/revocada): refresca la lista.
        loadConversations()
      } else loadThread(selectedId)
    } catch {
      setMessages((prev) => prev.filter((m) => m.id !== tmpId))
      toast.error('Error de red')
    } finally {
      setSending(false)
    }
  }

  const selectedConv = conversations.find((cv) => cv.id === selectedId) ?? (pinnedConv?.id === selectedId ? pinnedConv : undefined)
  const selectedUnavailable = !!selectedConv && selectedConv.agent_chateable === false
  const noAgents = !loadingList && agents.length === 0
  const agentShort = selectedConv?.agent_short_name || selectedConv?.agent_name || 'El agente'

  return (
    <div className="flex flex-col h-full min-h-0" style={{ backgroundColor: c.bg, color: c.text }}>
      {/* Header */}
      <div className="shrink-0 flex items-center gap-2 px-3 py-2.5" style={{ borderBottom: `1px solid ${c.border}` }}>
        {selectedId ? (
          <>
            <button onClick={() => { setSelectedId(null); setPinnedConv(null) }} className="p-1 rounded hover:opacity-70" style={{ color: c.muted }} title="Volver">
              <ChevronLeft className="w-4 h-4" />
            </button>
            <ActorAvatar type="agent" name={selectedConv?.agent_name || selectedConv?.agent_id || 'Agente'} size={26} />
            <span className="min-w-0">
              <span className="block text-[13px] font-semibold truncate">{selectedConv?.agent_name || selectedConv?.agent_id}</span>
              {selectedConv?.agent_role && <span className="block text-[11px] truncate" style={{ color: c.muted }}>{selectedConv.agent_role}</span>}
            </span>
          </>
        ) : (
          <>
            <MessageSquare className="w-4 h-4" style={{ color: c.muted }} />
            <span className="text-[13px] font-semibold flex-1">Conversaciones</span>
            <button onClick={() => setPicking((p) => !p)} disabled={noAgents || !canSend} className="p-1 rounded disabled:opacity-40 hover:opacity-70" style={{ color: 'var(--baw-accent)' }} title="Nueva conversación">
              <Plus className="w-4 h-4" />
            </button>
          </>
        )}
        {onClose && (
          <button onClick={onClose} className="p-1 rounded hover:opacity-70 ml-auto" style={{ color: c.muted }} title="Cerrar">
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      {/* Body */}
      {!selectedId ? (
        <div className="flex-1 min-h-0 overflow-y-auto">
          {picking && (
            <div className="p-2 space-y-1" style={{ borderBottom: `1px solid ${c.border}` }}>
              <p className="text-[11px] px-1 mb-1" style={{ color: c.muted }}>Chatear con:</p>
              {agents.map((a) => {
                const unavailable = a.chateable === false
                return (
                  <button
                    key={a.id}
                    onClick={() => startConversation(a.id)}
                    disabled={unavailable}
                    className={`w-full flex items-center gap-2 px-2 py-1.5 rounded text-left ${unavailable ? 'cursor-not-allowed' : ''}`}
                    style={{ backgroundColor: c.elevated }}
                  >
                    <span className="shrink-0" style={{ opacity: unavailable ? 0.5 : 1 }}>
                      <ActorAvatar type="agent" name={a.full_name || a.display_name} size={24} />
                    </span>
                    <span className="min-w-0" style={{ opacity: unavailable ? 0.7 : 1 }}>
                      <span className="block text-[13px] truncate">{a.full_name || a.display_name}</span>
                      {unavailable ? (
                        <span className="block text-[11px] whitespace-normal" style={{ color: c.muted }}>{a.chat_unavailable_reason || MCP_ONLY_FALLBACK}</span>
                      ) : (
                        (a.role_label || a.domain) && <span className="block text-[11px] truncate" style={{ color: c.muted }}>{a.role_label || a.domain}</span>
                      )}
                    </span>
                  </button>
                )
              })}
            </div>
          )}
          {loadingList ? (
            <div className="p-4 text-center"><Loader2 className="w-4 h-4 animate-spin inline" /></div>
          ) : conversations.length === 0 ? (
            <p className="p-4 text-[12px] text-center" style={{ color: c.muted }}>
              {noAgents ? 'No hay agentes con credencial activa. Emite una en /agents.' : 'Sin conversaciones. Empieza una con +.'}
            </p>
          ) : (
            conversations.map((cv) => (
              <button key={cv.id} onClick={() => setSelectedId(cv.id)} className="w-full text-left px-3 py-2.5 flex items-center gap-2.5" style={{ borderBottom: `1px solid ${c.border}` }}>
                <ActorAvatar type="agent" name={cv.agent_name || cv.agent_id} size={30} />
                <span className="min-w-0">
                  <span className="block text-[13px] font-medium truncate">{cv.agent_name || cv.agent_id}</span>
                  {(cv.agent_role || cv.title) && <span className="block text-[11px] truncate" style={{ color: c.muted }}>{cv.agent_role || cv.title}</span>}
                </span>
              </button>
            ))
          )}
        </div>
      ) : (
        <>
          <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto p-3 space-y-3">
            {messages.length === 0 ? (
              <p className="text-center text-[12px]" style={{ color: c.muted }}>Escribe el primer mensaje.</p>
            ) : (
              messages.map((m) => {
                const stale = !m.agent_text && m.status !== 'failed' && Date.now() - new Date(m.created_at).getTime() > STALE_MS
                return (
                  <div key={m.id} className="space-y-2">
                    <div className="flex justify-end">
                      <div className="max-w-[80%] rounded-lg px-3 py-2 text-[13px] text-white" style={{ backgroundColor: 'var(--baw-accent)' }}>{m.user_text}</div>
                    </div>
                    <div className="flex justify-start">
                      {m.agent_text ? (
                        <div className="max-w-[80%] rounded-lg px-3 py-2 text-[13px]" style={{ backgroundColor: c.agentBubble, color: c.text, border: `1px solid ${c.border}` }}>{m.agent_text}</div>
                      ) : m.status === 'failed' ? (
                        <div className="text-[12px] px-2" style={{ color: 'var(--baw-danger-fg)' }}>
                          {agentShort} no pudo completar la solicitud{m.error ? `: ${m.error}` : '.'}
                        </div>
                      ) : stale ? (
                        <div className="text-[12px] px-2" style={{ color: c.muted }}>{noResponseMessage(agentShort)}</div>
                      ) : (
                        <div className="flex items-center gap-1.5 text-[12px] px-2" style={{ color: c.muted }}><Loader2 className="w-3 h-3 animate-spin" /> enviado · esperando a {agentShort}…</div>
                      )}
                    </div>
                  </div>
                )
              })
            )}
          </div>
          {selectedUnavailable ? (
            <p className="shrink-0 p-3 text-[12px]" style={{ borderTop: `1px solid ${c.border}`, color: c.muted }}>
              {selectedConv?.agent_chat_unavailable_reason || MCP_ONLY_FALLBACK}
            </p>
          ) : !canSend ? (
            <p className="shrink-0 p-3 text-[12px]" style={{ borderTop: `1px solid ${c.border}`, color: c.muted }}>
              Solo owners y admins de la organización pueden pedirle cosas a los agentes.
            </p>
          ) : (
          <div className="shrink-0 p-2.5 flex items-end gap-2" style={{ borderTop: `1px solid ${c.border}` }}>
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() } }}
              rows={1}
              placeholder="Escribe un mensaje…"
              className="flex-1 resize-none rounded-lg px-3 py-2 text-[13px] outline-none"
              style={{ backgroundColor: c.elevated, color: c.text, border: `1px solid ${c.border}` }}
            />
            <button onClick={send} disabled={sending || !input.trim()} className="rounded-lg px-3 py-2 text-white disabled:opacity-50" style={{ backgroundColor: 'var(--baw-accent)' }} title="Enviar">
              {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
            </button>
          </div>
          )}
        </>
      )}
    </div>
  )
}
