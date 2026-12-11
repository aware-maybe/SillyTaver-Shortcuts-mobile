/*
 * Mobile Text Shortcuts — a SillyTavern UI extension.
 *
 * Shows a bar of customizable text-shortcut buttons while you are typing
 * (i.e. while the on-screen keyboard is up). Tapping a button inserts its
 * text at the cursor without closing the keyboard.
 *
 * Uses only the public SillyTavern.getContext() API, so it does not depend on
 * relative import paths and works whether it is installed per-user
 * (data/<user>/extensions) or for all users (public/scripts/extensions/third-party).
 */

const MODULE = 'mobileTextShortcuts';
const LOG = '[Mobile Text Shortcuts]';

const DEFAULT_SHORTCUTS = [
    { label: '*action*', text: '*{{selection}}*', send: false },
    { label: '"speech"', text: '"{{selection}}"', send: false },
    { label: '(OOC)', text: '(OOC: {{selection}})', send: false },
    { label: '{{char}}', text: '{{char}}', send: false },
    { label: '{{user}}', text: '{{user}}', send: false },
    { label: '…', text: '…', send: false },
    { label: '—', text: '—', send: false },
    { label: '↵ newline', text: '\n', send: false },
];

const DEFAULT_SETTINGS = {
    enabled: true,
    showOnDesktop: false,
    scope: 'chat',          // 'chat' | 'all'
    position: 'docked',     // 'docked' | 'floating' (a pill you can open, close and drag)
    pillOpen: true,         // whether the floating pill shows its shortcuts
    pillSpot: null,         // where the pill was dragged: { x, y } as fractions of the visible screen
    layout: 'scroll',       // 'scroll' | 'wrap'
    size: 'medium',         // 'small' | 'medium' | 'large'
    haptics: true,
    resolveMacros: true,
    shortcuts: DEFAULT_SHORTCUTS,
};

const MARKER_RE = /\{\{\s*(cursor|selection)\s*\}\}/gi;
const MARKER_SPLIT_RE = /(\{\{\s*(?:cursor|selection)\s*\}\})/i;
const TEXT_INPUT_TYPES = new Set(['', 'text', 'search', 'tel']);

/* ------------------------------------------------------------------ */
/* Pure helpers (exported so they can be unit-tested outside ST)       */
/* ------------------------------------------------------------------ */

/**
 * Turns a shortcut template into the text to insert and the caret offset.
 * {{selection}} -> the currently highlighted text (or the caret spot if none).
 * {{cursor}}    -> where the caret should end up.
 * @param {string} template
 * @param {string} selected
 * @returns {{ text: string, caret: number }}
 */
export function buildInsertion(template, selected = '') {
    const tpl = String(template ?? '');
    const re = new RegExp(MARKER_RE.source, 'gi');
    let out = '';
    let last = 0;
    let caret = -1;
    let selStart = -1;
    let hasSelMarker = false;
    let m;

    while ((m = re.exec(tpl)) !== null) {
        out += tpl.slice(last, m.index);
        if (m[1].toLowerCase() === 'cursor') {
            if (caret < 0) caret = out.length;
        } else {
            hasSelMarker = true;
            if (selStart < 0) selStart = out.length;
            out += selected;
        }
        last = re.lastIndex;
    }
    out += tpl.slice(last);

    if (caret < 0) {
        caret = (hasSelMarker && !selected) ? selStart : out.length;
    }
    return { text: out, caret };
}

/**
 * Cleans imported / stored shortcut data.
 * @param {any} raw
 * @returns {{label:string,text:string,send:boolean}[]}
 */
export function sanitizeShortcuts(raw) {
    const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.shortcuts) ? raw.shortcuts : null);
    if (!list) return null;
    return list
        .filter(x => x && typeof x === 'object')
        .map(x => ({
            label: typeof x.label === 'string' ? x.label : '',
            text: typeof x.text === 'string' ? x.text : '',
            send: Boolean(x.send),
        }))
        .filter(x => x.label || x.text);
}

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

function ctx() {
    return SillyTavern.getContext();
}

function getSettings() {
    const store = ctx().extensionSettings;
    if (!store[MODULE] || typeof store[MODULE] !== 'object') {
        store[MODULE] = structuredClone(DEFAULT_SETTINGS);
    }
    const s = store[MODULE];
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
        if (s[key] === undefined) s[key] = structuredClone(value);
    }
    if (!Array.isArray(s.shortcuts)) s.shortcuts = structuredClone(DEFAULT_SHORTCUTS);
    return s;
}

function save() {
    ctx().saveSettingsDebounced();
}

function notify(type, msg) {
    if (typeof toastr !== 'undefined' && toastr[type]) toastr[type](msg, 'Text Shortcuts');
    else console.log(LOG, msg);
}

