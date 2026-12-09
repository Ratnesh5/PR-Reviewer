# PR Reviewer Bot

An AI-powered Pull Request reviewer (CodeRabbit & GitHub Copilot style) built for open-source contributors.

## What It Does

- **Works Without Maintainer/Admin Access**: Review your local feature branch before pushing, or paste any public GitHub PR URL (`https://github.com/owner/repo/pull/123`) to preview a review privately in your terminal — with no `GITHUB_TOKEN` needed for public repositories.
- **Safe Read-Only Default**: Previews reviews in your terminal or exports a Markdown report (`--output review.md`), and never posts comments onto someone else's PR unless `--post` is explicitly passed.
- **Walkthrough & Risk Summary**: Generates an executive TL;DR, risk rating (`low` / `medium` / `high`), key highlights, file-by-file change table, and optional Mermaid flow diagram.
- **Line-Accurate Inline Findings & Fix Suggestions**: Annotates diff hunks with exact line coordinates, inspects full file contents and repository instructions (`CLAUDE.md`, `.github/copilot-instructions.md`, `CONTRIBUTING.md`), filters low-confidence noise, and proposes drop-in code fixes.
- **Interactive Follow-Up Q&A (`--chat`)**: Ask follow-up questions in your terminal (e.g., `"explain #1"` or `"how do I fix #2?"`) with full file and diff context.
- **Multi-Provider AI Support**:
  - **Ollama** — 100% free and private on your own machine (no API key required)
  - **Google Gemini** — free tier via Google AI Studio (`gemini-2.5-flash`, no credit card required)
  - **OpenRouter** — free `:free` open models (`openrouter/free`, no credit card required)
  - **Groq**, **OpenAI**, **Anthropic Claude**, and any custom **OpenAI-compatible** endpoint
- **Optional GitHub Action Mode**: Repo owners can also run it in CI to post pinned collapsible summary comments, committable GitHub `suggestion` blocks, incremental commit reviews, and reply to `/review` or `@pr-reviewer` commands.

---

## How to Setup

### Prerequisites

- **Node.js 20+** and **Git**
- One AI provider choice:
  - **Ollama** installed locally ([ollama.com](https://ollama.com)), **or**
  - A free API key from [Google AI Studio](https://aistudio.google.com/apikey) (`GEMINI_API_KEY`) or [OpenRouter](https://openrouter.ai/keys) (`OPENROUTER_API_KEY`)

### 1. Contributor CLI Setup (Review Any Repo or Public PR)

```bash
git clone https://github.com/Ratnesh5/PR-Reviewer.git
cd PR-Reviewer
npm install
npm run build
npm link
```

Run the one-time setup wizard to choose your default AI provider and model:

```bash
pr-reviewer setup
```

*(Inspect or reset your saved settings anytime with `pr-reviewer config show` or `pr-reviewer config reset`.)*

#### Usage Examples

```bash
# Inside any local repository: auto-reviews uncommitted changes or branch diff vs upstream/main
pr-reviewer

# Review with interactive follow-up Q&A chat
pr-reviewer --chat

# Diff explicitly against a branch and save a Markdown report
pr-reviewer --base upstream/main --output review.md

# Privately review any public GitHub PR (no GITHUB_TOKEN required)
pr-reviewer https://github.com/owner/repo/pull/123 --chat
pr-reviewer owner/repo#123

# Override provider, model, or strictness per run
pr-reviewer --provider ollama --model qwen2.5-coder:7b
pr-reviewer --provider gemini --model gemini-2.5-flash --profile chill
```

---

### 2. GitHub Action Setup (For Your Own Repositories)

If you want automatic PR reviews directly on your own GitHub repository:

1. In your repository, go to **Settings → Secrets and variables → Actions → New repository secret** and add your API key (e.g., `GEMINI_API_KEY` or `OPENROUTER_API_KEY`).
2. Add `.github/workflows/pr-review.yml` to your repository:

```yaml
name: AI PR Review

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  issue_comment:
    types: [created]
  pull_request_review_comment:
    types: [created]

permissions:
  contents: read
  pull-requests: write
  issues: write

jobs:
  review:
    if: >-
      (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository) ||
      (github.event_name == 'issue_comment' && github.event.issue.pull_request != null && github.event.comment.user.type != 'Bot') ||
      (github.event_name == 'pull_request_review_comment' && github.event.comment.user.type != 'Bot')
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: Ratnesh5/PR-Reviewer@main
        with:
          provider: gemini
          model: gemini-2.5-flash
          api-key: ${{ secrets.GEMINI_API_KEY }}
          github-token: ${{ secrets.GITHUB_TOKEN }}
          profile: assertive
```

3. *(Optional)* Customize behavior with a [`.pr-reviewer.yml`](.pr-reviewer.yml) file in your repo root (review profile, severity thresholds, `path_filters`, per-path `path_instructions`, and custom guidelines).

#### GitHub PR Commands (Action Mode)

- `/review` — Review new commits incrementally
- `/full-review` — Re-review the full PR diff from scratch
- `/summary` — Regenerate the walkthrough summary comment
- `/pause` / `/resume` — Pause or resume auto-reviews on new pushes
- `/help` — Show available commands
- `@pr-reviewer <question>` — Ask a question in PR comments or reply inside an inline review thread

---

## Development & Tests

```bash
npm run typecheck
npm run build
npm test
```
