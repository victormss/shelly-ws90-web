/**
 * Weather Station — Chart.js Configuration and Management
 *
 * Creates and updates responsive time-series charts for
 * temperature, humidity, pressure, wind, UV index, and illuminance data,
 * with optional previous-day comparison overlay (Cloudflare Worker API).
 */

// ─── Constants & State ───
const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const COMPARE_SUPPORTED_RANGES = new Set(['1h', '6h', '12h', '24h', '7d', '30d']);
const COMPARE_STORAGE_KEY = 'compareYesterday';

let chartTemp = null;
let chartHumidity = null;
let chartPressure = null;
let chartWind = null;
let chartUV = null;
let chartIlluminance = null;

let compareEnabled = loadComparePreference();
let compareApiAvailable = true;
let activeFetchToken = 0;

let chartDataCache = {
    range: '24h',
    current: [],
    previous: [],
    offsetHours: 24,
};

function loadComparePreference() {
    try {
        const stored = localStorage.getItem(COMPARE_STORAGE_KEY);
        return stored === null ? true : stored !== 'false';
    } catch {
        return true;
    }
}

function saveComparePreference(enabled) {
    try {
        localStorage.setItem(COMPARE_STORAGE_KEY, String(enabled));
    } catch {
        // Ignore storage quota / privacy mode errors
    }
}

function isCompareActiveForRange(range) {
    return compareApiAvailable && compareEnabled && COMPARE_SUPPORTED_RANGES.has(range);
}

// ─── Custom Interaction Mode (nearest point along X per visible dataset) ───
const INTERACTION_MODE = (() => {
    if (typeof Chart !== 'undefined' && Chart.Interaction?.modes && Chart.helpers?.getRelativePosition) {
        Chart.Interaction.modes.nearestXPerDataset = function (chart, e, _options, useFinalPosition) {
            const position = Chart.helpers.getRelativePosition(e, chart);
            const chartArea = chart.chartArea;
            if (
                !chartArea ||
                position.x < chartArea.left - 8 ||
                position.x > chartArea.right + 8 ||
                position.y < chartArea.top - 8 ||
                position.y > chartArea.bottom + 8
            ) {
                return [];
            }

            const items = [];
            const maxHorizontalDistancePx = 48;

            chart.getSortedVisibleDatasetMetas().forEach((meta) => {
                let closest = null;
                let minDist = Infinity;

                meta.data.forEach((element, index) => {
                    if (element.skip) return;
                    const props = element.getProps(['x', 'y'], useFinalPosition);
                    if (!Number.isFinite(props.x) || !Number.isFinite(props.y)) return;

                    const dist = Math.abs(props.x - position.x);
                    if (dist < minDist) {
                        minDist = dist;
                        closest = { element, datasetIndex: meta.index, index };
                    }
                });

                if (closest && minDist <= maxHorizontalDistancePx) {
                    items.push(closest);
                }
            });

            return items;
        };
        return 'nearestXPerDataset';
    }
    return 'index';
})();

// ─── Subtle Vertical Crosshair Plugin ───
const crosshairPlugin = {
    id: 'weatherCrosshair',
    afterDatasetsDraw(chart) {
        const activeElements = chart.tooltip?.getActiveElements?.() || [];
        if (activeElements.length === 0) return;

        const primary = activeElements.find((el) => el.datasetIndex === 0) || activeElements[0];
        const x = primary?.element?.x;
        const { top, bottom } = chart.chartArea || {};
        if (!Number.isFinite(x) || !Number.isFinite(top) || !Number.isFinite(bottom)) return;

        const ctx = chart.ctx;
        ctx.save();
        ctx.beginPath();
        ctx.setLineDash([3, 3]);
        ctx.lineWidth = 1;
        ctx.strokeStyle = chart.$crosshairColor || 'rgba(148, 163, 184, 0.25)';
        ctx.moveTo(x, top);
        ctx.lineTo(x, bottom);
        ctx.stroke();
        ctx.restore();
    },
};

// ─── Range Labels & Moving Average Helpers ───
function getCompareRangeConfig(range) {
    if (range === '7d') {
        return {
            defaultOffsetHours: 7 * 24,
            toggleText: 'Comparar 7d ant.',
            toggleTitle: 'Comparar cada gráfica con los 7 días anteriores',
            currentLabel: 'Últ. 7d',
            previousLabel: '7d ant.',
            windCurrentSuffix: '7d',
            windPreviousSuffix: '7d ant.',
            smoothWindowMs: 0,
        };
    }
    if (range === '30d') {
        return {
            defaultOffsetHours: 30 * 24,
            toggleText: 'Comparar 30d ant.',
            toggleTitle: 'Comparar tendencia suavizada (media 24h) con los 30 días anteriores',
            currentLabel: 'Media 24h (30d)',
            previousLabel: 'Media 24h (30d ant.)',
            windCurrentSuffix: '30d',
            windPreviousSuffix: '30d ant.',
            smoothWindowMs: MS_PER_DAY,
        };
    }
    return {
        defaultOffsetHours: 24,
        toggleText: 'Comparar ayer',
        toggleTitle: 'Comparar cada gráfica con los datos de ayer',
        currentLabel: 'Hoy',
        previousLabel: 'Ayer',
        windCurrentSuffix: 'Hoy',
        windPreviousSuffix: 'Ayer',
        smoothWindowMs: 0,
    };
}