/* ------------------------------------------------------------------ */
/* Field detection                                                     */
/* ------------------------------------------------------------------ */

function isTouchDevice() {
    try {
        return window.matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 0;
    } catch {
        return 'ontouchstart' in window;
    }
}

function isTextField(el) {
    if (!(el instanceof HTMLElement)) return false;
    if (el.closest('.mts-settings') || el.closest('#mts_bar')) return false;
    if (el.readOnly || el.disabled) return false;
    if (el.tagName === 'TEXTAREA') return true;
    if (el.tagName === 'INPUT') {
        return TEXT_INPUT_TYPES.has((el.getAttribute('type') || '').toLowerCase());
    }
    return false;
}

function isChatInput(el) {
    return Boolean(el) && el.id === 'send_textarea';
}

function isEligible(el) {
    const s = getSettings();
    if (!s.enabled) return false;
    if (!s.showOnDesktop && !isTouchDevice()) return false;
    if (!isTextField(el)) return false;
    if (isChatInput(el)) return true;
    return s.scope === 'all';
}

/* ------------------------------------------------------------------ */
/* The shortcut bar                                                    */
/* ------------------------------------------------------------------ */

/** @type {HTMLDivElement|null} */
let bar = null;
/** @type {HTMLInputElement|HTMLTextAreaElement|null} */
let activeField = null;
let savedSelection = null;
let hideTimer = null;

function buildBar() {
    bar = document.createElement('div');
    bar.id = 'mts_bar';
    bar.className = 'mts-bar';
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', 'Text shortcuts');
    bar.hidden = true;
    attachBarEvents(bar);
    attachPillHandle(bar);
    renderBar();
}

function renderBar() {
    if (!bar) return;
    const s = getSettings();
    bar.classList.toggle('mts-wrap', s.layout === 'wrap');
    bar.dataset.size = s.size;
    bar.replaceChildren();
    // The chips sit in their own strip, so in the floating pill they scroll on their own
    // and never slide past the handle. Docked, the strip is invisible to the layout.
    const chips = document.createElement('div');
    chips.className = 'mts-chips';
    bar.append(chips);

    s.shortcuts.forEach((sc, i) => {
        if (!sc || (!sc.label && !sc.text)) return;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'mts-btn';
        btn.tabIndex = -1;
        btn.dataset.index = String(i);
        btn.textContent = sc.label || sc.text.replace(/\n/g, '↵');
        btn.title = sc.text;
        if (sc.send) btn.classList.add('mts-send');
        chips.append(btn);
    });

    // The floating pill's handle: tap to open or close, drag to move. It goes last so the
    // chips keep their colours in order; CSS hides it unless the bar is a pill.
    const handle = document.createElement('button');
    handle.type = 'button';
    handle.className = 'mts-pill-handle';
    handle.tabIndex = -1;
    bar.append(handle);
    paintPillState();

    refresh();
}

function attachBarEvents(el) {
    let touch = null;
    let lastTouchActivation = 0;

    // Keeps the text box focused (and the keyboard open) when a button is pressed.
    el.addEventListener('mousedown', e => e.preventDefault());

    el.addEventListener('touchstart', e => {
        const t = e.changedTouches[0];
        touch = { x: t.clientX, y: t.clientY, moved: false };
    }, { passive: true });

    el.addEventListener('touchmove', e => {
        if (!touch) return;
        const t = e.changedTouches[0];
        if (Math.abs(t.clientX - touch.x) > 8 || Math.abs(t.clientY - touch.y) > 8) touch.moved = true;
    }, { passive: true });

    el.addEventListener('touchcancel', () => { touch = null; }, { passive: true });

    el.addEventListener('touchend', e => {
        const moved = touch?.moved;
        touch = null;
        const btn = e.target instanceof Element ? e.target.closest('.mts-btn') : null;
        if (!btn || moved) return; // a swipe to scroll the bar, not a tap
        if (Date.now() - lastPillToggle < 500) { e.preventDefault(); return; }
        // Cancelling the touchend stops the browser from moving focus to the
        // button, so the keyboard stays open.
        e.preventDefault();
        lastTouchActivation = Date.now();
        activate(btn);
    }, { passive: false });

    // Mouse / keyboard (desktop) path.
    el.addEventListener('click', e => {
        const btn = e.target instanceof Element ? e.target.closest('.mts-btn') : null;
        if (!btn) return;
        e.preventDefault();
        if (Date.now() - lastTouchActivation < 600) return;
        if (Date.now() - lastPillToggle < 500) return;
        activate(btn);
    });
}

