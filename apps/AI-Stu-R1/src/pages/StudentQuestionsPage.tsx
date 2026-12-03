import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import type { CreateQuestionInput, QuestionAnswer, QuestionFeed, QuestionView, StudentQuestion } from "@ai-smartbook/schema";
import { MarkdownFallback } from "../components/GuestAnswerRenderer";
import { StudentAiAssistant } from "../components/student-ai/StudentAiAssistant";
import { StudentApiError, studentClient } from "../studentClient";

const VIEWS: Record<QuestionView, string> = {
  pending: "待回答", answered: "已回答", mine: "我的提問", drafts: "回答草稿"
};
const EMPTY_MESSAGES: Record<QuestionView, string> = {
  pending: "目前沒有待回答的題目，可以提出自己的問題。",
  answered: "你還沒有送出回答。",
  mine: "你還沒有提出問題。",
  drafts: "目前沒有回答草稿。作答時可以先存草稿，之後再繼續。"
};
const SOURCES: Record<QuestionAnswer["source"], string> = {
  manual: "人工回答", platform: "平台 AI 協助", google: "Google AI 協助"
};
const EMPTY_FEED: QuestionFeed = { questions: [], topics: [], nextOffset: null };
function errorText(error: unknown) {
  if (error instanceof StudentApiError && error.code === "ANSWER_ALREADY_SUBMITTED") return "你已送出這題的回答。請重新整理後查看。";
  if (error instanceof StudentApiError && error.code === "QUESTION_CONFLICT") return "原本的提問可能已儲存。請先到「我的提問」確認。";
  return "這次操作未完成，請稍後再試。";
}

