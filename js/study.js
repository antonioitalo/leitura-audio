import { escapeHTML as e } from './utils.js';
import { chapterLabel } from './notebooklm-catalog.js';

function normalizeAnswer(str = '') {
  return String(str)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function formatRemNoteText(book, study) {
  const lines = [];
  lines.push(`${book.title}`);
  lines.push(`  ${chapterLabel(study)}`);
  for (const card of study.flashcards || []) {
    lines.push(`    ${card.front} >> ${card.back}`);
  }
  return lines.join('\n');
}

export function renderStudyView({ book, study, activeTab = 'guia', completed = false, savedScore = null, quizState, icon, hasText = false }) {
  if (!study) {
    return `<div class="empty-state"><p>Material de estudo indisponível.</p></div>`;
  }
  const questions = study.quiz?.questions || [];
  const cards = study.flashcards || [];

  const header = `
    <div class="study-head">
      <div class="study-head-top">
        <div class="study-head-text">
          <h2>${e(chapterLabel(study))}</h2>
          ${study.part ? `<p class="study-part">${e(study.part)}</p>` : ''}
        </div>
      </div>
      <div class="study-head-actions">
        <button class="button ${completed ? 'secondary' : ''}" data-act="toggle-chapter-done" data-book-id="${e(book.id)}" data-chapter="${e(study.chapterCode)}">
          ${icon('check')} ${completed ? 'Concluído' : 'Concluir'}
        </button>
        ${hasText ? `<button class="button outline" data-act="open-reader" data-book-id="${e(book.id)}" data-chapter="${e(study.chapterCode)}">${icon('book-open')} Ler</button>` : ''}
        ${savedScore ? `<span class="score-badge">Quiz ${savedScore.score}/${savedScore.total}</span>` : ''}
      </div>
    </div>
    <div class="study-tabs" role="tablist">
      <button role="tab" aria-selected="${activeTab === 'guia'}" class="${activeTab === 'guia' ? 'active' : ''}" data-act="study-tab" data-value="guia">Guia</button>
      <button role="tab" aria-selected="${activeTab === 'quiz'}" class="${activeTab === 'quiz' ? 'active' : ''}" data-act="study-tab" data-value="quiz">Quiz ${questions.length}</button>
      <button role="tab" aria-selected="${activeTab === 'cartoes'}" class="${activeTab === 'cartoes' ? 'active' : ''}" data-act="study-tab" data-value="cartoes">Cartões ${cards.length}</button>
    </div>
  `;

  if (activeTab === 'guia') {
    return header + `
      <div class="study-body">
        ${study.preQuestions?.length ? `
          <section class="study-section">
            <h3>Antes de ler</h3>
            <ol class="study-questions">
              ${study.preQuestions.map(q => `<li>${e(q)}</li>`).join('')}
            </ol>
          </section>` : ''}
        ${study.takeaways?.length ? `
          <section class="study-section">
            <h3>Essenciais</h3>
            <ul class="study-list">
              ${study.takeaways.map(t => `<li>${e(t)}</li>`).join('')}
            </ul>
          </section>` : ''}
        ${study.counterpoint ? `
          <section class="study-section study-counterpoint">
            <h3>Contraponto</h3>
            <p>${e(study.counterpoint)}</p>
          </section>` : ''}
        ${study.coreConcepts?.length ? `
          <section class="study-section">
            <h3>Conceitos</h3>
            <div class="study-chips">
              ${study.coreConcepts.map(c => `<span class="chip">${e(c)}</span>`).join('')}
            </div>
          </section>` : ''}
        ${questions.length ? `<div class="quiz-actions"><button class="button" data-act="study-tab" data-value="quiz">Iniciar quiz</button></div>` : ''}
      </div>
    `;
  }

  if (activeTab === 'cartoes') {
    return header + `
      <div class="study-body">
        <div class="cards-toolbar">
          <span class="cards-meta">${cards.length} cartões</span>
          <button class="button outline" data-act="copy-remnote" data-book-id="${e(book.id)}" data-chapter="${e(study.chapterCode)}">
            ${icon('copy')} RemNote
          </button>
        </div>
        <div class="flashcard-list">
          ${cards.map((card, i) => `
            <details class="flashcard">
              <summary>
                <span class="fc-num">${String(i + 1).padStart(2, '0')}</span>
                <span class="fc-front">${e(card.front)}</span>
                <span class="fc-chevron">${icon('chevron-right')}</span>
              </summary>
              <div class="fc-back">${e(card.back)}</div>
            </details>
          `).join('')}
        </div>
      </div>
    `;
  }

  return header + renderQuizBody(questions, quizState, book.id, study.chapterCode, completed, icon);
}

function renderQuizBody(questions, state, bookId, chapterCode, completed, icon) {
  if (!questions.length) return `<div class="study-body"><p>Nenhuma questão disponível.</p></div>`;

  const idx = state.index || 0;
  if (idx >= questions.length) {
    const score = state.score || 0;
    const pct = Math.round((score / questions.length) * 100);
    return `
      <div class="study-body quiz-summary">
        <h3>Resultado</h3>
        <p class="quiz-score-big">${score} / ${questions.length} <span>(${pct}%)</span></p>
        <div class="quiz-actions">
          <button class="button outline" data-act="quiz-restart">Refazer</button>
          <button class="button ${completed ? 'secondary' : ''}" data-act="toggle-chapter-done" data-book-id="${e(bookId)}" data-chapter="${e(chapterCode)}" data-force-done="1">
            ${icon('check')} ${completed ? 'Concluído' : 'Concluir'}
          </button>
        </div>
      </div>
    `;
  }

  const q = questions[idx];
  const answered = state.answered === true;
  const selected = state.selected || [];
  const typeLabel = {
    multiple_choice: 'Escolha única',
    multiple_select: 'Múltipla seleção',
    fill_in_the_blank: 'Complete',
    short_answer: 'Aberta',
  }[q.type] || 'Questão';

  let interaction = '';
  let knownType = true;

  if (q.type === 'multiple_choice') {
    interaction = `<div class="quiz-options">
      ${(q.answerOptions || []).map((opt, i) => {
        const isPicked = selected.includes(i);
        let cls = 'quiz-opt';
        if (answered) {
          if (opt.isCorrect) cls += ' is-correct';
          else if (isPicked) cls += ' is-wrong';
        }
        return `<button class="${cls}" data-act="quiz-pick" data-index="${i}" ${answered ? 'disabled' : ''}>
          <span class="opt-letter">${String.fromCharCode(65 + i)}</span>
          <span class="opt-text">${e(opt.text)}${answered && (opt.isCorrect || isPicked) && opt.rationale ? `<small class="opt-rationale">${e(opt.rationale)}</small>` : ''}</span>
        </button>`;
      }).join('')}
    </div>`;
  } else if (q.type === 'multiple_select') {
    interaction = `<div class="quiz-options">
      ${(q.answerOptions || []).map((opt, i) => {
        const isPicked = selected.includes(i);
        let cls = `quiz-opt${isPicked ? ' is-selected' : ''}`;
        if (answered) {
          if (opt.isCorrect) cls += ' is-correct';
          else if (isPicked) cls += ' is-wrong';
        }
        return `<button class="${cls}" data-act="quiz-toggle-multi" data-index="${i}" ${answered ? 'disabled' : ''}>
          <span class="opt-check">${isPicked ? icon('check') : ''}</span>
          <span class="opt-text">${e(opt.text)}${answered && opt.rationale ? `<small class="opt-rationale">${e(opt.rationale)}</small>` : ''}</span>
        </button>`;
      }).join('')}
    </div>
    ${!answered ? `<div class="quiz-actions"><button class="button" data-act="quiz-check-multi" ${selected.length ? '' : 'disabled'}>Verificar</button></div>` : ''}`;
  } else if (q.type === 'fill_in_the_blank') {
    const val = state.textAnswer || '';
    const isCorrect = answered && checkBlankAnswer(q, val);
    interaction = `
      <form id="quiz-blank-form" class="quiz-text-form">
        <input id="quiz-blank-input" type="text" name="answer" value="${e(val)}" required placeholder="Digite o termo" autocomplete="off" ${answered ? 'disabled' : ''}>
        ${!answered ? `<div class="quiz-actions"><button type="submit" class="button">Verificar</button></div>` : ''}
      </form>
      ${answered ? `<div class="quiz-feedback ${isCorrect ? 'ok' : 'fail'}">
        <strong>${isCorrect ? 'Correto' : `Resposta: ${e(q.bestAnswer)}`}</strong>
        ${q.rationale ? `<p>${e(q.rationale)}</p>` : ''}
      </div>` : ''}
    `;
  } else if (q.type === 'short_answer') {
    const val = state.textAnswer || '';
    const grading = q.grading || {};
    interaction = `
      <div class="quiz-short-wrap">
        <textarea id="quiz-short-input" rows="4" placeholder="Escreva sua resposta" ${answered ? 'disabled' : ''}>${e(val)}</textarea>
        ${!answered ? `<div class="quiz-actions"><button class="button" data-act="quiz-reveal-short">Ver modelo</button></div>` : `
          <div class="quiz-feedback ok">
            <strong>Modelo</strong>
            <p>${e(grading.modelAnswer || '')}</p>
            ${grading.requiredAttributes?.length ? `<ul class="study-list">${grading.requiredAttributes.map(a => `<li>${e(a)}</li>`).join('')}</ul>` : ''}
          </div>
          ${state.selfGraded == null ? `<div class="quiz-actions">
            <button class="button secondary" data-act="quiz-self-grade" data-value="1">Acertei</button>
            <button class="button outline" data-act="quiz-self-grade" data-value="0">Revisar</button>
          </div>` : ''}
        `}
      </div>
    `;
  } else {
    knownType = false;
  }

  const canAdvance = !knownType || (answered && (q.type !== 'short_answer' || state.selfGraded != null));

  return `
    <div class="study-body">
      <div class="quiz-progress">
        <span>${idx + 1} / ${questions.length}</span>
        <span>${e(typeLabel)}</span>
      </div>
      <div class="progress-line"><span style="width:${Math.round(((idx + (canAdvance ? 1 : 0)) / questions.length) * 100)}%"></span></div>
      <p class="quiz-question">${e(q.question)}</p>
      ${q.hint && !answered ? `<details class="quiz-hint"><summary>Dica</summary><p>${e(q.hint)}</p></details>` : ''}
      ${interaction}
      ${canAdvance ? `<div class="quiz-actions"><button class="button" data-act="quiz-next">${idx + 1 < questions.length ? 'Próxima' : 'Resultado'}</button></div>` : ''}
    </div>
  `;
}

export function checkBlankAnswer(q, input) {
  const norm = normalizeAnswer(input);
  if (!norm) return false;
  const accepted = [q.bestAnswer, ...(q.acceptableAnswers || [])].map(normalizeAnswer).filter(Boolean);
  return accepted.includes(norm);
}