function showFor(field) {
    if (!bar) return;
    clearTimeout(hideTimer);
    activeField = field;

    if (!bar.querySelector('.mts-btn')) {
        bar.hidden = true;
        return;
    }

    const s = getSettings();
    const sendForm = document.getElementById('send_form');
    // Floating: a pill you can open, close and drag, for every text box.
    // Docked: above the chat box; other text boxes get a bar on top of the keyboard.
    const mode = s.position === 'floating' ? 'pill'
        : isChatInput(field) && sendForm ? 'docked'
        : 'keyboard';

    if (mode === 'docked') {
        if (bar.nextElementSibling !== sendForm) sendForm.before(bar);
    } else if (bar.parentElement !== document.body) {
        document.body.append(bar);
    }
    bar.classList.toggle('mts-docked', mode === 'docked');
    bar.classList.toggle('mts-keyboard', mode === 'keyboard');
    bar.classList.toggle('mts-pill', mode === 'pill');
    if (mode === 'docked') {
        for (const prop of ['top', 'left', 'width', 'maxWidth']) bar.style[prop] = '';
    }

    bar.classList.toggle('mts-not-chat', !isChatInput(field));
    bar.hidden = false;
    positionFloating();
}

function hideBar() {
    if (bar) bar.hidden = true;
    activeField = null;
    savedSelection = null;
}

function refresh() {
    if (!bar) return;
    const focused = document.activeElement;
    if (isEligible(focused)) showFor(focused);
    else hideBar();
}

/** The part of the page you can see, which shrinks while the keyboard is up. */
function visibleArea() {
    const vv = window.visualViewport;
    return vv
        ? { left: vv.offsetLeft, top: vv.offsetTop, width: vv.width, height: vv.height }
        : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
}

function positionFloating() {
    if (!bar || bar.hidden) return;
    if (bar.classList.contains('mts-keyboard')) positionKeyboardBar();
    else if (bar.classList.contains('mts-pill')) positionPill();
}

/**
 * Keeps the bar for text boxes other than the chat box sitting right on top of the
 * on-screen keyboard, unless that would cover the text box you are typing in.
 */
function positionKeyboardBar() {
    const view = visibleArea();
    const height = bar.offsetHeight;
    const bottom = view.top + view.height;
    let top = bottom - height;
    if (activeField) {
        const box = activeField.getBoundingClientRect();
        const covers = box.bottom > top && box.top < bottom;
        // Move up above it, as long as the bar still fits on screen. A very tall text box
        // has nowhere to go above, so the bar stays on the keyboard and only covers its end.
        if (covers && box.top - height >= view.top) top = box.top - height;
    }
    bar.style.top = `${Math.max(0, Math.round(top))}px`;
    bar.style.left = `${Math.round(view.left)}px`;
    bar.style.width = `${Math.round(view.width)}px`;
    bar.style.maxWidth = '';
}

const PILL_MARGIN = 8;
/** When the pill last opened or closed. The pill can shift as it opens, and the tap's own
 *  click must not land on a chip that has just slid under the finger. */
let lastPillToggle = 0;
/** While dragging, the handle's centre in page pixels; otherwise null. */
let pillDrag = null;

/** Where the pill's handle should be, in page pixels: dragged, saved or the default spot. */
function pillHandleCentre(view, handleSize, height) {
    if (pillDrag) return pillDrag.centre;
    const spot = getSettings().pillSpot;
    if (spot && Number.isFinite(spot.x) && Number.isFinite(spot.y)) {
        return { x: view.left + spot.x * view.width, y: view.top + spot.y * view.height };
    }
    // Not moved yet: bottom right, a little above the chat box so it covers nothing.
    let bottom = view.top + view.height;
    const sendForm = document.getElementById('send_form');
    const sendTop = sendForm ? sendForm.getBoundingClientRect().top : bottom;
    if (sendTop > view.top + height + PILL_MARGIN * 2) bottom = Math.min(bottom, sendTop);
    return {
        x: view.left + view.width - PILL_MARGIN - 6 - handleSize / 2,
        y: bottom - PILL_MARGIN - 6 - height / 2,
    };
}

/** Puts the pill where it belongs, always fully on screen. Open, it grows to the left of its handle. */
function positionPill() {
    const view = visibleArea();
    // Measure at the left edge, so the pill's old spot does not squeeze it.
    bar.style.width = '';
    bar.style.left = `${Math.round(view.left)}px`;
    bar.style.maxWidth = `${Math.round(view.width - PILL_MARGIN * 2)}px`;
    const handle = bar.querySelector('.mts-pill-handle');
    const handleSize = handle ? handle.offsetWidth : 40;
    const width = bar.offsetWidth;
    const height = bar.offsetHeight;
    const centre = pillHandleCentre(view, handleSize, height);

    let left = centre.x + handleSize / 2 + PILL_MARGIN / 2 - width;
    let top = centre.y - height / 2;
    left = Math.min(Math.max(left, view.left + PILL_MARGIN), view.left + view.width - PILL_MARGIN - width);
    top = Math.min(Math.max(top, view.top + PILL_MARGIN), view.top + view.height - PILL_MARGIN - height);
    bar.style.left = `${Math.round(left)}px`;
    bar.style.top = `${Math.round(top)}px`;
}

