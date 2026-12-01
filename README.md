# chat-demo (Graph & DAG Edition)

English | [简体中文](README.zh-CN.md)

A static, frontend-only **node/DAG conversation graph** chat app built on top of DeepSeek's official `chat-demo`. No application backend is required: the browser connects directly to the configured API service.

Designed to solve the linear-chat problem where asking one follow-up on a long model reply quickly buries the original answer and your other questions, this app pairs the familiar linear reading column with a **live split-screen DAG conversation graph**, **selection-anchored background branching**, **concurrent multi-branch streaming**, and **multi-branch DAG merge with LCA context deduplication**. Enter your API key in Settings before your first chat.

## Getting started

Install Node.js 22.12+ and pnpm, then run:

```sh
cd chat-demo
pnpm install
pnpm dev
```

Open http://localhost:8090.

To build the static site:

```sh
# Linux / macOS
pnpm build

# Windows PowerShell
$env:NODE_ENV='production'; pnpm exec rspack build -c rspack.config.ts
```

The output is written to `dist/`. Deploy it to a static web server or open `dist/index.html` directly. Opening the file directly requires browser support for storage on `file://` pages and an API service that permits their cross-origin requests.

## Features

### Conversation Graph & Non-Linear Exploration

- **Split-screen live conversation graph**: Keeps the linear reading column on the left and pairs it with a `@xyflow/react` QA-node graph on the right (collapsible, resizable, fullscreen overlay, and mobile drawer). Shares the right-hand slot with the Search Results panel via tabs.
- **Condensed graph summaries**: Once a long reply finishes, an independent lightweight non-thinking background call distills a concise topic title (for long prompts) and a 1–2 sentence takeaway for the graph card without polluting chat context (short turns are skipped automatically to save tokens). Supports hover-to-read full summaries, one-click toggle between Summaries and raw excerpts, per-node generation/retry, one-click batch summarization for older nodes, and an auto-summary toggle in the graph header and Settings.
- **Selection-anchored background follow-ups**: Highlight any text in an assistant reply to open a floating follow-up popover (custom question or quick prompts such as Explain / Give example). Background send preserves your current reading branch and scroll position so you can fire multiple questions while reading through a long answer. Anchored spans remain highlighted non-invasively (via `CSS.highlights` with a rect-overlay fallback) for click-to-branch navigation, paired with quote return cards on user messages, derived-branch capsules, and inline branch creation on every reply.
- **Concurrent multi-branch streaming**: Streaming controllers and flush queues are tracked per reply ID, enabling multiple branches within the same session to stream concurrently with independent stop/retry controls without locking the main input or branch switching on the active reading path.
- **Multi-branch DAG merge**: Multi-select 2+ completed branches (`Ctrl/Cmd + click` or toolbar toggle) to ask a synthesis question. Renders dashed DAG merge edges and deduplicates shared ancestor history via Lowest Common Ancestor (LCA) so common turns are sent once while each branch's unique turns stay clearly grouped.
- **High-performance graph rendering**: Decouples graph topology/layout from streaming token updates (`WeakMap` topology cache and $O(V + E)$ layered auto-layout), throttles live card snippets at 180ms with zero re-renders on idle cards, commits manual node positions only on drag end, and enables viewport culling beyond 25 nodes.

### Core Chat Capabilities

- Multiple conversations with automatic titles, renaming, and deletion; edit prompts, regenerate replies, and switch between message branches.
- Streaming replies, deep thinking, smart search, link reading, and source citations; stop generation or continue eligible replies.
- Upload, paste, or drag and drop attachments; use voice input and read replies aloud. A live audio spectrum appears in the first row of the input area while recording on mobile.
- Markdown, syntax highlighting, KaTeX math, and Mermaid diagrams.
- Simplified Chinese and English, light and dark themes, mobile layouts, location settings, and chat history import and export.

## Data and storage

Your API key and settings (including side panel width preference) are stored in the browser's `localStorage`. Conversations, branch/DAG links, text anchors, manual node positions, and original attachments are stored in IndexedDB. Local data is isolated by browser profile and site origin. Sending messages, uploading attachments, and using speech features sends the relevant content to the configured API service.

History import and export in Settings use `export_format_version: 3` ZIP archives. After confirmation and successful validation, importing replaces all local conversations and attachments. Exports preserve optional graph metadata (`anchor`, `merge_parent_ids`, `graph_summary`, and `node_layouts`) alongside conversations and locally available original images while staying backward-compatible with standard DeepSeek archives; API keys, settings, and original non-image attachments are excluded. See the [history import/export documentation (Chinese)](src/services/chat/history/README.md) for archive format and preservation details.

Settings → Data → Delete all chats clears all local conversations, original attachments, and unsent drafts after confirmation. It stops all ongoing replies and returns to a new chat. Your API key and settings are preserved; files already uploaded to the API service are not deleted.

## Development

| Command       | Description                  |
| ------------- | ---------------------------- |
| `pnpm dev`    | Start the development server |
| `pnpm build`  | Build into `dist/`           |
| `pnpm type`   | Run TypeScript type checks   |
| `pnpm lint`   | Lint with oxlint             |
| `pnpm format` | Format with oxfmt            |

[rspack.config.ts](rspack.config.ts) uses `https://api.deepseek.com` by default. Use `createConfig({ apiOrigin, devServer })` to customize the API origin and development server proxy.

Chat uses `deepseek-flash` by default through Anthropic-compatible Messages / Files APIs. Speech features use ASR / TTS endpoints. Requests include extensions for search, link reading, titles, and `latest_reminder`, so the configured service must support the corresponding capabilities. Supported attachment formats are determined by server-side validation.

```text
src/
  app/                 Application layout, themes, and global styles
  components/
    graph/             Conversation graph canvas, QA node cards, merge composer, and panel state
    messages/          Message list, selection popover, anchor highlights, and branch controls
    ...                Chat input, search panel, settings, sidebar, Markdown, and base UI components
  i18n/                English and Chinese translations
  services/
    api/               API requests, SSE, and protocol types
    chat/              Sessions, multi-stream store, branch/DAG layout, LCA context, and history archive
    markdown/          Markdown parsing, syntax highlighting, and diagrams
    speech/            Audio recording and read-aloud playback
  utils/               Shared utilities
```

## Acknowledgements

This project is built on top of the official open-source [chat-demo](https://github.com/deepseek-ai/chat-demo) by [DeepSeek](https://github.com/deepseek-ai). Sincere thanks to the DeepSeek team for open-sourcing such a clean, production-grade frontend architecture (streaming Markdown rendering, deep thinking, web search citations, speech, and IndexedDB storage), which provided the solid foundation for these graph and multi-branch extensions.

## License

[MIT](LICENSE). The build copies the license to `dist/LICENSE`; include it when distributing the app. Third-party dependencies are subject to their own licenses.