function getWindAvgConfig(range) {
    if (range === '1h') {
        return { windowMs: 15 * 60 * 1000, label: 'Media 15m' };
    }
    if (range === '6h') {
        return { windowMs: 30 * 60 * 1000, label: 'Media 30m' };
    }
    if (range === '7d') {
        return { windowMs: 6 * MS_PER_HOUR, label: 'Media 6h' };
    }
    if (range === '30d') {
        return { windowMs: MS_PER_DAY, label: 'Media 24h' };
    }
    return { windowMs: MS_PER_HOUR, label: 'Media 1h' };
}

/**
 * Compute a causal O(n) sliding-window average over sorted `{ x: Date, y: number }` points.
 */
function computeMovingAverage(points, windowMs) {
    if (!Array.isArray(points) || points.length === 0) return [];

    const result = [];
    let left = 0;
    let runningSum = 0;

    for (let right = 0; right < points.length; right++) {
        const currentTime = points[right].x.getTime();
        runningSum += points[right].y;

        while (left < right && currentTime - points[left].x.getTime() > windowMs) {
            runningSum -= points[left].y;
            left += 1;
        }

        const count = right - left + 1;
        result.push({
            x: points[right].x,
            y: Number((runningSum / count).toFixed(2)),
        });
    }

    return result;
}

// ─── Formatting Helpers ───
const tooltipDateFormatter = new Intl.DateTimeFormat('es-ES', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
});

function formatTooltipTimestamp(ms) {
    if (!Number.isFinite(ms)) return '';
    return tooltipDateFormatter.format(new Date(ms)).replace(', ', ' · ');
}

function formatMetricValue(metric, value) {
    if (!Number.isFinite(value)) return '--';
    switch (metric) {
        case 'temperature':
            return `${value.toFixed(1)} °C`;
        case 'humidity':
            return `${value.toFixed(1)} %`;
        case 'pressure':
            return `${value.toFixed(1)} hPa`;
        case 'wind':
            return `${value.toFixed(1)} km/h`;
        case 'uv':
            return value.toFixed(1);
        case 'illuminance': {
            if (Math.abs(value) >= 1000) {
                return `${(value / 1000).toFixed(1)}K lux`;
            }
            return `${Math.round(value)} lux`;
        }
        default:
            return String(value);
    }
}

function formatMetricDelta(metric, delta) {
    if (!Number.isFinite(delta)) return '';
    const sign = delta > 0.005 ? '+' : delta < -0.005 ? '−' : '';
    const absVal = Math.abs(delta);

    switch (metric) {
        case 'temperature':
            return `${sign}${absVal.toFixed(1)} °C`;
        case 'humidity':
            return `${sign}${absVal.toFixed(1)} %`;
        case 'pressure':
            return `${sign}${absVal.toFixed(1)} hPa`;
        case 'wind':
            return `${sign}${absVal.toFixed(1)} km/h`;
        case 'uv':
            return `${sign}${absVal.toFixed(1)}`;
        case 'illuminance': {
            if (absVal >= 1000) {
                return `${sign}${(absVal / 1000).toFixed(1)}K lux`;
            }
            return `${sign}${Math.round(absVal)} lux`;
        }
        default:
            return `${sign}${absVal.toFixed(1)}`;
    }
}

