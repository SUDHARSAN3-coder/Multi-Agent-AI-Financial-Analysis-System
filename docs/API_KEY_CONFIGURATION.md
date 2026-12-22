# MarketPulse API key configuration

## Where keys live

Copy `.env.example` to `.env` in the project root (the same level as `backend/` and `frontend/`).
Put provider credentials only in `.env`. Do not paste keys into Python files, HTML, JavaScript,
Git commits, screenshots, chat messages or frontend environment variables.

## Supported providers

The existing AI router reads these environment variables and routes requests in this order:
1. Groq - `GROQ_API_KEY`, `GROQ_MODEL`
2. Gemini - `GEMINI_API_KEY`, `GEMINI_MODEL`
3. OpenRouter - `OPENROUTER_API_KEY`, `OPENROUTER_MODEL`

At least one provider key must be configured for AI-powered research/chat. Configure two or more
if you want fallback when a provider is rate-limited or unavailable. The router's provider status
endpoint returns only whether a key is configured and the selected model; it must never return
the key or a key fragment.

## Example .env

```dotenv
GROQ_API_KEY=YOUR_GROQ_API_KEY_HERE
GEMINI_API_KEY=YOUR_GEMINI_API_KEY_HERE
OPENROUTER_API_KEY=YOUR_OPENROUTER_API_KEY_HERE

GROQ_MODEL=openai/gpt-oss-120b
GEMINI_MODEL=gemini-2.5-flash
OPENROUTER_MODEL=meta-llama/llama-3.3-70b-instruct

AI_PROVIDER_TIMEOUT_SECONDS=45
AI_ROUTER_429_COOLDOWN_SECONDS=30
GROQ_MAX_CONCURRENT_REQUESTS=1
GEMINI_MAX_CONCURRENT_REQUESTS=2
OPENROUTER_MAX_CONCURRENT_REQUESTS=2
```

Use only model identifiers supported by the provider account at runtime. Model availability and quota
can change. Never assume a paid ChatGPT or Gemini web subscription includes API credits.

## Windows setup

```powershell
Copy-Item .env.example .env
notepad .env
```

Paste your API keys into the matching values, save, then restart the backend. Never share `.env`.
