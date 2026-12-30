import { db } from './db.js';
import { absolutePosition, locatePosition, sumDuration, chaptersFor, playbackChapter } from './utils.js';

export class Player extends EventTarget {
  constructor({plex, downloads, getServer, artworkURL, settings = {}}) {
    super();
    Object.assign(this, {plex, downloads, getServer, artworkURL, settings});
    this.nativeAudioOnly = /iPhone|iPad|iPod/.test(navigator.userAgent || '') || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    this.audio = new Audio();
    this.audio.preload = 'metadata';
    this.audio.crossOrigin = 'anonymous';
    this.traceStarted = Date.now();
    this.playbackEvents = [];
    this.index = 0;
    this.lastSave = 0;
    this.lastTick = Date.now();
    this.pausedAt = 0;
    this.sleep = null;
    this.generation = 0;
    this.listening = false;
    this.progressChanged = false;
    this.playbackStarted = false;
    this.resumeRequired = false;
    this.internalPauses = 0;
    this.saves = Promise.resolve();
    const metadata = () => {
      if (!this.book || this.switching || (this.audio.src && this.audio.src !== this.activeSource)) return;
      const t = this.track;
      if (Number.isFinite(this.audio.duration) && this.audio.duration > 0) {
        t.duration = this.audio.duration;
        this.book.duration = sumDuration(this.book);
      }
      this.applyPendingSeek();
      this.emit();
    };
    this.audio.addEventListener('loadedmetadata', metadata);
    this.audio.addEventListener('durationchange', metadata);
    // A new load cancels queued events from the previous source.
    this.audio.addEventListener('loadstart', () => { this.internalPauses = 0; });
    this.audio.addEventListener('timeupdate', () => {
      this.tick();
      if (Date.now() - (this.lastTrace || 0) >= 10000) { this.lastTrace = Date.now(); this.tracePlayback('timeupdate'); }
    });
    const blockResume = () => {
      if (!this.resumeRequired) return false;
      this.requireUserResume();
      return true;
    };
    this.audio.addEventListener('play', () => {
      if (!blockResume()) this.emit();
    });
    this.audio.addEventListener('playing', () => {
      if (blockResume()) return;
      this.accountListening();
      this.listening = true;
      this.playbackStarted = true;
      this.progressChanged = true;
      this._syncAmbiencePlayback(true);
      void this.prepareNext();
      this.setupMediaSession();
      this.mediaMetadataKey = null;
      this.emit();
    });
    this.audio.addEventListener('pause', () => {
      const internal = this.internalPauses > 0;
      if (internal) this.internalPauses--;
      if (!internal && !this.switching && !this.audio.ended && this.book) {
        this.resumeRequired = true;
        if (!this.audio.paused) this.audio.pause();
      }
      if (!this.audio.paused) return;
      this.accountListening();
      this.listening = false;
      this._syncAmbiencePlayback(false);
      if (this.playbackStarted) this.progressChanged = true;
      this.playbackStarted = false;
      if (!this.switching) this.pausedAt = Date.now();
      if (!this.switching) this.persist().catch(e => this.error(e));
      this.emit();
    });
    this.audio.addEventListener('ended', () => {
      this._syncAmbiencePlayback(false);
      this.ended().catch(e => this.error(e));
    });
    this.audio.addEventListener('error', () => {
      if (this.audio.error) {
        this.requireUserResume();
        this.error(new Error(navigator.onLine ? 'Áudio indisponível no momento.' : 'Áudio não disponível offline.'));
      }
    });
    this.audio.addEventListener('waiting', () => { this.accountListening(); this.listening = false; this.emit(); });
    for (const event of ['play', 'playing', 'pause', 'waiting', 'stalled', 'error', 'loadstart', 'loadedmetadata', 'seeking', 'seeked', 'emptied']) {
      this.audio.addEventListener(event, () => this.tracePlayback(event));
    }
    this.timer = null;
    this.setupMediaSession();
    document.addEventListener('visibilitychange', () => {
      this.tracePlayback('visibility');
      if (document.hidden) this.persist().catch(() => {});
      else this.reconcilePlayback();
    });
    window.addEventListener('pageshow', () => this.reconcilePlayback());
    try { navigator.audioSession?.addEventListener?.('statechange', () => { this.tracePlayback('audio-session-state'); this.reconcilePlayback(); }); } catch {}
    window.addEventListener('pagehide', () => this.persist().catch(() => {}));
  }
  get track() { return this.book?.tracks?.[this.index]; }
  get position() { return this.pendingSeek ?? this.audio.currentTime ?? 0; }
  get elapsed() { return this.book ? absolutePosition(this.book, this.index, this.position) : 0; }
  get playing() { return !this.resumeRequired && !this.audio.paused && !this.audio.ended; }
  get speed() { return this.audio.playbackRate; }
  pause() {
    if (!this.audio.paused) this.audio.pause();
    this.emit();
  }
  pauseForSourceChange() {
    if (!this.audio.paused) this.internalPauses++;
    this.audio.pause();
  }
  requireUserResume() {
    if (!this.book || this.switching) return this.saves;
    this.resumeRequired = true;
    this.reconcilePlayback();
    return this.saves;
  }
  reconcilePlayback() {
    if (this.switching) return;
    try { if (navigator.audioSession?.state === 'interrupted' && this.book) this.resumeRequired = true; } catch {}
    if (this.resumeRequired && !this.audio.paused) this.audio.pause();
    if (this.audio.paused || this.audio.ended) {
      if (!this.audio.ended && !this.internalPauses && (this.listening || this.playbackStarted)) this.resumeRequired = true;
      if (this.listening || this.playbackStarted) this.progressChanged = true;
      this.listening = this.playbackStarted = false;
      this._syncAmbiencePlayback(false);
      // A missing pause event has no reliable wall-clock time. Keep the media
      // position without counting the time spent away as listening.
      this.lastTick = Date.now();
      this.pausedAt ||= Date.now();
      this.persist().catch(error => this.error(error));
    }
    this.emit();
  }
  emit() {
    this.dispatchEvent(new CustomEvent('change'));
    this.updateMediaSession();
  }
  updateMediaSession() {
    const session = navigator.mediaSession;
    if (!session) return;
    try { session.playbackState = this.book ? this.playing && !this.audio.ended ? 'playing' : 'paused' : 'none'; } catch {}
    if (!this.book) {
      this.mediaMetadataKey = null;
      try { session.metadata = null; session.setPositionState?.(); } catch {}
      return;
    }
    this.updateMetadata();
    const chapter = playbackChapter(this.book, this.index, this.position);
    const duration = chapter.duration;
    if (session.setPositionState && Number.isFinite(duration) && duration > 0 && Number.isFinite(chapter.elapsed) && this.speed > 0) {
      try { session.setPositionState({duration, playbackRate: this.speed, position: chapter.elapsed}); } catch {}
    } else {
      try { session.setPositionState?.(); } catch {}
    }
  }
  error(error) { this.tracePlayback('error', error); this.dispatchEvent(new CustomEvent('error', {detail: error})); }
  playbackSnapshot() {
    let audioSession = null;
    try { if (navigator.audioSession) audioSession = {type: navigator.audioSession.type, state: navigator.audioSession.state || null}; } catch {}
    const number = value => Number.isFinite(value) ? value : null;
    return {
      hidden: !!document.hidden, sourcePresent: !!(this.audio.currentSrc || this.audio.src),
      paused: this.audio.paused, ended: !!this.audio.ended, muted: !!this.audio.muted,
      position: number(this.position), mediaTime: number(this.audio.currentTime), duration: number(this.audio.duration),
      volume: number(this.audio.volume), rate: number(this.speed), readyState: this.audio.readyState, networkState: this.audio.networkState,
      mediaError: this.audio.error?.code || null, context: this.context?.state || null,
      mediaSession: navigator.mediaSession?.playbackState || null, audioSession,
    };
  }
  tracePlayback(event, error) {
    const knownErrors = ['Error', 'TypeError', 'NotAllowedError', 'AbortError', 'NotSupportedError', 'InvalidStateError', 'NetworkError', 'SecurityError'];
    const entry = {at: Math.max(0, Date.now() - this.traceStarted), event, ...this.playbackSnapshot()};
    if (error) entry.error = knownErrors.includes(error.name) ? error.name : 'Error';
    this.playbackEvents.push(entry);
    if (this.playbackEvents.length > 40) this.playbackEvents.shift();
  }
  diagnostics() {
    return {build: 'folio-audio-77', nativeAudioOnly: this.nativeAudioOnly, resumeRequired: this.resumeRequired, ...this.playbackSnapshot(), events: this.playbackEvents.map(event => ({...event}))};
  }
  async reloadAudio() {
    if (!this.book || !this.audio.src) return;
    if (this.resumeRequired && document.hidden) return;
    this.resumeRequired = false;
    const position = this.position, rate = this.speed, volume = this.audio.volume;
    this.tracePlayback('reload');
    this.pendingSeek = position;
    this.switching = true;
    try { this.audio.load(); } finally { this.switching = false; }
    this.audio.playbackRate = rate;
    this.audio.volume = volume;
    this.sleepStopped = false;
    this.pausedAt = 0;
    await this.startAudio();
    await this.persist();
  }
  applyPendingSeek() {
    if (this.pendingSeek == null || !Number.isFinite(this.audio.duration) || this.audio.duration <= 0 || this.audio.readyState < 1) return;
    this.audio.currentTime = Math.min(this.pendingSeek, Math.max(0, this.audio.duration - 0.05));
    this.pendingSeek = null;
  }
  accountListening() {
    const now = Date.now();
    if (this.listening && this.session) {
      const delta = Math.min(7200, Math.max(0, (now - this.lastTick) / 1000));
      this.session.listened += delta;
      if (delta > 0) this.dispatchEvent(new CustomEvent('listendelta', { detail: { seconds: delta } }));
    }
    this.lastTick = now;
  }
  async open(book, options = {}) {
    const generation = ++this.generation;
    this.opening = generation;
    this.clearPreparation();
    try { return await this.openSource(book, options, generation); }
    finally { if (this.opening === generation) this.opening = null; }
  }
  async openSource(book, {index, position, autoplay = true, respectSleep = false}, generation) {
    if (!book.tracks?.length) throw new Error('Nenhum áudio disponível neste livro.');
    await this.persist();
    const saved = await db.get('progress', book.id);
    if (generation !== this.generation) return;
    const sameBook = this.book?.id === book.id;
    const previousBookId = this.book?.id;
    if (index == null) {
      if (saved?.completed && (saved.trackIndex || 0) < book.tracks.length - 1) {
        index = (saved.trackIndex || 0) + 1;
        position = 0;
      } else {
        index = saved?.completed ? 0 : (saved?.trackIndex || 0);
        position = saved?.completed ? 0 : (saved?.position || 0);
      }
    }
    index = Math.max(0, Math.min(index, book.tracks.length - 1));
    const track = book.tracks[index];
    const local = await this.downloads.hasTrack(book.id, track.id);
    if (generation !== this.generation) return;
    const source = local ? this.downloads.audioURL(book.id, track.id) : this.plex.mediaURL(this.getServer(book.serverId), track);
    this.accountListening();
    this.listening = false;
    this.switching = true;
    this.pauseForSourceChange();
    if (!sameBook) {
      this.clearSleep();
      this.sleepStopped = false;
    }
    this.book = book;
    this.index = index;
    this.pendingSeek = Math.max(0, Number(position) || 0);
    this.audio.src = source;
    if (this.activeObjectURL) URL.revokeObjectURL(this.activeObjectURL);
    this.activeObjectURL = null;
    this.activeSource = this.audio.src;
    this.audio.playbackRate = this.settings.speed || saved?.speed || 1;
    this.audio.volume = this.settings.volume ?? 1;
    this.switching = false;
    this.local = local;
    this.completed = false;
    this.progressChanged = false;
    this.playbackStarted = false;
    this.pausedAt = 0;
    if (!respectSleep) this.sleepStopped = false;
    if (!sameBook || !this.session) this.session = {id: crypto.randomUUID(), bookId: book.id, title: book.title, author: book.author, startedAt: Date.now(), listened: 0};
    if (previousBookId !== book.id) {
      const mergedSound = {
        ...this.settings,
        ...(saved || {}),
        preset: this.settings.soundPreset || saved?.preset,
        ambience: this.settings.soundAmbience ?? saved?.ambience,
      };
      this.configureSound(mergedSound, false);
    }
    this.updateMetadata();
    this.emit();
    this.opening = null;
    void this.prepareNext();
    if (autoplay && !this.sleepStopped) await this.play();
  }
  clearPreparation() {
    this.nextSource?.controller?.abort();
    if (this.nextSource?.bufferedSource) URL.revokeObjectURL(this.nextSource.bufferedSource);
    this.nextSource = this.nextPreparation = null;
  }
  async prebuffer(next) {
    const limit = 64 * 1024 * 1024;
    if (!this.playing || next.local || next.buffering || navigator.connection?.saveData || !window.fetch || !URL.createObjectURL || Number(this.book?.tracks[next.index]?.size) > limit) return;
    const duration = this.track?.duration || this.audio.duration;
    const buffered = this.audio.buffered;
    const loaded = buffered?.length && buffered.end(buffered.length - 1) >= duration - 0.1;
    if (!loaded && duration - this.position > 300) return;
    next.buffering = true;
    const controller = next.controller = new AbortController();
    const current = () => this.nextSource === next && this.generation === next.generation && !controller.signal.aborted;
    let reader;
    try {
      const response = await window.fetch(next.source, {credentials: 'omit', signal: controller.signal});
      const expected = Number(response.headers.get('Content-Length'));
      if (!current() || response.status !== 200 || expected > limit) return;
      reader = response.body?.getReader();
      if (!reader) return;
      const chunks = [];
      let size = 0;
      while (current()) {
        const {done, value} = await reader.read();
        if (done) {
          if (size && current() && (!expected || size === expected)) next.bufferedSource = URL.createObjectURL(new Blob(chunks, {type: response.headers.get('Content-Type') || 'application/octet-stream'}));
          break;
        }
        size += value.byteLength;
        if (size > limit) break;
        chunks.push(value);
      }
    } catch {} // Keep the original stream available if look-ahead fails.
    finally {
      controller.abort();
      if (reader) { try { await reader.cancel(); } catch {} reader.releaseLock(); }
      next.controller = null;
    }
  }
  prepareNext({force = false} = {}) {
    const book = this.book, index = this.index + 1, generation = this.generation;
    if (!book?.tracks[index]) { this.clearPreparation(); return Promise.resolve(null); }
    const current = value => value?.bookId === book.id && value.index === index && value.generation === generation;
    if (!force && current(this.nextSource)) { void this.prebuffer(this.nextSource); return Promise.resolve(this.nextSource); }
    if (!force && current(this.nextPreparation)) return this.nextPreparation.promise;
    this.clearPreparation();
    const task = {bookId: book.id, index, generation};
    this.nextPreparation = task;
    task.promise = (async () => {
      try {
        const track = book.tracks[index];
        const local = await this.downloads.hasTrack(book.id, track.id);
        const source = local ? this.downloads.audioURL(book.id, track.id) : this.plex.mediaURL(this.getServer(book.serverId), track);
        if (this.nextPreparation !== task || this.book !== book || this.index + 1 !== index || this.generation !== generation) return null;
        this.nextSource = {...task, source, local};
        void this.prebuffer(this.nextSource);
        return this.nextSource;
      } catch { return null; } // A failed look-ahead must not stop the current chapter.
      finally { if (this.nextPreparation === task) this.nextPreparation = null; }
    })();
    return task.promise;
  }
  continuePlayback() {
    if (this.resumeRequired) return Promise.resolve();
    const book = this.book, index = this.index + 1, track = book.tracks[index];
    const prepared = this.nextSource;
    const ready = prepared?.bookId === book.id && prepared.index === index && prepared.generation === this.generation;
    const local = (ready && prepared.local) || !navigator.onLine;
    const bufferedSource = ready ? prepared.bufferedSource : null;
    const source = bufferedSource || (local ? (ready && prepared.local ? prepared.source : this.downloads.audioURL(book.id, track.id)) : this.plex.mediaURL(this.getServer(book.serverId), track));
    // Snapshot the finished file, but never wait for storage while iOS is handing off audio.
    void this.persist().catch(error => this.error(error));
    const rate = this.speed, volume = this.audio.volume;
    this.generation++;
    if (bufferedSource) prepared.bufferedSource = null;
    this.clearPreparation();
    this.index = index;
    this.pendingSeek = 0;
    this.local = local;
    this.completed = false;
    this.playbackStarted = false;
    this.pausedAt = 0;
    this.progressChanged = true;
    this.audio.src = source;
    if (this.activeObjectURL) URL.revokeObjectURL(this.activeObjectURL);
    this.activeObjectURL = bufferedSource;
    this.activeSource = this.audio.src;
    this.audio.playbackRate = rate;
    this.audio.volume = volume;
    // Keep the same media element and start in the ended event's task, before any await.
    const playing = this.startAudio();
    this.emit();
    void this.prepareNext();
    void this.persist().catch(error => this.error(error));
    return playing;
  }
  startAudio() {
    if (this.resumeRequired) return Promise.resolve();
    try { if (navigator.audioSession && navigator.audioSession.type !== 'playback') navigator.audioSession.type = 'playback'; } catch {}
    // Keep play in the system-control event's task. A locked iPhone can leave
    // sound processing suspended/interrupted with a resume promise that stalls.
    this.tracePlayback('play-request');
    let playing;
    try { playing = this.audio.play(); }
    catch (error) { this.tracePlayback('play-rejected', error); throw error; }
    void Promise.resolve(playing).then(() => this.tracePlayback('play-resolved'), error => this.tracePlayback('play-rejected', error));
    if (['suspended', 'interrupted'].includes(this.context?.state)) {
      try { void Promise.resolve(this.context.resume()).catch(error => this.error(error)); }
      catch (error) { this.error(error); }
    }
    return playing;
  }
  async play({system = false, skipSmartRewind = false} = {}) {
    if (!this.book) return;
    if (this.nativeAudioOnly && this.resumeRequired && (system || document.hidden)) { this.requireUserResume(); return; }
    this.resumeRequired = false;
    try { if (navigator.audioSession && navigator.audioSession.type !== 'playback') navigator.audioSession.type = 'playback'; } catch {}
    this.sleepStopped = false;
    if (this.pendingSeek == null && (this.completed || this.audio.ended)) {
      const index = !this.completed && this.index < this.book.tracks.length - 1 ? this.index + 1 : 0;
      await this.open(this.book, {index, position: 0});
      return;
    }
    if (!skipSmartRewind && this.pausedAt && Date.now() - this.pausedAt > 30000 && this.settings.smartRewind !== false) {
      this.pendingSeek = Math.max(0, this.position - Number(this.settings.rewindSeconds || 10));
    }
    if (this.pendingSeek != null) {
      this.applyPendingSeek();
    }
    this.pausedAt = 0;
    if (!this.context && (this.sound?.voiceBoost || this.sound?.bass || this.sound?.treble)) {
      try { this.configureSound(this.sound); } catch (error) { this.error(error); }
    }
    try {
      await this.startAudio();
    } catch (error) {
      if (error?.name === 'AbortError') return;
      const msg = String(error?.message || '');
      if (/supported source|NotSupportedError/i.test(msg)) {
        throw new Error('Áudio indisponível no momento.');
      }
      throw error;
    }
    await this.persist();
  }
  async toggle() { if (this.playing) this.audio.pause(); else await this.play(); }
  async seek(seconds) {
    if (!this.book) return;
    const target = locatePosition(this.book, seconds);
    if (target.index !== this.index) {
      const autoplay = this.playing;
      await this.open(this.book, {...target, autoplay});
      if (autoplay) return;
    }
    else {
      this.pendingSeek = target.position;
      this.applyPendingSeek();
    }
    this.completed = false;
    this.progressChanged = true;
    this.emit();
    await this.persist();
  }
  async skip(seconds) { await this.seek(this.elapsed + seconds); }
  async chapter(direction) {
    if (!this.book) return;
    const chapters = chaptersFor(this.book);
    const current = chapters.findLastIndex(c => c.absolute <= this.elapsed + 0.1);
    const target = chapters[Math.max(0, Math.min(chapters.length - 1, current + direction))];
    if (target) await this.seek(target.absolute);
  }
  setSpeed(speed) { this.audio.playbackRate = Math.max(0.5, Math.min(3, Number(speed) || 1)); this.persist({preferencesOnly: true}).catch(e => this.error(e)); this.emit(); }
  setVolume(volume) { this.settings.volume = Math.max(0, Math.min(1, Number(volume) || 0)); this.audio.volume = this.settings.volume; }
  async persist({preferencesOnly = false} = {}) {
    if (!this.book || this.switching) return;
    this.accountListening();
    const changed = !preferencesOnly && (this.progressChanged || this.listening);
    // Restoring metadata or inspecting a paused book must not become a local checkpoint.
    if (!changed && !preferencesOnly) return this.saves;
    if (changed) this.progressChanged = false;
    const book = this.book;
    const preferences = {speed: this.speed, voiceBoost: !!this.sound?.voiceBoost, bass: this.sound?.bass || 0, treble: this.sound?.treble || 0};
    const session = this.session ? {...this.session, updatedAt: Date.now()} : null;
    const updatedAt = Date.now();
    const remoteProgress = book.serverId !== 'demo' && !book.localProgress;
    const progress = {id: book.id, trackIndex: this.index, position: this.position, elapsed: this.elapsed, duration: sumDuration(book), ...preferences, completed: !!this.completed, updatedAt, localChangedAt: updatedAt, source: 'local', dirty: remoteProgress};
    const sync = {id: book.id, serverId: book.serverId, track: this.track, position: progress.position, duration: this.track?.duration || 0, state: this.playing ? 'playing' : 'stopped', updatedAt: progress.updatedAt};
    const saving = this.saves.catch(() => {}).then(async () => {
      const current = await db.get('progress', book.id);
      if (!changed) {
        const updated = {...current, id: book.id, ...preferences};
        await db.put('progress', updated);
        this.dispatchEvent(new CustomEvent('progress', {detail: updated}));
        return;
      }
      const updated = {...current, ...progress};
      await db.put('progress', updated);
      if (session) await db.put('history', session);
      if (remoteProgress) {
        await db.put('sync', sync);
        this.dispatchEvent(new CustomEvent('syncneeded'));
      }
      this.dispatchEvent(new CustomEvent('progress', {detail: updated}));
    });
    this.saves = saving;
    try { await saving; }
    catch (error) { if (changed && this.book?.id === book.id) this.progressChanged = true; throw error; }
  }
  tick() {
    const now = Date.now();
    this.accountListening();
    if (this.playing) void this.prepareNext();
    if (now - this.lastSave > 5000) { this.lastSave = now; this.persist().catch(e => this.error(e)); }
    this.checkSleep();
    this.emit();
  }
  async ended() {
    if (!this.book || this.resumeRequired || this.switching || this.opening || this.pendingSeek != null || !this.audio.ended || this.completed) return;
    this.accountListening();
    this.listening = false;
    this.progressChanged = true;
    this.checkSleep();
    if (this.sleepStopped) return;
    const finishedTrack = this.track;
    const finishedIndex = this.index;
    this.dispatchEvent(new CustomEvent('chaptercomplete', {detail: {book: this.book, track: finishedTrack, index: finishedIndex}}));
    if (this.index < this.book.tracks.length - 1) await this.continuePlayback();
    else {
      const hasPending = (this.book.chapters || []).some(c => c.status === 'pending');
      this.completed = !hasPending;
      await this.persist();
      this.dispatchEvent(new CustomEvent('complete', {detail: this.book}));
      this.emit();
    }
  }
  setSleep(minutes) {
    if (!this.book) return;
    this.sleepStopped = false;
    if (minutes === 'chapter') {
      const chapters = chaptersFor(this.book);
      const next = chapters.find(c => c.absolute > this.elapsed + 0.2);
      this.sleep = {type: 'chapter', end: next?.absolute ?? sumDuration(this.book)};
    } else this.sleep = {type: 'time', end: Date.now() + Number(minutes) * 60000};
    this.sleepStart = {bookId: this.book.id, position: this.elapsed};
    if (!this.timer) this.timer = setInterval(() => this.checkSleep(), 500);
    this.emit();
  }
  clearSleep() {
    this.sleep = null;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.audio.volume = this.settings.volume ?? 1;
    this.emit();
  }
  checkSleep() {
    if (!this.sleep || !this.book) return;
    const remaining = this.sleep.type === 'time' ? (this.sleep.end - Date.now()) / 1000 : this.sleep.end - this.elapsed;
    if (this.sleep.type === 'time' && remaining <= 10) this.audio.volume = (this.settings.volume ?? 1) * Math.max(0, remaining / 10);
    if (remaining <= 0.15) {
      this.sleepStopped = true;
      this.requireUserResume();
      this.clearSleep();
      this.persist().catch(e => this.error(e));
      this.dispatchEvent(new CustomEvent('sleepend'));
    }
  }
  _ensureAmbienceGraph() {
    if (!this.context || this.ambienceGain) return;
    const len = Math.max(1, Math.floor(this.context.sampleRate * 3));
    const buf = this.context.createBuffer(1, len, this.context.sampleRate);
    const data = buf.getChannelData(0);
    // Ruido rosa quente (Paul Kellet) para cama organica sem sibilancia
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    for (let i = 0; i < len; i++) {
      const w = Math.random() * 2 - 1;
      b0 = 0.99886 * b0 + w * 0.0555179;
      b1 = 0.99332 * b1 + w * 0.0750759;
      b2 = 0.96900 * b2 + w * 0.1538520;
      b3 = 0.86650 * b3 + w * 0.3104856;
      b4 = 0.55000 * b4 + w * 0.5329522;
      b5 = -0.7616 * b5 - w * 0.0168980;
      data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.09;
      b6 = w * 0.115926;
    }
    this.ambienceBuffer = buf;
    this.ambienceHp = this.context.createBiquadFilter();
    this.ambienceHp.type = 'highpass';
    this.ambienceHp.frequency.value = 90;
    this.ambienceLp = this.context.createBiquadFilter();
    this.ambienceLp.type = 'lowpass';
    this.ambienceLp.frequency.value = 1400;
    this.ambienceGain = this.context.createGain();
    this.ambienceGain.gain.value = 0;
    this.ambienceHp.connect(this.ambienceLp).connect(this.ambienceGain).connect(this.context.destination);
    this.ambienceSrc = null;
    this.ambienceLfo = null;
    this.ambienceLfoGain = null;
  }
  _syncAmbiencePlayback(playing) {
    if (this.nativeAudioOnly || !this.context || !this.ambienceGain) return;
    const mode = this.sound?.ambience || 'off';
    const now = this.context.currentTime;
    const want = Boolean(playing && mode !== 'off');
    if (want) {
      if (this.context.state === 'suspended') this.context.resume().catch(() => {});
      if (!this.ambienceSrc && this.ambienceBuffer) {
        const src = this.context.createBufferSource();
        src.buffer = this.ambienceBuffer;
        src.loop = true;
        src.connect(this.ambienceHp);
        src.start();
        this.ambienceSrc = src;
      }
      if (mode === 'rain') {
        this.ambienceHp.frequency.setTargetAtTime(250, now, 0.15);
        this.ambienceLp.frequency.setTargetAtTime(2400, now, 0.15);
        if (!this.ambienceLfo) {
          const lfo = this.context.createOscillator();
          const lg = this.context.createGain();
          lfo.type = 'sine';
          lfo.frequency.value = 0.14;
          lg.gain.value = 420;
          lfo.connect(lg).connect(this.ambienceLp.frequency);
          lfo.start();
          this.ambienceLfo = lfo;
          this.ambienceLfoGain = lg;
        }
        this.ambienceGain.gain.setTargetAtTime(0.022, now, 0.14);
      } else {
        this.ambienceHp.frequency.setTargetAtTime(90, now, 0.15);
        this.ambienceLp.frequency.setTargetAtTime(1400, now, 0.15);
        if (this.ambienceLfo) {
          try { this.ambienceLfo.stop(); this.ambienceLfo.disconnect(); } catch {}
          this.ambienceLfo = null;
          this.ambienceLfoGain = null;
        }
        this.ambienceGain.gain.setTargetAtTime(0.014, now, 0.14);
      }
    } else {
      this.ambienceGain.gain.setTargetAtTime(0, now, 0.12);
      if (mode === 'off' && this.ambienceSrc) {
        const old = this.ambienceSrc;
        this.ambienceSrc = null;
        setTimeout(() => { try { old.stop(); old.disconnect(); } catch {} }, 420);
      }
      if (mode === 'off' && this.ambienceLfo) {
        try { this.ambienceLfo.stop(); this.ambienceLfo.disconnect(); } catch {}
        this.ambienceLfo = null;
        this.ambienceLfoGain = null;
      }
    }
  }
  applySoundFromSettings() {
    const preset = this.settings.soundPreset || 'default';
    const ambience = this.settings.soundAmbience || 'off';
    const active = preset !== 'default' || ambience !== 'off';
    this.configureSound({ preset, ambience }, active);
  }
  configureSound(options = {}, activate = true) {
    // iOS can keep a resumed Web Audio graph silent. Never route its media
    // element through that graph; disconnecting it later cannot restore output.
    if (this.nativeAudioOnly) {
      this.sound = {voiceBoost: false, bass: 0, treble: 0, preset: 'default', ambience: 'off'};
      if (activate) this.persist({preferencesOnly: true}).catch(e => this.error(e));
      return;
    }
    const preset = ['default', 'voice', 'night'].includes(options.preset) ? options.preset : (options.voiceBoost ? 'voice' : (this.sound?.preset || 'default'));
    const ambience = ['off', 'room', 'rain'].includes(options.ambience) ? options.ambience : (this.sound?.ambience || 'off');
    this.sound = {
      voiceBoost: preset !== 'default' || !!options.voiceBoost,
      bass: Number(options.bass ?? 0),
      treble: Number(options.treble ?? 0),
      preset,
      ambience,
    };
    const needGraph = activate && (preset !== 'default' || ambience !== 'off' || this.sound.bass !== 0 || this.sound.treble !== 0);
    if (!this.context && needGraph) {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      if (!AudioContext) throw new Error('Equalização indisponível neste navegador.');
      this.context = new AudioContext();
      this.context.addEventListener?.('statechange', () => this.tracePlayback('context-state'));
      const source = this.context.createMediaElementSource(this.audio);
      this.bass = this.context.createBiquadFilter(); this.bass.type = 'lowshelf'; this.bass.frequency.value = 160;
      this.mid = this.context.createBiquadFilter(); this.mid.type = 'peaking'; this.mid.frequency.value = 3000; this.mid.Q.value = 1.1;
      this.treble = this.context.createBiquadFilter(); this.treble.type = 'highshelf'; this.treble.frequency.value = 4500;
      this.compressor = this.context.createDynamicsCompressor();
      this.gain = this.context.createGain();
      source.connect(this.bass).connect(this.mid).connect(this.treble).connect(this.compressor).connect(this.gain).connect(this.context.destination);
      this._ensureAmbienceGraph();
    }
    if (this.context) {
      if (preset === 'voice') {
        this.bass.gain.value = 1.5;
        if (this.mid) this.mid.gain.value = 2.0;
        this.treble.gain.value = 0.8;
        this.compressor.threshold.value = -24;
        this.compressor.ratio.value = 3.2;
        this.gain.gain.value = 1.18;
      } else if (preset === 'night') {
        this.bass.gain.value = 0.5;
        if (this.mid) this.mid.gain.value = 0.8;
        this.treble.gain.value = -2.2;
        this.compressor.threshold.value = -30;
        this.compressor.ratio.value = 5.0;
        this.gain.gain.value = 1.28;
      } else {
        this.bass.gain.value = this.sound.bass;
        if (this.mid) this.mid.gain.value = 0;
        this.treble.gain.value = this.sound.treble;
        this.compressor.threshold.value = 0;
        this.compressor.ratio.value = 1;
        this.gain.gain.value = 1;
      }
      if (activate && needGraph) this.context.resume().catch(() => {});
      this._syncAmbiencePlayback(this.playing);
    }
    if (activate) this.persist({preferencesOnly: true}).catch(e => this.error(e));
  }
  updateMetadata() {
    if (!this.book || !this.track || !navigator.mediaSession || !window.MediaMetadata) return;
    const chapter = this.track.chapters?.findLast(chapter => (chapter.start || 0) <= this.position);
    const album = chapter?.title || this.track.title || this.book.title;
    const rawCover = this.artworkURL(this.book) || './assets/icon-512.png';
    const isSvg = /\.svg(\?|$)/i.test(rawCover) || /\.svg(\?|$)/i.test(this.book.cover || '');
    const mediaCover = isSvg ? './assets/icon-512.png' : rawCover;
    const src = new URL(mediaCover, location.href).href;
    const mime = /\.webp(\?|$)/i.test(mediaCover) ? 'image/webp' : /\.jpe?g(\?|$)/i.test(mediaCover) ? 'image/jpeg' : 'image/png';
    const key = JSON.stringify([this.book.id, this.book.title, this.book.author, album, src]);
    if (key === this.mediaMetadataKey) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: this.book.title,
        artist: this.book.author,
        album,
        artwork: [{src, sizes: '512x512', type: mime}],
      });
      this.mediaMetadataKey = key;
    } catch {}
  }
  setupMediaSession() {
    if (!navigator.mediaSession) return;
    const pause = () => this.requireUserResume();
    const actions = {play: () => this.play({system: true}), pause, stop: pause, seekbackward: d => this.skip(-(d.seekOffset || 15)), seekforward: d => this.skip(d.seekOffset || 30), previoustrack: () => this.chapter(-1), nexttrack: () => this.chapter(1), seekto: d => {
      if (!this.book || !Number.isFinite(d.seekTime)) return;
      const chapter = playbackChapter(this.book, this.index, this.position);
      if (!Number.isFinite(chapter.duration) || chapter.duration <= 0) return;
      const offset = Math.max(0, Math.min(d.seekTime, Math.max(0, chapter.duration - 0.05)));
      return this.seek(chapter.absolute + offset);
    }};
    for (const [action, handler] of Object.entries(actions)) {
      try {
        navigator.mediaSession.setActionHandler(action, details => {
          this.tracePlayback(`remote:${action}`);
          try { return Promise.resolve(handler(details || {})).catch(error => this.error(error)); }
          catch (error) { this.error(error); }
        });
      } catch {}
    }
  }
}