// ─── Chart Theme Colors ───
function getChartColors(theme) {
    const isDark = theme === 'dark';
    return {
        gridColor: isDark ? 'rgba(148, 163, 184, 0.08)' : 'rgba(71, 85, 105, 0.1)',
        textColor: isDark ? '#94a3b8' : '#64748b',
        tooltipBg: isDark ? '#1e293b' : '#ffffff',
        tooltipText: isDark ? '#f1f5f9' : '#0f172a',
        tooltipBorder: isDark ? 'rgba(148, 163, 184, 0.22)' : 'rgba(71, 85, 105, 0.16)',
        crosshairColor: isDark ? 'rgba(148, 163, 184, 0.28)' : 'rgba(71, 85, 105, 0.22)',
        // Today series colors
        tempLine: '#f97316',
        tempFill: isDark ? 'rgba(249, 115, 22, 0.11)' : 'rgba(249, 115, 22, 0.08)',
        humidityLine: '#06b6d4',
        humidityFill: isDark ? 'rgba(6, 182, 212, 0.11)' : 'rgba(6, 182, 212, 0.08)',
        pressureLine: '#10b981',
        pressureFill: isDark ? 'rgba(16, 185, 129, 0.11)' : 'rgba(16, 185, 129, 0.08)',
        windLine: '#22d3ee',
        windFill: isDark ? 'rgba(34, 211, 238, 0.11)' : 'rgba(34, 211, 238, 0.08)',
        gustLine: '#a78bfa',
        gustFill: isDark ? 'rgba(167, 139, 250, 0.05)' : 'rgba(167, 139, 250, 0.05)',
        gustSubtleLine: isDark ? 'rgba(167, 139, 250, 0.55)' : 'rgba(124, 58, 237, 0.48)',
        uvLine: isDark ? '#c084fc' : '#9333ea',
        uvFill: isDark ? 'rgba(192, 132, 252, 0.12)' : 'rgba(147, 51, 234, 0.08)',
        illuminanceLine: isDark ? '#facc15' : '#d97706',
        illuminanceFill: isDark ? 'rgba(250, 204, 21, 0.12)' : 'rgba(217, 119, 6, 0.08)',
        // Yesterday dashed comparison colors
        tempPrevLine: isDark ? 'rgba(249, 115, 22, 0.46)' : 'rgba(234, 88, 12, 0.42)',
        humidityPrevLine: isDark ? 'rgba(6, 182, 212, 0.46)' : 'rgba(8, 145, 178, 0.42)',
        pressurePrevLine: isDark ? 'rgba(16, 185, 129, 0.46)' : 'rgba(5, 150, 105, 0.42)',
        windPrevLine: isDark ? 'rgba(34, 211, 238, 0.48)' : 'rgba(8, 145, 178, 0.44)',
        uvPrevLine: isDark ? 'rgba(192, 132, 252, 0.48)' : 'rgba(147, 51, 234, 0.42)',
        illuminancePrevLine: isDark ? 'rgba(250, 204, 21, 0.48)' : 'rgba(217, 119, 6, 0.42)',
    };
}

// ─── Default Chart Options ───
function buildLegendOptions(colors, display) {
    return {
        display,
        position: 'top',
        align: 'end',
        labels: {
            color: colors.textColor,
            usePointStyle: true,
            pointStyle: 'line',
            boxWidth: 18,
            font: { size: 11, family: "'Inter', sans-serif" },
            padding: 12,
            filter: (legendItem, data) => !data.datasets[legendItem.datasetIndex]?._compareHidden,
        },
    };
}

function getBaseChartOptions(colors, metric) {
    return {
        responsive: true,
        maintainAspectRatio: false,
        animation: {
            duration: 600,
            easing: 'easeInOutCubic',
        },
        interaction: {
            mode: INTERACTION_MODE,
            intersect: false,
        },
        plugins: {
            legend: buildLegendOptions(colors, false),
            tooltip: {
                backgroundColor: colors.tooltipBg,
                titleColor: colors.tooltipText,
                bodyColor: colors.tooltipText,
                borderColor: colors.tooltipBorder,
                borderWidth: 1,
                cornerRadius: 12,
                padding: 12,
                titleFont: {
                    family: "'Inter', sans-serif",
                    size: 12,
                    weight: 600,
                },
                bodyFont: {
                    family: "'JetBrains Mono', monospace",
                    size: 12.5,
                },
                displayColors: true,
                boxWidth: 8,
                boxHeight: 8,
                boxPadding: 5,
                usePointStyle: true,
                callbacks: {
                    title(items) {
                        if (!items || items.length === 0) return '';
                        const primary = items.find((it) => it.datasetIndex === 0) || items[0];
                        return formatTooltipTimestamp(primary.parsed?.x);
                    },
                    label(context) {
                        const label = context.dataset?.label || '';
                        const value = context.parsed?.y;
                        return ` ${label}: ${formatMetricValue(metric, value)}`;
                    },
                    afterBody(items) {
                        if (!items || items.length < 2) return [];
                        const todayItem = items.find((it) => it.datasetIndex === 0);
                        const prevItem = items.find((it) => it.datasetIndex === 1 && it.dataset?._isPrevious);
                        if (!todayItem || !prevItem) return [];

                        const todayVal = todayItem.parsed?.y;
                        const prevVal = prevItem.parsed?.y;
                        if (!Number.isFinite(todayVal) || !Number.isFinite(prevVal)) return [];

                        const diffLabel = metric === 'wind' ? 'Diferencia media' : 'Diferencia';
                        return ['', `${diffLabel}: ${formatMetricDelta(metric, todayVal - prevVal)}`];
                    },
                },
            },
        },
        scales: {
            x: {
                type: 'time',
                time: {
                    tooltipFormat: 'dd MMM HH:mm',
                    displayFormats: {
                        minute: 'HH:mm',
                        hour: 'HH:mm',
                        day: 'dd MMM',
                    },
                },
                grid: {
                    color: colors.gridColor,
                    drawBorder: false,
                },
                ticks: {
                    color: colors.textColor,
                    font: { size: 10, family: "'Inter', sans-serif" },
                    maxRotation: 0,
                    maxTicksLimit: 8,
                },
                border: { display: false },
            },
            y: {
                grid: {
                    color: colors.gridColor,
                    drawBorder: false,
                },
                ticks: {
                    color: colors.textColor,
                    font: { size: 10, family: "'JetBrains Mono', monospace" },
                    padding: 8,
                },
                border: { display: false },
            },
        },
        elements: {
            point: {
                radius: 0,
                hoverRadius: 5,
                hoverBorderWidth: 2,
                hitRadius: 20,
            },
            line: {
                tension: 0.35,
                borderWidth: 2,
            },
        },
    };
}

