export const CHAT_ARCHIVE_INTERACTION_FRAME_SCRIPT = `
  const interaction = (() => {
    const idPattern = /^[A-Za-z0-9_-]{1,160}$/;
    const validId = value => typeof value === 'string' && idPattern.test(value);
    const pt = root.lang === 'pt-PT';
    const label = (en, portuguese) => pt ? portuguese : en;
    const post = (type, fields = {}) => window.parent.postMessage({ channel: archiveChannel, version: 1, type, ...fields }, '*');
    const controls = {};
    const choose = new Set();
    const voting = new Set();
    const reactionChips = new WeakMap();
    const pollControls = new WeakMap();
    const optimisticReactions = new Map();
    const acceptedPolls = new Map();
    const hiddenMessages = new Set();
    let selecting = false;
    let selectionAnchor;
    let selectionPointer;
    let notice;
    let mediaTrigger;
    let mediaTriggerId;
    let earlierEnabled = false;
    let earlierAsked = false;
    let earlierScrollPending = false;
    let earlierSuspended = 0;
    const selectionLimit = 100;
    const button = (text, className) => {
      const element = document.createElement('button');
      element.type = 'button';
      element.textContent = text;
      element.className = className;
      return element;
    };
    const selectable = entry => entry.dataset.archiveMessageKind === 'message'
      && !['message_deleted', 'revoked'].includes(entry.dataset.archiveMessageType)
      && !entry.hasAttribute('data-archive-deleted') && validId(entry.dataset.archiveMessageId);
    const selectionRows = () => [...pageRoot.querySelectorAll('.archive-timeline-entry[data-archive-message-id]')].filter(selectable);
    let lastSelection = '';
    const reportSelection = () => {
      const rows = selectionRows();
      if (selectionAnchor && !rows.some(entry => entry.dataset.archiveMessageId === selectionAnchor)) selectionAnchor = undefined;
      const items = rows.filter(entry => choose.has(entry.dataset.archiveMessageId)).map(entry => ({
        messageId: entry.dataset.archiveMessageId,
        kind: /^[a-z0-9_-]{1,64}$/.test(entry.dataset.archiveMessageType || '') ? entry.dataset.archiveMessageType : 'unknown',
        own: entry.dataset.archiveSpeaker === 'own'
      }));
      choose.clear();
      for (const item of items) choose.add(item.messageId);
      for (const entry of rows) {
        const check = entry.querySelector('.archive-select-message');
        if (check) check.setAttribute('aria-pressed', String(choose.has(entry.dataset.archiveMessageId)));
      }
      if (notice) notice.textContent = choose.size === selectionLimit ? label('100 message limit reached', 'Limite de 100 mensagens atingido') : '';
      const state = JSON.stringify([selecting, items]);
      if (state !== lastSelection) {
        lastSelection = state;
        post('selection-change', { active: selecting, items });
      }
    };
    const selectEntry = (entry, range) => {
      const id = entry.dataset.archiveMessageId;
      if (range && selectionAnchor && selectionAnchor !== id) {
        const rows = selectionRows();
        const from = rows.findIndex(row => row.dataset.archiveMessageId === selectionAnchor);
        const to = rows.indexOf(entry);
        if (from >= 0 && to >= 0) {
          for (let index = from; choose.size < selectionLimit; index += Math.sign(to - from)) {
            choose.add(rows[index].dataset.archiveMessageId);
            if (index === to) break;
          }
        }
      } else {
        selectionAnchor = id;
        if (choose.has(id)) choose.delete(id);
        else if (choose.size < selectionLimit) choose.add(id);
      }
      reportSelection();
    };
    const enhanceSelection = entry => {
      const row = entry.querySelector('.message-row');
      if (!row) return;
      row.inert = selecting && !selectable(entry);
      const old = entry.querySelector('.archive-select-message');
      const check = old || button('✓', 'archive-select-message');
      if (selecting && selectable(entry)) {
        const bubble = row.querySelector('.archive-run-content, .message');
        if (bubble) bubble.inert = true;
        check.setAttribute('aria-label', label('Select message', 'Selecionar mensagem'));
        if (!old) row.prepend(check);
      } else {
        old?.remove();
        const bubble = row.querySelector('.archive-run-content, .message');
        if (bubble) bubble.inert = false;
      }
    };
    const reconcileSelection = () => {
      if (!controls.selection && !controls.react && !controls.reactors && !controls.poll) return;
      for (const entry of entries) {
        const deleted = entry.dataset.archiveDeletedMessage;
        if (!deleted) continue;
        const target = entries.find(item => item.dataset.archiveMessageKind === 'message' && item.dataset.archiveMessageId === deleted);
        if (target) {
          target.dataset.archiveDeleted = '';
          target.querySelector('.archive-react-button')?.remove();
          if (selecting) enhanceSelection(target);
        }
      }
      if (selecting) reportSelection();
    };
    const setSelection = (active, messageId, notify = true) => {
      if (!controls.selection || active === selecting) return;
      const focused = document.activeElement?.closest('.archive-timeline-entry');
      selecting = active;
      selectionPointer = undefined;
      selectionAnchor = undefined;
      choose.clear();
      root.classList.toggle('archive-selecting', active);
      if (active) {
        notice = document.createElement('div');
        notice.className = 'archive-selection-notice';
        notice.setAttribute('role', 'status');
        document.body.append(notice);
      } else {
        notice?.remove();
        notice = undefined;
      }
      for (const entry of entries) enhanceSelection(entry);
      const target = entries.find(entry => entry.dataset.archiveMessageId === messageId && selectable(entry));
      if (active && target) selectEntry(target, false);
      else if (notify) reportSelection();
      else lastSelection = '';
      (active ? target?.querySelector('.archive-select-message') : focused?.querySelector('.message-menu-button'))?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', event => {
      if (selecting && event.target instanceof Element && event.target.closest('.message-row')) selectionPointer = event.pointerId;
    }, true);
    for (const type of ['pointerup', 'pointercancel']) {
      window.addEventListener(type, event => {
        if (event.pointerId === selectionPointer) selectionPointer = undefined;
      });
    }
    window.addEventListener('blur', () => { selectionPointer = undefined; });
    const enhanceReactions = entry => {
      const tools = entry.querySelector('.archive-message-tools');
      if (!tools || !selectable(entry)) return;
      if (controls.react && !entry.querySelector('.archive-react-button')) {
        const react = button('☺', 'archive-react-button');
        react.setAttribute('aria-label', label('React to message', 'Reagir à mensagem'));
        react.addEventListener('click', () => {
          const box = react.getBoundingClientRect();
          post('react', { messageId: entry.dataset.archiveMessageId, x: box.right, y: box.bottom });
        });
        // The tools corner is a positioned box. The button sits beside the bubble.
        tools.before(react);
      }
      for (const chip of entry.querySelectorAll('span.reaction')) {
        const emoji = chip.querySelector('.reaction-emoji')?.textContent;
        const own = chip.dataset.archiveOwnReaction === 'true';
        if (own && !chip.classList.contains('archive-own-reaction')) {
          chip.classList.add('archive-own-reaction');
          chip.setAttribute('aria-label', label('Your reaction', 'A tua reação') + ': ' + chip.textContent);
        }
        if (!controls.reactors || !emoji) continue;
        const open = button(chip.textContent, 'reaction' + (own ? ' archive-own-reaction' : ''));
        open.title = chip.title;
        if (own) open.dataset.archiveOwnReaction = 'true';
        open.setAttribute('aria-label', label('Show reactions', 'Mostrar reações') + ': ' + chip.textContent
          + (own ? label(' (your reaction)', ' (a tua reação)') : ''));
        open.addEventListener('click', () => post('show-reactions', { messageId: entry.dataset.archiveMessageId, emoji }));
        reactionChips.set(open, chip);
        chip.replaceWith(open);
      }
    };
    const setReaction = (entry, emoji) => {
      const article = entry.querySelector('.message');
      if (!article) return;
      const previous = article.querySelector('.reactions');
      const choices = new Map();
      for (const chip of previous?.children ?? []) {
        const original = reactionChips.get(chip) || chip;
        const key = original.querySelector('.reaction-emoji')?.textContent;
        const count = Number(original.lastChild?.textContent?.trim());
        if (!key || !Number.isInteger(count)) continue;
        choices.set(key, count - Number(original.dataset.archiveOwnReaction === 'true'));
      }
      if (emoji) choices.set(emoji, (choices.get(emoji) || 0) + 1);
      const group = document.createElement('div');
      group.className = 'reactions';
      group.dataset.archiveOptimistic = '';
      for (const [key, count] of choices) {
        if (count < 1) continue;
        const chip = document.createElement('span');
        chip.className = 'reaction';
        if (key === emoji) chip.dataset.archiveOwnReaction = 'true';
        const glyph = document.createElement('span');
        glyph.className = 'reaction-emoji';
        glyph.textContent = key;
        chip.append(glyph, ' ' + count);
        group.append(chip);
      }
      if (previous) previous.remove();
      article.insertBefore(group, article.querySelector('[data-archive-delivery]'));
      enhanceReactions(entry);
    };
    const hideMessage = entry => {
      entry.dataset.archiveDeleted = '';
      entry.dataset.archiveMessageType = 'message_deleted';
      delete entry.dataset.archiveCopyText;
      const article = entry.querySelector('.message');
      const body = article?.querySelector('.body');
      if (body) body.textContent = label('Message deleted', 'Mensagem eliminada');
      for (const node of [...(article?.children ?? [])]) {
        if (node !== body && !node.classList.contains('message-head')) node.remove();
      }
      entry.querySelector('[data-archive-marks]')?.remove();
      if (selecting) enhanceSelection(entry);
    };
    const enhancePoll = entry => {
      const card = entry.querySelector('.object-card[data-archive-poll-closed="false"]');
      if (!controls.poll || !card || card.querySelector('.archive-poll-submit') || !selectable(entry)) return;
      const options = [...card.querySelectorAll('.object-option[data-archive-poll-option-key]')];
      const messageId = entry.dataset.archiveMessageId;
      const max = Number(card.dataset.archivePollMax);
      if (!options.length || !Number.isInteger(max) || max < 0) return;
      const inputs = options.map(option => {
        const input = document.createElement('input');
        input.type = max === 1 ? 'radio' : 'checkbox';
        input.name = 'archive-poll-' + messageId;
        input.value = option.dataset.archivePollOptionKey;
        input.checked = input.defaultChecked = option.dataset.archivePollSelected === 'true';
        const choice = document.createElement('label');
        choice.append(input, option.firstElementChild);
        option.prepend(choice);
        return input;
      });
      const heading = card.querySelector('.object-title');
      if (heading) {
        heading.id = 'archive-poll-title-' + messageId;
        card.setAttribute('role', max === 1 ? 'radiogroup' : 'group');
        card.setAttribute('aria-labelledby', heading.id);
      }
      const submit = button('', 'archive-poll-submit');
      const clear = button(label('Clear choice', 'Limpar escolha'), 'archive-poll-clear');
      const status = document.createElement('div');
      status.className = 'native-status';
      status.setAttribute('role', 'status');
      const update = () => {
        const currentVote = inputs.some(input => input.defaultChecked);
        const busy = voting.has(messageId);
        const count = inputs.filter(input => input.checked).length;
        submit.hidden = !busy && !inputs.some(input => input.checked !== input.defaultChecked);
        submit.disabled = busy;
        submit.textContent = busy ? label('Voting…', 'A votar…')
          : !count ? label('Clear vote', 'Limpar voto')
          : currentVote ? label('Change vote', 'Alterar voto') : label('Vote', 'Votar');
        clear.hidden = max !== 1 || !currentVote || !count || busy;
        for (const input of inputs) input.disabled = busy || (max > 1 && count >= max && !input.checked);
        if (busy) card.setAttribute('aria-busy', 'true');
        else card.removeAttribute('aria-busy');
      };
      card.addEventListener('change', update);
      let observer;
      if (typeof MutationObserver === 'function') {
        observer = new MutationObserver(() => {
          const dirty = inputs.some(input => input.checked !== input.defaultChecked);
          inputs.forEach((input, index) => {
            input.defaultChecked = options[index].dataset.archivePollSelected === 'true';
            if (!dirty) input.checked = input.defaultChecked;
          });
          update();
        });
        observer.observe(card, { subtree: true, attributes: true, attributeFilter: ['data-archive-poll-selected'] });
      }
      clear.addEventListener('click', () => { for (const input of inputs) input.checked = false; update(); submit.focus(); });
      submit.addEventListener('click', () => {
        if (voting.has(messageId)) return;
        voting.add(messageId);
        status.textContent = '';
        update();
        post('vote-poll', { messageId, optionIds: inputs.filter(input => input.checked).map(input => input.value) });
      });
      const failed = () => {
        for (const input of inputs) input.checked = input.defaultChecked;
        update();
        status.textContent = label('The vote could not be saved.', 'Não foi possível guardar o voto.');
        if (document.activeElement === document.body || document.activeElement === submit) inputs[0]?.focus({ preventScroll: true });
      };
      card.addEventListener('archive-poll-failed', failed);
      pollControls.set(card, () => {
        observer?.disconnect();
        card.removeEventListener('change', update);
        card.removeEventListener('archive-poll-failed', failed);
        card.removeAttribute('role');
        card.removeAttribute('aria-labelledby');
        card.removeAttribute('aria-busy');
        if (heading) heading.removeAttribute('id');
        for (const input of inputs) {
          const choice = input.parentElement;
          const name = input.nextElementSibling;
          if (choice && name) choice.replaceWith(name);
        }
        for (const element of [submit, clear, status]) element.remove();
      });
      card.append(submit, clear, status);
      update();
    };
    const visualSelector = '.archive-visual :is(img[data-archive-media-id], video[data-archive-media-id])';
    const mediaItem = element => {
      const row = element.closest('.archive-timeline-entry, .media-item');
      const mediaId = element.dataset.archiveMediaId;
      const messageId = row?.dataset.archiveMessageId || row?.querySelector('.media-conversation-link')?.dataset.archiveMessageId;
      if (!validId(mediaId) || !validId(messageId)) return;
      return {
        mediaId, messageId, kind: element instanceof HTMLVideoElement ? 'video' : 'photo',
        caption: (row.dataset.archiveCopyText || row.querySelector('[data-archive-media-caption]')?.textContent || '').slice(0, 4096),
        sender: (row.querySelector('.author')?.textContent || '').slice(0, 500),
        time: (row.querySelector('time')?.dateTime || '').slice(0, 40),
        label: (element.getAttribute('alt') || element.getAttribute('aria-label') ||
          element.parentElement.querySelector('.media-load-button')?.getAttribute('aria-label') || '').slice(0, 500)
      };
    };
    const mediaItems = () => {
      const scope = state.view === 'media' ? mediaPanel : pageRoot;
      const items = new Map();
      for (const candidate of scope.querySelectorAll(visualSelector)) {
        const available = mediaItem(candidate);
        if (available && !items.has(available.mediaId)) items.set(available.mediaId, available);
      }
      return [...items.values()];
    };
    const openMedia = (mediaId, offset, trigger) => {
      const ordered = mediaItems();
      const current = ordered.findIndex(value => value.mediaId === mediaId);
      const index = current + offset;
      if (current < 0 || !ordered[index]) return false;
      const firstIndex = Math.max(0, Math.min(index - 49, ordered.length - 100));
      if (trigger) {
        mediaTrigger = trigger;
        mediaTriggerId = mediaId;
      }
      post('open-media', { mediaId: ordered[index].mediaId, items: ordered.slice(firstIndex, firstIndex + 100),
        scrollTop: window.scrollY, firstIndex, total: ordered.length, ...(offset ? { fromMediaId: mediaId } : {}) });
      return true;
    };
    const enhanceMedia = scope => {
      if (!controls.viewer) return;
      for (const element of scope.querySelectorAll(visualSelector)) {
        if (element instanceof HTMLImageElement && mediaItem(element)) {
          element.tabIndex = 0;
          element.setAttribute('role', 'button');
          element.setAttribute('aria-label', label('Open photo', 'Abrir fotografia') + (element.alt ? ': ' + element.alt : ''));
        }
      }
    };
    const clickTarget = target => target.closest(visualSelector) ||
      (target.closest('.archive-visual .media-load-button')?.parentElement.querySelector(visualSelector));
    document.addEventListener('click', event => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (selecting) {
        const entry = target.closest('.archive-timeline-entry');
        if (!entry || !target.closest('.message-row')) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (selectable(entry)) {
          selectEntry(entry, event.shiftKey);
          entry.querySelector('.archive-select-message')?.focus({ preventScroll: true });
        }
        return;
      }
      if (!controls.viewer) return;
      const asset = clickTarget(target);
      if (asset && openMedia(asset.dataset.archiveMediaId, 0, target)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }, true);
    document.addEventListener('auxclick', event => {
      if (selecting && event.target instanceof Element && event.target.closest('.archive-timeline-entry')) event.preventDefault();
    }, true);
    document.addEventListener('keydown', event => {
      if (selecting && event.key === ' ' && event.target instanceof Element
        && event.target.matches('.archive-timeline-entry') && selectable(event.target)) {
        event.preventDefault();
        selectEntry(event.target, event.shiftKey);
      } else if (selecting && event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        setSelection(false);
      } else if (controls.viewer && (event.key === 'Enter' || event.key === ' ')
        && event.target instanceof HTMLImageElement && event.target.matches(visualSelector)
        && openMedia(event.target.dataset.archiveMediaId, 0, event.target)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }, true);
    const oldestNear = () => {
      if (earlierSuspended || !earlierEnabled || earlierAsked || selectionPointer !== undefined || initialPositionPending || openingScroll || state.view !== 'messages') return;
      const oldest = state.start === 'newest' ? entries.at(-1) : entries[0];
      if (!oldest?.isConnected) return;
      const top = oldest.getBoundingClientRect().top;
      if (top < -innerHeight || top > innerHeight * 2) return;
      earlierAsked = true;
      post('near-earlier');
    };
    const scrollEarlier = () => {
      if (!earlierEnabled || earlierScrollPending) return;
      earlierScrollPending = true;
      requestAnimationFrame(() => { earlierScrollPending = false; oldestNear(); });
    };
    if (embedded) window.addEventListener('scroll', scrollEarlier, { passive: true });

    return {
      get selecting() { return selecting; },
      suspendEarlier() {
        const version = ++earlierSuspended;
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (earlierSuspended === version) earlierSuspended = 0;
        }));
      },
      get dragging() { return selectionPointer !== undefined; },
      configure(message) {
        if (controls.selection && message.selection !== true && selecting) setSelection(false, undefined, false);
        if (controls.react && message.react !== true) {
          for (const item of pageRoot.querySelectorAll('.archive-react-button')) item.remove();
        }
        if (controls.reactors && message.reactors !== true) {
          for (const item of pageRoot.querySelectorAll('button.reaction')) {
            const original = reactionChips.get(item);
            if (original) item.replaceWith(original);
          }
        }
        if ((controls.react || controls.reactors) && message.react !== true && message.reactors !== true) {
          for (const chip of pageRoot.querySelectorAll('.archive-own-reaction')) {
            chip.classList.remove('archive-own-reaction');
            chip.removeAttribute('aria-label');
          }
        }
        if (controls.poll && message.poll !== true) {
          voting.clear();
          for (const card of pageRoot.querySelectorAll('.object-card[data-archive-poll-closed]')) pollControls.get(card)?.();
        }
        for (const key of ['react', 'reactors', 'selection', 'poll', 'viewer']) controls[key] = message[key] === true;
        if (!selecting) reconcileSelection();
        for (const entry of entries) this.enhance(entry);
        enhanceMedia(mediaPanel);
      },
      enhance(entry) {
        if (entry.dataset.archiveMessageKind !== 'message') return;
        const id = entry.dataset.archiveMessageId;
        if (hiddenMessages.has(id)) hideMessage(entry);
        if (optimisticReactions.has(id)) {
          const emoji = optimisticReactions.get(id);
          const own = entry.querySelector('[data-archive-own-reaction="true"] .reaction-emoji')?.textContent ?? '';
          if (own === emoji && !entry.querySelector('.reactions[data-archive-optimistic]')) optimisticReactions.delete(id);
          else setReaction(entry, emoji);
        }
        if (controls.react || controls.reactors) enhanceReactions(entry);
        if (controls.poll) {
          const accepted = acceptedPolls.get(id);
          if (accepted) {
            const options = [...entry.querySelectorAll('[data-archive-poll-option-key]')];
            if (options.every(option => (option.dataset.archivePollSelected === 'true') === accepted.has(option.dataset.archivePollOptionKey))) {
              acceptedPolls.delete(id);
            } else {
              for (const option of options) option.dataset.archivePollSelected = String(accepted.has(option.dataset.archivePollOptionKey));
            }
          }
          enhancePoll(entry);
        }
        if (selecting) enhanceSelection(entry);
        enhanceMedia(entry);
      },
      reconcileSelection,
      replaceSelected: (previousId, nextId) => {
        if (choose.delete(previousId)) choose.add(nextId);
        if (selectionAnchor === previousId) selectionAnchor = nextId;
      },
      receive(message, refresh) {
        if (message.type === 'earlier-availability' && typeof message.enabled === 'boolean') {
          if (message.enabled && !earlierEnabled) earlierAsked = false;
          earlierEnabled = message.enabled;
        } else if (message.type === 'set-selection' && typeof message.active === 'boolean'
          && (message.messageId === undefined || validId(message.messageId))) {
          setSelection(message.active, message.messageId);
        } else if (message.type === 'step-media' && controls.viewer && validId(message.mediaId)
          && (message.offset === -1 || message.offset === 1)) {
          openMedia(message.mediaId, message.offset);
        } else if (message.type === 'restore-media-focus' && controls.viewer) {
          const replacement = mediaTriggerId && [...document.querySelectorAll(visualSelector)]
            .find(element => element.dataset.archiveMediaId === mediaTriggerId);
          const target = mediaTrigger?.isConnected ? mediaTrigger
            : replacement instanceof HTMLVideoElement ? replacement.parentElement.querySelector('.media-load-button') : replacement;
          target?.focus({ preventScroll: true });
          mediaTrigger = undefined;
          mediaTriggerId = undefined;
        } else if (message.type === 'operator-reaction' && controls.react && validId(message.messageId)
          && (message.emoji === null || typeof message.emoji === 'string' && message.emoji.length <= 32)) {
          const entry = entries.find(item => item.dataset.archiveMessageId === message.messageId);
          if (!entry || !selectable(entry)) return true;
          if (message.emoji === null) optimisticReactions.delete(message.messageId);
          else {
            optimisticReactions.set(message.messageId, message.emoji);
            setReaction(entry, message.emoji);
          }
        } else if (message.type === 'operator-message-deleted' && controls.selection && validId(message.messageId)) {
          hiddenMessages.add(message.messageId);
          const entry = entries.find(item => item.dataset.archiveMessageId === message.messageId);
          if (entry) {
            hideMessage(entry);
            if (selecting) reportSelection();
          }
        } else if (message.type === 'operator-refresh-row' && controls.selection && validId(message.messageId)) {
          refresh(message);
        } else if (message.type === 'operator-jump-message' && controls.selection && validId(message.messageId)) {
          const entry = entries.find(item => item.dataset.archiveMessageId === message.messageId);
          if (!entry?.isConnected || !entry.getClientRects().length) post('show-message', { messageId: message.messageId, scrollTop: window.scrollY });
          else {
            this.suspendEarlier();
            if (message.focus !== false) entry.focus({ preventScroll: true });
            entry.classList.add('archive-focused-message');
            entry.scrollIntoView({ block: 'center' });
            setTimeout(() => entry.classList.remove('archive-focused-message'), 4000);
          }
        } else if (message.type === 'operator-poll-accepted' && controls.poll && validId(message.messageId) &&
          voting.has(message.messageId) && Array.isArray(message.optionIds) && message.optionIds.length <= 32 &&
          message.optionIds.every(value => typeof value === 'string' && value.length <= 160)) {
          acceptedPolls.set(message.messageId, new Set(message.optionIds));
        } else if (message.type === 'poll-vote-result' && controls.poll && validId(message.messageId) && voting.delete(message.messageId)) {
          if (typeof message.html === 'string' && message.html.length <= 8 * 1024 * 1024 && refresh(message)) return;
          const row = entries.find(item => item.dataset.archiveMessageId === message.messageId && item.dataset.archiveMessageKind === 'message');
          row?.querySelector('[data-archive-poll-closed="false"]')?.dispatchEvent(new Event('archive-poll-failed'));
        } else return false;
        return true;
      }
    };
  })();
`;
