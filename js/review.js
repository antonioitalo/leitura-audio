import { fsrs, createEmptyCard, Rating } from './vendor/ts-fsrs.mjs';
import { escapeHTML as e } from './utils.js';
import { chapterShortLabel } from './notebooklm-catalog.js';
import { renderLiveMapHTML } from './live-map.js';

const scheduler = fsrs({ enable_fuzz: false, enable_short_term: false, maximum_interval: 365 });

const FORMAT_LABELS = {
  'map-tap': 'Mapa interativo',
  'map-identify': 'Geografia',
  'live-map-recall': 'Geografia',
  'image-identify': 'Reconhecimento visual',
  'visual-recall': 'Reconhecimento visual',
  'chart-identify': 'Leitura de gráfico',
  'person-portrait': 'Pessoa · Retrato',
  'person-deed': 'Pessoa · Feitos',
  'person-who': 'Pessoa · Biografia',
  cloze: 'Lacuna',
  timeline: 'Data histórica',
  object: 'Objeto',
  book: 'Obra',
  place: 'Local histórico',
  scenario: 'Aplicação',
  passage: 'Trecho literal',
  qa: 'Cartão',
};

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
  const dueTs = new Date(saved.due).getTime();
  if (!Number.isFinite(dueTs)) return true;
  return dueTs <= now.getTime();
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

// Exact Web Mercator projection from (lat, lon) onto stitched regional tile bounds
export function projectLatLon(lat, lon, mapDef) {
  if (!mapDef?.bounds) return { left: 50, top: 50 };
  const n = 2 ** (mapDef.zoom || 6);
  const x = ((lon + 180) / 360) * n;
  const latRad = (lat * Math.PI) / 180;
  const y = ((1 - Math.asinh(Math.tan(latRad)) / Math.PI) / 2) * n;
  const { xMin, xMax, yMin, yMax } = mapDef.bounds;
  const left = Math.max(4, Math.min(96, ((x - xMin) / (xMax - xMin)) * 100));
  const top = Math.max(6, Math.min(94, ((y - yMin) / (yMax - yMin)) * 100));
  return { left: Math.round(left * 100) / 100, top: Math.round(top * 100) / 100 };
}

// Rotate through different drills for the same concept across FSRS reps (never repetitive)
export function pickConceptDrill(concept, savedFsrs) {
  const drills = concept?.drills || [];
  if (!drills.length) return null;
  const reps = Number(savedFsrs?.reps) || 0;
  return drills[reps % drills.length];
}