function createPreviousDataset(label, borderColor) {
    return {
        label,
        data: [],
        borderColor,
        backgroundColor: 'transparent',
        fill: false,
        borderDash: [5, 4],
        borderWidth: 1.75,
        pointBackgroundColor: 'transparent',
        pointBorderColor: borderColor,
        pointHoverBackgroundColor: 'transparent',
        pointHoverBorderColor: borderColor,
        hidden: true,
        _isPrevious: true,
        _compareHidden: true,
    };
}

// ─── Create Charts ───
function initCharts() {
    const theme = window.weatherState?.theme || 'dark';
    const colors = getChartColors(theme);

    // Temperature chart
    const ctxTemp = document.getElementById('chartTemperature');
    if (ctxTemp) {
        const baseOptions = getBaseChartOptions(colors, 'temperature');
        chartTemp = new Chart(ctxTemp.getContext('2d'), {
            type: 'line',
            plugins: [crosshairPlugin],
            data: {
                datasets: [
                    {
                        label: 'Hoy',
                        data: [],
                        borderColor: colors.tempLine,
                        backgroundColor: colors.tempFill,
                        fill: true,
                        pointBackgroundColor: colors.tempLine,
                    },
                    createPreviousDataset('Ayer', colors.tempPrevLine),
                ],
            },
            options: {
                ...baseOptions,
                scales: {
                    ...baseOptions.scales,
                    y: {
                        ...baseOptions.scales.y,
                        ticks: {
                            ...baseOptions.scales.y.ticks,
                            callback: (v) => `${v}°C`,
                        },
                    },
                },
            },
        });
        chartTemp.$crosshairColor = colors.crosshairColor;
    }

    // Humidity chart
    const ctxHum = document.getElementById('chartHumidity');
    if (ctxHum) {
        const baseOptions = getBaseChartOptions(colors, 'humidity');
        chartHumidity = new Chart(ctxHum.getContext('2d'), {
            type: 'line',
            plugins: [crosshairPlugin],
            data: {
                datasets: [
                    {
                        label: 'Hoy',
                        data: [],
                        borderColor: colors.humidityLine,
                        backgroundColor: colors.humidityFill,
                        fill: true,
                        pointBackgroundColor: colors.humidityLine,
                    },
                    createPreviousDataset('Ayer', colors.humidityPrevLine),
                ],
            },
            options: {
                ...baseOptions,
                scales: {
                    ...baseOptions.scales,
                    y: {
                        ...baseOptions.scales.y,
                        min: 0,
                        max: 100,
                        ticks: {
                            ...baseOptions.scales.y.ticks,
                            callback: (v) => `${v}%`,
                        },
                    },
                },
            },
        });
        chartHumidity.$crosshairColor = colors.crosshairColor;
    }

    // Pressure chart
    const ctxPressure = document.getElementById('chartPressure');
    if (ctxPressure) {
        const baseOptions = getBaseChartOptions(colors, 'pressure');
        chartPressure = new Chart(ctxPressure.getContext('2d'), {
            type: 'line',
            plugins: [crosshairPlugin],
            data: {
                datasets: [
                    {
                        label: 'Hoy',
                        data: [],
                        borderColor: colors.pressureLine,
                        backgroundColor: colors.pressureFill,
                        fill: true,
                        pointBackgroundColor: colors.pressureLine,
                    },
                    createPreviousDataset('Ayer', colors.pressurePrevLine),
                ],
            },
            options: {
                ...baseOptions,
                scales: {
                    ...baseOptions.scales,
                    y: {
                        ...baseOptions.scales.y,
                        ticks: {
                            ...baseOptions.scales.y.ticks,
                            callback: (v) => `${v} hPa`,
                        },
                    },
                },
            },
        });
        chartPressure.$crosshairColor = colors.crosshairColor;
    }

    // Wind chart (Option A: Media Hoy + Media Ayer + Ráfaga Hoy subtle when comparing;
    // Velocidad + Ráfaga when comparison is disabled)
    const ctxWind = document.getElementById('chartWind');
    if (ctxWind) {
        const baseOptions = getBaseChartOptions(colors, 'wind');
        chartWind = new Chart(ctxWind.getContext('2d'), {
            type: 'line',
            plugins: [crosshairPlugin],
            data: {
                datasets: [
                    {
                        label: 'Velocidad (km/h)',
                        data: [],
                        borderColor: colors.windLine,
                        backgroundColor: colors.windFill,
                        fill: true,
                        pointBackgroundColor: colors.windLine,
                    },
                    {
                        label: 'Ráfaga (km/h)',
                        data: [],
                        borderColor: colors.gustLine,
                        backgroundColor: colors.gustFill,
                        fill: true,
                        borderDash: [5, 3],
                        borderWidth: 1.5,
                        pointBackgroundColor: colors.gustLine,
                        _isPrevious: false,
                        _compareHidden: false,
                    },
                    {
                        label: 'Ráfaga (Hoy)',
                        data: [],
                        borderColor: colors.gustSubtleLine,
                        backgroundColor: 'transparent',
                        fill: false,
                        borderDash: [2, 3],
                        borderWidth: 1.25,
                        pointBackgroundColor: colors.gustSubtleLine,
                        hidden: true,
                        _isPrevious: false,
                        _compareHidden: true,
                    },
                ],
            },
            options: {
                ...baseOptions,
                plugins: {
                    ...baseOptions.plugins,
                    legend: buildLegendOptions(colors, true),
                },
                scales: {
                    ...baseOptions.scales,
                    y: {
                        ...baseOptions.scales.y,
                        min: 0,
                        ticks: {
                            ...baseOptions.scales.y.ticks,
                            callback: (v) => `${v} km/h`,
                        },
                    },
                },
            },
        });
        chartWind.$crosshairColor = colors.crosshairColor;
    }

    // UV Index chart
    const ctxUV = document.getElementById('chartUV');
    if (ctxUV) {
        const baseOptions = getBaseChartOptions(colors, 'uv');
        chartUV = new Chart(ctxUV.getContext('2d'), {
            type: 'line',
            plugins: [crosshairPlugin],
            data: {
                datasets: [
                    {
                        label: 'Hoy',
                        data: [],
                        borderColor: colors.uvLine,
                        backgroundColor: colors.uvFill,
                        fill: true,
                        pointBackgroundColor: colors.uvLine,
                    },
                    createPreviousDataset('Ayer', colors.uvPrevLine),
                ],
            },
            options: {
                ...baseOptions,
                scales: {
                    ...baseOptions.scales,
                    y: {
                        ...baseOptions.scales.y,
                        min: 0,
                        suggestedMax: 3,
                        ticks: {
                            ...baseOptions.scales.y.ticks,
                            callback: (v) => (Number.isInteger(v) ? `${v}` : `${Number(v).toFixed(1)}`),
                        },
                    },
                },
            },
        });
        chartUV.$crosshairColor = colors.crosshairColor;
    }

    // Illuminance chart
    const ctxIlluminance = document.getElementById('chartIlluminance');
    if (ctxIlluminance) {
        const baseOptions = getBaseChartOptions(colors, 'illuminance');
        chartIlluminance = new Chart(ctxIlluminance.getContext('2d'), {
            type: 'line',
            plugins: [crosshairPlugin],
            data: {
                datasets: [
                    {
                        label: 'Hoy',
                        data: [],
                        borderColor: colors.illuminanceLine,
                        backgroundColor: colors.illuminanceFill,
                        fill: true,
                        pointBackgroundColor: colors.illuminanceLine,
                    },
                    createPreviousDataset('Ayer', colors.illuminancePrevLine),
                ],
            },
            options: {
                ...baseOptions,
                scales: {
                    ...baseOptions.scales,
                    y: {
                        ...baseOptions.scales.y,
                        min: 0,
                        ticks: {
                            ...baseOptions.scales.y.ticks,
                            callback: (v) => {
                                if (v >= 1000) {
                                    const k = v / 1000;
                                    return `${Number.isInteger(k) ? k : k.toFixed(1)}K lux`;
                                }
                                return `${v} lux`;
                            },
                        },
                    },
                },
            },
        });
        chartIlluminance.$crosshairColor = colors.crosshairColor;
    }
}

