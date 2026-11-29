import { useEffect, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import { MESSAGE_TYPES } from '../shared/messages'

const API_URL = 'http://localhost:8000'
const WS_URL = API_URL.replace(/^http/, 'ws')

interface Project {
  id: string
  name: string
  created_at: string
}

interface Conversation {
  id: string
  title?: string
  created_at: string
}

type MessagePart =
  | { type: 'text'; content: string }
  | { type: 'tool'; name: string; label: string; status: 'running' | 'done'; favIconUrl?: string }

interface Message {
  role: string
  content: string
  created_at: string
  parts?: MessagePart[]
}

type SidebarView = 'projects' | 'conversations'

const TOOL_LABELS: Record<string, string> = {
  list_dir: 'List directory',
  read_file: 'Read',
  grep_search: 'Search',
  create_file: 'Create',
  edit_file: 'Edit',
  run_terminal_command: 'Run',
  get_tab_content: 'Read tab',
}

type TabInfo = { id: number; url: string; title: string; favIconUrl?: string }

function getToolLabel(
  name: string,
  args: Record<string, unknown>,
  tabsMap?: Map<number, TabInfo>,
): { label: string; favIconUrl?: string } {
  const prefix = TOOL_LABELS[name] || name
  switch (name) {
    case 'list_dir':
      return { label: `${prefix} ${args.relative_workspace_path || '.'}` }
    case 'read_file':
      return { label: `${prefix} ${args.target_file || ''}` }
    case 'grep_search':
      return { label: `${prefix} "${args.query || ''}"` }
    case 'create_file':
      return { label: `${prefix} ${args.target_file || ''}` }
    case 'edit_file':
      return { label: `${prefix} ${args.target_file || ''}` }
    case 'run_terminal_command': {
      const cmd = String(args.command || '')
      return { label: `${prefix} ${cmd.length > 30 ? cmd.slice(0, 30) + '...' : cmd}` }
    }
    case 'get_tab_content': {
      const tabId = Number(args.tab_id)
      const tab = tabsMap?.get(tabId)
      if (tab) {
        const title = tab.title.length > 30 ? tab.title.slice(0, 30) + '...' : tab.title
        return { label: `${prefix} ${title}`, favIconUrl: tab.favIconUrl }
      }
      return { label: `${prefix} (tab ${args.tab_id || '?'})` }
    }
    default:
      return { label: prefix }
  }
}

// Sidepanel chat UI: project/conversation sidebar with streamed agent responses.
export default function App() {
  // Project state
  const [projects, setProjects] = useState<Project[]>([])
  const [activeProject, setActiveProject] = useState<Project | null>(null)
  const [newProjectName, setNewProjectName] = useState('')
  const [creatingProject, setCreatingProject] = useState(false)

  // Conversation state
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(false)
  const [thinking, setThinking] = useState(false)
  const [error, setError] = useState('')

  // Provider state
  const [provider, setProvider] = useState<'openai' | 'nvidia'>('openai')

  // UI state
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [sidebarView, setSidebarView] = useState<SidebarView>('projects')
  const messagesEndRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  // WebSocket
  const wsRef = useRef<WebSocket | null>(null)
  // Cache of tab info for resolving tab IDs to titles/favicons in tool labels
  const tabsMapRef = useRef<Map<number, TabInfo>>(new Map())
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const messageHandlerRef = useRef<((data: Record<string, any>) => void) | null>(null)

  // Sidepanel open/close state is derived from chrome.sidePanel.onStateChanged in the background.

  // Load projects on mount
  useEffect(() => {
    fetchProjects()
  }, [])

  const waitForSocketOpen = (ws: WebSocket, timeoutMs = 5000) =>
    new Promise<boolean>((resolve) => {
      if (ws.readyState === WebSocket.OPEN) {
        resolve(true)
        return
      }
      if (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) {
        resolve(false)
        return
      }

      let settled = false
      const timer = setTimeout(() => {
        cleanup()
        resolve(false)
      }, timeoutMs)
      const cleanup = () => {
        ws.removeEventListener('open', onOpen)
        ws.removeEventListener('close', onClose)
        ws.removeEventListener('error', onError)
        clearTimeout(timer)
        if (!settled) settled = true
      }

      const onOpen = () => {
        cleanup()
        resolve(true)
      }
      const onClose = () => {
        cleanup()
        resolve(false)
      }
      const onError = () => {
        cleanup()
        resolve(false)
      }

      ws.addEventListener('open', onOpen)
      ws.addEventListener('close', onClose)
      ws.addEventListener('error', onError)

      
    })

  useEffect(() => {
    let activeTabId: number | null = null
    let heartbeat: number | undefined

    const notifyOpen = async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
      activeTabId = tab?.id ?? null
      await chrome.runtime.sendMessage({
        type: MESSAGE_TYPES.sidepanelOpen,
        tabId: activeTabId,
      })
      if (activeTabId) {
        heartbeat = window.setInterval(() => {
          chrome.runtime.sendMessage({
            type: MESSAGE_TYPES.sidepanelOpen,
            tabId: activeTabId,
          })
        }, 2000)
      }
    }

    void notifyOpen()

    return () => {
      if (heartbeat) window.clearInterval(heartbeat)
      if (!activeTabId) return
      chrome.runtime.sendMessage({
        type: MESSAGE_TYPES.sidepanelClose,
        tabId: activeTabId,
      })
    }
  }, [])

  // WebSocket connection management — one connection per active project
  useEffect(() => {
    if (!activeProject) {
      wsRef.current = null
      return
    }

    const ws = new WebSocket(`${WS_URL}/ws/${activeProject.id}`)
    wsRef.current = ws

    ws.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data)

        // Backend is asking us to fetch a tab's page content
        if (data.type === 'request_tab_content') {
          const tabId = data.tab_id as number
          const requestId = data.request_id as string
          const includeHtml = Boolean(data.include_html)

          const sendContent = (content: string) => {
            ws.send(
              JSON.stringify({
                type: 'tab_content_response',
                request_id: requestId,
                content,
              }),
            )
          }

          // Try the content-script message first; fall back to
          // chrome.scripting.executeScript for tabs where the content
          // script isn't injected (e.g. tabs open before extension load).
          chrome.tabs
            .sendMessage(tabId, {
              type: MESSAGE_TYPES.getPageContent,
              includeHtml,
            })
            .then((response) => {
              sendContent(response?.content ?? '(no content)')
            })
            .catch(() => {
              // Fallback: programmatically inject a tiny script to grab content.
              // Full content is sent; pagination / chunking happens server-side.
              chrome.scripting
                .executeScript({
                  target: { tabId },
                  func: (html: boolean) =>
                    html
                      ? (document.body?.innerHTML ?? '')
                      : (document.body?.innerText ?? ''),
                  args: [includeHtml],
                })
                .then((results) => {
                  const text = results?.[0]?.result ?? '(no content)'
                  sendContent(text)
                })
                .catch(() => {
                  sendContent(
                    `Error: could not reach tab ${tabId} (page may be a chrome:// URL or not yet loaded)`,
                  )
                })
            })
          return
        }

        // Backend is asking us to fetch console logs for a tab
        if (data.type === 'request_console_logs') {
          const tabId = data.tab_id as number
          const requestId = data.request_id as string
          const since = typeof data.since === 'number' ? data.since : undefined
          const levels = Array.isArray(data.levels) ? (data.levels as string[]) : undefined

          const sendLogs = (content: string) => {
            ws.send(
              JSON.stringify({
                type: 'console_logs_response',
                request_id: requestId,
                content,
              }),
            )
          }

          chrome.runtime
            .sendMessage({
              type: MESSAGE_TYPES.getConsoleLogs,
              tabId,
              since,
              levels,
            })
            .then((response) => {
              const logs = Array.isArray(response?.logs) ? response.logs : []
              const formatted = logs
                .map((entry: { timestamp: number; level: string; message: string; url?: string }) => {
                  const time = new Date(entry.timestamp).toISOString()
                  const url = entry.url ? ` (${entry.url})` : ''
                  return `[${time}] ${entry.level.toUpperCase()}: ${entry.message}${url}`
                })
                .join('\n')
              sendLogs(formatted || '(no console logs)')
            })
            .catch(() => {
              sendLogs(`Error: could not retrieve console logs for tab ${tabId}`)
            })
          return
        }

        // Backend generated a title for a conversation
        if (data.type === 'conversation_title') {
          setConversations((prev) =>
            prev.map((c) =>
              c.id === data.conversation_id ? { ...c, title: data.title } : c,
            ),
          )
          return
        }

        messageHandlerRef.current?.(data)
      } catch {
        // ignore malformed messages
      }
    }

    ws.onerror = () => {
      setError('WebSocket connection error')
    }

    ws.onclose = () => {
      // If we were mid-stream, treat as error
      if (messageHandlerRef.current) {
        setError('Connection lost')
        setLoading(false)
        setThinking(false)
        messageHandlerRef.current = null
      }
      wsRef.current = null
    }

    return () => {
      messageHandlerRef.current = null
      ws.close()
      wsRef.current = null
    }
  }, [activeProject?.id])

  // Auto-scroll to bottom when messages change
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages])

  // --- Project operations ---

  const fetchProjects = async () => {
    try {
      const res = await fetch(`${API_URL}/projects`)
      if (res.ok) {
        const data: Project[] = await res.json()
        setProjects(data)
      }
    } catch {
      // Silently fail
    }
  }

  const handleCreateProject = async () => {
    const name = newProjectName.trim()
    if (!name) return

    setCreatingProject(true)
    try {
      const res = await fetch(`${API_URL}/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      })
      if (res.ok) {
        const project: Project = await res.json()
        setNewProjectName('')
        setProjects((prev) => [project, ...prev])
        selectProject(project)
      }
    } catch {
      setError('Failed to create project')
    } finally {
      setCreatingProject(false)
    }
  }

  const handleDeleteProject = async (projectId: string, e: React.MouseEvent) => {
    e.stopPropagation()
    if (!confirm('Delete this project and all its conversations?')) return

    try {
      const res = await fetch(`${API_URL}/projects/${projectId}`, { method: 'DELETE' })
      if (res.ok) {
        setProjects((prev) => prev.filter((p) => p.id !== projectId))
        if (activeProject?.id === projectId) {
          setActiveProject(null)
          setConversations([])
          setActiveConversationId(null)
          setMessages([])
          setSidebarView('projects')
        }
      }
    } catch {
      setError('Failed to delete project')
    }
  }

  const selectProject = (project: Project) => {
    setActiveProject(project)
    setActiveConversationId(null)
    setMessages([])
    setError('')
    setSidebarView('conversations')
    fetchConversations(project.id)
  }

  // --- Conversation operations ---

  const fetchConversations = async (projectId: string) => {
    try {
      const res = await fetch(`${API_URL}/projects/${projectId}/conversations`)
      if (res.ok) {
        const data: Conversation[] = await res.json()
        setConversations(data)
      }
    } catch {
      // Silently fail
    }
  }

  const loadConversation = async (conversationId: string) => {
    setActiveConversationId(conversationId)
    setError('')
    setSidebarOpen(false)

    try {
      const res = await fetch(`${API_URL}/conversations/${conversationId}`)
      if (res.ok) {
        const data: Message[] = await res.json()
        setMessages(data)
      }
    } catch {
      setError('Failed to load conversation')
    }
  }

  const startNewConversation = () => {
    setActiveConversationId(null)
    setMessages([])
    setQuery('')
    setError('')
    setSidebarOpen(false)
    inputRef.current?.focus()
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const ws = wsRef.current
    const message = query.trim()
    if (!message || loading || !activeProject) return
    if (!ws) {
      setError('Not connected to server yet')
      return
    }
    if (ws.readyState !== WebSocket.OPEN) {
      const opened = await waitForSocketOpen(ws)
      if (!opened) {
        setError('WebSocket not connected')
        return
      }
    }

    setQuery('')
    setLoading(true)
    setThinking(false)
    setError('')

    // Optimistically add user message
    const now = new Date().toISOString()
    setMessages((prev) => [
      ...prev,
      { role: 'user', content: message, created_at: now },
    ])
    let activeTabs: { id: number; url: string; title: string; active: boolean }[] = []

    try {
      const tabs = await chrome.tabs.query({})
      activeTabs = tabs
        .filter((t) => t.id != null && t.url)
        .map((t) => ({
          id: t.id as number,
          url: t.url ?? '',
          title: t.title ?? '',
          active: t.active ?? false,
        }))
      // Cache tab info for resolving tool labels later
      const map = new Map<number, TabInfo>()
      for (const t of tabs) {
        if (t.id != null) {
          map.set(t.id, {
            id: t.id,
            url: t.url ?? '',
            title: t.title ?? '',
            favIconUrl: t.favIconUrl,
          })
        }
      }
      tabsMapRef.current = map
    } catch {
      // Non-critical — proceed without tab info
    }

    // --- Per-request streaming state (closed over by the message handler) ---
    let accumulated = ''
    let assistantAdded = false
    const parts: MessagePart[] = []

    const ensureAssistantMessage = () => {
      if (!assistantAdded) {
        assistantAdded = true
        setLoading(false)
        setMessages((prev) => [
          ...prev,
          {
            role: 'assistant',
            content: accumulated,
            created_at: new Date().toISOString(),
            parts: parts.map((p) => ({ ...p })),
          },
        ])
      }
    }

    const updateAssistantMessage = () => {
      const snap = {
        content: accumulated,
        parts: parts.map((p) => ({ ...p })),
      }
      setMessages((prev) => {
        const updated = [...prev]
        updated[updated.length - 1] = { ...updated[updated.length - 1], ...snap }
        return updated
      })
    }

    // Install a message handler for this request's lifetime
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    messageHandlerRef.current = (data: Record<string, any>) => {
      // Conversation id (first event for new conversations)
      if (data.type === 'conversation_id') {
        if (!activeConversationId) {
          setActiveConversationId(data.conversation_id)
          fetchConversations(activeProject.id)
        }
        return
      }

      // Agent is thinking (between tool calls and next LLM response)
      if (data.type === 'thinking') {
        setThinking(true)
        return
      }

      // Tool started
      if (data.type === 'tool_start') {
        setThinking(false)
        const { label, favIconUrl } = getToolLabel(data.name, data.args || {}, tabsMapRef.current)
        parts.push({ type: 'tool', name: data.name, label, status: 'running', favIconUrl })
        ensureAssistantMessage()
        updateAssistantMessage()
        return
      }

      // Tool finished
      if (data.type === 'tool_end') {
        for (let k = parts.length - 1; k >= 0; k--) {
          const p = parts[k]
          if (p.type === 'tool' && p.name === data.name && p.status === 'running') {
            p.status = 'done'
            break
          }
        }
        updateAssistantMessage()
        return
      }

      // Streaming content chunk
      if (data.type === 'content') {
        setThinking(false)
        accumulated += data.content
        const last = parts[parts.length - 1]
        if (last && last.type === 'text') {
          last.content += data.content
        } else {
          parts.push({ type: 'text', content: data.content })
        }
        ensureAssistantMessage()
        updateAssistantMessage()
        return
      }

      // Error from backend
      if (data.type === 'error') {
        setError(data.message || 'Something went wrong')
        setLoading(false)
        setThinking(false)
        messageHandlerRef.current = null
        if (!assistantAdded) {
          setMessages((prev) => {
            if (prev.length > 0 && prev[prev.length - 1].role === 'user') {
              return prev.slice(0, -1)
            }
            return prev
          })
        }
        return
      }

      // Done — agent finished responding
      if (data.type === 'done') {
        const finalContent = data.content || accumulated
        accumulated = finalContent
        for (const p of parts) {
          if (p.type === 'tool') p.status = 'done'
        }
        if (!assistantAdded) {
          assistantAdded = true
          setMessages((prev) => [
            ...prev,
            {
              role: 'assistant',
              content: finalContent,
              created_at: new Date().toISOString(),
              parts: parts.map((p) => ({ ...p })),
            },
          ])
        } else {
          updateAssistantMessage()
        }
        if (!activeConversationId && data.conversation_id) {
          setActiveConversationId(data.conversation_id)
          fetchConversations(activeProject.id)
        }
        setLoading(false)
        setThinking(false)
        messageHandlerRef.current = null
      }
    }

    // Send the chat message over the WebSocket
    ws.send(
      JSON.stringify({
        type: 'chat',
        query: message,
        conversation_id: activeConversationId,
        active_tabs: activeTabs,
        provider,
      }),
    )
  }

  // Enter sends, Shift+Enter inserts a newline.
  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      handleSubmit(e)
    }
  }

  const formatTime = (dateStr: string) => {
    const date = new Date(dateStr)
    const now = new Date()
    const diffMs = now.getTime() - date.getTime()
    const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24))

    if (diffDays === 0) {
      return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    } else if (diffDays === 1) {
      return 'Yesterday'
    } else if (diffDays < 7) {
      return date.toLocaleDateString([], { weekday: 'short' })
    }
    return date.toLocaleDateString([], { month: 'short', day: 'numeric' })
  }

  const goBackToProjects = () => {
    setSidebarView('projects')
  }

  return (
    <div className="app">
      {/* Sidebar overlay */}
      {sidebarOpen && <div className="sidebar-overlay" onClick={() => setSidebarOpen(false)} />}

      {/* Sidebar */}
      <div className={`sidebar ${sidebarOpen ? 'open' : ''}`}>
        {sidebarView === 'projects' ? (
          <>
            <div className="sidebar-header">
              <h2>Projects</h2>
            </div>
            <div className="project-create">
              <input
                type="text"
                value={newProjectName}
                onChange={(e) => setNewProjectName(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && handleCreateProject()}
                placeholder="New project name..."
                disabled={creatingProject}
              />
              <button
                className="new-chat-btn"
                onClick={handleCreateProject}
                disabled={creatingProject || !newProjectName.trim()}
                title="Create project"
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <line x1="12" y1="5" x2="12" y2="19" />
                  <line x1="5" y1="12" x2="19" y2="12" />
                </svg>
              </button>
            </div>
            <div className="conversation-list">
              {projects.length === 0 && (
                <div className="empty-conversations">No projects yet</div>
              )}
              {projects.map((project) => (
                <button
                  key={project.id}
                  className={`conversation-item ${project.id === activeProject?.id ? 'active' : ''}`}
                  onClick={() => selectProject(project)}
                >
                  <span className="project-name">{project.name}</span>
                  <div className="project-item-actions">
                    <span className="conversation-time">{formatTime(project.created_at)}</span>
                    <button
                      className="delete-btn"
                      onClick={(e) => handleDeleteProject(project.id, e)}
                      title="Delete project"
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <polyline points="3 6 5 6 21 6" />
                        <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                      </svg>
                    </button>
                  </div>
                </button>
              ))}
            </div>
          </>
        ) : (
          <>
            <div className="sidebar-header">
              <button className="back-btn" onClick={goBackToProjects} title="Back to projects">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <polyline points="15 18 9 12 15 6" />
                </svg>
              </button>
              <h2>{activeProject?.name ?? 'Conversations'}</h2>
              <button className="new-chat-btn" onClick={startNewConversation} title="New chat">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <line x1="12" y1="5" x2="12" y2="19" />
                  <line x1="5" y1="12" x2="19" y2="12" />
                </svg>
              </button>
            </div>
            <div className="conversation-list">
              {conversations.length === 0 && (
                <div className="empty-conversations">No conversations yet</div>
              )}
              {conversations.map((conv) => (
                <button
                  key={conv.id}
                  className={`conversation-item ${conv.id === activeConversationId ? 'active' : ''}`}
                  onClick={() => loadConversation(conv.id)}
                >
                  <span className="conversation-id">{conv.title || `${conv.id.slice(0, 8)}...`}</span>
                  <span className="conversation-time">{formatTime(conv.created_at)}</span>
                </button>
              ))}
            </div>
          </>
        )}
      </div>

      {/* Main chat area */}
      <div className="chat-main">
        {/* Header */}
        <div className="chat-header">
          <button className="menu-btn" onClick={() => setSidebarOpen(!sidebarOpen)} title="Toggle sidebar">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="3" y1="6" x2="21" y2="6" />
              <line x1="3" y1="12" x2="21" y2="12" />
              <line x1="3" y1="18" x2="21" y2="18" />
            </svg>
          </button>
          <h1>{activeProject ? activeProject.name : 'AI Chat'}</h1>
          <select
            className="provider-select"
            value={provider}
            onChange={(e) => setProvider(e.target.value as 'openai' | 'nvidia')}
            title="LLM provider"
          >
            <option value="openai">OpenAI</option>
            <option value="nvidia">NVIDIA</option>
          </select>
          {activeProject && (
            <button className="new-chat-header-btn" onClick={startNewConversation} title="New chat">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M12 20h9" />
                <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
              </svg>
            </button>
          )}
        </div>

        {/* Messages */}
        <div className="messages-container">
          {!activeProject && (
            <div className="empty-chat">
              <div className="empty-chat-icon">
                <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" opacity="0.4">
                  <path d="M2 20h.01M7 20v-4a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v4M12 10V4m0 0L9 7m3-3 3 3" />
                </svg>
              </div>
              <p>Select or create a project to get started</p>
            </div>
          )}
          {activeProject && messages.length === 0 && !loading && (
            <div className="empty-chat">
              <div className="empty-chat-icon">
                <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" opacity="0.4">
                  <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                </svg>
              </div>
              <p>Start a new conversation</p>
            </div>
          )}
          {messages.map((msg, i) => (
            <div key={i} className={`message ${msg.role}`}>
              {msg.role === 'assistant' && msg.parts && msg.parts.length > 0 ? (
                msg.parts.map((part, j) =>
                  part.type === 'tool' ? (
                    <div key={j} className={`tool-call ${part.status}`}>
                      <span className="tool-call-icon">
                        {part.status === 'running' ? (
                          <svg className="tool-spinner" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                            <path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83" />
                          </svg>
                        ) : (
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                            <polyline points="20 6 9 17 4 12" />
                          </svg>
                        )}
                      </span>
                      {part.favIconUrl && (
                        <img src={part.favIconUrl} alt="" className="tool-call-favicon" width="14" height="14" />
                      )}
                      <span className="tool-call-label">{part.label}</span>
                    </div>
                  ) : (
                    <div key={j} className="message-content">
                      <ReactMarkdown>{part.content}</ReactMarkdown>
                    </div>
                  )
                )
              ) : (
                <div className="message-content">
                  {msg.role === 'assistant' ? (
                    <ReactMarkdown>{msg.content}</ReactMarkdown>
                  ) : (
                    msg.content
                  )}
                </div>
              )}
            </div>
          ))}
          {loading && (
            <div className="message assistant">
              <div className="message-content typing">
                <span className="dot" />
                <span className="dot" />
                <span className="dot" />
              </div>
            </div>
          )}
          {thinking && !loading && (
            <div className="thinking-indicator">
              <span className="thinking-dot" />
              <span className="thinking-dot" />
              <span className="thinking-dot" />
            </div>
          )}
          <div ref={messagesEndRef} />
        </div>

        {/* Error */}
        {error && <div className="error">{error}</div>}

        {/* Input */}
        <form onSubmit={handleSubmit} className="chat-input">
          <div className="chat-input-main">
            <div className="chat-input-field">
              <textarea
                ref={inputRef}
                className="chat-input-editor"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder={activeProject ? 'Type a message...' : 'Select a project first...'}
                disabled={!activeProject || loading}
                rows={1}
              />
            </div>
          </div>
          <button
            type="submit"
            className="send-btn"
            disabled={loading || !query.trim() || !activeProject}
            title="Send message"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="22" y1="2" x2="11" y2="13" />
              <polygon points="22 2 15 22 11 13 2 9 22 2" />
            </svg>
          </button>
        </form>
      </div>
    </div>
  )
}
