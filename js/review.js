import { fsrs, createEmptyCard, Rating } from './vendor/ts-fsrs.mjs';
import { escapeHTML as e } from './utils.js';
import { chapterShortLabel } from './notebooklm-catalog.js';

const scheduler = fsrs({ enable_fuzz: false, enable_short_term: false, maximum_interval: 365 });

export function toFsrsCard(saved, now = new Date()) {
  if (!saved) return createEmptyCard(now);
  return {
    due: new Date(saved.due || now),
    stability: Number(saved.stability) || 0,
    difficulty: Number(saved.difficulty) || 0,
    elapsed_days: Number(saved.elapsed_days) || 0,
    scheduled_days: Number(saved.scheduled_days) || 0,
    learning_steps: Number(saved.learning_steps) || 0,
    reps: Number(saved.reps) || 0,
    lapses: Number(saved.lapses) || 0,
    state: Number(saved.state) || 0,
    last_review: saved.last_review ? new Date(saved.last_review) : undefined,
  };
}

export function serializeFsrsCard(card) {
  return {
    due: card.due instanceof Date ? card.due.toISOString() : String(card.due),
    stability: Math.round((card.stability || 0) * 1000) / 1000,
    difficulty: Math.round((card.difficulty || 0) * 1000) / 1000,
    elapsed_days: card.elapsed_days || 0,
    scheduled_days: card.scheduled_days || 0,
    learning_steps: card.learning_steps || 0,
    reps: card.reps || 0,
    lapses: card.lapses || 0,
    state: card.state || 0,
    last_review: card.last_review instanceof Date ? card.last_review.toISOString() : new Date().toISOString(),
  };
}

export function isCardDue(saved, now = new Date()) {
  if (!saved?.due) return true;
  return new Date(saved.due).getTime() <= now.getTime();
}

export function formatInterval(targetDate, now = new Date()) {
  const diffMs = Math.max(0, new Date(targetDate).getTime() - now.getTime());
  const mins = Math.round(diffMs / 60000);
  if (mins < 60) return `${Math.max(1, mins)} min`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h`;
  const days = Math.round(hours / 24);
  if (days === 1) return '1 dia';
  if (days < 30) return `${days} dias`;
  const months = Math.round(days / 30);
  return months === 1 ? '1 mês' : `${months} meses`;
}

export function previewIntervals(saved, now = new Date()) {
  const card = toFsrsCard(saved, now);
  const outcomes = scheduler.repeat(card, now);
  return {
    again: formatInterval(outcomes[Rating.Again].card.due, now),
    good: formatInterval(outcomes[Rating.Good].card.due, now),
  };
}

export function gradeCard(saved, remembered, now = new Date()) {
  const card = toFsrsCard(saved, now);
  const rating = remembered ? Rating.Good : Rating.Again;
  const next = scheduler.repeat(card, now)[rating].card;
  return serializeFsrsCard(next);
}

export function formatCardsForRemNote(cards = []) {
  const lines = [];
  for (const c of cards) {
    if (c.type === 'remnote') {
      lines.push(`- ${c.front} >> ${c.back}`);
      if (c.detail) lines.push(`  - ${c.detail} #[[Extra Card Detail]]`);
    } else {
      const origin = c.bookTitle ? `Trecho literal de ${c.bookTitle}` : 'Trecho literal';
      lines.push(`- ${origin}: ${c.quote} >> ${c.context || c.section || 'Passagem marcada'}`);
    }
  }
  return lines.join('\n');
}