// ─── Compare Toggle UI State ───
function syncCompareToggleUI(range) {
    const toggleBtn = document.getElementById('compareYesterdayToggle');
    if (!toggleBtn) return;

    if (!compareApiAvailable) {
        toggleBtn.classList.add('hidden');
        return;
    }

    toggleBtn.classList.remove('hidden');
    const supported = COMPARE_SUPPORTED_RANGES.has(range);
    const active = supported && compareEnabled;
    const cfg = getCompareRangeConfig(range);

    const labelEl = document.getElementById('compareToggleLabel');
    if (labelEl) {
        labelEl.textContent = cfg.toggleText;
    }

    toggleBtn.disabled = !supported;
    toggleBtn.classList.toggle('active', active);
    toggleBtn.setAttribute('aria-pressed', String(active));
    toggleBtn.title = supported
        ? cfg.toggleTitle
        : 'La comparativa no está disponible para este rango';
}

// ─── Fetch and Update Charts ───
async function fetchAndUpdateCharts(range) {
    const fetchToken = ++activeFetchToken;
    syncCompareToggleUI(range);

    try {
        const baseUrl = window.weatherConfig?.API_BASE || window.location.origin;
        const canFetchCompare = compareApiAvailable && COMPARE_SUPPORTED_RANGES.has(range);

        if (canFetchCompare) {
            const compareResponse = await fetch(
                `${baseUrl}/api/weather/history/compare?range=${encodeURIComponent(range)}`,
                { cache: 'no-store' },
            );

            if (fetchToken !== activeFetchToken) return;

            if (compareResponse.ok) {
                const payload = await compareResponse.json();
                const cfg = getCompareRangeConfig(range);
                chartDataCache = {
                    range,
                    current: Array.isArray(payload.current) ? payload.current : [],
                    previous: Array.isArray(payload.previous) ? payload.previous : [],
                    offsetHours: Number.isFinite(payload.offset_hours)
                        ? payload.offset_hours
                        : cfg.defaultOffsetHours,
                };
                renderChartsFromCache();
                return;
            }

            // Graceful fallback when running against a backend without `/history/compare` (e.g. VPS)
            if (compareResponse.status === 404 || compareResponse.status === 405) {
                compareApiAvailable = false;
                syncCompareToggleUI(range);
            } else {
                throw new Error(`HTTP ${compareResponse.status}`);
            }
        }

        const response = await fetch(
            `${baseUrl}/api/weather/history?range=${encodeURIComponent(range)}`,
            { cache: 'no-store' },
        );

        if (fetchToken !== activeFetchToken) return;
        if (!response.ok) throw new Error(`HTTP ${response.status}`);

        const data = await response.json();
        chartDataCache = {
            range,
            current: Array.isArray(data) ? data : [],
            previous: [],
            offsetHours: 24,
        };
        renderChartsFromCache();
    } catch (error) {
        console.error('Error fetching chart data:', error);
    }
}