function paintPillState() {
    if (!bar) return;
    const open = getSettings().pillOpen !== false;
    bar.classList.toggle('mts-pill-closed', !open);
    const handle = bar.querySelector('.mts-pill-handle');
    if (handle) {
        handle.title = open ? 'Hide shortcuts (drag to move)' : 'Show shortcuts (drag to move)';
        handle.setAttribute('aria-label', handle.title);
        handle.setAttribute('aria-expanded', String(open));
        handle.innerHTML = `<i class="fa-solid ${open ? 'fa-chevron-right' : 'fa-bolt'}" aria-hidden="true"></i>`;
    }
}

function togglePill() {
    lastPillToggle = Date.now();
    const s = getSettings();
    s.pillOpen = s.pillOpen === false;
    save();
    paintPillState();
    positionFloating();
}

/** Tap the handle to open or close the pill; drag it to move the pill anywhere. */
function attachPillHandle(el) {
    let press = null;

    el.addEventListener('pointerdown', e => {
        const handle = e.target instanceof Element ? e.target.closest('.mts-pill-handle') : null;
        if (!handle || !el.classList.contains('mts-pill') || (e.button ?? 0) !== 0) return;
        const box = handle.getBoundingClientRect();
        press = {
            id: e.pointerId,
            x: e.clientX,
            y: e.clientY,
            centre: { x: box.left + box.width / 2, y: box.top + box.height / 2 },
            moved: false,
        };
        try { handle.setPointerCapture(e.pointerId); } catch { /* not supported */ }
    });

    el.addEventListener('pointermove', e => {
        if (!press || e.pointerId !== press.id) return;
        const dx = e.clientX - press.x;
        const dy = e.clientY - press.y;
        if (!press.moved && Math.hypot(dx, dy) < 8) return;
        press.moved = true;
        el.classList.add('mts-pill-dragging');
        pillDrag = { centre: { x: press.centre.x + dx, y: press.centre.y + dy } };
        positionPill();
    });

    const finish = e => {
        if (!press || e.pointerId !== press.id) return;
        const wasDrag = press.moved;
        press = null;
        el.classList.remove('mts-pill-dragging');
        if (wasDrag && pillDrag) {
            // Save where the handle ended up, after keeping the pill on screen.
            const handle = el.querySelector('.mts-pill-handle');
            const box = handle.getBoundingClientRect();
            const view = visibleArea();
            const s = getSettings();
            s.pillSpot = {
                x: (box.left + box.width / 2 - view.left) / view.width,
                y: (box.top + box.height / 2 - view.top) / view.height,
            };
            pillDrag = null;
            save();
            positionPill();
        } else if (e.type === 'pointerup') {
            togglePill();
        }
    };
    el.addEventListener('pointerup', finish);
    el.addEventListener('pointercancel', e => {
        if (press && e.pointerId === press.id) pillDrag = null;
        finish(e);
        positionFloating();
    });

    // Cancelling the touch end stops the browser moving focus to the handle, so the keyboard stays open.
    el.addEventListener('touchend', e => {
        if (e.target instanceof Element && e.target.closest('.mts-pill-handle')) e.preventDefault();
    }, { passive: false });
}

/* ------------------------------------------------------------------ */
/* Inserting text                                                      */
/* ------------------------------------------------------------------ */

async function resolveMacros(template) {
    const substitute = ctx().substituteParams;
    if (typeof substitute !== 'function' || !template.includes('{{')) return template;

    // Substitute everything except our own {{cursor}} / {{selection}} markers.
    const parts = template.split(MARKER_SPLIT_RE);
    for (let i = 0; i < parts.length; i += 2) {
        if (!parts[i].includes('{{')) continue;
        try {
            const result = await substitute(parts[i]);
            if (typeof result === 'string') parts[i] = result;
        } catch (err) {
            console.warn(LOG, 'Macro substitution failed', err);
        }
    }
    return parts.join('');
}

function insertTemplate(field, template) {
    let start = field.selectionStart;
    let end = field.selectionEnd;
    if (start == null || end == null) {
        start = end = field.value.length;
    }
    const selected = field.value.slice(start, end);
    const { text, caret } = buildInsertion(template, selected);
    if (text === '' && start === end) return;

    let inserted = false;
    if (document.activeElement === field) {
        try {
            field.setSelectionRange(start, end);
            // execCommand keeps native undo history and fires a real "input" event.
            inserted = document.execCommand('insertText', false, text);
        } catch {
            inserted = false;
        }
    }
    if (!inserted) {
        field.setRangeText(text, start, end, 'end');
        field.dispatchEvent(new Event('input', { bubbles: true }));
    }

    const pos = start + caret;
    try { field.setSelectionRange(pos, pos); } catch { /* not all inputs allow it */ }
}