export function renderReviewDeck({ cards, dueCards, mode = 'due', index = 0, revealed = false, fsrsMap = {}, reviewedToday = 0, icon }) {
  const pool = mode === 'due' ? dueCards : cards;
  const toolbar = `
    <div class="review-bar">
      <div class="review-switch" role="tablist">
        <button role="tab" aria-selected="${mode === 'due'}" class="${mode === 'due' ? 'active' : ''}" data-act="review-mode" data-value="due">Hoje ${dueCards.length}</button>
        <button role="tab" aria-selected="${mode === 'all'}" class="${mode === 'all' ? 'active' : ''}" data-act="review-mode" data-value="all">Todos ${cards.length}</button>
      </div>
      ${cards.length ? `<button class="icon-button" data-act="copy-remnote" aria-label="Copiar para RemNote" title="Copiar RemNote">${icon('copy')}</button>` : ''}
    </div>
  `;

  if (!cards.length) {
    return toolbar + `<div class="empty-state">${icon('review')}<h2>Sem cartões</h2><p>Os cartões aparecem conforme os capítulos são adicionados ou quando você cria cards no leitor.</p></div>`;
  }

  if (!pool.length || index >= pool.length) {
    return toolbar + `
      <div class="review-done">
        <div class="review-done-icon">${icon('check')}</div>
        <h2>Revisão em dia</h2>
        <p>${reviewedToday > 0 ? `${reviewedToday} ${reviewedToday === 1 ? 'cartão revisado' : 'cartões revisados'} hoje.` : 'Nenhum cartão pendente agora.'}</p>
        ${mode === 'due' && cards.length ? `<button class="button secondary" data-act="review-mode" data-value="all">Rever todos (${cards.length})</button>` : `<button class="button secondary" data-act="review-restart">Recomeçar</button>`}
      </div>
    `;
  }

  const card = pool[index];
  const saved = fsrsMap[card.id] || null;
  const intervals = previewIntervals(saved);
  const chTag = card.chapterCode ? chapterShortLabel({ code: card.chapterCode, number: card.chapterNumber }) : '';
  const meta = [card.bookTitle, chTag, card.section].filter(Boolean).join(' · ');
  const isPassage = card.type === 'passage';

  const cardBody = isPassage
    ? `
      <p class="rc-type">Trecho literal</p>
      <blockquote class="rc-passage">${e(card.quote)}</blockquote>
      ${card.context ? `<details class="rc-detail"><summary>Contexto</summary><p>${e(card.context)}</p></details>` : ''}
    `
    : `
      <p class="rc-type">Cartão</p>
      <p class="rc-front">${e(card.front)}</p>
      ${revealed ? `
        <div class="rc-divider"></div>
        <p class="rc-back">${e(card.back)}</p>
        ${card.detail ? `<p class="rc-extra">${e(card.detail)}</p>` : ''}
      ` : ''}
    `;

  const showRating = isPassage || revealed;

  const navControls = mode === 'all' && pool.length > 1
    ? `
      <div class="review-counter-row">
        <div class="review-nav">
          <button class="icon-button" data-act="review-step" data-value="-1" aria-label="Cartão anterior" ${index <= 0 ? 'disabled' : ''}>${icon('chevron-left')}</button>
          <button class="icon-button" data-act="review-step" data-value="1" aria-label="Próximo cartão" ${index >= pool.length - 1 ? 'disabled' : ''}>${icon('chevron-right')}</button>
        </div>
        <span class="review-counter">${index + 1} / ${pool.length}</span>
      </div>
    `
    : `<div class="review-counter">${index + 1} / ${pool.length}</div>`;

  return toolbar + `
    ${navControls}
    <article class="review-card">
      <div class="rc-meta">
        <span>${e(meta)}</span>
        ${card.blockIndex != null ? `<button class="rc-jump" data-act="open-reader-block" data-book-id="${e(card.bookId)}" data-chapter="${e(card.chapterCode)}" data-block="${card.blockIndex}">${icon('book-open')} Texto</button>` : ''}
      </div>
      <div class="rc-content">${cardBody}</div>
    </article>
    <div class="review-actions">
      ${showRating ? `
        <button class="button outline review-btn-again" data-act="review-grade" data-card-id="${e(card.id)}" data-value="0">
          <span>Rever</span><small>${e(intervals.again)}</small>
        </button>
        <button class="button review-btn-good" data-act="review-grade" data-card-id="${e(card.id)}" data-value="1">
          <span>Lembrei</span><small>${e(intervals.good)}</small>
        </button>
      ` : `
        <button class="button review-btn-reveal" data-act="review-reveal">Mostrar resposta</button>
      `}
    </div>
  `;
}