function mapSeriesPoints(rows, field, shiftMs = 0) {
    if (!Array.isArray(rows) || rows.length === 0) return [];
    const points = [];
    for (const row of rows) {
        const val = row?.[field];
        if (val == null) continue;
        const ts = new Date(row.time).getTime();
        if (!Number.isFinite(ts)) continue;
        points.push({ x: new Date(ts + shiftMs), y: Number(val) });
    }
    return points;
}

function applySingleMetricChart(chart, todayPoints, yesterdayPoints, showCompare, rangeCfg) {
    if (!chart) return;

    const shouldSmooth = showCompare && rangeCfg.smoothWindowMs > 0;
    const plottedToday = shouldSmooth
        ? computeMovingAverage(todayPoints, rangeCfg.smoothWindowMs)
        : todayPoints;
    const plottedYesterday = showCompare
        ? (shouldSmooth ? computeMovingAverage(yesterdayPoints, rangeCfg.smoothWindowMs) : yesterdayPoints)
        : [];

    chart.data.datasets[0].label = showCompare ? rangeCfg.currentLabel : 'Hoy';
    chart.data.datasets[0].data = plottedToday;
    chart.data.datasets[1].label = rangeCfg.previousLabel;
    chart.data.datasets[1].data = plottedYesterday;
    chart.data.datasets[1].hidden = !showCompare;
    chart.data.datasets[1]._compareHidden = !showCompare;
    chart.options.plugins.legend.display = showCompare;
    chart.update('none');
}