async function activate(btn) {
    const s = getSettings();
    const shortcut = s.shortcuts[Number(btn.dataset.index)];
    const field = activeField;
    if (!shortcut || !field || !field.isConnected) return;

    if (s.haptics && typeof navigator.vibrate === 'function') {
        try { navigator.vibrate(8); } catch { /* ignore */ }
    }

    // Fallback in case some browser still stole focus.
    if (document.activeElement !== field) {
        field.focus({ preventScroll: true });
        if (savedSelection) {
            try { field.setSelectionRange(savedSelection.start, savedSelection.end); } catch { /* ignore */ }
        }
    }

    const chat = isChatInput(field);
    let template = String(shortcut.text ?? '');
    if (chat && s.resolveMacros) template = await resolveMacros(template);

    insertTemplate(field, template);

    if (chat && shortcut.send) {
        document.getElementById('send_but')?.click();
    }
}

/* ------------------------------------------------------------------ */
/* Global listeners                                                    */
/* ------------------------------------------------------------------ */

function bindGlobalEvents() {
    document.addEventListener('focusin', e => {
        if (isEligible(e.target)) showFor(e.target);
    }, true);

    document.addEventListener('focusout', e => {
        const target = e.target;
        if (target === activeField && target.selectionStart != null) {
            savedSelection = { start: target.selectionStart, end: target.selectionEnd };
        }
        clearTimeout(hideTimer);
        hideTimer = setTimeout(() => {
            const now = document.activeElement;
            if (isEligible(now)) {
                if (now !== activeField || bar.hidden) showFor(now);
            } else {
                hideBar();
            }
        }, 120);
    }, true);

    const vv = window.visualViewport;
    if (vv) {
        vv.addEventListener('resize', positionFloating);
        vv.addEventListener('scroll', positionFloating);
    }
    window.addEventListener('resize', positionFloating);
    // The chat box grows as you type more lines, which moves the send area up.
    document.addEventListener('input', () => requestAnimationFrame(positionFloating), true);
}

/* ------------------------------------------------------------------ */
/* Settings panel                                                      */
/* ------------------------------------------------------------------ */

function iconButton(icon, title, onClick) {
    const b = document.createElement('div');
    b.className = `menu_button mts-icon-btn fa-solid ${icon}`;
    b.title = title;
    b.setAttribute('role', 'button');
    b.addEventListener('click', onClick);
    return b;
}

function renderList() {
    const list = document.getElementById('mts_list');
    if (!list) return;
    const s = getSettings();
    list.replaceChildren();

    if (!s.shortcuts.length) {
        const empty = document.createElement('div');
        empty.className = 'mts-empty';
        empty.textContent = 'No shortcuts yet. Tap Add to create one.';
        list.append(empty);
        return;
    }

    s.shortcuts.forEach((sc, i) => {
        const item = document.createElement('div');
        item.className = 'mts-item';

        const top = document.createElement('div');
        top.className = 'mts-item-top';

        const label = document.createElement('input');
        label.type = 'text';
        label.className = 'text_pole mts-label';
        label.placeholder = 'Button label';
        label.value = sc.label;
        label.addEventListener('input', () => {
            sc.label = label.value;
            save();
            renderBar();
        });

        const sendWrap = document.createElement('label');
        sendWrap.className = 'checkbox_label mts-send-toggle';
        sendWrap.title = 'Send the message right after inserting (chat box only)';
        const send = document.createElement('input');
        send.type = 'checkbox';
        send.checked = Boolean(sc.send);
        send.addEventListener('change', () => {
            sc.send = send.checked;
            save();
            renderBar();
        });
        const sendText = document.createElement('span');
        sendText.textContent = 'Send';
        sendWrap.append(send, sendText);

        const up = iconButton('fa-arrow-up', 'Move up', () => move(i, -1));
        const down = iconButton('fa-arrow-down', 'Move down', () => move(i, 1));
        const del = iconButton('fa-trash-can', 'Delete', () => {
            s.shortcuts.splice(i, 1);
            save();
            renderList();
            renderBar();
        });
        del.classList.add('mts-danger');
        if (i === 0) up.classList.add('disabled');
        if (i === s.shortcuts.length - 1) down.classList.add('disabled');

        top.append(label, sendWrap, up, down, del);

        const text = document.createElement('textarea');
        text.className = 'text_pole mts-text';
        text.rows = 2;
        text.placeholder = 'Text to insert. Use the buttons below to add the highlighted text or the cursor spot.';
        text.value = sc.text;

        const preview = document.createElement('div');
        preview.className = 'mts-preview';
        paintPreview(preview, sc.text);

        text.addEventListener('input', () => {
            sc.text = text.value;
            save();
            renderBar();
            paintPreview(preview, sc.text);
        });

        item.append(top, text, buildPieceChips(text), preview);
        list.append(item);
    });
}