function QuestionComposer({ onCancel, onCreated }: { onCancel: () => void; onCreated: () => void }) {
  const requestId = useRef<string | null>(null);
  const [title, setTitle] = useState("");
  const [detail, setDetail] = useState("");
  const [topic, setTopic] = useState("");
  const [visibility, setVisibility] = useState<CreateQuestionInput["visibility"]>("private");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function save() {
    if (busy || !title.trim()) return;
    setBusy(true);
    setError("");
    try {
      requestId.current ??= crypto.randomUUID();
      await studentClient.createQuestion({ id: requestId.current, title, detail, topic, visibility });
      onCreated();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="question-editor" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <fieldset disabled={busy}>
        <legend>提出問題</legend>
        <label>題目<input autoFocus required maxLength={200} value={title} onChange={(event) => setTitle(event.target.value)} /></label>
        <label>背景（選填）<textarea rows={3} maxLength={5000} value={detail} onChange={(event) => setDetail(event.target.value)} /></label>
        <label>主題（選填）<input maxLength={24} value={topic} onChange={(event) => setTopic(event.target.value)} /></label>
        <fieldset className="question-visibility">
          <legend>誰可以看到</legend>
          <label><input type="radio" name="visibility" checked={visibility === "private"} onChange={() => setVisibility("private")} /> 僅自己可見</label>
          <label><input type="radio" name="visibility" checked={visibility === "community"} onChange={() => setVisibility("community")} /> 公開給已登入的學員</label>
        </fieldset>
        {error ? <p role="alert" className="error-text">{error}</p> : null}
        <div className="question-actions">
          <button type="submit" className="question-primary" disabled={!title.trim()}>{visibility === "community" ? "公開提問" : "儲存私人提問"}</button>
          <button type="button" onClick={onCancel}>取消</button>
        </div>
      </fieldset>
    </form>
  );
}

function QuestionCard({ question, onSaved }: { question: StudentQuestion; onSaved: (published: boolean) => void }) {
  const [editing, setEditing] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [content, setContent] = useState(question.draft?.content ?? "");
  const [source, setSource] = useState<QuestionAnswer["source"]>(question.draft?.source ?? "manual");
  const [answers, setAnswers] = useState<QuestionAnswer[] | null>(null);
  const [answerOffset, setAnswerOffset] = useState<number | null>(null);
  const [savedNotes, setSavedNotes] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try { await action(); }
    catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  }

  function save(publish: boolean) {
    if (!content.trim()) return;
    void run(async () => {
      await studentClient.saveQuestionAnswer(question.id, { content, source, publish });
      setEditing(false);
      setAiOpen(false);
      onSaved(publish);
    });
  }

  function loadAnswers(offset: number) {
    void run(async () => {
      const result = await studentClient.listQuestionAnswers(question.id, offset);
      setAnswers((current) => offset ? [...(current ?? []), ...result.answers] : result.answers);
      setAnswerOffset(result.nextOffset);
    });
  }

  return (
    <li className="student-notes-item question-card" id={`question-${question.id}`}>
      <h3>{question.title}</h3>
      <div className="question-meta">
        <span>{question.visibility === "community" ? "學員公開" : "私人"}</span>
        {question.topic ? <span>#{question.topic}</span> : null}
        <span>{question.answerCount ? `${question.answerCount} 則回答` : "尚無回答"}</span>
        {question.draft ? <span>有回答草稿</span> : null}
      </div>
      {question.detail ? <MarkdownFallback source={question.detail} literalText /> : null}
      <div className="question-actions">
        {!question.answered && !editing ? (
          <button type="button" className="question-primary" onClick={() => setEditing(true)}>
            {question.draft ? "繼續作答" : "回答"}
          </button>
        ) : null}
        {question.answerCount > 0 ? (
          <button type="button" disabled={busy} aria-expanded={answers !== null}
            onClick={() => answers === null ? loadAnswers(0) : setAnswers(null)}>
            {answers === null ? "查看回答" : "收合回答"}
          </button>
        ) : null}
      </div>
      {editing ? (
        <form className="question-editor" onSubmit={(event) => { event.preventDefault(); save(true); }}>
          <label>你的回答
            <textarea autoFocus required rows={5} maxLength={20000} disabled={busy} value={content}
              onChange={(event) => setContent(event.target.value)} />
          </label>
          {source !== "manual" ? <p className="muted">來源標示：{SOURCES[source]}</p> : null}
          <div className="question-actions">
            <button type="submit" className="question-primary" disabled={busy || !content.trim()}>
              {question.visibility === "community" ? "公開送出回答" : "送出私人回答"}
            </button>
            <button type="button" disabled={busy || !content.trim()} onClick={() => save(false)}>存草稿</button>
            <button type="button" aria-expanded={aiOpen} onClick={() => setAiOpen((open) => !open)}>請 AI 協助</button>
            <button type="button" disabled={busy} onClick={() => { setEditing(false); setAiOpen(false); }}>收合編輯</button>
          </div>
        </form>
      ) : null}
      {editing && aiOpen ? (
        <StudentAiAssistant prefill={{ text: [question.title, question.detail].filter(Boolean).join("\n\n").slice(0, 2000), nonce: 0 }} onClose={() => setAiOpen(false)}
          onUseAnswer={(text, aiSource) => {
            if (content.trim() && !window.confirm("要用 AI 回覆取代目前編輯中的文字嗎？")) return;
            setContent(text.slice(0, 20000));
            setSource(aiSource);
            setAiOpen(false);
          }} />
      ) : null}
      {answers ? (
        <ul className="question-answer-list" aria-label="回答">
          {answers.map((answer) => (
            <li key={answer.id}>
              <p className="question-meta">{answer.mine ? "我的回答 · " : ""}{SOURCES[answer.source]}</p>
              <MarkdownFallback source={answer.content} literalText />
              <div className="question-actions">
                {savedNotes.includes(answer.id) ? <Link to="/notes">已存入我的筆記</Link> : (
                  <button type="button" disabled={busy} onClick={() => void run(async () => {
                    await studentClient.saveQuestionToNotes(question.id, answer.id);
                    setSavedNotes((previous) => [...previous, answer.id]);
                  })}>存為筆記</button>
                )}
              </div>
            </li>
          ))}
          {answerOffset !== null ? (
            <li className="question-actions"><button type="button" disabled={busy} onClick={() => loadAnswers(answerOffset)}>更多回答</button></li>
          ) : null}
        </ul>
      ) : null}
      {error ? <p role="alert" className="error-text">{error}</p> : null}
    </li>
  );
}

export function StudentQuestionsPage() {
  const [params, setParams] = useSearchParams();
  const rawView = params.get("view");
  const view: QuestionView = rawView === "answered" || rawView === "mine" || rawView === "drafts" ? rawView : "pending";
  const topic = params.get("topic") ?? "";
  const [feed, setFeed] = useState(EMPTY_FEED);
  const [loading, setLoading] = useState(true);
  const [composing, setComposing] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [revision, refresh] = useState(0);
  const activeRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    activeRequest.current = controller;
    setLoading(true);
    setError("");
    void studentClient.listQuestions(view, topic, 0, controller.signal)
      .then((result) => { if (!controller.signal.aborted) setFeed(result); })
      .catch((failure) => { if (!controller.signal.aborted) setError(errorText(failure)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [view, topic, revision]);

  function changeFilters(nextView: QuestionView, nextTopic: string) {
    const next = new URLSearchParams();
    if (nextView !== "pending") next.set("view", nextView);
    if (nextTopic) next.set("topic", nextTopic);
    setParams(next);
  }

  async function loadMore() {
    const signal = activeRequest.current?.signal;
    if (!signal || loading || feed.nextOffset === null) return;
    setLoading(true);
    setError("");
    try {
      const result = await studentClient.listQuestions(view, topic, feed.nextOffset, signal);
      if (!signal.aborted) setFeed((previous) => ({
        ...result, questions: [...previous.questions, ...result.questions.filter((q) => !previous.questions.some((old) => old.id === q.id))]
      }));
    } catch (failure) {
      if (!signal.aborted) setError(errorText(failure));
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }

  return (
    <section className="student-notes-page student-questions" aria-labelledby="question-page-heading">
      <aside className="student-notes-sidebar">
        <h3 id="question-views-heading">問答分類</h3>
        <div className="student-notes-types" role="group" aria-labelledby="question-views-heading">
          {(Object.keys(VIEWS) as QuestionView[]).map((key) => (
            <button key={key} type="button" aria-pressed={view === key} onClick={() => changeFilters(key, topic)}>{VIEWS[key]}</button>
          ))}
        </div>
      </aside>
      <aside className="student-notes-topics">
        <h3 id="question-topics-heading">題目主題</h3>
        <div className="student-notes-tags" role="group" aria-labelledby="question-topics-heading">
          {["", ...feed.topics].map((tag) => (
            <button key={tag} type="button" className={`student-notes-tag-chip${topic === tag ? " active" : ""}`}
              aria-pressed={topic === tag} onClick={() => changeFilters(view, tag)}>{tag || "全部主題"}</button>
          ))}
        </div>
      </aside>
      <div className="student-notes-feed">
        <header className="student-notes-feed-header question-feed-header">
          <div><h2 id="question-page-heading">學習問答</h2><p className="muted">{VIEWS[view]}</p></div>
          <button type="button" className="question-primary" aria-expanded={composing} onClick={() => setComposing((open) => !open)}>提問</button>
        </header>
        {composing ? <QuestionComposer onCancel={() => setComposing(false)} onCreated={() => {
          setComposing(false);
          setNotice("提問已儲存。");
          changeFilters("mine", "");
          refresh((value) => value + 1);
        }} /> : null}
        {notice ? <p className="student-notes-saved" role="status">{notice}</p> : null}
        {error ? <p className="student-notes-error error-text" role="alert">{error} <button type="button" onClick={() => refresh((value) => value + 1)}>重試</button></p> : null}
        {loading ? <p className="question-feed-status muted" role="status">載入中…</p> : null}
        {!loading && !error && !feed.questions.length ? (
          <div className="question-feed-status">
            <p className="muted">{topic ? `「${topic}」目前沒有${VIEWS[view]}的題目。` : EMPTY_MESSAGES[view]}</p>
            <div className="question-actions">
              {topic ? <button type="button" onClick={() => changeFilters(view, "")}>清除主題篩選</button>
                : view === "answered" || view === "drafts"
                  ? <button type="button" onClick={() => changeFilters("pending", "")}>查看待回答題目</button>
                  : !composing && <button type="button" onClick={() => setComposing(true)}>提出第一個問題</button>}
            </div>
          </div>
        ) : null}
        <ul className="student-notes-list" aria-label={VIEWS[view]}>
          {feed.questions.map((question) => <QuestionCard key={question.id} question={question} onSaved={(published) => {
            setNotice(published ? "回答已送出。" : "回答草稿已儲存。");
            if (published) changeFilters("answered", topic);
            refresh((value) => value + 1);
          }} />)}
        </ul>
        {feed.nextOffset !== null ? <div className="question-feed-status question-actions">
          <button type="button" disabled={loading} onClick={() => void loadMore()}>更多題目</button>
        </div> : null}
      </div>
    </section>
  );
}