function applyWindChart(currentRows, previousRows, shiftMs, range, showCompare, rangeCfg) {
    if (!chartWind) return;

    const theme = window.weatherState?.theme || 'dark';
    const colors = getChartColors(theme);
    const windData = mapSeriesPoints(currentRows, 'wind_speed', 0);
    const gustData = mapSeriesPoints(currentRows, 'wind_gust', 0);

    if (showCompare) {
        const { windowMs, label: avgLabel } = getWindAvgConfig(range);
        const prevWindShifted = mapSeriesPoints(previousRows, 'wind_speed', shiftMs);

        const todayAvg = computeMovingAverage(windData, windowMs);
        const yesterdayAvg = computeMovingAverage(prevWindShifted, windowMs);

        const ds0 = chartWind.data.datasets[0];
        ds0.label = `${avgLabel} (${rangeCfg.windCurrentSuffix})`;
        ds0.data = todayAvg;
        ds0.borderColor = colors.windLine;
        ds0.backgroundColor = colors.windFill;
        ds0.pointBackgroundColor = colors.windLine;
        ds0.fill = true;

        const ds1 = chartWind.data.datasets[1];
        ds1.label = `${avgLabel} (${rangeCfg.windPreviousSuffix})`;
        ds1.data = yesterdayAvg;
        ds1.borderColor = colors.windPrevLine;
        ds1.backgroundColor = 'transparent';
        ds1.fill = false;
        ds1.borderDash = [5, 4];
        ds1.borderWidth = 1.75;
        ds1.pointBackgroundColor = 'transparent';
        ds1.pointBorderColor = colors.windPrevLine;
        ds1.pointHoverBackgroundColor = 'transparent';
        ds1.pointHoverBorderColor = colors.windPrevLine;
        ds1.hidden = false;
        ds1._isPrevious = true;
        ds1._compareHidden = false;

        const ds2 = chartWind.data.datasets[2];
        ds2.label = `Ráfaga (${rangeCfg.windCurrentSuffix})`;
        ds2.data = gustData;
        ds2.borderColor = colors.gustSubtleLine;
        ds2.backgroundColor = 'transparent';
        ds2.fill = false;
        ds2.borderDash = [2, 3];
        ds2.borderWidth = 1.25;
        ds2.pointBackgroundColor = colors.gustSubtleLine;
        ds2.hidden = false;
        ds2._isPrevious = false;
        ds2._compareHidden = false;
    } else {
        const ds0 = chartWind.data.datasets[0];
        ds0.label = 'Velocidad (km/h)';
        ds0.data = windData;
        ds0.borderColor = colors.windLine;
        ds0.backgroundColor = colors.windFill;
        ds0.pointBackgroundColor = colors.windLine;
        ds0.fill = true;

        const ds1 = chartWind.data.datasets[1];
        ds1.label = 'Ráfaga (km/h)';
        ds1.data = gustData;
        ds1.borderColor = colors.gustLine;
        ds1.backgroundColor = colors.gustFill;
        ds1.fill = true;
        ds1.borderDash = [5, 3];
        ds1.borderWidth = 1.5;
        ds1.pointBackgroundColor = colors.gustLine;
        ds1.pointBorderColor = colors.gustLine;
        ds1.pointHoverBackgroundColor = colors.gustLine;
        ds1.pointHoverBorderColor = colors.gustLine;
        ds1.hidden = false;
        ds1._isPrevious = false;
        ds1._compareHidden = false;

        const ds2 = chartWind.data.datasets[2];
        ds2.data = [];
        ds2.hidden = true;
        ds2._compareHidden = true;
    }

    chartWind.options.plugins.legend.display = true;
    chartWind.update('none');
}

function renderChartsFromCache() {
    const { range, current, previous, offsetHours } = chartDataCache;
    if (!Array.isArray(current) && !Array.isArray(previous)) return;

    const showCompare = isCompareActiveForRange(range);
    const rangeCfg = getCompareRangeConfig(range);
    const shiftMs = (offsetHours || rangeCfg.defaultOffsetHours) * MS_PER_HOUR;

    applySingleMetricChart(
        chartTemp,
        mapSeriesPoints(current, 'temperature', 0),
        mapSeriesPoints(previous, 'temperature', shiftMs),
        showCompare,
        rangeCfg,
    );
    applySingleMetricChart(
        chartHumidity,
        mapSeriesPoints(current, 'humidity', 0),
        mapSeriesPoints(previous, 'humidity', shiftMs),
        showCompare,
        rangeCfg,
    );
    applySingleMetricChart(
        chartPressure,
        mapSeriesPoints(current, 'pressure', 0),
        mapSeriesPoints(previous, 'pressure', shiftMs),
        showCompare,
        rangeCfg,
    );
    applyWindChart(current, previous, shiftMs, range, showCompare, rangeCfg);
    applySingleMetricChart(
        chartUV,
        mapSeriesPoints(current, 'uv_index', 0),
        mapSeriesPoints(previous, 'uv_index', shiftMs),
        showCompare,
        rangeCfg,
    );
    applySingleMetricChart(
        chartIlluminance,
        mapSeriesPoints(current, 'illuminance', 0),
        mapSeriesPoints(previous, 'illuminance', shiftMs),
        showCompare,
        rangeCfg,
    );
}

