/**
 * Weather Station — Telegram Bot Guide Page Logic
 *
 * Handles theme toggling, background particles, bot metadata lookup from
 * /api/telegram/info using safe DOM APIs, and handle copy-to-clipboard.
 */

const CONFIG = {
    API_BASE: window.location.origin,
    PARTICLE_COUNT: 30,
    TELEGRAM_USERNAME_RE: /^[A-Za-z0-9_]{3,64}$/,
    COPY_FEEDBACK_MS: 2000,
};

const state = {
    theme: localStorage.getItem('theme') || 'dark',
    botHandle: null,
    copyTimer: null,
};

// ─── Initialization ───
document.addEventListener('DOMContentLoaded', () => {
    initTheme();
    initParticles();
    initEventListeners();
    fetchBotInfo();
});

// ─── Theme ───
function initTheme() {
    document.documentElement.setAttribute('data-theme', state.theme);
    updateThemeIcon();
}

function toggleTheme() {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', state.theme);
    localStorage.setItem('theme', state.theme);
    updateThemeIcon();
}

function updateThemeIcon() {
    const icon = document.querySelector('.theme-icon');
    if (icon) {
        icon.textContent = state.theme === 'dark' ? '🌙' : '☀️';
    }
}

// ─── Particles Background ───
function initParticles() {
    const container = document.getElementById('particles');
    if (!container) return;

    for (let i = 0; i < CONFIG.PARTICLE_COUNT; i++) {
        const particle = document.createElement('div');
        particle.classList.add('particle');
        particle.style.left = `${Math.random() * 100}%`;
        particle.style.animationDuration = `${8 + Math.random() * 12}s`;
        particle.style.animationDelay = `${Math.random() * 10}s`;
        particle.style.width = `${1 + Math.random() * 2}px`;
        particle.style.height = particle.style.width;
        container.appendChild(particle);
    }
}

// ─── Event Listeners ───
function initEventListeners() {
    const themeToggle = document.getElementById('themeToggle');
    if (themeToggle) {
        themeToggle.addEventListener('click', toggleTheme);
    }

    const telegramLink = document.getElementById('botTelegramLink');
    if (telegramLink) {
        telegramLink.addEventListener('click', (event) => {
            if (telegramLink.classList.contains('is-disabled') || telegramLink.getAttribute('aria-disabled') === 'true') {
                event.preventDefault();
            }
        });
    }

    const copyBtn = document.getElementById('copyBotHandleBtn');
    if (copyBtn) {
        copyBtn.addEventListener('click', handleCopyBotHandle);
    }
}

// ─── Telegram Bot Info ───
async function fetchBotInfo() {
    try {
        const response = await fetch(`${CONFIG.API_BASE}/api/telegram/info`);
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        const data = await response.json();

        const isValidUsername =
            data &&
            data.enabled === true &&
            typeof data.username === 'string' &&
            CONFIG.TELEGRAM_USERNAME_RE.test(data.username);

        if (!isValidUsername) {
            setBotDisabledState('Bot en preparación');
            return;
        }

        const telegramUrl = `https://t.me/${data.username}`;
        if (!telegramUrl.startsWith('https://t.me/')) {
            setBotDisabledState('Bot no disponible por ahora');
            return;
        }

        setBotEnabledState(data.username, telegramUrl);
    } catch (error) {
        console.error('Error fetching Telegram bot info:', error);
        setBotDisabledState('Bot no disponible por ahora');
    }
}

function setBotEnabledState(username, telegramUrl) {
    const handle = `@${username}`;
    state.botHandle = handle;

    updateStatusPill(true, `Bot activo (${handle})`);

    const handleEl = document.getElementById('botHandleText');
    if (handleEl) {
        handleEl.textContent = handle;
    }

    const telegramLink = document.getElementById('botTelegramLink');
    if (telegramLink) {
        telegramLink.setAttribute('href', telegramUrl);
        telegramLink.setAttribute('rel', 'noopener noreferrer');
        telegramLink.setAttribute('aria-disabled', 'false');
        telegramLink.classList.remove('is-disabled');
    }

    const copyBtn = document.getElementById('copyBotHandleBtn');
    if (copyBtn) {
        copyBtn.disabled = false;
    }
}

function setBotDisabledState(statusMessage) {
    state.botHandle = null;

    updateStatusPill(false, statusMessage);

    const handleEl = document.getElementById('botHandleText');
    if (handleEl) {
        handleEl.textContent = statusMessage;
    }

    const telegramLink = document.getElementById('botTelegramLink');
    if (telegramLink) {
        telegramLink.setAttribute('href', '#');
        telegramLink.setAttribute('aria-disabled', 'true');
        telegramLink.classList.add('is-disabled');
    }

    const copyBtn = document.getElementById('copyBotHandleBtn');
    if (copyBtn) {
        copyBtn.disabled = true;
    }
}

function updateStatusPill(isOnline, message) {
    const pill = document.getElementById('botStatusPill');
    if (!pill) return;

    const dot = pill.querySelector('.pulse-dot');
    const textEl = pill.querySelector('.update-text');
    if (dot) {
        dot.classList.toggle('error', !isOnline);
    }
    if (textEl) {
        textEl.textContent = message;
    }
}

// ─── Clipboard Copy ───
async function handleCopyBotHandle() {
    if (!state.botHandle) return;

    const copyBtn = document.getElementById('copyBotHandleBtn');
    const copied = await copyTextToClipboard(state.botHandle);

    if (!copyBtn || !copied) return;

    if (state.copyTimer) {
        clearTimeout(state.copyTimer);
    }

    copyBtn.textContent = '✅ Copiado';
    state.copyTimer = setTimeout(() => {
        copyBtn.textContent = '📋 Copiar usuario';
        state.copyTimer = null;
    }, CONFIG.COPY_FEEDBACK_MS);
}

async function copyTextToClipboard(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch (err) {
            console.warn('Clipboard API failed, trying fallback:', err);
        }
    }

    // Legacy fallback for restricted or non-secure contexts
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    document.body.appendChild(textarea);
    textarea.select();

    let ok = false;
    try {
        ok = document.execCommand('copy');
    } catch (err) {
        console.error('Fallback copy failed:', err);
    } finally {
        document.body.removeChild(textarea);
    }
    return ok;
}
