import { escapeHTML as e } from './utils.js';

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
  lines.push(`  Cap ${String(study.number).padStart(2, '0')}: ${study.title}`);
  for (const card of study.flashcards || []) {
    lines.push(`    ${card.front} >> ${card.back}`);
  }
  return lines.join('\n');
}

export function renderStudyView({ book, study, activeTab = 'guia', completed = false, quizState, icon }) {
  if (!study) {
    return `<div class="study-empty"><p>Material de estudo indisponível para este capítulo.</p></div>`;
  }
  const questions = study.quiz?.questions || [];
  const cards = study.flashcards || [];

  const header = `
    <div class="study-head">
      <div class="study-head-text">
        <h3>Cap ${String(study.number).padStart(2, '0')}: ${e(study.title)}</h3>
        ${study.part ? `<p class="study-part">${e(study.part)}</p>` : ''}
      </div>
      <button class="button ${completed ? 'secondary' : ''}" data-act="toggle-chapter-done" data-book-id="${e(book.id)}" data-chapter="${e(study.chapterCode)}">
        ${icon('check')} ${completed ? 'Concluído' : 'Concluir capítulo'}
      </button>
    </div>
    <div class="study-tabs" role="tablist">
      <button role="tab" aria-selected="${activeTab === 'guia'}" class="${activeTab === 'guia' ? 'active' : ''}" data-act="study-tab" data-value="guia">Guia</button>
      <button role="tab" aria-selected="${activeTab === 'quiz'}" class="${activeTab === 'quiz' ? 'active' : ''}" data-act="study-tab" data-value="quiz">Quiz (${questions.length})</button>
      <button role="tab" aria-selected="${activeTab === 'cartoes'}" class="${activeTab === 'cartoes' ? 'active' : ''}" data-act="study-tab" data-value="cartoes">Cartões (${cards.length})</button>
    </div>
  `;

  if (activeTab === 'guia') {
    return header + `
      <div class="study-body">
        ${study.preQuestions?.length ? `
          <section class="study-section">
            <h4>Pré-ativação</h4>
            <ol class="study-questions">
              ${study.preQuestions.map(q => `<li>${e(q)}</li>`).join('')}
            </ol>
          </section>` : ''}
        ${study.takeaways?.length ? `
          <section class="study-section">
            <h4>Pontos essenciais</h4>
            <ul class="study-list">
              ${study.takeaways.map(t => `<li>${e(t)}</li>`).join('')}
            </ul>
          </section>` : ''}
        ${study.counterpoint ? `
          <section class="study-section study-counterpoint">
            <h4>Contraponto</h4>
            <p>${e(study.counterpoint)}</p>
          </section>` : ''}
        ${study.coreConcepts?.length ? `
          <section class="study-section">
            <h4>Conceitos</h4>
            <div class="study-chips">
              ${study.coreConcepts.map(c => `<span class="chip">${e(c)}</span>`).join('')}
            </div>
          </section>` : ''}
      </div>
    `;
  }

  if (activeTab === 'cartoes') {
    return header + `
      <div class="study-body">
        <div class="cards-toolbar">
          <span class="cards-meta">${cards.length} cartões</span>
          <button class="button outline" data-act="copy-remnote" data-book-id="${e(book.id)}" data-chapter="${e(study.chapterCode)}">
            ${icon('copy')} Copiar RemNote
          </button>
        </div>
        <div class="flashcard-list">
          ${cards.map((card, i) => `
            <details class="flashcard">
              <summary>
                <span class="fc-num">${String(i + 1).padStart(2, '0')}</span>
                <span class="fc-front">${e(card.front)}</span>
              </summary>
              <div class="fc-back">${e(card.back)}</div>
            </details>
          `).join('')}
        </div>
      </div>
    `;
  }

  // Quiz tab
  return header + renderQuizBody(questions, quizState, book.id, study.chapterCode);
}

function renderQuizBody(questions, state, bookId, chapterCode) {
  if (!questions.length) return `<div class="study-body"><p>Nenhuma questão disponível.</p></div>`;

  const idx = state.index || 0;
  if (idx >= questions.length) {
    const score = state.score || 0;
    const pct = Math.round((score / questions.length) * 100);
    return `
      <div class="study-body quiz-summary">
        <h4>Resultado</h4>
        <p class="quiz-score-big">${score} de ${questions.length} <span>(${pct}%)</span></p>
        <div class="quiz-actions">
          <button class="button outline" data-act="quiz-restart">Refazer quiz</button>
          <button class="button" data-act="toggle-chapter-done" data-book-id="${e(bookId)}" data-chapter="${e(chapterCode)}" data-force-done="1">Concluir capítulo</button>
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
    short_answer: 'Resposta aberta',
  }[q.type] || 'Questão';

  let interaction = '';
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
          <span class="opt-check">${isPicked ? '✓' : ''}</span>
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
        <input type="text" name="answer" value="${e(val)}" placeholder="Digite o termo" autocomplete="off" ${answered ? 'disabled' : ''}>
        ${!answered ? `<button type="submit" class="button">Verificar</button>` : ''}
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
        <textarea id="quiz-short-input" rows="4" placeholder="Escreva sua resposta com suas palavras" ${answered ? 'disabled' : ''}>${e(val)}</textarea>
        ${!answered ? `<div class="quiz-actions"><button class="button" data-act="quiz-reveal-short">Revelar modelo</button></div>` : `
          <div class="quiz-feedback ok">
            <strong>Resposta-modelo</strong>
            <p>${e(grading.modelAnswer || '')}</p>
            ${grading.requiredAttributes?.length ? `<ul class="study-list">${grading.requiredAttributes.map(a => `<li>${e(a)}</li>`).join('')}</ul>` : ''}
          </div>
          ${state.selfGraded == null ? `<div class="quiz-actions">
            <button class="button secondary" data-act="quiz-self-grade" data-value="1">Acertei</button>
            <button class="button outline" data-act="quiz-self-grade" data-value="0">Preciso revisar</button>
          </div>` : ''}
        `}
      </div>
    `;
  }

  const canAdvance = answered && (q.type !== 'short_answer' || state.selfGraded != null);

  return `
    <div class="study-body quiz-card">
      <div class="quiz-progress">
        <span>Questão ${idx + 1} de ${questions.length}</span>
        <span>${e(typeLabel)}</span>
      </div>
      <div class="progress-line"><span style="width:${Math.round(((idx + (canAdvance ? 1 : 0)) / questions.length) * 100)}%"></span></div>
      <p class="quiz-question">${e(q.question)}</p>
      ${q.hint && !answered ? `<details class="quiz-hint"><summary>Dica</summary><p>${e(q.hint)}</p></details>` : ''}
      ${interaction}
      ${canAdvance ? `<div class="quiz-actions"><button class="button" data-act="quiz-next">${idx + 1 < questions.length ? 'Próxima' : 'Ver resultado'}</button></div>` : ''}
    </div>
  `;
}

export function checkBlankAnswer(q, input) {
  const norm = normalizeAnswer(input);
  if (!norm) return false;
  const accepted = [q.bestAnswer, ...(q.acceptableAnswers || [])].map(normalizeAnswer).filter(Boolean);
  return accepted.includes(norm);
}