// Keep legacy helper exported for compatibility if called externally
function updateChartsData(data) {
    if (!data || !Array.isArray(data) || data.length === 0) return;
    chartDataCache = {
        range: window.weatherState?.selectedRange || '24h',
        current: data,
        previous: [],
        offsetHours: 24,
    };
    renderChartsFromCache();
}

// ─── Update Chart Theme ───
function updateChartTheme(theme) {
    const colors = getChartColors(theme);
    const charts = [chartTemp, chartHumidity, chartPressure, chartWind, chartUV, chartIlluminance];

    charts.forEach((chart) => {
        if (!chart) return;

        chart.$crosshairColor = colors.crosshairColor;

        // Update scales
        chart.options.scales.x.grid.color = colors.gridColor;
        chart.options.scales.x.ticks.color = colors.textColor;
        chart.options.scales.y.grid.color = colors.gridColor;
        chart.options.scales.y.ticks.color = colors.textColor;

        // Update legend
        if (chart.options.plugins.legend?.labels) {
            chart.options.plugins.legend.labels.color = colors.textColor;
        }

        // Update tooltip
        chart.options.plugins.tooltip.backgroundColor = colors.tooltipBg;
        chart.options.plugins.tooltip.titleColor = colors.tooltipText;
        chart.options.plugins.tooltip.bodyColor = colors.tooltipText;
        chart.options.plugins.tooltip.borderColor = colors.tooltipBorder;
    });

    const updateSingleChartColors = (chart, lineColor, fillColor, prevColor) => {
        if (!chart) return;
        chart.data.datasets[0].borderColor = lineColor;
        chart.data.datasets[0].backgroundColor = fillColor;
        chart.data.datasets[0].pointBackgroundColor = lineColor;

        chart.data.datasets[1].borderColor = prevColor;
        chart.data.datasets[1].pointBorderColor = prevColor;
        chart.data.datasets[1].pointHoverBorderColor = prevColor;
        chart.update('none');
    };

    updateSingleChartColors(chartTemp, colors.tempLine, colors.tempFill, colors.tempPrevLine);
    updateSingleChartColors(chartHumidity, colors.humidityLine, colors.humidityFill, colors.humidityPrevLine);
    updateSingleChartColors(chartPressure, colors.pressureLine, colors.pressureFill, colors.pressurePrevLine);
    updateSingleChartColors(chartUV, colors.uvLine, colors.uvFill, colors.uvPrevLine);
    updateSingleChartColors(
        chartIlluminance,
        colors.illuminanceLine,
        colors.illuminanceFill,
        colors.illuminancePrevLine,
    );

    if (chartWind) {
        const showCompare = isCompareActiveForRange(chartDataCache.range);
        chartWind.data.datasets[0].borderColor = colors.windLine;
        chartWind.data.datasets[0].backgroundColor = colors.windFill;
        chartWind.data.datasets[0].pointBackgroundColor = colors.windLine;

        if (showCompare) {
            chartWind.data.datasets[1].borderColor = colors.windPrevLine;
            chartWind.data.datasets[1].pointBorderColor = colors.windPrevLine;
            chartWind.data.datasets[1].pointHoverBorderColor = colors.windPrevLine;
            chartWind.data.datasets[2].borderColor = colors.gustSubtleLine;
            chartWind.data.datasets[2].pointBackgroundColor = colors.gustSubtleLine;
        } else {
            chartWind.data.datasets[1].borderColor = colors.gustLine;
            chartWind.data.datasets[1].backgroundColor = colors.gustFill;
            chartWind.data.datasets[1].pointBackgroundColor = colors.gustLine;
            chartWind.data.datasets[1].pointBorderColor = colors.gustLine;
            chartWind.data.datasets[1].pointHoverBackgroundColor = colors.gustLine;
            chartWind.data.datasets[1].pointHoverBorderColor = colors.gustLine;
        }
        chartWind.update('none');
    }
}

// ─── Initialize on DOM Ready ───
document.addEventListener('DOMContentLoaded', () => {
    initCharts();

    const toggleBtn = document.getElementById('compareYesterdayToggle');
    if (toggleBtn) {
        toggleBtn.addEventListener('click', () => {
            if (toggleBtn.disabled) return;
            compareEnabled = !compareEnabled;
            saveComparePreference(compareEnabled);
            syncCompareToggleUI(chartDataCache.range);
            renderChartsFromCache();
        });
    }

    const initialRange = window.weatherState?.selectedRange || '24h';
    syncCompareToggleUI(initialRange);

    // Fetch initial chart data after a brief delay to let current data load first
    setTimeout(() => {
        const range = window.weatherState?.selectedRange || '24h';
        fetchAndUpdateCharts(range);
    }, 500);
});
