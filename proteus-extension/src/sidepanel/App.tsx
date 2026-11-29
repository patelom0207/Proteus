import { useEffect, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import { MESSAGE_TYPES } from '../shared/messages'

const API_URL = 'http://localhost:8000'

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

interface Message {
  role: string
  content: string
  created_at: string
}

type SidebarView = 'projects' | 'conversations'

// Sidepanel}

// Sidepanel chat UI: project/conversation sidebar and chat with the backend agent.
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
  const [error, setError] = useState('')

  // UI state
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [sidebarView, setSidebarView] = useState<SidebarView>('projects')
  const messagesEndRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  // Sidepanel open/close state is derived from chrome.sidePanel.onStateChanged in the background.

  // Load projects on mount
  useEffect(() => {
    fetchProjects()
  }, [])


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
    const message = query.trim()
    if (!message || loading || !activeProject) return

    setQuery('')
    setLoading(true)
    setError('')

    // Optimistically add user message
    const now = new Date().toISOString()
    setMessages((prev) => [
      ...prev,
      { role: 'user', content: message, created_at: now },
    ])

    try {
      const res = await fetch(`${API_URL}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: message,
          project_id: activeProject.id,
          conversation_id: activeConversationId,
        }),
      })
      if (!res.ok) throw new Error(`Request failed (${res.status})`)
      const data: { message: string; conversation_id: string } = await res.json()
      setMessages((prev) => [
        ...prev,
        { role: 'assistant', content: data.message, created_at: new Date().toISOString() },
      ])
      if (!activeConversationId) {
        setActiveConversationId(data.conversation_id)
        fetchConversations(activeProject.id)
      }
    } catch {
      setError('Failed to send message')
      setMessages((prev) => prev.slice(0, -1))
    } finally {
      setLoading(false)
    }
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
              <div className="message-content">
                {msg.role === 'assistant' ? (
                  <ReactMarkdown>{msg.content}</ReactMarkdown>
                ) : (
                  msg.content
                )}
              </div>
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