/* The pieces you can drop into a shortcut's text with a tap, so nobody has to type
 * {{selection}} or {{cursor}} by hand. */
const EDITOR_PIECES = [
    { label: 'Highlighted text', icon: 'fa-i-cursor', insert: '{{selection}}', hint: 'Whatever you have highlighted goes here. With nothing highlighted, the cursor lands here instead.' },
    { label: 'Cursor here', icon: 'fa-location-crosshairs', insert: '{{cursor}}', hint: 'Where the cursor ends up after the shortcut is inserted.' },
    { label: '{{char}}', insert: '{{char}}', hint: "The character's name" },
    { label: '{{user}}', insert: '{{user}}', hint: 'Your persona name' },
    { label: '↵ New line', insert: '\n', hint: 'A line break' },
];

/** Puts a piece into the shortcut's text box at its cursor, replacing anything highlighted there. */
function insertPiece(field, piece) {
    let start = field.selectionStart ?? field.value.length;
    let end = field.selectionEnd ?? start;
    if (document.activeElement !== field && start === 0 && end === 0 && field.value) {
        // Never been tapped into: add at the end, which is nearly always what you want.
        start = end = field.value.length;
    }
    field.focus({ preventScroll: true });
    field.setRangeText(piece, start, end, 'end');
    field.dispatchEvent(new Event('input', { bubbles: true }));
}

/** A row of buttons under a shortcut's text box that add the special pieces for you. */
function buildPieceChips(field) {
    const row = document.createElement('div');
    row.className = 'mts-pieces';
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', 'Add to the text');

    const lead = document.createElement('span');
    lead.className = 'mts-pieces-lead';
    lead.textContent = 'Add:';
    row.append(lead);

    let lastTouch = 0;
    for (const piece of EDITOR_PIECES) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'mts-piece';
        chip.title = piece.hint;
        if (piece.icon) {
            const icon = document.createElement('i');
            icon.className = `fa-solid ${piece.icon}`;
            icon.setAttribute('aria-hidden', 'true');
            chip.append(icon);
        }
        chip.append(document.createTextNode(piece.label));
        // Keep the text box focused, so the keyboard stays up and the cursor stays put.
        chip.addEventListener('mousedown', e => e.preventDefault());
        chip.addEventListener('touchend', e => {
            e.preventDefault();
            lastTouch = Date.now();
            insertPiece(field, piece.insert);
        }, { passive: false });
        chip.addEventListener('click', e => {
            e.preventDefault();
            if (Date.now() - lastTouch < 600) return;
            insertPiece(field, piece.insert);
        });
        row.append(chip);
    }
    return row;
}

const PREVIEW_SAMPLE = '\uE000';
const PREVIEW_CARET = '\uE001';

/** Shows what a shortcut will do, with "your text" standing in for what you highlight. */
function paintPreview(box, template) {
    box.replaceChildren();
    const tpl = String(template ?? '');
    if (!tpl) {
        box.hidden = true;
        return;
    }
    box.hidden = false;
    const { text, caret } = buildInsertion(tpl, PREVIEW_SAMPLE);
    const shown = text.slice(0, caret) + PREVIEW_CARET + text.slice(caret);

    const lead = document.createElement('span');
    lead.className = 'mts-preview-lead';
    lead.textContent = 'Preview: ';
    box.append(lead);

    for (const part of shown.split(/([\uE000\uE001])/)) {
        if (!part) continue;
        if (part === PREVIEW_SAMPLE) {
            const mark = document.createElement('mark');
            mark.className = 'mts-preview-sample';
            mark.textContent = 'your text';
            box.append(mark);
        } else if (part === PREVIEW_CARET) {
            const bar = document.createElement('span');
            bar.className = 'mts-preview-caret';
            bar.title = 'The cursor ends up here';
            box.append(bar);
        } else {
            box.append(document.createTextNode(part));
        }
    }
}

function move(index, delta) {
    const s = getSettings();
    const target = index + delta;
    if (target < 0 || target >= s.shortcuts.length) return;
    const [item] = s.shortcuts.splice(index, 1);
    s.shortcuts.splice(target, 0, item);
    save();
    renderList();
    renderBar();
}