function deterministicShuffle(items, seedStr) {
  let seed = 2166136261;
  for (let i = 0; i < seedStr.length; i++) {
    seed ^= seedStr.charCodeAt(i);
    seed = Math.imul(seed, 16777619);
  }
  const arr = items.map((item, origIndex) => ({ item, origIndex }));
  for (let i = arr.length - 1; i > 0; i--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const j = seed % (i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function renderOptionsGrid(options, correctIdx, seedStr, pickedVal, revealed) {
  const shuffled = deterministicShuffle(options, seedStr);
  return `
    <div class="drill-options">
      ${shuffled.map(({ item, origIndex }) => {
        const isPicked = pickedVal !== null && String(origIndex) === String(pickedVal);
        const isCorrect = origIndex === correctIdx;
        let stateCls = '';
        if (revealed) {
          if (isCorrect) stateCls = 'is-correct';
          else if (isPicked) stateCls = 'is-wrong';
          else stateCls = 'is-dim';
        }
        return `<button type="button" class="drill-opt ${stateCls}" data-act="drill-pick" data-value="${origIndex}" ${revealed ? 'disabled' : ''}>${e(item)}</button>`;
      }).join('')}
    </div>
  `;
}

function renderInteractiveMap(drill, mapDef, seedStr, pickedVal, revealed) {
  if (!mapDef) return '';
  const eraBadge = drill.era ? `<span class="map-era">${e(drill.era)}</span>` : '';

  if (drill.format === 'map-tap') {
    const letters = ['A', 'B', 'C', 'D', 'E'];
    const shuffledPins = deterministicShuffle(drill.pins || [], seedStr);
    const pinsHtml = shuffledPins.map(({ item: pin }, idx) => {
      const pos = projectLatLon(pin.lat, pin.lon, mapDef);
      const isPicked = pickedVal !== null && String(pin.id) === String(pickedVal);
      let stateCls = '';
      if (revealed) {
        if (pin.correct) stateCls = 'is-correct';
        else if (isPicked) stateCls = 'is-wrong';
        else stateCls = 'is-dim';
      }
      const labelHtml = revealed ? `<span class="map-pin-label">${e(pin.label)}</span>` : '';
      return `
        <button type="button" class="map-pin ${stateCls}" style="left:${pos.left}%;top:${pos.top}%" data-act="drill-pick" data-value="${e(pin.id)}" aria-label="Pino ${letters[idx] || idx + 1}" ${revealed ? 'disabled' : ''}>
          <span class="map-pin-dot">${letters[idx] || idx + 1}</span>
          ${labelHtml}
        </button>
      `;
    }).join('');
    return `
      <div class="drill-map">
        <img src="${e(mapDef.src)}" alt="Mapa geográfico">
        ${eraBadge}
        ${pinsHtml}
      </div>
    `;
  }

  // map-identify: single pulsing target pin
  const pin = drill.pin || { lat: 34, lon: 35.8, label: '' };
  const pos = projectLatLon(pin.lat, pin.lon, mapDef);
  return `
    <div class="drill-map">
      <img src="${e(mapDef.src)}" alt="Mapa geográfico">
      ${eraBadge}
      <div class="map-target-pin ${revealed ? 'is-revealed' : ''}" style="left:${pos.left}%;top:${pos.top}%">
        <span class="map-target-pulse"></span>
        <span class="map-target-dot"></span>
        ${revealed && pin.label ? `<span class="map-pin-label">${e(pin.label)}</span>` : ''}
      </div>
    </div>
  `;
}

export function renderReviewDeck({ cards, dueCards, mode = 'due', index = 0, revealed = false, picked = null, fsrsMap = {}, mapCatalog = new Map(), reviewedToday = 0, icon }) {
  const pool = mode === 'due' ? dueCards : cards;
  const toolbar = `
    <div class="review-bar">
      <div class="review-switch" role="tablist">
        <button role="tab" aria-selected="${mode === 'due'}" class="${mode === 'due' ? 'active' : ''}" data-act="review-mode" data-value="due">Hoje ${dueCards.length}</button>
        <button role="tab" aria-selected="${mode === 'all'}" class="${mode === 'all' ? 'active' : ''}" data-act="review-mode" data-value="all">Todos ${cards.length}</button>
      </div>
    </div>
  `;

  if (!cards.length) {
    return toolbar + `<div class="empty-state">${icon('review')}<h2>Sem cartões</h2><p>Os cartões aparecem conforme você lê os capítulos e salva conceitos ou grifos no leitor.</p></div>`;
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
  const reps = Number(saved?.reps) || 0;
  const chTag = card.chapterCode ? chapterShortLabel({ code: card.chapterCode, number: card.chapterNumber }) : '';
  const meta = [card.bookTitle, chTag, revealed && card.conceptTitle ? card.conceptTitle : card.section].filter(Boolean).join(' · ');

  let cardBody = '';
  let showRating = false;
  let answeredRight = null;

  if (card.type === 'drill' && card.drill) {
    const d = card.drill;
    const fmtLabel = FORMAT_LABELS[d.format] || 'Conceito';
    const seedStr = `${card.id}:${reps}`;
    const drillIndexTag = card.drillCount > 1 ? ` · ${(reps % card.drillCount) + 1}/${card.drillCount}` : '';

    if (d.format === 'map-tap') {
      const mapDef = mapCatalog.get(d.mapId);
      const chosenPin = (d.pins || []).find(p => String(p.id) === String(picked));
      if (revealed && chosenPin) answeredRight = Boolean(chosenPin.correct);
      cardBody = `
        <p class="rc-type">${e(fmtLabel)}${e(drillIndexTag)}</p>
        <p class="rc-prompt">${e(d.prompt)}</p>
        ${renderInteractiveMap(d, mapDef, seedStr, picked, revealed)}
        ${revealed && d.explain ? `<p class="rc-explain ${answeredRight === false ? 'is-miss' : ''}">${e(d.explain)}</p>` : ''}
      `;
      showRating = revealed;
    } else if (d.format === 'map-identify') {
      const mapDef = mapCatalog.get(d.mapId);
      if (revealed && picked !== null) answeredRight = Number(picked) === Number(d.answer);
      cardBody = `
        <p class="rc-type">${e(fmtLabel)}${e(drillIndexTag)}</p>
        <p class="rc-prompt">${e(d.prompt)}</p>
        ${renderInteractiveMap(d, mapDef, seedStr, picked, revealed)}
        ${renderOptionsGrid(d.options || [], d.answer, seedStr, picked, revealed)}
        ${revealed && d.explain ? `<p class="rc-explain ${answeredRight === false ? 'is-miss' : ''}">${e(d.explain)}</p>` : ''}
      `;
      showRating = revealed;
    } else if (d.format === 'live-map-recall') {
      const geo = d.geo || {};
      const zoom = Math.max(3, (Number(geo.zoom) || 6) - 1);
      const mapHtml = renderLiveMapHTML({
        lat: geo.lat,
        lon: geo.lon,
        zoom,
        mode: 'unlabeled',
        label: d.answerText || card.conceptTitle || '',
        revealed,
      });
      cardBody = `
        <p class="rc-type">${e(fmtLabel)}${e(drillIndexTag)}</p>
        <p class="rc-prompt">${e(d.prompt || 'Que local está marcado no mapa?')}</p>
        ${mapHtml}
        ${revealed ? `
          <div class="rc-divider"></div>
          <p class="rc-answer-reveal">${e(d.answerText || card.conceptTitle || '')}</p>
          ${geo.region ? `<p class="rc-meta-line">${e(geo.region)}</p>` : ''}
          ${d.explain ? `<p class="rc-explain">${e(d.explain)}</p>` : ''}
          ${d.visual?.src ? `<div class="drill-media is-photo"><img src="${e(d.visual.src)}" alt="${e(d.answerText || card.conceptTitle || '')}" loading="lazy"></div>` : ''}
          ${d.contextSentence ? `<blockquote class="rc-context-quote">${e(d.contextSentence)}</blockquote>` : ''}
        ` : ''}
      `;
      showRating = revealed;
    } else if (d.format === 'visual-recall') {
      const cls = d.imageKind === 'portrait' ? 'is-portrait' : 'is-photo';
      cardBody = `
        <p class="rc-type">${e(fmtLabel)}${e(drillIndexTag)}</p>
        <p class="rc-prompt">${e(d.prompt || 'Que conceito está representado?')}</p>
        ${d.image ? `<div class="drill-media ${cls}"><img src="${e(d.image)}" alt="Imagem do cartão" data-act="zoom-img" data-src="${e(d.image)}" data-title="${e(revealed ? (d.answerText || card.conceptTitle || fmtLabel) : fmtLabel)}"></div>` : ''}
        ${revealed ? `
          <div class="rc-divider"></div>
          <p class="rc-answer-reveal">${e(d.answerText || card.conceptTitle || '')}</p>
          ${d.meta ? `<p class="rc-meta-line">${e(d.meta)}</p>` : ''}
          ${d.explain ? `<p class="rc-explain">${e(d.explain)}</p>` : ''}
          ${d.contextSentence ? `<blockquote class="rc-context-quote">${e(d.contextSentence)}</blockquote>` : ''}
        ` : ''}
      `;
      showRating = revealed;
    } else if (d.format === 'image-identify' || d.format === 'chart-identify' || d.format === 'person-portrait') {
      if (revealed && picked !== null) answeredRight = Number(picked) === Number(d.answer);
      const imgSrc = revealed && d.revealImage ? d.revealImage : d.image;
      const cls = (d.imageKind === 'portrait' || d.format === 'person-portrait') ? 'is-portrait' : d.format === 'chart-identify' ? 'is-chart' : 'is-photo';
      cardBody = `
        <p class="rc-type">${e(fmtLabel)}${e(drillIndexTag)}</p>
        <p class="rc-prompt">${e(d.prompt)}</p>
        ${imgSrc ? `<div class="drill-media ${cls}"><img src="${e(imgSrc)}" alt="Imagem do cartão" data-act="zoom-img" data-src="${e(imgSrc)}" data-title="${e(revealed ? (card.conceptTitle || fmtLabel) : fmtLabel)}"></div>` : ''}
        ${renderOptionsGrid(d.options || [], d.answer, seedStr, picked, revealed)}
        ${revealed && d.explain ? `<p class="rc-explain ${answeredRight === false ? 'is-miss' : ''}">${e(d.explain)}</p>` : ''}
      `;
      showRating = revealed;
    } else if (d.format === 'cloze') {
      if (revealed && picked !== null) answeredRight = Number(picked) === Number(d.answer);
      const fillText = Array.isArray(d.options) && d.options[d.answer] ? d.options[d.answer] : (d.answerText || '...');
      const promptHtml = e(d.prompt || '').replace(/_{2,}|\{\{[^}]*\}\}/g, () => (revealed
        ? `<span class="cloze-filled">${e(fillText)}</span>`
        : `<span class="cloze-blank" aria-label="lacuna">&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;</span>`));
      const extraMeta = revealed ? `
        ${d.geo?.lat != null ? renderLiveMapHTML({ lat: d.geo.lat, lon: d.geo.lon, zoom: Math.max(3, (Number(d.geo.zoom) || 6) - 1), mode: 'labeled', label: fillText, revealed: true }) : ''}
        ${!d.geo && d.visual?.src ? `<div class="drill-media ${d.visual.kind === 'portrait' ? 'is-portrait' : 'is-photo'}"><img src="${e(d.visual.src)}" alt="${e(fillText)}" loading="lazy"></div>` : ''}
        ${d.etymology ? `<p class="rc-etym"><strong>Origem:</strong> ${e(d.etymology)}</p>` : ''}
        ${d.synonyms?.length ? `<div class="rc-chips">${d.synonyms.map(s => `<span class="chip">${e(s)}</span>`).join('')}</div>` : ''}
      ` : '';
      cardBody = `
        <p class="rc-type">${e(fmtLabel)}${e(drillIndexTag)}</p>
        <p class="rc-front rc-cloze">${promptHtml}</p>
        ${Array.isArray(d.options) && d.options.length ? renderOptionsGrid(d.options, d.answer, seedStr, picked, revealed) : ''}
        ${revealed && d.explain ? `<p class="rc-explain ${answeredRight === false ? 'is-miss' : ''}">${e(d.explain)}</p>` : ''}
        ${extraMeta}
      `;
      showRating = revealed;
    } else {
      // scenario, person-deed, person-who, timeline, object, book, place
      if (revealed && picked !== null) answeredRight = Number(picked) === Number(d.answer);
      cardBody = `
        <p class="rc-type">${e(fmtLabel)}${e(drillIndexTag)}</p>
        <p class="rc-front">${e(d.prompt)}</p>
        ${renderOptionsGrid(d.options || [], d.answer, seedStr, picked, revealed)}
        ${revealed && d.explain ? `<p class="rc-explain ${answeredRight === false ? 'is-miss' : ''}">${e(d.explain)}</p>` : ''}
      `;
      showRating = revealed;
    }
  } else if (card.type === 'passage') {
    cardBody = `
      <p class="rc-type">Trecho literal</p>
      <blockquote class="rc-passage">${e(card.quote)}</blockquote>
      ${card.context ? `<details class="rc-detail"><summary>Contexto</summary><p>${e(card.context)}</p></details>` : ''}
    `;
    showRating = true;
  } else {
    cardBody = `
      <p class="rc-type">Cartão</p>
      <p class="rc-front">${e(card.front)}</p>
      ${card.contextSentence ? `<blockquote class="rc-context-quote">${e(card.contextSentence)}</blockquote>` : ''}
      ${revealed ? `
        <div class="rc-divider"></div>
        ${card.visual?.src ? `<div class="drill-media ${card.visual.kind === 'portrait' ? 'is-portrait' : 'is-photo'}"><img src="${e(card.visual.src)}" alt="${e(card.front || '')}" loading="lazy"></div>` : ''}
        <p class="rc-back">${e(card.back)}</p>
        ${card.etymology ? `<p class="rc-etym"><strong>Origem:</strong> ${e(card.etymology)}</p>` : ''}
        ${card.synonyms?.length ? `<div class="rc-chips">${card.synonyms.map(s => `<span class="chip">${e(s)}</span>`).join('')}</div>` : ''}
        ${card.detail ? `<p class="rc-extra">${e(card.detail)}</p>` : ''}
      ` : ''}
    `;
    showRating = revealed;
  }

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
        <div class="rc-meta-actions">
          ${card.bookId && card.chapterCode && card.blockIndex != null && Number.isFinite(Number(card.blockIndex)) && Number(card.blockIndex) >= 0 ? `<button class="rc-jump" data-act="open-reader-block" data-book-id="${e(card.bookId)}" data-chapter="${e(card.chapterCode)}" data-block="${card.blockIndex}">${icon('book-open')} Texto</button>` : ''}
          <button class="rc-delete" data-act="review-delete" data-card-id="${e(card.id)}" data-concept-id="${e(card.conceptId || '')}" aria-label="Excluir cartão" title="Excluir cartão">${icon('trash')}</button>
        </div>
      </div>
      <div class="rc-content">${cardBody}</div>
    </article>
    <div class="review-actions">
      ${showRating ? `
        <button class="button ${answeredRight === false ? '' : 'outline'} review-btn-again" data-act="review-grade" data-card-id="${e(card.id)}" data-value="0">
          <span>Rever</span><small>${e(intervals.again)}</small>
        </button>
        <button class="button ${answeredRight === false ? 'outline' : ''} review-btn-good" data-act="review-grade" data-card-id="${e(card.id)}" data-value="1">
          <span>Lembrei</span><small>${e(intervals.good)}</small>
        </button>
      ` : (card.type === 'drill' && (card.drill?.options?.length || (card.drill?.format === 'map-tap' && mapCatalog.get(card.drill.mapId) && card.drill?.pins?.length))) ? '' : `
        <button class="button review-btn-reveal" data-act="review-reveal">Mostrar resposta</button>
      `}
    </div>
  `;
}
