import { useEffect, useState, type FormEvent } from 'react';
import { Send, Trash2 } from 'lucide-react';
import { clearChatHistory, getChatHistory, sendResearchChat } from '../lib/api.ts';
import type { ChatMessage, ExecutionResult } from '../types/marketpulse.ts';
import { BriefCard } from './BriefCard.tsx';

interface ResearchInsightsPageProps {
  execution: ExecutionResult | null;
}

const SUGGESTED_QUESTIONS = [
  'Summarize the verified revenue and net profit figures.',
  'What are the top confirmed risks in this filing?',
  'Compare the latest available reporting periods.',
];

export function ResearchInsightsPage({ execution }: ResearchInsightsPageProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [question, setQuestion] = useState('');
  const [sending, setSending] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!execution) {
      setMessages([]);
      setLoadingHistory(false);
      return;
    }
    let cancelled = false;
    setLoadingHistory(true);
    setError('');
    void getChatHistory(execution.execution_id)
      .then((list) => {
        if (!cancelled) setMessages(list);
      })
      .catch((err) => {
        if (!cancelled) {
          setMessages([]);
          setError(err instanceof Error ? err.message : 'Unable to load conversation history.');
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingHistory(false);
      });
    return () => {
      cancelled = true;
    };
  }, [execution?.execution_id]);

  const submitQuestion = async (raw: string) => {
    const q = raw.trim();
    if (!execution || !q || sending) return;
    setSending(true);
    setError('');
    try {
      const res = await sendResearchChat(execution.execution_id, q);
      if (Array.isArray(res.messages)) {
        setMessages(res.messages);
      } else {
        setMessages((prev) => [
          ...prev,
          { role: 'user', content: q },
          { role: 'assistant', content: res.answer, citations: res.citations },
        ]);
      }
      setQuestion('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to answer that question right now.');
    } finally {
      setSending(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submitQuestion(question);
  };

  const handleClear = async () => {
    if (!execution) return;
    try {
      await clearChatHistory(execution.execution_id);
      setMessages([]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not clear chat history.');
    }
  };

  if (!execution) {
    return (
      <div className="rounded-lg border border-line bg-surface p-8 text-center text-sm text-ink-muted">
        Select or upload a financial filing to ask citation-grounded research questions.
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <BriefCard
        explanation={execution.analyst_explanations?.research || execution.analyst_explanations?.overview}
      />

      <section className="rounded-lg border border-line bg-surface flex flex-col min-h-[460px]">
        <div className="px-5 py-3.5 border-b border-line flex items-center justify-between gap-3">
          <div>
            <h2 className="text-[15px] font-semibold text-ink">Evidence-Grounded Q&amp;A</h2>
            <p className="text-[12px] text-ink-muted">
              Answers strictly from retrieved passages and verified figures in {execution.filename}.
            </p>
          </div>
          {messages.length > 0 && (
            <button
              type="button"
              onClick={() => void handleClear()}
              className="inline-flex items-center gap-1.5 rounded-md border border-line px-2.5 py-1.5 text-[12px] font-medium text-ink-secondary hover:bg-subtle cursor-pointer shrink-0"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Clear
            </button>
          )}
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {loadingHistory ? (
            <p className="text-[13px] text-ink-muted text-center py-6">Loading conversation…</p>
          ) : messages.length === 0 ? (
            <div className="py-6 space-y-4 text-center">
              <p className="text-[13.5px] text-ink-secondary">
                Ask a specific question about this filing or start with one of these prompts:
              </p>
              <div className="flex flex-wrap justify-center gap-2">
                {SUGGESTED_QUESTIONS.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    onClick={() => void submitQuestion(prompt)}
                    className="rounded-md border border-line-strong bg-surface px-3 py-1.5 text-[12.5px] font-medium text-ink hover:bg-subtle cursor-pointer"
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((msg, idx) => (
              <div
                key={idx}
                className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
              >
                <div
                  className={`max-w-[85%] rounded-lg px-4 py-3 text-[13.5px] leading-relaxed whitespace-pre-wrap ${
                    msg.role === 'user'
                      ? 'bg-accent text-white'
                      : 'bg-subtle text-ink border border-line'
                  }`}
                >
                  <div>{msg.content}</div>
                  {msg.citations && msg.citations.length > 0 && (
                    <div className="mt-2.5 pt-2 border-t border-line-strong/60 text-[11.5px] text-ink-muted space-y-0.5">
                      {msg.citations.slice(0, 4).map((c) => (
                        <div key={c.id}>
                          [{c.id}] {c.source}
                          {c.page !== null && c.page !== undefined ? ` · p. ${c.page}` : ''}
                          {c.sheet ? ` · Sheet "${c.sheet}"` : ''}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ))
          )}
        </div>

        <form onSubmit={handleSubmit} className="border-t border-line p-4 space-y-2">
          {error && (
            <p role="alert" className="text-[12.5px] font-medium text-danger">
              {error}
            </p>
          )}
          <div className="flex gap-2">
            <input
              type="text"
              aria-label="Ask a question about this filing"
              placeholder="Ask about revenue, debt, ratios, risks, or disclosures…"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              disabled={sending}
              className="flex-1 rounded-md border border-line bg-surface px-3.5 py-2 text-[13.5px] text-ink focus:border-accent"
            />
            <button
              type="submit"
              disabled={sending || !question.trim()}
              className="inline-flex items-center gap-1.5 rounded-md bg-accent px-4 py-2 text-[13px] font-semibold text-white hover:bg-accent-hover disabled:opacity-50 cursor-pointer shrink-0"
            >
              <Send className="h-3.5 w-3.5" />
              {sending ? 'Sending…' : 'Ask'}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
