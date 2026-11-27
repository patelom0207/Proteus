# 🧬 Proteus

**An AI coding agent with full browser context that builds Chrome extensions and loads them into your browser in real time.**

Describe the extension you want in plain English. Proteus writes it, lints and tests it in a sandbox, and hot-reloads it into your browser, usually within 1-2 prompts. Want a change later? Just ask, and it updates the extension in place.

---

## ✨ Examples

These were built for me and my friends, each in 1-2 prompts:

| Extension | What it does |
|---|---|
| **YouTube Focus Filter** | On YouTube, hides all Shorts and any video with League of Legends keywords in the title between 9 AM and 5 PM. |
| **Email Spam Manager** | Built for a Stanford student stuck on Outlook with a flooded inbox: quickly finds and deletes spam emails. |
| **Custom Ad Blocker** | After Chrome banned uBlock Origin, this blocks ads on the user's most-visited sites. Need another site covered? Ask Proteus to extend it. |

---

## 🏗️ Architecture

![Proteus architecture](docs/architecture.png)

### How it works

1. **Primary model does the reasoning.** A large model (OpenAI GPT-5 or NVIDIA Nemotron Super 49B) reads the request, the conversation, browser metadata, and saved rules for the extension, then decides whether to answer directly or call tools.
2. **Context tools find what's relevant.**
   - **Graph RAG over the extension codebase:** Code is chunked offline. GPT-5-Nano extracts entities and relationships into a **NetworkX** knowledge graph, and NVIDIA `nv-embedqa-e5-v5` embeds each chunk. Retrieval combines **cosine similarity** with **graph proximity**, so the agent gets code that's actually connected to the task, not just code that looks similar.
   - **Live browser context:** When it helps, Proteus pulls the content of a specific tab from the browser over a **WebSocket**, with optional filtering by GPT-5-Nano to keep only what matters.
3. **Coding tools take action.** The agent works through a **sandboxed terminal**, a **Chrome extension linter**, a **testing sandbox**, and a **code editor**. A smaller secondary model sometimes helps with edits.
4. **Results stream back live.** The primary model sends its final response to the chat, and the updated extension auto-reloads in the browser.
5. **Memory carries across sessions.** A secondary model pulls rules and memories out of each conversation and saves them, so future sessions on the same extension pick up where they left off. Code changes also update the knowledge graph.
6. **Long conversations stay manageable.** GPT-5-Nano compacts conversation history before it reaches the primary model.

---

## 🧰 Tech Stack

| Layer | Tools |
|---|---|
| Reasoning | OpenAI GPT-5, NVIDIA Nemotron Super 49B |
| Lightweight models | GPT-5-Nano, NVIDIA Nemotron Nano |
| Retrieval | NetworkX knowledge graph, NVIDIA `nv-embedqa-e5-v5` embeddings, cosine similarity + graph proximity |
| Browser bridge | WebSocket connection to a Chrome extension |
| Execution | Sandboxed terminal, extension linter, testing sandbox |
| Language | Python |

---

## 🚀 Getting Started

> **TODO:** Add setup steps: prerequisites, required API keys (OpenAI, NVIDIA), install command, how to start the server, and how to load the Proteus extension in Chrome (`chrome://extensions` → Developer mode → Load unpacked).

```bash
# TODO: replace with the real commands
git clone https://github.com/patelom0207/proteus.git
cd proteus
```

---

## 👤 Author

Built by **Om Patel** · [LinkedIn](https://www.linkedin.com/in/om-b-patel) · [GitHub](https://github.com/patelom0207)