function exportShortcuts() {
    const s = getSettings();
    const data = JSON.stringify({ format: 'mobile-text-shortcuts', version: 1, shortcuts: s.shortcuts }, null, 2);
    const blob = new Blob([data], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'mobile-text-shortcuts.json';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
}

async function importShortcuts(file) {
    try {
        const parsed = JSON.parse(await file.text());
        const clean = sanitizeShortcuts(parsed);
        if (!clean) throw new Error('No shortcut list found in that file.');
        getSettings().shortcuts = clean;
        save();
        renderList();
        renderBar();
        notify('success', `Imported ${clean.length} shortcut${clean.length === 1 ? '' : 's'}.`);
    } catch (err) {
        console.error(LOG, err);
        notify('error', `Import failed: ${err.message}`);
    }
}

async function addSettingsPanel() {
    const response = await fetch(new URL('settings.html', import.meta.url));
    if (!response.ok) throw new Error(`Could not load settings.html (${response.status})`);
    const html = await response.text();

    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!container) throw new Error('Extensions settings container not found');
    container.insertAdjacentHTML('beforeend', html);
    container.querySelector('.mts-settings .inline-drawer-content')?.append(buildStarkitLookControls());

    const s = getSettings();
    const $id = id => document.getElementById(id);

    const bindCheckbox = (id, key) => {
        const el = $id(id);
        el.checked = Boolean(s[key]);
        el.addEventListener('change', () => {
            s[key] = el.checked;
            save();
            renderBar();
        });
    };
    const bindSelect = (id, key) => {
        const el = $id(id);
        el.value = s[key];
        el.addEventListener('change', () => {
            s[key] = el.value;
            save();
            renderBar();
        });
    };

    bindCheckbox('mts_enabled', 'enabled');
    bindCheckbox('mts_desktop', 'showOnDesktop');
    bindCheckbox('mts_haptics', 'haptics');
    bindCheckbox('mts_macros', 'resolveMacros');
    bindSelect('mts_scope', 'scope');
    bindSelect('mts_position', 'position');
    bindSelect('mts_layout', 'layout');
    bindSelect('mts_size', 'size');

    $id('mts_add').addEventListener('click', () => {
        s.shortcuts.push({ label: '', text: '', send: false });
        save();
        renderList();
        const labels = document.querySelectorAll('#mts_list .mts-label');
        labels[labels.length - 1]?.focus();
    });

    $id('mts_reset').addEventListener('click', () => {
        if (!window.confirm('Replace all your shortcuts with the defaults?')) return;
        s.shortcuts = structuredClone(DEFAULT_SHORTCUTS);
        save();
        renderList();
        renderBar();
    });

    $id('mts_export').addEventListener('click', exportShortcuts);

    const fileInput = $id('mts_import_file');
    $id('mts_import').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
        const file = fileInput.files?.[0];
        fileInput.value = '';
        if (file) importShortcuts(file);
    });

    renderList();
}

/* ------------------------------------------------------------------ */
/* Startup                                                             */
/* ------------------------------------------------------------------ */

/* ---------- Starkit look ----------
 * Three looks: Space Age (the default), Cosmic Arcade, and Classic, which follows your
 * SillyTavern theme. This extension has two choices of its own, which change only this extension:
 *   panelStyle  its settings panel
 *   style       everything outside it (the shortcut bar)
 * They are saved in extensionSettings.starkit.ships.mts. The Starkit Hangar's choices are
 * saved at the top of extensionSettings.starkit and set every Starkit extension at once: they
 * clear each extension's own choice, and a choice left unset here follows the Hangar.
 * Cosmic Arcade is built on Space Age: both put the Space Age class on <body>, and Arcade adds
 * its own class, which recolours and reshapes the Space Age rules.
 * Every copy of the controls listens for "starkit:look" to stay in step. */
const STARKIT_ID = 'mts';
const STARKIT_LOOKS = [
    { key: 'panelStyle', cls: 'mts-space-age-panels', arcade: 'mts-arcade-panels', label: 'Settings panel', hint: 'These settings' },
    { key: 'style', cls: 'mts-space-age', arcade: 'mts-arcade', label: 'Outside the panel', hint: 'The shortcut bar' },
];
const STARKIT_THEMES = [
    { value: 'space-age', name: 'Space Age', note: "Retro '72 sunset stripes" },
    { value: 'arcade', name: 'Cosmic Arcade', note: 'Neon, pixel type and scanlines' },
    { value: 'classic', name: 'Classic', note: 'Follows your SillyTavern theme' },
];

function normalizeStarkitLook(value) {
    return value === 'classic' || value === 'arcade' ? value : 'space-age';
}

function getStarkitLook(key) {
    const all = SillyTavern.getContext().extensionSettings?.starkit ?? {};
    const own = all.ships?.[STARKIT_ID] ?? {};
    // Before there were two switches, "style" set both; the panels follow it until set on their own.
    const value = own[key] ?? (key === 'panelStyle' ? (all.panelStyle ?? all.style) : all.style);
    return normalizeStarkitLook(value);
}

