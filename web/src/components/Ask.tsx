import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError } from '../api';
import type { AskAnswer } from '../types';

const SUGGESTIONS = [
  'Who is the top scorer?',
  "What's the score?",
  'Who is bowling?',
  'What is the required run rate?',
  'How many sixes so far?',
  'Who has the best bowling figures?',
  'How many extras?',
];

// The Web Speech API is not in TypeScript's DOM types yet, so describe the part we use.
interface Recognition {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onend: (() => void) | null;
  onerror: ((e: { error: string }) => void) | null;
}
type RecognitionCtor = new () => Recognition;
const SpeechRecognitionImpl: RecognitionCtor | undefined =
  typeof window !== 'undefined'
    ? ((window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor }).SpeechRecognition ??
      (window as unknown as { webkitSpeechRecognition?: RecognitionCtor }).webkitSpeechRecognition)
    : undefined;

interface Turn extends AskAnswer {
  id: number;
  question: string;
}

const SOURCE_LABEL: Record<AskAnswer['source'], string> = {
  data: 'Computed from match data',
  ai: 'AI answer · every number checked against match data',
  refusal: 'Not in the match data',
};

export function Ask({ matchId }: { matchId: string }) {
  const [question, setQuestion] = useState('');
  const [turns, setTurns] = useState<Turn[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [listening, setListening] = useState(false);
  const [speak, setSpeak] = useState(false);
  const recognition = useRef<Recognition | null>(null);
  const finalText = useRef('');
  const nextId = useRef(1);

  useEffect(() => () => recognition.current?.stop(), []);

  async function ask(q: string) {
    const text = q.trim();
    if (text.length < 2 || loading) return;
    setLoading(true);
    setError(null);
    try {
      const r = await api<AskAnswer>(`/api/matches/${matchId}/ask`, { method: 'POST', body: { question: text } });
      setTurns((t) => [{ ...r, question: text, id: nextId.current++ }, ...t].slice(0, 20));
      setQuestion('');
      if (speak && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(r.answer);
        u.lang = 'en-IN';
        window.speechSynthesis.speak(u);
      }
    } catch (err) {
      setError((err as ApiError).message);
    } finally {
      setLoading(false);
    }
  }

  function toggleVoice() {
    if (!SpeechRecognitionImpl) return;
    if (listening) {
      recognition.current?.stop();
      return;
    }
    const rec = new SpeechRecognitionImpl();
    rec.lang = 'en-IN';
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    finalText.current = '';
    rec.onresult = (e) => {
      let transcript = '';
      let final = false;
      for (let i = 0; i < e.results.length; i++) {
        const result = e.results[i]!;
        transcript += result[0]?.transcript ?? '';
        final = final || result.isFinal;
      }
      setQuestion(transcript);
      if (final) finalText.current = transcript;
    };
    rec.onerror = (e) => {
      setError(e.error === 'not-allowed' ? 'Microphone access was blocked. Allow it in your browser settings to ask by voice.' : `Voice input failed: ${e.error}`);
    };
    rec.onend = () => {
      setListening(false);
      if (finalText.current) void ask(finalText.current);
    };
    recognition.current = rec;
    setError(null);
    setListening(true);
    setSpeak(true); // a voice question gets a spoken answer
    rec.start();
  }

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void ask(question);
  };

  return (
    <div className="ask">
      <form className="ask-form" onSubmit={onSubmit}>
        <label htmlFor="ask-input" className="visually-hidden">
          Ask a question about this match
        </label>
        <input
          id="ask-input"
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          placeholder={listening ? 'Listening…' : 'Ask about this match, e.g. who is the top scorer?'}
          maxLength={300}
          autoComplete="off"
        />
        {SpeechRecognitionImpl && (
          <button
            type="button"
            className={`btn btn-icon${listening ? ' is-listening' : ''}`}
            onClick={toggleVoice}
            aria-pressed={listening}
            aria-label={listening ? 'Stop listening' : 'Ask by voice'}
            title={listening ? 'Stop listening' : 'Ask by voice'}
          >
            <span aria-hidden="true">🎙️</span>
          </button>
        )}
        <button type="submit" className="btn btn-primary" disabled={loading || question.trim().length < 2}>
          {loading ? 'Asking…' : 'Ask'}
        </button>
      </form>
      <div className="ask-options">
        <label className="toggle">
          <input type="checkbox" checked={speak} onChange={(e) => setSpeak(e.target.checked)} /> Read answers aloud
        </label>
      </div>
      <ul className="suggestions" aria-label="Suggested questions">
        {SUGGESTIONS.map((s) => (
          <li key={s}>
            <button type="button" className="chip-btn" onClick={() => void ask(s)} disabled={loading}>
              {s}
            </button>
          </li>
        ))}
      </ul>
      {error && (
        <p className="form-msg is-error" role="alert">
          {error}
        </p>
      )}
      <div aria-live="polite" className="answers">
        {turns.length === 0 && !loading && (
          <p className="muted small">Answers come only from this game's recorded balls. If the data cannot answer, the assistant says so instead of guessing.</p>
        )}
        {turns.map((t) => (
          <article key={t.id} className={`answer${t.refused ? ' is-refused' : ''}`}>
            <p className="answer-q">{t.question}</p>
            <p className="answer-a">{t.answer}</p>
            <p className="answer-src">{SOURCE_LABEL[t.source]}</p>
          </article>
        ))}
      </div>
    </div>
  );
}