function applyStarkitStyle() {
    try {
        for (const look of STARKIT_LOOKS) {
            const value = getStarkitLook(look.key);
            document.body.classList.toggle(look.cls, value !== 'classic');
            document.body.classList.toggle(look.arcade, value === 'arcade');
        }
    } catch { /* keep the current look */ }
}

// The Hangar, or this extension's own controls, changed a look.
document.addEventListener('starkit:look', applyStarkitStyle);

function setStarkitLook(key, value) {
    const c = SillyTavern.getContext();
    const isObject = v => v && typeof v === 'object';
    if (!isObject(c.extensionSettings.starkit)) c.extensionSettings.starkit = {};
    const all = c.extensionSettings.starkit;
    if (!isObject(all.ships)) all.ships = {};
    if (!isObject(all.ships[STARKIT_ID])) all.ships[STARKIT_ID] = {};
    all.ships[STARKIT_ID][key] = normalizeStarkitLook(value);
    c.saveSettingsDebounced();
    document.dispatchEvent(new CustomEvent('starkit:look'));
}

/** Three colour dots that preview a look. */
function starkitSwatch(value) {
    return `<span class="starkit-sw starkit-sw-${value}" aria-hidden="true"><i></i><i></i><i></i></span>`;
}

/** The two Look dropdowns, ready to drop into a settings drawer. */
function buildStarkitLookControls() {
    const box = document.createElement('div');
    box.className = 'starkit-look';
    let openKey = null;
    const paint = () => {
        box.innerHTML = '<div class="starkit-look-title">Look <small>this extension only</small></div>' + STARKIT_LOOKS.map(look => {
            const current = getStarkitLook(look.key);
            const theme = STARKIT_THEMES.find(t => t.value === current);
            const open = openKey === look.key;
            const options = STARKIT_THEMES.map(t => `
                <button type="button" role="option" class="starkit-dd-opt${t.value === current ? ' is-on' : ''}" data-key="${look.key}" data-value="${t.value}" aria-selected="${t.value === current}">
                    ${starkitSwatch(t.value)}<span class="starkit-dd-text"><b>${t.name}</b><small>${t.note}</small></span><i class="fa-solid fa-check starkit-dd-check" aria-hidden="true"></i>
                </button>`).join('');
            return `<div class="starkit-look-row">
                <div class="starkit-look-text"><span>${look.label}</span><small>${look.hint}</small></div>
                <div class="starkit-dd${open ? ' is-open' : ''}">
                    <button type="button" class="starkit-dd-btn" data-toggle="${look.key}" aria-haspopup="listbox" aria-expanded="${open}" aria-label="${look.label}: ${theme.name}">
                        ${starkitSwatch(current)}<span class="starkit-dd-name">${theme.name}</span><i class="fa-solid fa-chevron-down starkit-dd-chev" aria-hidden="true"></i>
                    </button>
                    <div class="starkit-dd-menu" role="listbox" aria-label="${look.label}"${open ? '' : ' hidden'}>${options}</div>
                </div>
            </div>`;
        }).join('');
    };
    box.addEventListener('click', event => {
        const toggle = event.target.closest('.starkit-dd-btn');
        if (toggle) {
            openKey = openKey === toggle.dataset.toggle ? null : toggle.dataset.toggle;
            paint();
            box.querySelector('.starkit-dd.is-open .starkit-dd-opt.is-on')?.focus();
            return;
        }
        const option = event.target.closest('.starkit-dd-opt');
        if (option) {
            openKey = null;
            setStarkitLook(option.dataset.key, option.dataset.value);
            box.querySelector(`.starkit-dd-btn[data-toggle="${option.dataset.key}"]`)?.focus();
        }
    });
    box.addEventListener('keydown', event => {
        if (event.key === 'Escape' && openKey) {
            const key = openKey;
            openKey = null;
            paint();
            box.querySelector(`.starkit-dd-btn[data-toggle="${key}"]`)?.focus();
            event.stopPropagation();
        }
    });
    // A tap anywhere else closes an open list.
    document.addEventListener('click', event => {
        // A tap on this box's own button redraws it, so its target is no longer on the page: skip those.
        if (openKey && event.target.isConnected && !box.contains(event.target)) { openKey = null; paint(); }
    });
    document.addEventListener('starkit:look', paint);
    paint();
    return box;
}

async function init() {
    try {
        applyStarkitStyle();
        getSettings();
        buildBar();
        bindGlobalEvents();
    } catch (err) {
        console.error(LOG, 'Failed to start', err);
        return;
    }
    try {
        await addSettingsPanel();
    } catch (err) {
        console.error(LOG, 'Settings panel failed to load', err);
    }
    console.log(LOG, 'Loaded');
}

if (typeof window !== 'undefined' && window.SillyTavern?.getContext) {
    if (typeof window.jQuery === 'function') window.jQuery(() => init());
    else init();
}
